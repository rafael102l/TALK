import { Logger } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { JwtService } from "@nestjs/jwt";
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from "@nestjs/websockets";
import { PttSpeakingPayload, SOCKET_EVENTS } from "@talk/shared";
import { StorageService } from "../storage/storage.service";
import { LiveDubService } from "./live-dub.service";
import { toPublicUser } from "../users/user.mapper";
import { Server, Socket } from "socket.io";
import { loadChannelIds, loadUser } from "../auth/load-user";
import { PrismaService } from "../prisma/prisma.service";
import { JwtPayload } from "../auth/jwt-payload";
import { CallRegistry, type LiveCall } from "./call.registry";
import { FloorService } from "./floor.service";
import { PresenceService } from "./presence.service";
import { PushService } from "../push/push.service";
import { BusinessService } from "../business/business.service";
import { receiveMode } from "../plans/plan";
import { APP_NAME_EN, notifyChrome } from "../i18n/notifyChrome";
import { tooShortWalkie } from "../ai/stt.service";

type AuthedSocket = Socket & { userId?: string; displayName?: string; sessionVersion?: number };

type WalkieGroupHint = { id?: string; name?: string; memberIds?: string[] };

type WalkieDestBody = {
  channelId?: string;
  channelIds?: string[];
  targetUserIds?: string[];
  personIds?: string[];
  groups?: WalkieGroupHint[];
  everyone?: boolean;
};

type WalkieDest = { listenerId: string; channelId: string; group: boolean };

@WebSocketGateway({ cors: { origin: true }, maxHttpBufferSize: 8 * 1024 * 1024 })
export class RealtimeGateway implements OnGatewayConnection, OnGatewayDisconnect {
  private readonly logger = new Logger(RealtimeGateway.name);
  /** One replay of missed clips per user. A reconnect loop was re-sending the same three every second. */
  private readonly lastReplayAt = new Map<string, number>();

