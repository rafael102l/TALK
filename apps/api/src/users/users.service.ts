import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { User } from "@prisma/client";
import { MapPersonCard, MapTokAsk, SOCKET_EVENTS } from "@talk/shared";
import { VoiceCloneService } from "../ai/voice-clone.service";
import { TtsService } from "../ai/tts.service";
import { voiceSampleCheck } from "../ai/voice-align";
import { forgetUser } from "../auth/load-user";
import { ContactsService } from "../contacts/contacts.service";
import { PrismaService } from "../prisma/prisma.service";
import { PttQuotaService } from "../ptt-quota/ptt-quota.service";
import { RealtimeGateway } from "../realtime/realtime.gateway";
import { StorageService } from "../storage/storage.service";
import { toPublicUser } from "./user.mapper";

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly voiceClone: VoiceCloneService,
    private readonly tts: TtsService,
    private readonly realtime: RealtimeGateway,
    private readonly contacts: ContactsService,
    private readonly pttQuota: PttQuotaService,
  ) {}

  me(user: User) {
    return toPublicUser(user);
  }

  async publicCard(viewer: User, userId: string) {
    if (viewer.id === userId) return toPublicUser(viewer);
    const other = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!other) throw new NotFoundException();
    const related = await this.isRelated(viewer.id, userId);
    if (!related) throw new NotFoundException();
    const hidden = await this.contacts.isBlockedBy(other.id, viewer.id);
    if (!hidden) return toPublicUser(other);
    return { ...toPublicUser(other), avatarUrl: null, avatarHidden: true };
  }

  private async isRelated(viewerId: string, otherId: string) {
    const [tx, contact, channel] = await Promise.all([
      this.prisma.transmissionTarget.findFirst({
        where: {
          OR: [
            { userId: viewerId, transmission: { senderId: otherId } },
            { userId: otherId, transmission: { senderId: viewerId } },
          ],
        },
        select: { id: true },
      }),
      this.prisma.contact.findFirst({
        where: {
          OR: [
            { ownerId: viewerId, matchedUserId: otherId },
            { ownerId: otherId, matchedUserId: viewerId },
          ],
        },
        select: { id: true },
      }),
      this.prisma.channelMember.findFirst({
        where: { userId: viewerId, channel: { members: { some: { userId: otherId } } } },
        select: { id: true },
      }),
    ]);
    return Boolean(tx || contact || channel);
  }

  async update(
    user: User,
    data: {
      displayName?: string;
      email?: string;
      speakLang?: string;
      listenLang?: string;
      voiceGender?: "male" | "female" | "child";
      plan?: "FREE" | "PLUS";
      mapAge?: number | null;
      mapGender?: "male" | "female" | null;
      mapCity?: string | null;
      mapNation?: string | null;
      mapShowPhoto?: boolean;
    },
  ) {
    const lang = data.speakLang || data.listenLang;
    const email = data.email?.trim().toLowerCase();
    if (email !== undefined && email.length > 0 && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new BadRequestException("כתובת אימייל לא תקינה");
    }
    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
        ...(email !== undefined ? { email: email || null } : {}),
        ...(data.voiceGender !== undefined ? { voiceGender: data.voiceGender } : {}),
        ...(data.plan !== undefined ? { plan: data.plan } : {}),
        ...(lang ? { speakLang: lang, listenLang: lang } : {}),
        ...(data.mapAge !== undefined ? { mapAge: data.mapAge } : {}),
        ...(data.mapGender !== undefined ? { mapGender: data.mapGender } : {}),
        ...(data.mapCity !== undefined ? { mapCity: data.mapCity?.trim() || null } : {}),
        ...(data.mapNation !== undefined ? { mapNation: data.mapNation?.trim().toUpperCase() || null } : {}),
        ...(data.mapShowPhoto !== undefined ? { mapShowPhoto: Boolean(data.mapShowPhoto) } : {}),
      },
    });
    forgetUser(updated.id);
    return toPublicUser(updated);
  }

  async mapCard(viewer: User, userId: string): Promise<MapPersonCard> {
    const other = userId === viewer.id ? viewer : await this.prisma.user.findUnique({ where: { id: userId } });
    if (!other) throw new NotFoundException();
    const hidden = other.id !== viewer.id && (await this.contacts.isBlockedBy(other.id, viewer.id));
    const hasMyPhone = other.id === viewer.id ? true : await this.hasPhone(other.id, viewer);
    const hasTheirPhone = other.id === viewer.id ? true : await this.hasPhone(viewer.id, other);
    const blocked = other.id !== viewer.id && (await this.walkieBlockedEither(viewer.id, other.id));
    const tokApproved = other.id !== viewer.id && (await this.tokApproved(viewer.id, other.id));
    const walkieOpen = !blocked && (hasTheirPhone || tokApproved);
    const showPhoto = other.id === viewer.id || other.mapShowPhoto !== false;
    return {
      id: other.id,
      name: other.displayName || "",
      photo: hidden || !showPhoto ? null : toPublicUser(other).avatarUrl,
      age: other.mapAge ?? null,
      gender: other.mapGender === "female" || other.mapGender === "male" ? other.mapGender : null,
      city: other.mapCity ?? null,
      nation: other.mapNation ?? null,
      hasMyPhone,
      hasTheirPhone,
      walkieOpen,
      tokApproved,
      blocked,
    };
  }

  async sendTokTok(viewer: User, userId: string) {
    if (viewer.id === userId) throw new BadRequestException("אי אפשר לשלוח טוק טוק לעצמך");
    const other = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!other) throw new NotFoundException();
    if (await this.hasPhone(viewer.id, other)) {
      throw new BadRequestException("אפשר לשלוח ווקי טוקי");
    }
    if (await this.walkieBlockedEither(viewer.id, other.id)) {
      throw new BadRequestException("המשתמש חסום");
    }
    const prior = await this.prisma.mapTok.findUnique({
      where: { fromId_toId: { fromId: viewer.id, toId: other.id } },
    });
    if (prior?.status === "APPROVED") throw new BadRequestException("אפשר לשלוח ווקי טוקי");
    if (!prior) await this.pttQuota.consumeTokTok(viewer, other.id);
    const row = await this.prisma.mapTok.upsert({
      where: { fromId_toId: { fromId: viewer.id, toId: other.id } },
      create: { fromId: viewer.id, toId: other.id, status: "PENDING" },
      update: { status: "PENDING" },
    });
    const ask: MapTokAsk = {
      id: row.id,
      fromId: viewer.id,
      name: viewer.displayName || "",
      photo: toPublicUser(viewer).avatarUrl,
    };
    this.realtime.emitToUser(other.id, SOCKET_EVENTS.MAP_TOKTOK, ask);
    return { ok: true, id: row.id };
  }

  async tokTokInbox(viewer: User): Promise<MapTokAsk[]> {
    const blocked = await this.walkieBlockedIds(viewer.id);
    const rows = await this.prisma.mapTok.findMany({
      where: { toId: viewer.id, status: "PENDING" },
      include: { from: true },
      orderBy: { createdAt: "desc" },
      take: 20,
    });
    return rows
      .filter((row) => !blocked.has(row.fromId))
      .map((row) => ({
        id: row.id,
        fromId: row.fromId,
        name: row.from.displayName || "",
        photo: toPublicUser(row.from).avatarUrl,
      }));
  }

  async tokTokOutgoing(viewer: User) {
    const rows = await this.prisma.mapTok.findMany({
      where: {
        OR: [
          { fromId: viewer.id, status: { in: ["PENDING", "APPROVED"] } },
          { toId: viewer.id, status: "APPROVED" },
        ],
      },
      select: { fromId: true, toId: true, status: true },
    });
    const pendingIds: string[] = [];
    const approvedIds: string[] = [];
    for (const row of rows) {
      const peerId = row.fromId === viewer.id ? row.toId : row.fromId;
      if (!peerId) continue;
      if (row.status === "PENDING" && row.fromId === viewer.id) pendingIds.push(peerId);
      if (row.status === "APPROVED") approvedIds.push(peerId);
    }
    return { pendingIds: [...new Set(pendingIds)], approvedIds: [...new Set(approvedIds)] };
  }

  async answerTokTok(viewer: User, id: string, answer: "approve" | "decline" | "block") {
    const row = await this.prisma.mapTok.findUnique({ where: { id } });
    if (!row || row.toId !== viewer.id) throw new NotFoundException();
    if (row.status !== "PENDING") throw new BadRequestException("הבקשה כבר נענתה");
    const status = answer === "approve" ? "APPROVED" : "DECLINED";
    await this.prisma.mapTok.update({ where: { id }, data: { status } });
    if (answer === "block") {
      await this.prisma.walkieBlock.upsert({
        where: { ownerId_blockedId: { ownerId: viewer.id, blockedId: row.fromId } },
        create: { ownerId: viewer.id, blockedId: row.fromId },
        update: {},
      });
    }
    const payload = {
      id: row.id,
      fromId: row.fromId,
      toId: viewer.id,
      approved: answer === "approve",
      blocked: answer === "block",
      name: viewer.displayName || "",
      photo: toPublicUser(viewer).avatarUrl,
    };
    this.realtime.emitToUser(row.fromId, SOCKET_EVENTS.MAP_TOKTOK_ANSWER, payload);
    this.realtime.emitToUser(viewer.id, SOCKET_EVENTS.MAP_TOKTOK_ANSWER, payload);
    return { ok: true, status };
  }

  async listWalkieBlocks(viewer: User) {
    const rows = await this.prisma.walkieBlock.findMany({
      where: { ownerId: viewer.id },
      include: { blocked: true },
      orderBy: { createdAt: "desc" },
    });
    return rows.map((row) => ({
      id: row.blocked.id,
      name: row.blocked.displayName || "",
      photo: toPublicUser(row.blocked).avatarUrl,
    }));
  }

  async unblockWalkie(viewer: User, userId: string) {
    await this.prisma.walkieBlock.deleteMany({
      where: { ownerId: viewer.id, blockedId: userId },
    });
    return this.listWalkieBlocks(viewer);
  }

  private async hasPhone(ownerId: string, viewer: User) {
    const row = await this.prisma.contact.findFirst({
      where: {
        ownerId,
        OR: [{ matchedUserId: viewer.id }, { phoneHash: viewer.phoneHash }],
      },
      select: { id: true },
    });
    return Boolean(row);
  }

  private async walkieBlockedEither(a: string, b: string) {
    if (!a || !b || a === b) return false;
    const row = await this.prisma.walkieBlock.findFirst({
      where: {
        OR: [
          { ownerId: a, blockedId: b },
          { ownerId: b, blockedId: a },
        ],
      },
      select: { id: true },
    });
    return Boolean(row);
  }

  private async walkieBlockedIds(ownerId: string) {
    const rows = await this.prisma.walkieBlock.findMany({
      where: { OR: [{ ownerId }, { blockedId: ownerId }] },
      select: { ownerId: true, blockedId: true },
    });
    const ids = new Set<string>();
    for (const row of rows) ids.add(row.ownerId === ownerId ? row.blockedId : row.ownerId);
    return ids;
  }

  private async tokApproved(a: string, b: string) {
    const row = await this.prisma.mapTok.findFirst({
      where: {
        status: "APPROVED",
        OR: [
          { fromId: a, toId: b },
          { fromId: b, toId: a },
        ],
      },
      select: { id: true },
    });
    return Boolean(row);
  }

  async savePushToken(user: User, token: string) {
    await this.prisma.user.update({
      where: { id: user.id },
      data: { expoPushToken: token },
    });
    return { ok: true };
  }

  async cloneVoice(user: User, file: Express.Multer.File) {
    const check = await voiceSampleCheck(file.buffer, extFrom(file));
    if (!check.ok) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { voiceCloneStatus: "FAILED" },
      });
      forgetUser(user.id);
      throw new BadRequestException(check.reason);
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: { voiceCloneStatus: "PENDING" },
    });
    const saved = await this.storage.save(file.buffer, extFrom(file), "voices");
    const abs = this.storage.absolutePath(saved);
    try {
      const voiceId = await this.voiceClone.clone(user.id, user.displayName, abs);
      const updated = await this.prisma.user.update({
        where: { id: user.id },
        data: { elevenVoiceId: voiceId, voiceCloneStatus: "READY" },
      });
      forgetUser(user.id);
      return toPublicUser(updated);
    } catch {
      const updated = await this.prisma.user.update({
        where: { id: user.id },
        data: { voiceCloneStatus: "FAILED" },
      });
      forgetUser(user.id);
      return toPublicUser(updated);
    }
  }

  /** One short line in another language, so the speaker can hear the cloned voice before continuing. */
  async voicePreview(user: User) {
    const fresh = (await this.prisma.user.findUnique({ where: { id: user.id } })) || user;
    const voiceId = fresh.elevenVoiceId || "";
    if (fresh.voiceCloneStatus !== "READY" || !voiceId || voiceId.startsWith("mock-")) {
      throw new BadRequestException("הקול עדיין לא מוכן");
    }
    const gender = fresh.voiceGender === "female" || fresh.voiceGender === "child" ? fresh.voiceGender : "male";
    const bytes = await this.tts.speakBytes("Hello. This is my voice.", "en", voiceId, gender, {
      allowEleven: true,
      preferEleven: true,
      timeoutMs: 8000,
    });
    if (!bytes?.length) throw new BadRequestException("לא הצלחנו להשמיע את הבדיקה");
    return { audioBase64: bytes.toString("base64"), mime: "audio/mpeg" as const };
  }

  async saveAvatar(user: User, file: Express.Multer.File) {
    if (file.size > 5_000_000) throw new BadRequestException("התמונה גדולה מדי");
    const saved = await this.storage.save(file.buffer, imageExt(file), "avatars");
    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { avatarUrl: saved },
    });
    await this.broadcastProfile(updated);
    return toPublicUser(updated);
  }

  private async broadcastProfile(user: User) {
    const card = toPublicUser(user);
    const hiddenCard = { ...card, avatarUrl: null as string | null, avatarHidden: true };
    const [contacts, members, blockedViewers] = await Promise.all([
      this.prisma.contact.findMany({
        where: { matchedUserId: user.id, status: { not: "BLOCKED" } },
        select: { ownerId: true },
      }),
      this.prisma.channelMember.findMany({
        where: { channel: { members: { some: { userId: user.id } } } },
        select: { userId: true },
      }),
      this.contacts.blockedByOwner(user.id),
    ]);
    const ids = new Set<string>();
    for (const row of contacts) ids.add(row.ownerId);
    for (const row of members) if (row.userId !== user.id) ids.add(row.userId);
    for (const id of ids) {
      this.realtime.emitToUser(id, SOCKET_EVENTS.USER_UPDATED, {
        user: blockedViewers.has(id) ? hiddenCard : card,
      });
    }
  }

  async remove(user: User) {
    await this.prisma.$transaction([
      this.prisma.transmissionTarget.deleteMany({ where: { userId: user.id } }),
      this.prisma.transmission.deleteMany({ where: { senderId: user.id } }),
      this.prisma.contact.deleteMany({
        where: { OR: [{ ownerId: user.id }, { matchedUserId: user.id }] },
      }),
      this.prisma.otpCode.deleteMany({ where: { userId: user.id } }),
      this.prisma.channelMember.deleteMany({ where: { userId: user.id } }),
      this.prisma.user.delete({ where: { id: user.id } }),
    ]);
    return { ok: true };
  }
}

function extFrom(file: Express.Multer.File) {
  const fromName = file.originalname.split(".").pop();
  if (fromName && fromName.length <= 5) return fromName;
  if (file.mimetype.includes("mpeg") || file.mimetype.includes("mp3")) return "mp3";
  if (file.mimetype.includes("wav")) return "wav";
  return "m4a";
}

function imageExt(file: Express.Multer.File) {
  const fromName = file.originalname.split(".").pop()?.toLowerCase();
  if (fromName === "png" || fromName === "webp" || fromName === "jpg" || fromName === "jpeg") {
    return fromName === "jpeg" ? "jpg" : fromName;
  }
  if (file.mimetype.includes("png")) return "png";
  if (file.mimetype.includes("webp")) return "webp";
  return "jpg";
}