  @WebSocketServer()
  server: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly prisma: PrismaService,
    private readonly presence: PresenceService,
    private readonly floor: FloorService,
    private readonly storage: StorageService,
    private readonly liveDub: LiveDubService,
    private readonly calls: CallRegistry,
    private readonly push: PushService,
    private readonly moduleRef: ModuleRef,
    private readonly business: BusinessService,
  ) {}

  async handleConnection(client: AuthedSocket) {
    try {
      const token = this.readToken(client);
      const payload = await this.jwt.verifyAsync<JwtPayload>(token);
      // Join before any database call. A slow database was dropping the phone,
      // so the recording was saved with nobody there to receive it.
      client.userId = payload.sub;
      client.displayName = payload.phone;
      client.sessionVersion = payload.sv;
      client.join(`user:${payload.sub}`);
      const roomSize = this.roomCount(payload.sub);
      this.logger.log(`socket join user=${payload.sub} sid=${client.id} room=user:${payload.sub} n=${roomSize}`);
      void this.finishConnection(client, payload);
    } catch (error) {
      this.logger.debug(`Socket rejected: ${(error as Error).message}`);
      this.closeSocket(client);
    }
  }

  /**
   * Namespace disconnect. Closing the TCP socket (`disconnect(true)`) looks like a
   * dropped cable, so the phone reconnects about once a second and kicks this socket again.
   */
  private closeSocket(sock: Socket) {
    sock.disconnect(false);
  }

  private async finishConnection(client: AuthedSocket, payload: JwtPayload) {
    try {
      const fresh = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: { sessionVersion: true },
      });
      if (!fresh || payload.sv !== fresh.sessionVersion) {
        if (client.connected) {
          client.emit(SOCKET_EVENTS.SESSION_REPLACED, { reason: "single_session" });
          this.closeSocket(client);
        }
        return;
      }
      const user = await loadUser(this.prisma, payload.sub);
      if (!user || !client.connected) return;
      if (user.bannedAt) {
        if (client.connected) {
          client.emit(SOCKET_EVENTS.SESSION_REPLACED, { reason: "banned" });
          this.closeSocket(client);
        }
        return;
      }
      client.join(`user:${user.id}`);
      client.displayName = user.displayName;
      client.sessionVersion = fresh.sessionVersion;
      await this.presence.setOnline(user.id, client.id);
      this.logger.log(`socket ready user=${user.id} sid=${client.id} room=${this.roomCount(user.id)}`);
      const channelIds = await loadChannelIds(this.prisma, user.id);
      for (const channelId of channelIds) client.join(`channel:${channelId}`);
      const chatOnline = this.presence.isChatOnline(user.id);
      if (chatOnline) {
        this.server.emit(SOCKET_EVENTS.PRESENCE, { userId: user.id, online: true });
      }
      this.flushMissedCalls(client);
      this.flushRingingCalls(client);
      this.scheduleReplay(user.id);
    } catch (error) {
      this.logger.debug(`Socket profile delayed: ${(error as Error).message}`);
    }
  }

  /** If the clip was saved while this phone was offline, hand it over once — not on every reconnect. */
  private scheduleReplay(userId: string) {
    const now = Date.now();
    if (now - (this.lastReplayAt.get(userId) ?? 0) < 60_000) return;
    this.lastReplayAt.set(userId, now);
    setTimeout(() => {
      const n = this.server?.sockets?.adapter.rooms.get(`user:${userId}`)?.size ?? 0;
      if (!n) return;
      void this.sendUnplayedWalkies(userId).catch((error: Error) => {
        this.logger.warn(`Walkie replay failed: ${error.message}`);
      });
      void this.sendMissedChat(userId).catch((error: Error) => {
        this.logger.warn(`Chat replay failed: ${error.message}`);
      });
    }, 800);
  }

  private async sendUnplayedWalkies(userId: string) {
    const since = new Date(Date.now() - 2 * 60 * 1000);
    const rows = await this.prisma.transmissionTarget.findMany({
      where: {
        userId,
        playedAt: null,
        transmission: {
          senderId: { not: userId },
          kind: "walkie",
          status: "READY",
          createdAt: { gte: since },
        },
      },
      include: { transmission: { include: { sender: true, renders: true } } },
      orderBy: { transmission: { createdAt: "asc" } },
      take: 3,
    });
    if (!rows.length) return;
    let delivered = 0;
    for (const row of rows) {
      const tx = row.transmission;
      const sender = toPublicUser(tx.sender);
      const sourceLang = (tx.sender.speakLang || tx.sender.listenLang || "he").slice(0, 2).toLowerCase();
      const hear = (row.language || sourceLang).slice(0, 2).toLowerCase();
      const sameLang = hear === sourceLang;
      const render = tx.renders.find((item) => item.language === hear);
      const audioUrl = sameLang
        ? tx.originalAudioUrl
          ? this.storage.publicUrl(tx.originalAudioUrl)
          : null
        : render?.audioUrl
          ? this.storage.publicUrl(render.audioUrl)
          : null;
      if (!sameLang && !audioUrl) continue;
      const payload = {
        transmissionId: tx.id,
        channelId: tx.channelId,
        senderId: tx.senderId,
        senderName: sender.displayName || tx.sender.phoneE164,
        language: hear,
        speakLang: sourceLang,
        mode: receiveMode(sender),
        audioUrl,
        originalText: tx.originalText || "",
        translatedText: sameLang ? tx.originalText || "" : render?.translatedText || "",
        durationMs: tx.durationMs,
        usedOriginalVoice: sameLang,
        suppressOriginal: !sameLang,
        needsAccept: false,
        live: false,
        senderPhone: tx.sender.phoneE164,
        senderAvatarUrl: sender.avatarUrl,
        voiceGender: sender.voiceGender ?? "male",
        kind: "walkie" as const,
        viewOnce: false,
        readyAt: tx.createdAt.getTime(),
        releasedAt: tx.createdAt.getTime(),
      };
      if (!this.emitToUser(userId, SOCKET_EVENTS.TRANSMISSION_READY, payload, false)) break;
      delivered += 1;
    }
    if (delivered) this.logger.debug(`Walkie replay user=${userId} count=${delivered}`);
  }

  private async sendMissedChat(userId: string) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await this.prisma.transmissionTarget.findMany({
      where: {
        userId,
        // Only never-delivered rows. Replaying delivered-but-unread chat was
        // re-firing the same heads-up on every app open (playedAt stays null).
        deliveredAt: null,
        playedAt: null,
        transmission: {
          senderId: { not: userId },
          kind: { in: ["text", "voice", "image", "video"] },
          status: "READY",
          createdAt: { gte: since },
        },
      },
      include: { transmission: { include: { sender: true, renders: true } } },
      orderBy: { transmission: { createdAt: "asc" } },
      take: 40,
    });
    if (!rows.length) return;
    let transmissions: { purgeChatIfDelivered: (id: string) => Promise<void> } | null = null;
    try {
      const { TransmissionsService } = require("../transmissions/transmissions.service") as typeof import("../transmissions/transmissions.service");
      transmissions = this.moduleRef.get(TransmissionsService, { strict: false });
    } catch {
      transmissions = null;
    }
    const blockedSenders = await this.prisma.contact.findMany({
      where: {
        ownerId: userId,
        matchedUserId: { in: rows.map((row) => row.transmission.senderId) },
        status: "BLOCKED",
      },
      select: { matchedUserId: true },
    });
    const skipSenders = new Set(blockedSenders.map((row) => row.matchedUserId));
    const hiddenBySender = await this.prisma.contact.findMany({
      where: {
        ownerId: { in: rows.map((row) => row.transmission.senderId) },
        matchedUserId: userId,
        status: "BLOCKED",
      },
      select: { ownerId: true },
    });
    const hidePhoto = new Set(hiddenBySender.map((row) => row.ownerId));
    let delivered = 0;
    for (const row of rows) {
      const tx = row.transmission;
      if (skipSenders.has(tx.senderId)) continue;
      const sender = toPublicUser(tx.sender);
      const hear = (row.language || tx.sender.listenLang || "he").slice(0, 2).toLowerCase();
      const sourceLang = (tx.sender.speakLang || tx.sender.listenLang || "he").slice(0, 2).toLowerCase();
      const sameLang = hear === sourceLang;
      const render = tx.renders.find((item) => item.language === hear);
      const kind = (tx.kind === "voice" || tx.kind === "image" || tx.kind === "video" ? tx.kind : "text") as
        | "text"
        | "voice"
        | "image"
        | "video";
      const voiceAudio =
        kind === "voice" && !sameLang && render?.audioUrl
          ? this.storage.publicUrl(render.audioUrl)
          : kind === "text"
            ? null
            : this.storage.publicUrl(tx.originalAudioUrl);
      const payload = {
        transmissionId: tx.id,
        channelId: tx.channelId,
        senderId: tx.senderId,
        senderName: sender.displayName || tx.sender.phoneE164,
        language: hear,
        speakLang: sourceLang,
        mode: receiveMode(sender),
        audioUrl: voiceAudio,
        originalText: tx.originalText || "",
        translatedText: sameLang ? tx.originalText || "" : render?.translatedText || tx.originalText || "",
        durationMs: tx.durationMs,
        usedOriginalVoice: sameLang || !(kind === "voice" && render?.audioUrl),
        needsAccept: false,
        live: false,
        senderPhone: tx.sender.phoneE164,
        senderAvatarUrl: hidePhoto.has(tx.senderId) ? null : sender.avatarUrl,
        voiceGender: sender.voiceGender ?? "male",
        kind,
        viewOnce: Boolean(tx.viewOnce),
        readyAt: tx.createdAt.getTime(),
        releasedAt: tx.createdAt.getTime(),
      };
      if (!this.emitToUser(userId, SOCKET_EVENTS.TRANSMISSION_READY, payload, false)) break;
      const marked = await this.prisma.transmissionTarget.updateMany({
        where: { id: row.id, deliveredAt: null },
        data: { deliveredAt: new Date() },
      });
      if (marked.count) {
        // Receipt-only notify — do not re-emit message content to the sender.
        this.emitToUser(tx.senderId, SOCKET_EVENTS.CHAT_RECEIPT, {
          transmissionId: tx.id,
          peerId: userId,
          receipt: "delivered",
        });
      }
      delivered += 1;
      void transmissions?.purgeChatIfDelivered(tx.id)?.catch((error: Error) => {
        this.logger.warn(`chat purge after replay ${tx.id}: ${error.message}`);
      });
    }
    if (delivered) this.logger.log(`Chat replay user=${userId} count=${delivered}`);
  }

  async handleDisconnect(client: AuthedSocket) {
    this.liveDub.finish(client.id);
    if (!client.userId) return;
    const left = this.server.sockets.adapter.rooms.get(`user:${client.userId}`)?.size ?? 0;
    if (left > 0) return;
    this.dropMapPerson(client.userId);
    const lastSeen = await this.presence.setOffline(client.userId);
    this.server.emit(SOCKET_EVENTS.PRESENCE, { userId: client.userId, online: false, lastSeen });
  }

  /**
   * Disconnect every other live socket for this user.
   * notify=true only for a real logout or a new sign-in (session version changed).
   * A plain reconnect must not tell the phone to forget its saved login.
   */
  revokeUserSessions(
    userId: string,
    exceptSocketId?: string,
    notify = true,
    reason: "single_session" | "banned" = "single_session",
  ) {
    if (!this.server?.sockets) return;
    const room = this.server.sockets.adapter.rooms.get(`user:${userId}`);
    if (!room?.size) return;
    for (const sid of [...room]) {
      if (exceptSocketId && sid === exceptSocketId) continue;
      const sock = this.server.sockets.sockets.get(sid) as AuthedSocket | undefined;
      if (!sock) continue;
      if (notify) sock.emit(SOCKET_EVENTS.SESSION_REPLACED, { reason });
      this.closeSocket(sock);
    }
  }

  @SubscribeMessage(SOCKET_EVENTS.PRESENCE_APP)
  async appPresence(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { online?: boolean },
  ) {
    if (!client.userId) return { ok: false };
    const active = Boolean(body?.online);
    const lastSeen = await this.presence.setAppActive(client.userId, active);
    const online = this.presence.isChatOnline(client.userId);
    if (active && !online) return { ok: true };
    this.server.emit(SOCKET_EVENTS.PRESENCE, {
      userId: client.userId,
      online,
      lastSeen: lastSeen || undefined,
    });
    return { ok: true };
  }

  @SubscribeMessage("presence:heartbeat")
  async heartbeat(@ConnectedSocket() client: AuthedSocket) {
    if (client.userId) {
      if (!(await this.sessionStillValid(client))) {
        client.emit(SOCKET_EVENTS.SESSION_REPLACED, { reason: "single_session" });
        this.closeSocket(client);
        return { ok: false };
      }
      await this.presence.heartbeat(client.userId, client.id);
    }
    return { ok: true };
  }

  @SubscribeMessage(SOCKET_EVENTS.CHAT_TYPING)
  chatTyping(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { targetUserId?: string; typing?: boolean; recording?: boolean },
  ) {
    if (!client.userId || !body?.targetUserId) return { ok: false };
    const typing = Boolean(body.typing);
    this.emitToUser(
      body.targetUserId,
      SOCKET_EVENTS.CHAT_TYPING,
      {
        userId: client.userId,
        typing,
        // Only meaningful while typing=true — voice note in progress.
        recording: typing ? Boolean(body.recording) : false,
      },
      false,
    );
    return { ok: true };
  }

  @SubscribeMessage(SOCKET_EVENTS.CHAT_REACTION)
  chatReaction(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { targetUserId?: string; transmissionId?: string; emoji?: string | null },
  ) {
    if (!client.userId || !body?.targetUserId || !body.transmissionId) return { ok: false };
    this.emitToUser(
      body.targetUserId,
      SOCKET_EVENTS.CHAT_REACTION,
      { userId: client.userId, transmissionId: body.transmissionId, emoji: body.emoji || "" },
      true,
    );
    return { ok: true };
  }

  @SubscribeMessage(SOCKET_EVENTS.CHAT_EDIT)
  chatEdit(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { targetUserId?: string; transmissionId?: string; text?: string },
  ) {
    if (!client.userId || !body?.targetUserId || !body.transmissionId) return { ok: false };
    this.emitToUser(
      body.targetUserId,
      SOCKET_EVENTS.CHAT_EDIT,
      { userId: client.userId, transmissionId: body.transmissionId, text: String(body.text || "") },
      true,
    );
    return { ok: true };
  }

  @SubscribeMessage(SOCKET_EVENTS.PTT_START)
  async pttStart(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody()
    body: WalkieDestBody & {
      speakerName?: string;
      speakerAvatarUrl?: string | null;
      voiceGender?: "male" | "female" | "child";
      pressId?: string;
      speakLang?: string;
    },
  ) {
    if (!client.userId) return;
    const dest = await this.walkieDestinations(client.userId, body);
    if (!dest.length) return { ok: false, rooms: "" };
    client.join(`user:${client.userId}`);
    const sentGender =
      body.voiceGender === "female" || body.voiceGender === "child" || body.voiceGender === "male"
        ? body.voiceGender
        : "";
    const gender = sentGender === "female" || sentGender === "child" ? sentGender : "male";
    const speakerName = body.speakerName || client.displayName || "דובר";
    for (const row of dest) {
      this.emitToUser(row.listenerId, SOCKET_EVENTS.PTT_SPEAKING, {
        channelId: row.channelId,
        speakerId: client.userId,
        speakerName,
        speakerAvatarUrl: body.speakerAvatarUrl ?? null,
        voiceGender: gender,
      } as PttSpeakingPayload);
    }
    void this.sessionStillValid(client).then((ok) => {
      if (ok) return;
      client.emit(SOCKET_EVENTS.SESSION_REPLACED, { reason: "single_session" });
      this.closeSocket(client);
    });
    const peers = [...new Set(dest.map((row) => row.listenerId))];
    const rooms = peers.map((id) => `${id}:${this.roomCount(id)}`).join(",");
    return { ok: true, floorKey: dest[0]?.channelId || "", rooms };
  }

  @SubscribeMessage(SOCKET_EVENTS.PTT_RELEASED)
  async pttReleased(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: WalkieDestBody & { pressId?: string },
  ) {
    if (!client.userId) return;
    this.liveDub.finish(client.id, typeof body.pressId === "string" ? body.pressId : "");
    if (!(await this.sessionStillValid(client))) {
      client.emit(SOCKET_EVENTS.SESSION_REPLACED, { reason: "single_session" });
      this.closeSocket(client);
      return { ok: false };
    }
    const dest = await this.walkieDestinations(client.userId, body);
    if (!dest.length) return;
    const keys = [...new Set(dest.map((row) => row.channelId).filter(Boolean))];
    for (const key of keys) await this.floor.release(key, client.userId);
    for (const row of dest) {
      this.emitToUser(row.listenerId, SOCKET_EVENTS.PTT_RELEASED, {
        channelId: row.channelId,
        speakerId: client.userId,
      });
    }
    return { ok: true };
  }

  private audioIn = 0;
  private audioFwd = 0;
  private audioLogAt = 0;
  private audioDropAt = 0;

  @SubscribeMessage(SOCKET_EVENTS.PTT_CLIP)
  pttClip(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody()
    body: { targetUserIds?: string[]; wav?: string; pressId?: string; gender?: string; speakLang?: string; sourceLanguage?: string },
  ) {
    if (!client.userId || typeof body?.wav !== "string") return { ok: false, bytes: 0 };
    if (body.wav.length < 1024 || body.wav.length > 6_000_000) {
      this.logger.warn(`ptt clip drop size=${body.wav.length} user=${client.userId}`);
      return { ok: false, bytes: 0 };
    }
    const targets = [...new Set((body.targetUserIds ?? []).filter((id) => id && id !== client.userId))].slice(0, 32);
    if (!targets.length) return { ok: false, bytes: 0 };
    const wav = Buffer.from(body.wav, "base64");
    client.join(`user:${client.userId}`);
    this.ensureDub();
    const pressId = typeof body.pressId === "string" ? body.pressId : "";
    const gender = body.gender === "female" || body.gender === "child" ? "female" : body.gender === "male" ? "male" : "";
    this.liveDub.open(client.id, client.userId, targets, pressId, false, gender);
    if (gender) this.liveDub.setSpeakerGender(client.id, pressId, gender);
    const sourceLanguage = [body.sourceLanguage, body.speakLang].find((value) => typeof value === "string" && value.trim());
    if (sourceLanguage) this.liveDub.setSpeakerLang(client.id, pressId, sourceLanguage);
    const stored = this.liveDub.setClip(client.id, wav, pressId);
    this.logger.log(`ptt clip from=${client.userId} press=${pressId || "-"} bytes=${wav.length} stored=${stored} gender=${gender || "-"}`);
    return { ok: stored, bytes: wav.length };
  }

  @SubscribeMessage(SOCKET_EVENTS.WALKIE_SEND)
  async walkieSend(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody()
    body: WalkieDestBody & {
      audio?: string;
      durationMs?: number;
      releasedAt?: number;
      speakLang?: string;
      sourceLanguage?: string;
      clientLocalId?: string;
    },
  ) {
    if (!client.userId || typeof body?.audio !== "string") return { ok: false };
    if (body.audio.length < 64 || body.audio.length > 6_000_000) {
      this.logger.warn(`walkie send drop size=${body.audio.length} user=${client.userId}`);
      return { ok: false };
    }
    const buf = Buffer.from(body.audio, "base64");
    if (buf.length < 32) return { ok: false };
    const user = await loadUser(this.prisma, client.userId);
    if (!user) return { ok: false };
    const expanded = await this.expandWalkieGroups(client.userId, body);
    const targetUserIds = expanded.personIds;
    const channelIds = expanded.groups.map((row) => row.id);
    const channelId = channelIds[0] || "";
    if (!targetUserIds.length && !channelId) return { ok: false };
    const durationMs = Number(body.durationMs);
    if (tooShortWalkie(durationMs)) {
      this.logger.warn(`walkie send drop short duration=${durationMs} user=${client.userId}`);
      return { ok: false };
    }
    const releasedAt = Number(body.releasedAt);
    const speakLang = typeof body.speakLang === "string" ? body.speakLang : undefined;
    const sourceLanguage =
      typeof body.sourceLanguage === "string" ? body.sourceLanguage : speakLang;
    const file = {
      fieldname: "audio",
      originalname: "ptt.m4a",
      encoding: "7bit",
      mimetype: "audio/mp4",
      size: buf.length,
      destination: "",
      filename: "ptt.m4a",
      path: "",
      buffer: buf,
      stream: undefined as never,
    } as Express.Multer.File;
    const { TransmissionsService } = require("../transmissions/transmissions.service") as typeof import("../transmissions/transmissions.service");
    const transmissions = this.moduleRef.get(TransmissionsService, { strict: false });
    const result = await transmissions.forwardWalkieClip(user, file, {
      targetUserIds,
      personIds: targetUserIds,
      channelId: channelId || undefined,
      channelIds: channelIds.length ? channelIds : undefined,
      groups: expanded.groups,
      durationMs: Number.isFinite(durationMs) ? durationMs : undefined,
      releasedAt: Number.isFinite(releasedAt) ? releasedAt : undefined,
      speakLang,
      sourceLanguage,
      clientLocalId: typeof body.clientLocalId === "string" ? body.clientLocalId : undefined,
    });
    this.logger.log(
      `walkie send from=${client.userId} bytes=${buf.length} id=${(result as { id?: string })?.id ?? "-"}`,
    );
    return { ok: true, id: (result as { id?: string })?.id };
  }

  /** Chat voice emit-first — does not alter WALKIE_SEND / walkie relay. */
  @SubscribeMessage(SOCKET_EVENTS.VOICE_SEND)
  async voiceSend(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody()
    body: {
      audio?: string;
      durationMs?: number;
      releasedAt?: number;
      speakLang?: string;
      sourceLanguage?: string;
      clientLocalId?: string;
      targetUserIds?: string[];
      channelId?: string;
      viewOnce?: boolean;
      replyToId?: string;
      replyToName?: string;
      replyToText?: string;
    },
  ) {
    if (!client.userId || typeof body?.audio !== "string") return { ok: false };
    if (body.audio.length < 64 || body.audio.length > 6_000_000) {
      this.logger.warn(`voice send drop size=${body.audio.length} user=${client.userId}`);
      return { ok: false };
    }
    const buf = Buffer.from(body.audio, "base64");
    if (buf.length < 32) return { ok: false };
    const user = await loadUser(this.prisma, client.userId);
    if (!user) return { ok: false };
    const targetUserIds = [...new Set((body.targetUserIds || []).filter((id) => id && id !== client.userId))];
    const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
    if (!targetUserIds.length && !channelId) return { ok: false };
    const durationMs = Number(body.durationMs);
    if (Number.isFinite(durationMs) && durationMs > 0 && durationMs < 400) {
      this.logger.warn(`voice send drop short duration=${durationMs} user=${client.userId}`);
      return { ok: false };
    }
    const releasedAt = Number(body.releasedAt);
    const speakLang = typeof body.speakLang === "string" ? body.speakLang : undefined;
    const sourceLanguage =
      typeof body.sourceLanguage === "string" ? body.sourceLanguage : speakLang;
    const file = {
      fieldname: "audio",
      originalname: "voice.m4a",
      encoding: "7bit",
      mimetype: "audio/mp4",
      size: buf.length,
      destination: "",
      filename: "voice.m4a",
      path: "",
      buffer: buf,
      stream: undefined as never,
    } as Express.Multer.File;
    const { TransmissionsService } = require("../transmissions/transmissions.service") as typeof import("../transmissions/transmissions.service");
    const transmissions = this.moduleRef.get(TransmissionsService, { strict: false });
    const result = await transmissions.forwardChatVoiceClip(user, file, {
      targetUserIds,
      channelId: channelId || undefined,
      durationMs: Number.isFinite(durationMs) ? durationMs : undefined,
      releasedAt: Number.isFinite(releasedAt) ? releasedAt : undefined,
      speakLang,
      sourceLanguage,
      clientLocalId: typeof body.clientLocalId === "string" ? body.clientLocalId : undefined,
      viewOnce: Boolean(body.viewOnce),
      replyToId: typeof body.replyToId === "string" ? body.replyToId : undefined,
      replyToName: typeof body.replyToName === "string" ? body.replyToName : undefined,
      replyToText: typeof body.replyToText === "string" ? body.replyToText : undefined,
    });
    this.logger.log(
      `voice send from=${client.userId} bytes=${buf.length} id=${(result as { id?: string })?.id ?? "-"}`,
    );
    return { ok: true, id: (result as { id?: string })?.id };
  }

  @SubscribeMessage(SOCKET_EVENTS.PTT_AUDIO)
  pttAudio(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { targetUserIds?: string[]; pcm?: string; seq?: number; pressId?: string },
  ) {
    if (!client.userId || typeof body?.pcm !== "string") {
      this.logger.warn(`ptt audio drop bad-body user=${client.userId ?? "?"} type=${typeof body?.pcm}`);
      return { ok: false };
    }
    if (body.pcm.length < 8 || body.pcm.length > 16000) {
      this.logger.warn(`ptt audio drop size=${body.pcm.length} user=${client.userId}`);
      return { ok: false };
    }
    const targets = [...new Set((body.targetUserIds ?? []).filter((id) => id && id !== client.userId))].slice(0, 32);
    if (!targets.length) {
      this.logger.warn(`ptt audio drop no-targets user=${client.userId}`);
      return { ok: false };
    }
    client.join(`user:${client.userId}`);
    this.ensureDub();
    const framePress = typeof body.pressId === "string" ? body.pressId : "";
    if (!this.liveDub.owns(client.id, framePress)) {
      this.liveDub.push(client.id, Buffer.from(body.pcm, "base64"), framePress);
      return { ok: false, forwarded: 0, dub: 0, rooms: "" };
    }
    this.liveDub.open(client.id, client.userId, targets, framePress, false);
    const route = this.liveDub.route(client.id, targets);
    const pcm = Buffer.from(body.pcm, "base64");
    if (route.pending || route.dub) this.liveDub.push(client.id, pcm, framePress);
    const dub = route.dub;
    const payload = { speakerId: client.userId, pcm: body.pcm, seq: body.seq ?? 0 };
    let forwarded = 0;
    for (const userId of route.relay) {
      if (this.emitLive(userId, SOCKET_EVENTS.PTT_AUDIO, payload)) forwarded += 1;
      else this.noteAudioDrop(userId);
    }
    const rooms = targets.map((id) => `${id}:${this.roomCount(id)}`).join(",");
    this.audioIn += 1;
    this.audioFwd += forwarded;
    const now = Date.now();
    if (this.audioIn === 1 || now - this.audioLogAt >= 1000) {
      this.logger.log(
        `ptt audio from=${client.userId} in=${this.audioIn} fwd=${this.audioFwd} dub=${dub} seq=${body.seq ?? 0} bytes=${body.pcm.length} rooms=${rooms}`,
      );
      this.audioLogAt = now;
    }
    return { ok: forwarded > 0 || dub > 0, forwarded, dub, rooms };
  }

  private ensureDub() {
    this.liveDub.attach({
      caption: (userId, payload) => {
        this.emitLive(userId, SOCKET_EVENTS.PTT_CAPTION, payload);
      },
      lock: (userId, speakerId, translate) => {
        this.emitLive(userId, SOCKET_EVENTS.PTT_SPEAKING, {
          channelId: "live",
          speakerId,
          speakerName: "",
          translate,
        });
      },
      pcm: (userId, speakerId, pcm, seq) => {
        this.emitLive(userId, SOCKET_EVENTS.PTT_AUDIO, { speakerId, pcm, seq });
      },
    });
  }

  /**
   * Group-only → that group channel only.
   * A group member who was not personally selected never gets a 1:1 copy.
   * Mixed 1:1 + group only when personIds names that person.
   */
  private async expandWalkieGroups(senderId: string, body: WalkieDestBody) {
    const groupIds = [
      ...new Set(
        [body.channelId, ...(body.channelIds || []), ...((body.groups || []).map((row) => row.id))]
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter((id) => id && !id.startsWith("targets:")),
      ),
    ];
    const namedPeople = [...new Set((body.personIds ?? []).filter((id) => id && id !== senderId))];
    const targetPeople = [...new Set((body.targetUserIds ?? []).filter((id) => id && id !== senderId))];
    const explicitField = namedPeople.length > 0 || Array.isArray(body.personIds);
    const requestedPeople = [...new Set([...namedPeople, ...targetPeople])];
    const lookup = [...new Set([...groupIds, ...requestedPeople])];
    const channels = lookup.length
      ? await this.prisma.channel.findMany({
          where: { id: { in: lookup } },
          select: { id: true, name: true },
        })
      : [];
    const channelName = new Map(channels.map((row) => [row.id, row.name || ""]));
    const allowed = new Set(groupIds.filter((id) => channelName.has(id)));
    for (const id of requestedPeople) {
      if (channelName.has(id)) allowed.add(id);
    }
    if (allowed.size) {
      const mine = await this.prisma.channelMember.findMany({
        where: { channelId: { in: [...allowed] }, userId: senderId },
        select: { channelId: true },
      });
      const senderIn = new Set(mine.map((row) => row.channelId));
      for (const id of [...allowed]) {
        if (!senderIn.has(id)) allowed.delete(id);
      }
    }
    const memberRows = allowed.size
      ? await this.prisma.channelMember.findMany({
          where: { channelId: { in: [...allowed] }, userId: { not: senderId } },
          select: { channelId: true, userId: true },
        })
      : [];
    const membersByGroup = new Map<string, string[]>();
    const groupMemberSet = new Set<string>();
    for (const row of memberRows) {
      const list = membersByGroup.get(row.channelId) || [];
      list.push(row.userId);
      membersByGroup.set(row.channelId, list);
      groupMemberSet.add(row.userId);
    }
    const clientStamps = new Map(
      (Array.isArray(body.groups) ? body.groups : []).map((row) => [
        typeof row?.id === "string" ? row.id.trim() : "",
        Array.isArray(row?.memberIds) ? row.memberIds : [],
      ]),
    );
    const groups = [...allowed].map((id) => {
      const fromDb = membersByGroup.get(id) || [];
      const fromClient = (clientStamps.get(id) || []).filter(
        (uid): uid is string => typeof uid === "string" && Boolean(uid) && uid !== senderId,
      );
      return {
        id,
        name: channelName.get(id) || "",
        // Prefer DB membership; keep client memberIds so no selected group is emptied.
        memberIds: [...new Set([...fromDb, ...fromClient])],
      };
    });
    // Explicit personIds always keep a private 1:1 path, even for group members.
    let personIds = requestedPeople.filter((id) => !channelName.has(id));
    if (!namedPeople.length && !Array.isArray(body.personIds)) {
      personIds = personIds.filter((id) => !groupMemberSet.has(id));
    }
    return { personIds, groups };
  }

  private async walkieDestinations(senderId: string, body: WalkieDestBody): Promise<WalkieDest[]> {
    const expanded = await this.expandWalkieGroups(senderId, body);
    const dest: WalkieDest[] = [];
    const seen = new Set<string>();
    const add = (listenerId: string, channelId: string, group: boolean) => {
      if (!listenerId || listenerId === senderId) return;
      const key = `${listenerId}:${group ? channelId : "user"}`;
      if (seen.has(key)) return;
      seen.add(key);
      dest.push({ listenerId, channelId, group });
    };
    for (const group of expanded.groups) {
      for (const memberId of group.memberIds) add(memberId, group.id, true);
    }
    for (const id of expanded.personIds) add(id, "", false);
    if (dest.length) return dest;
    const room = await this.floorRoom(senderId, body);
    if (!room) return [];
    return room.listenerIds
      .filter((id) => id && id !== senderId)
      .map((listenerId) => ({
        listenerId,
        channelId: room.key.startsWith("targets:") ? "" : room.key,
        group: Boolean(room.key) && !room.key.startsWith("targets:"),
      }));
  }

  private async floorRoom(
    senderId: string,
    body: { channelId?: string; targetUserIds?: string[]; everyone?: boolean },
  ) {
    if (body.everyone) {
      const matches = await this.prisma.contact.findMany({
        where: { ownerId: senderId, matchedUserId: { not: null } },
        select: { matchedUserId: true },
      });
      const listenerIds = matches
        .map((m) => m.matchedUserId)
        .filter((id): id is string => Boolean(id));
      return { key: `everyone:${senderId}`, listenerIds: [...listenerIds, senderId] };
    }
    if (body.targetUserIds?.length) {
      const listenerIds = [...new Set(body.targetUserIds.filter((id) => id !== senderId))];
      const key = `targets:${[senderId, ...listenerIds].sort().join(",")}`;
      return { key, listenerIds: [...listenerIds, senderId] };
    }
    if (body.channelId && body.channelId !== "pending") {
      const member = await this.prisma.channelMember.findUnique({
        where: { channelId_userId: { channelId: body.channelId, userId: senderId } },
      });
      if (!member) return null;
      const members = await this.prisma.channelMember.findMany({
        where: { channelId: body.channelId },
      });
      return { key: body.channelId, listenerIds: members.map((m) => m.userId) };
    }
    return null;
  }

  joinChannel(userId: string, channelId: string) {
    if (!this.server?.sockets) return;
    this.server.in(`user:${userId}`).socketsJoin(`channel:${channelId}`);
  }

  private noteAudioDrop(userId: string) {
    const now = Date.now();
    if (now - this.audioDropAt < 1000) return;
    this.audioDropAt = now;
    this.logger.warn(`ptt audio drop no-socket user=${userId}`);
  }

  private roomCount(userId: string) {
    return this.server?.sockets?.adapter.rooms.get(`user:${userId}`)?.size ?? 0;
  }

  private emitLive(userId: string, event: string, payload: unknown): boolean {
    const room = `user:${userId}`;
    if (!this.server?.sockets) return false;
    if (this.roomCount(userId) > 0) {
      this.server.to(room).emit(event, payload);
      return true;
    }
    let sent = 0;
    for (const sock of this.server.sockets.sockets.values()) {
      const authed = sock as AuthedSocket;
      if (authed.userId !== userId) continue;
      authed.join(room);
      authed.emit(event, payload);
      sent += 1;
    }
    return sent > 0;
  }

  hasLiveSocket(userId: string) {
    if (!userId || !this.server?.sockets) return false;
    if (this.roomCount(userId) > 0) return true;
    return this.connectedCount(userId) > 0;
  }

  emitToUser(userId: string, event: string, payload: unknown, retry = true): boolean {
    payload = hideWalkiePhone(payload);
    const room = `user:${userId}`;
    if (!this.server?.sockets) {
      this.logger.debug(`Socket server not ready for ${event} user=${userId}`);
      this.wakeOffline(userId, event, payload);
      return false;
    }
    if (this.emitLive(userId, event, payload)) return true;
    const n = this.connectedCount(userId);
    if (!n) {
      const callEvent =
        event === SOCKET_EVENTS.END_CALL ||
        event === SOCKET_EVENTS.REJECT_CALL ||
        event === SOCKET_EVENTS.INCOMING_CALL;
      const walkieReady = event === SOCKET_EVENTS.TRANSMISSION_READY && isWalkiePayload(payload);
      if (callEvent || walkieReady) {
        this.logger.warn(`No live socket for ${event} user=${userId} — sending FCM`);
        this.wakeOffline(userId, event, payload);
        return false;
      }
      this.logger.debug(`No live socket for ${event} user=${userId}`);
      if (
        retry &&
        (event === SOCKET_EVENTS.TRANSMISSION_READY ||
          event === SOCKET_EVENTS.CHAT_REACTION ||
          event === SOCKET_EVENTS.CHAT_EDIT ||
          event === SOCKET_EVENTS.CHAT_RECEIPT ||
          event === "chat:receipt" ||
          event === SOCKET_EVENTS.TRANSMISSION_REMOVED)
      ) {
        setTimeout(() => this.emitToUser(userId, event, payload, false), 2000);
        setTimeout(() => this.emitToUser(userId, event, payload, false), 8000);
      }
      return false;
    }
    this.server.to(room).emit(event, payload);
    return true;
  }

  private wakeOffline(userId: string, event: string, payload: unknown) {
    const row = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
    const callId = String(row.callId || "");
    if (event === SOCKET_EVENTS.INCOMING_CALL) {
      void this.push.notifyIncomingCall(userId, payload as Parameters<PushService["notifyIncomingCall"]>[1]);
      return;
    }
    if ((event === SOCKET_EVENTS.END_CALL || event === SOCKET_EVENTS.REJECT_CALL) && callId) {
      void this.push.notifyCallEnded(userId, callId, String(row.reason || "cancelled"));
      return;
    }
    if (event === SOCKET_EVENTS.TRANSMISSION_READY && isWalkiePayload(payload)) {
      void this.push.notifyWalkie(userId, row as Parameters<PushService["notifyWalkie"]>[1]);
    }
  }

  emitToChannel(channelId: string, event: string, payload: unknown) {
    this.server.to(`channel:${channelId}`).emit(event, hideWalkiePhone(payload));
  }

  private async sessionStillValid(client: AuthedSocket) {
    if (!client.userId || typeof client.sessionVersion !== "number") return false;
    const user = await this.prisma.user.findUnique({
      where: { id: client.userId },
      select: { sessionVersion: true },
    });
    return Boolean(user && user.sessionVersion === client.sessionVersion);
  }

  @SubscribeMessage(SOCKET_EVENTS.CALL_USER)
  async callUser(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody()
    body: {
      targetUserId?: string;
      targetUserIds?: string[];
      channelId?: string;
      groupName?: string;
      callId?: string;
      video?: boolean;
    },
  ) {
    if (!client.userId) return { ok: false };
    if (!(await this.sessionStillValid(client))) {
      this.logger.warn(`call-user rejected session user=${client.userId}`);
      return { ok: false };
    }
    const callId = (body?.callId || "").slice(0, 80);
    if (!callId) return { ok: false };
    const targets = await this.resolveCallTargets(client.userId, body);
    if (!targets.length) return { ok: false };
    await this.clearBusy(client.userId, callId, "caller-redial");
    if (await this.calls.busyNow(client.userId, callId)) {
      this.logger.warn(`call-user busy from=${client.userId} id=${callId} stuck=${this.calls.busy(client.userId, callId)?.callId || "-"}`);
      client.emit(SOCKET_EVENTS.CALL_BUSY, { callId });
      return { ok: false, reason: "busy" };
    }
    const caller = await this.prisma.user.findUnique({
      where: { id: client.userId },
      select: { displayName: true, avatarUrl: true, voiceGender: true, phoneE164: true },
    });
    if (!caller) return { ok: false };
    const channelId = (body?.channelId || "").slice(0, 80);
    let groupName = (body?.groupName || "").trim().slice(0, 80);
    if (channelId && !groupName) {
      const channel = await this.prisma.channel.findUnique({
        where: { id: channelId },
        select: { name: true },
      });
      groupName = (channel?.name || "").trim().slice(0, 80);
    }
    const group = Boolean(channelId) || targets.length > 1;
    const incoming = this.incomingBody(callId, client.userId, caller, Boolean(body?.video), {
      channelId: channelId || undefined,
      groupId: channelId || undefined,
      groupName: groupName || undefined,
      group,
    });
    let call = this.calls.get(callId);
    if (!call) {
      const timer = setTimeout(() => this.expireCall(callId), 45_000);
      call = {
        callId,
        callerId: client.userId,
        calleeId: targets[0],
        invitedIds: [...targets],
        joinedIds: [client.userId],
        channelId: channelId || undefined,
        groupName: groupName || undefined,
        callerName: incoming.callerName,
        callerPhone: incoming.callerPhone,
        callerAvatar: caller.avatarUrl ? this.storage.publicUrl(caller.avatarUrl) : null,
        callerGender: caller.voiceGender || "male",
        video: Boolean(body?.video),
        accepted: false,
        openedAt: Date.now(),
        timer,
      };
      this.calls.open(call);
    } else if (call.callerId !== client.userId) {
      client.emit(SOCKET_EVENTS.CALL_BUSY, { callId });
      return { ok: false, reason: "busy" };
    } else {
      for (const id of targets) {
        if (!call.invitedIds.includes(id) && !call.joinedIds.includes(id)) call.invitedIds.push(id);
      }
      this.calls.touch(call);
    }
    const ring = call.invitedIds.filter((id) => !call!.joinedIds.includes(id));
    for (const targetUserId of ring) {
      const toBusy = (await this.calls.busyNow(targetUserId, callId)) ?? this.calls.busy(targetUserId, callId);
      let samePair = false;
      if (toBusy) {
        samePair =
          (toBusy.callerId === client.userId && toBusy.calleeId === targetUserId) ||
          (toBusy.callerId === targetUserId && toBusy.calleeId === client.userId) ||
          toBusy.invitedIds.includes(client.userId);
        if (!toBusy.accepted || samePair) this.dropStuckCall(toBusy, samePair ? "same-pair" : "callee-ringing");
        else this.ensureExpire(toBusy);
      }
      const still = this.calls.busy(targetUserId, callId) || (await this.calls.busyNow(targetUserId, callId));
      if (still) {
        if (still.accepted && !samePair) {
          const previous = this.calls.sideWait(targetUserId, still.callId);
          if (previous && previous.callId !== call.callId) this.finishLiveCall(previous, "cancelled");
          this.emitToUser(targetUserId, SOCKET_EVENTS.CALL_WAITING, incoming, false);
          client.emit(SOCKET_EVENTS.CALL_WAIT_TONE, { callId, userId: targetUserId });
          this.logger.log(`call-user waiting to=${targetUserId} id=${callId}`);
          continue;
        }
        this.logger.warn(`call-user busy to=${targetUserId} id=${callId}`);
        client.emit(SOCKET_EVENTS.CALL_BUSY, { callId, userId: targetUserId });
        continue;
      }
      void this.push.notifyIncomingCall(targetUserId, incoming);
      this.emitToUser(targetUserId, SOCKET_EVENTS.INCOMING_CALL, incoming, true);
      this.logger.log(`call-user from=${client.userId} to=${targetUserId} id=${callId} group=${String(group)}`);
    }
    return { ok: true, callId };
  }

  @SubscribeMessage(SOCKET_EVENTS.CALL_MERGE)
  mergeCall(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { callId?: string; userId?: string },
  ) {
    if (!client.userId) return { ok: false };
    const room = this.calls.get((body?.callId || "").slice(0, 80));
    const peerId = (body?.userId || "").slice(0, 80);
    if (!room || !peerId || peerId === client.userId || !this.calls.inCall(room, client.userId)) return { ok: false };
    const peerCall = this.calls.busy(peerId);
    if (!peerCall || !this.calls.inCall(peerCall, client.userId)) return { ok: false };
    if (!room.invitedIds.includes(peerId)) room.invitedIds.push(peerId);
    if (!room.joinedIds.includes(peerId)) room.joinedIds.push(peerId);
    this.calls.touch(room);
    const peers = this.calls.others(room.callId, peerId);
    this.emitToUser(peerId, SOCKET_EVENTS.CALL_MERGE, { callId: room.callId, userIds: peers, video: Boolean(room.video) }, false);
    for (const id of this.calls.others(room.callId, client.userId)) {
      if (id === peerId) continue;
      this.emitToUser(id, SOCKET_EVENTS.CALL_MERGE, { callId: room.callId, userId: peerId, video: Boolean(room.video) }, false);
    }
    this.logger.log(`call merge room=${room.callId} peer=${peerId} by=${client.userId}`);
    return { ok: true };
  }

  @SubscribeMessage(SOCKET_EVENTS.ACCEPT_CALL)
  acceptCall(@ConnectedSocket() client: AuthedSocket, @MessageBody() body: { callId?: string }) {
    if (!client.userId) return { ok: false };
    return this.markAccepted(client.userId, body?.callId);
  }

  @SubscribeMessage(SOCKET_EVENTS.REJECT_CALL)
  rejectCall(@ConnectedSocket() client: AuthedSocket, @MessageBody() body: { callId?: string }) {
    const call = this.liveCallFor(client.userId, body?.callId);
    if (!call || !client.userId) return { ok: false };
    const group = call.invitedIds.length > 1 || Boolean(call.channelId);
    if (group && call.callerId !== client.userId) {
      call.invitedIds = call.invitedIds.filter((id) => id !== client.userId);
      call.joinedIds = call.joinedIds.filter((id) => id !== client.userId);
      this.calls.touch(call);
      this.emitToUser(call.callerId, SOCKET_EVENTS.REJECT_CALL, { callId: call.callId, userId: client.userId }, false);
      this.emitToUser(call.callerId, SOCKET_EVENTS.CALL_PEER_LEFT, { callId: call.callId, userId: client.userId }, false);
      if (call.joinedIds.length <= 1 && call.invitedIds.every((id) => call.joinedIds.includes(id))) {
        this.finishLiveCall(call, "cancelled", client.userId);
      }
      return { ok: true };
    }
    this.finishLiveCall(call, "cancelled", client.userId);
    this.logger.log(`call reject id=${call.callId} by=${client.userId}`);
    return { ok: true };
  }

  @SubscribeMessage("call-cancel-invite")
  cancelInvite(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { callId?: string; userId?: string },
  ) {
    const call = this.calls.get((body?.callId || "").slice(0, 80));
    const userId = (body?.userId || "").slice(0, 80);
    if (!call || !client.userId || call.callerId !== client.userId || !userId || userId === client.userId) {
      return { ok: false };
    }
    if (!this.calls.inCall(call, client.userId)) return { ok: false };
    if (call.joinedIds.includes(userId) || !call.invitedIds.includes(userId)) return { ok: false };
    call.invitedIds = call.invitedIds.filter((id) => id !== userId);
    this.calls.touch(call);
    this.emitToUser(userId, SOCKET_EVENTS.END_CALL, { callId: call.callId, reason: "cancelled", userId }, false);
    this.logger.log(`call cancel-invite id=${call.callId} user=${userId}`);
    return { ok: true };
  }

  @SubscribeMessage(SOCKET_EVENTS.END_CALL)
  endCall(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { callId?: string; reason?: string },
  ) {
    const call = this.liveCallFor(client.userId, body?.callId) ?? this.calls.get((body?.callId || "").slice(0, 80));
    if (!call || !client.userId || !this.calls.inCall(call, client.userId)) return { ok: false };
    const group = call.invitedIds.length > 1 || Boolean(call.channelId);
    if (group && call.callerId !== client.userId) {
      call.invitedIds = call.invitedIds.filter((id) => id !== client.userId);
      call.joinedIds = call.joinedIds.filter((id) => id !== client.userId);
      this.calls.touch(call);
      for (const userId of this.calls.others(call.callId, client.userId)) {
        this.emitToUser(userId, SOCKET_EVENTS.CALL_PEER_LEFT, { callId: call.callId, userId: client.userId }, false);
      }
      if (call.joinedIds.length <= 1) this.finishLiveCall(call, "ended", client.userId);
      return { ok: true };
    }
    const reason = call.accepted ? "ended" : body?.reason || "cancelled";
    this.finishLiveCall(call, reason, client.userId);
    this.logger.log(`call end id=${call.callId} by=${client.userId}`);
    return { ok: true };
  }

  @SubscribeMessage(SOCKET_EVENTS.CALL_OFFER)
  callOffer(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { callId?: string; sdp?: string; toUserId?: string },
  ) {
    return this.relaySignal(client, body?.callId, SOCKET_EVENTS.CALL_OFFER, { sdp: body?.sdp || "" }, body?.toUserId);
  }

  @SubscribeMessage(SOCKET_EVENTS.CALL_ANSWER)
  callAnswer(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { callId?: string; sdp?: string; toUserId?: string },
  ) {
    return this.relaySignal(client, body?.callId, SOCKET_EVENTS.CALL_ANSWER, { sdp: body?.sdp || "" }, body?.toUserId);
  }

  @SubscribeMessage(SOCKET_EVENTS.CALL_ICE)
  callIce(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { callId?: string; candidate?: unknown; toUserId?: string },
  ) {
    return this.relaySignal(
      client,
      body?.callId,
      SOCKET_EVENTS.CALL_ICE,
      { candidate: body?.candidate ?? null },
      body?.toUserId,
    );
  }

  @SubscribeMessage(SOCKET_EVENTS.CALL_EMOJI)
  callEmoji(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { callId?: string; emoji?: string },
  ) {
    const call = this.liveCallFor(client.userId, body?.callId);
    if (!call || !client.userId || !this.calls.inCall(call, client.userId)) return { ok: false };
    const emoji = String(body?.emoji || "").trim().slice(0, 8);
    if (!emoji) return { ok: false };
    const targets = [...new Set([call.callerId, call.calleeId, ...call.invitedIds, ...call.joinedIds])].filter(
      (id) => id && id !== client.userId && this.calls.inCall(call, id),
    );
    for (const target of targets) {
      this.emitToUser(
        target,
        SOCKET_EVENTS.CALL_EMOJI,
        { callId: call.callId, fromUserId: client.userId, emoji },
        false,
      );
    }
    return { ok: true };
  }

  private relaySignal(
    client: AuthedSocket,
    callId: string | undefined,
    event: string,
    extra: object,
    toUserId?: string,
  ) {
    const call = this.liveCallFor(client.userId, callId);
    if (!call || !client.userId) return { ok: false };
    const target =
      toUserId && this.calls.inCall(call, toUserId)
        ? toUserId
        : call.callerId === client.userId
          ? call.calleeId
          : call.callerId;
    if (!target || target === client.userId) return { ok: false };
    this.emitToUser(target, event, { callId: call.callId, fromUserId: client.userId, toUserId: target, ...extra }, false);
    return { ok: true };
  }

  private markAccepted(userId: string, callId: string | undefined) {
    const call = this.liveCallFor(userId, callId) ?? this.calls.get((callId || "").slice(0, 80));
    if (!call || call.callerId === userId || !this.calls.inCall(call, userId)) return { ok: false };
    call.accepted = true;
    if (!call.joinedIds.includes(userId)) call.joinedIds.push(userId);
    if (call.timer) clearTimeout(call.timer);
    call.timer = setTimeout(() => this.expireCall(call.callId), 30 * 60_000);
    this.calls.touch(call);
    setTimeout(() => this.expireIfNoSignal(call.callId), 20_000);
    const already = call.joinedIds.filter((id) => id !== userId);
    const joiner = { callId: call.callId, userId };
    this.emitToUser(call.callerId, SOCKET_EVENTS.ACCEPT_CALL, joiner, false);
    for (const peerId of already) {
      if (peerId === call.callerId) continue;
      this.emitToUser(peerId, SOCKET_EVENTS.CALL_PEER_JOINED, joiner, false);
    }
    return { ok: true, participants: already };
  }

  private liveCallFor(userId: string | undefined, callId: string | undefined) {
    if (!userId || !callId) return undefined;
    const call = this.calls.get(callId);
    if (!call || !this.calls.inCall(call, userId)) return undefined;
    return call;
  }

  private async resolveCallTargets(
    callerId: string,
    body: { targetUserId?: string; targetUserIds?: string[]; channelId?: string },
  ) {
    const listed = [...(body.targetUserIds || []), body.targetUserId || ""]
      .map((id) => id.slice(0, 80))
      .filter((id) => id && id !== callerId);
    const unique = [...new Set(listed)];
    const channelId = (body.channelId || "").slice(0, 80);
    if (!channelId) return unique;
    const member = await this.prisma.channelMember.findUnique({
      where: { channelId_userId: { channelId, userId: callerId } },
    });
    if (!member) return unique;
    const members = await this.prisma.channelMember.findMany({
      where: { channelId, userId: { not: callerId } },
      select: { userId: true },
    });
    const allowed = new Set(members.map((row) => row.userId));
    if (!unique.length) return [...allowed];
    const filtered = unique.filter((id) => allowed.has(id));
    return filtered.length ? filtered : [...allowed];
  }

  private connectedCount(userId: string) {
    const room = this.server?.sockets?.adapter.rooms.get(`user:${userId}`);
    if (!room || !this.server?.sockets) return 0;
    let n = 0;
    for (const id of room) {
      if (this.server.sockets.sockets.get(id)?.connected) n += 1;
    }
    return n;
  }

  private flushMissedCalls(client: AuthedSocket) {
    if (!client.userId || !client.connected) return;
    const calls = this.calls.takeMissed(client.userId);
    if (!calls.length) return;
    client.emit(SOCKET_EVENTS.CALL_MISSED_SYNC, { calls });
    this.logger.log(`call missed sync user=${client.userId} n=${calls.length}`);
  }

  private flushRingingCalls(client: AuthedSocket) {
    if (!client.userId || !client.connected) return;
    const call = this.calls.busy(client.userId);
    if (!call) return;
    const side = this.calls.sideWait(client.userId, call.callId);
    if (side && side.calleeId === client.userId) {
      client.emit(SOCKET_EVENTS.CALL_WAITING, this.waitingPayload(side));
    }
    if (call.accepted || call.callerId === client.userId || call.calleeId !== client.userId) return;
    client.emit(SOCKET_EVENTS.INCOMING_CALL, {
      callId: call.callId,
      callerName: call.callerName,
      callerPhone: call.callerPhone,
      video: Boolean(call.video),
      channelId: call.channelId || null,
      groupName: call.groupName || null,
      group: Boolean(call.channelId) || call.invitedIds.length > 1,
      caller: {
        id: call.callerId,
        name: call.callerName,
        phone: call.callerPhone,
        avatarUrl: call.callerAvatar,
        gender: call.callerGender,
      },
    });
    this.logger.log(`call ringing sync user=${client.userId} id=${call.callId}`);
  }

  private waitingPayload(call: LiveCall) {
    return {
      callId: call.callId,
      callerName: call.callerName,
      callerPhone: call.callerPhone,
      video: Boolean(call.video),
      channelId: call.channelId || null,
      groupId: call.channelId || null,
      groupName: call.groupName || null,
      group: Boolean(call.channelId),
      callerId: call.callerId,
      caller: {
        id: call.callerId,
        name: call.callerName,
        phone: call.callerPhone,
        avatarUrl: call.callerAvatar,
        gender: call.callerGender,
      },
    };
  }

  private incomingBody(
    callId: string,
    callerId: string,
    caller: { displayName: string | null; phoneE164: string; avatarUrl: string | null; voiceGender: string | null },
    video = false,
    extra?: { channelId?: string; groupId?: string; groupName?: string; group?: boolean },
  ) {
    const groupId = (extra?.groupId || extra?.channelId || "").trim();
    const isGroupCall = Boolean(extra?.group || extra?.groupName || groupId);
    const groupName = (extra?.groupName || "").trim();
    const callerPhone = caller.phoneE164;
    const callerName = isGroupCall
      ? groupName || "קבוצה"
      : caller.displayName || callerPhone;
    return {
      callId,
      callerName,
      callerPhone,
      video,
      channelId: groupId || null,
      groupId: groupId || null,
      groupName: isGroupCall ? callerName : null,
      group: isGroupCall,
      isGroupCall,
      callerId,
      caller: {
        id: callerId,
        name: caller.displayName || caller.phoneE164,
        phone: callerPhone,
        avatarUrl: caller.avatarUrl ? this.storage.publicUrl(caller.avatarUrl) : null,
        gender: caller.voiceGender || "male",
      },
    };
  }

  private markUnavailable(
    client: AuthedSocket,
    callId: string,
    targetUserId: string,
    caller: { displayName: string | null; phoneE164?: string | null; avatarUrl: string | null; voiceGender: string | null },
  ) {
    this.calls.rememberMissed(targetUserId, {
      callId,
      peerId: client.userId || "",
      peerName: caller.displayName || "",
      avatarUrl: caller.avatarUrl,
      gender: caller.voiceGender || "male",
      at: new Date().toISOString(),
    });
    this.calls.end(callId);
    client.emit(SOCKET_EVENTS.CALL_UNAVAILABLE, { callId, reason: "offline" });
    void this.notifyMissedCall(targetUserId, caller.displayName || caller.phoneE164 || APP_NAME_EN, {
      type: "missed-call",
      callId,
      callerId: client.userId || "",
      callerName: caller.displayName || "",
    });
    this.logger.warn(`call unavailable id=${callId} to=${targetUserId} no socket`);
  }

  private async notifyMissedCall(
    targetUserId: string,
    title: string,
    data: Record<string, string>,
  ) {
    const peer = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: { speakLang: true, listenLang: true },
    });
    const lang = peer?.speakLang || peer?.listenLang;
    void this.push.notifyUsers([targetUserId], title, notifyChrome(lang, "missedCall"), data);
  }

  async acceptFromHttp(userId: string, callId: string) {
    const id = (callId || "").slice(0, 80);
    if (!id) return { ok: false };
    const call = this.calls.get(id) ?? (await this.calls.load(id));
    if (!call) return { ok: false };
    this.ensureExpire(call);
    const result = this.markAccepted(userId, id);
    this.logger.log(`call http-accept id=${id} by=${userId} ok=${String(result.ok)}`);
    return result;
  }

  async hangupFromHttp(userId: string, callId: string, reason = "cancelled") {
    const id = callId.slice(0, 80);
    const call = this.calls.get(id) ?? (await this.calls.load(id));
    if (!call || !this.calls.inCall(call, userId)) {
      void this.push.notifyCallEnded(userId, id, reason);
      return { ok: false };
    }
    this.finishLiveCall(call, reason);
    this.logger.log(`call http-end id=${call.callId} by=${userId}`);
    return { ok: true };
  }

  private finishLiveCall(
    call: { callId: string; callerId: string; calleeId: string; invitedIds?: string[]; joinedIds?: string[] },
    reason: string,
    exceptSocketUserId?: string,
  ) {
    this.calls.end(call.callId);
    const targets = [...new Set([call.callerId, call.calleeId, ...(call.invitedIds || []), ...(call.joinedIds || [])])].filter(
      (id) => Boolean(id),
    );
    for (const userId of targets) {
      const other = this.calls.busy(userId);
      if (other && other.callId !== call.callId) {
        this.logger.log(`call skip-end user=${userId} stale=${call.callId} live=${other.callId}`);
        continue;
      }
      if (userId !== exceptSocketUserId) {
        this.emitToUser(userId, SOCKET_EVENTS.END_CALL, { callId: call.callId, reason }, false);
        this.emitToUser(userId, SOCKET_EVENTS.REJECT_CALL, { callId: call.callId, reason }, false);
      }
      void this.push.notifyCallEnded(userId, call.callId, reason);
    }
    for (const userId of targets) {
      this.emitToUser(userId, SOCKET_EVENTS.CALL_WAIT_END, { callId: call.callId, reason }, false);
    }
  }

  private async clearBusy(userId: string, exceptCallId: string, why: string) {
    const seen = new Set<string>();
    for (let i = 0; i < 4; i += 1) {
      const stuck = (await this.calls.busyNow(userId, exceptCallId)) ?? this.calls.busy(userId, exceptCallId);
      if (!stuck || seen.has(stuck.callId)) break;
      seen.add(stuck.callId);
      this.ensureExpire(stuck);
      this.dropStuckCall(stuck, why);
    }
  }

  private ensureExpire(call: LiveCall) {
    if (call.timer) return;
    const age = Date.now() - (call.openedAt || Date.now());
    const wait = call.accepted ? 30 * 60_000 : Math.max(0, 45_000 - age);
    call.timer = setTimeout(() => this.expireCall(call.callId), wait);
    this.calls.touch(call);
  }

  private expireIfNoSignal(callId: string) {
    const call = this.calls.get(callId);
    if (!call?.accepted) return;
    const parties = [...new Set([call.callerId, call.calleeId, ...call.joinedIds])].filter(Boolean);
    const live = parties.filter((id) => this.hasLiveSocket(id)).length;
    if (live >= 2) return;
    this.logger.warn(`call expire-no-signal id=${callId} sockets=${live}`);
    this.finishLiveCall(call, "ended");
  }

  private dropStuckCall(
    call: { callId: string; callerId: string; calleeId: string; invitedIds?: string[]; joinedIds?: string[]; accepted: boolean },
    why: string,
  ) {
    this.logger.warn(`call drop-stuck id=${call.callId} accepted=${String(call.accepted)} why=${why}`);
    this.finishLiveCall(call, call.accepted ? "ended" : "cancelled");
  }

  private expireCall(callId: string) {
    const call = this.calls.get(callId);
    if (!call) return;
    if (call.accepted) {
      this.finishLiveCall(call, "ended");
      this.logger.log(`call expire-accepted id=${callId}`);
      return;
    }
    const calleeId = call.calleeId;
    this.finishLiveCall(call, "missed");
    if (this.connectedCount(calleeId) === 0) void this.rememberExpiredMiss(call);
    this.logger.log(`call missed id=${callId}`);
  }

  private async rememberExpiredMiss(call: {
    callId: string;
    callerId: string;
    calleeId: string;
    channelId?: string;
    groupName?: string;
    invitedIds?: string[];
    joinedIds?: string[];
  }) {
    const groupId = (call.channelId || "").trim();
    const groupName = (call.groupName || "").trim();
    const caller = await this.prisma.user.findUnique({
      where: { id: call.callerId },
      select: { displayName: true, avatarUrl: true, voiceGender: true },
    });
    const missed = {
      callId: call.callId,
      peerId: groupId || call.callerId,
      peerName: groupName || caller?.displayName || "",
      avatarUrl: groupId ? null : caller?.avatarUrl ?? null,
      gender: caller?.voiceGender || "male",
      at: new Date().toISOString(),
      groupId: groupId || undefined,
      groupName: groupName || undefined,
    };
    const targets = [...new Set([call.calleeId, ...(call.invitedIds || [])])].filter(
      (id) => id && id !== call.callerId && !(call.joinedIds || []).includes(id),
    );
    for (const userId of targets.length ? targets : [call.calleeId]) {
      this.calls.rememberMissed(userId, missed);
    }
  }

  /** People currently sharing a point on the area map. Name and position only. */
  private readonly mapPeople = new Map<string, { name: string; lat: number; lng: number; at: number; hidden?: boolean; photo?: string | null; mood?: string }>();

  @SubscribeMessage("map:here")
  async mapHere(
    @ConnectedSocket() client: AuthedSocket,
    @MessageBody() body: { lat?: number; lng?: number; showPhoto?: boolean; mood?: string },
  ) {
    if (!client.userId) return { ok: false };
    const lat = Number(body?.lat);
    const lng = Number(body?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { ok: false };
    if (lat < -85 || lat > 85 || lng < -180 || lng > 180) return { ok: false };
    const user = await this.prisma.user.findUnique({
      where: { id: client.userId },
      select: { accountKind: true, avatarUrl: true, mapShowPhoto: true },
    });
    const showPhoto = body?.showPhoto !== false && user?.mapShowPhoto !== false && Boolean(user?.avatarUrl);
    const prev = this.mapPeople.get(client.userId);
    const mood = body?.mood === undefined ? prev?.mood || "" : mapPublicMood(body.mood);
    this.mapPeople.set(client.userId, {
      name: mapPublicName(client.displayName),
      lat,
      lng,
      at: Date.now(),
      hidden: user?.accountKind === "business",
      photo: showPhoto && user?.avatarUrl ? this.storage.publicUrl(user.avatarUrl) : null,
      mood,
    });
    void this.pushMapNear();
    return { ok: true };
  }

  @SubscribeMessage("map:leave")
  mapLeave(@ConnectedSocket() client: AuthedSocket) {
    if (!client.userId) return { ok: false };
    this.dropMapPerson(client.userId);
    return { ok: true };
  }

  private dropMapPerson(userId: string) {
    if (!this.mapPeople.delete(userId)) return;
    void this.pushMapNear();
  }

  /** Send each sharing phone the other people within 40km. No phone number. */
  private async pushMapNear() {
    const now = Date.now();
    for (const [id, person] of [...this.mapPeople]) {
      if (now - person.at > 45_000) this.mapPeople.delete(id);
    }
    const shops = await this.business.livePins().catch(() => []);
    for (const [id, person] of this.mapPeople) {
      const people: Array<{ id: string; name: string; lat: number; lng: number; kind: "person" | "business"; photo?: string | null; mood?: string }> = [];
      const blocked = await this.walkieBlockedIds(id);
      for (const [otherId, other] of this.mapPeople) {
        if (otherId === id || other.hidden || blocked.has(otherId)) continue;
        if (mapKm(person, other) > 40) continue;
        people.push({
          id: otherId,
          name: other.name,
          lat: other.lat,
          lng: other.lng,
          kind: "person" as const,
          photo: other.photo || null,
          mood: other.mood || "",
        });
      }
      for (const shop of shops) {
        if (shop.userId === id || shop.lat == null || shop.lng == null) continue;
        if (mapKm(person, { lat: shop.lat, lng: shop.lng }) > 40) continue;
        people.push({
          id: shop.userId,
          name: shop.name,
          lat: shop.lat,
          lng: shop.lng,
          kind: "business",
          photo: shop.photo,
        });
      }
      this.server.to(`user:${id}`).emit("map:near", { people });
    }
  }

  private async walkieBlockedIds(ownerId: string) {
    try {
      const rows = await this.prisma.walkieBlock.findMany({
        where: { OR: [{ ownerId }, { blockedId: ownerId }] },
        select: { ownerId: true, blockedId: true },
      });
      const ids = new Set<string>();
      for (const row of rows) ids.add(row.ownerId === ownerId ? row.blockedId : row.ownerId);
      return ids;
    } catch {
      return new Set<string>();
    }
  }

  private readToken(client: Socket) {
    const auth = client.handshake.auth as { token?: string };
    if (auth?.token) return auth.token.replace(/^Bearer\s+/i, "");
    const header = client.handshake.headers.authorization;
    if (header) return header.replace(/^Bearer\s+/i, "");
    throw new Error("missing token");
  }
}

function mapPublicName(raw?: string) {
  const name = (raw || "").trim();
  if (!name || /^\+?\d[\d\s()-]{6,}$/.test(name)) return "";
  return name.slice(0, 40);
}

const MAP_MOODS = new Set(["😊", "😄", "😍", "😂", "😎", "😴", "😢", "😡", "🤗", "👍", "🙏", "❤️", "🔥", "🎉"]);

function mapPublicMood(raw?: string) {
  const mood = (raw || "").trim();
  return MAP_MOODS.has(mood) ? mood : "";
}

function mapKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const p = Math.PI / 180;
  const dLat = (b.lat - a.lat) * p;
  const dLng = (b.lng - a.lng) * p;
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * p) * Math.cos(b.lat * p) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(s)));
}

function isWalkiePayload(payload: unknown) {
  if (!payload || typeof payload !== "object") return false;
  const row = payload as { kind?: unknown; type?: unknown };
  return row.kind === "walkie" || row.type === "walkie";
}

function hideWalkiePhone(payload: unknown) {
  if (!isWalkiePayload(payload) || !payload || typeof payload !== "object") return payload;
  const row = payload as { senderName?: unknown; senderPhone?: unknown };
  const name = String(row.senderName || "").trim();
  const phoneLike = /^\+?\d[\d\s()-]{6,}$/.test(name);
  return { ...row, senderPhone: "", senderName: phoneLike ? "" : name };
}
