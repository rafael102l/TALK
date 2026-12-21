import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleInit, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { randomUUID } from "crypto";
import type { User } from "@prisma/client";
import { isLandline, toE164, type BusinessPage } from "@talk/shared";
import { forgetUser } from "../auth/load-user";
import { currentLanBase } from "../lan-base";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { BUSINESS_MONTH_ILS, BUSINESS_PERIOD_MS, cardcomLang } from "./business.constants";
import type { UpdateBusinessDto } from "./business.dto";

type ProfileRow = {
  userId: string;
  name: string;
  about: string;
  photoUrl: string | null;
  menuText: string;
  pricePhotos: string;
  address: string;
  lat: number | null;
  lng: number | null;
  landlineE164: string | null;
  whatsappE164: string | null;
  allowChat: boolean;
  allowWalkie: boolean;
  allowCall: boolean;
  status: string;
  paidUntil: Date | null;
  cardcomToken: string | null;
  cardMonth: string | null;
  cardYear: string | null;
  lowProfileId: string | null;
  payId: string | null;
};

@Injectable()
export class BusinessService implements OnModuleInit {
  private readonly log = new Logger(BusinessService.name);
  private live: Array<BusinessPage & { phoneE164: string }> = [];
  private liveAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly jwt: JwtService,
  ) {}

  async onModuleInit() {
    await this.ensureTable();
    void this.refreshLive();
    setInterval(() => {
      void this.renewDue().catch((error: Error) => this.log.warn(`renew: ${error.message}`));
    }, 6 * 60 * 60 * 1000).unref?.();
  }

  async chooseKind(user: User, kind: "private" | "business") {
    if (user.accountKind === "private" || user.accountKind === "business") {
      if (user.accountKind !== kind) throw new BadRequestException("סוג החשבון כבר נקבע למספר הזה");
      return this.publicUser(user.id);
    }
    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { accountKind: kind },
    });
    if (kind === "business") {
      await this.prisma.businessProfile.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
      });
    }
    forgetUser(user.id);
    return this.publicUser(updated.id);
  }

  async saveWhatsapp(user: User, whatsapp: string) {
    this.assertBusiness(user);
    const e164 = toE164(whatsapp);
    if (!e164 || isLandline(e164)) throw new BadRequestException("מספר וואטסאפ לא תקין");
    await this.ensureProfile(user.id);
    await this.prisma.businessProfile.update({ where: { userId: user.id }, data: { whatsappE164: e164 } });
    return { ok: true, whatsapp: e164 };
  }

  async mine(user: User) {
    this.assertBusiness(user);
    const row = await this.ensureProfile(user.id);
    return this.toPage(row, user.phoneE164, true);
  }

  async publicPage(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.accountKind !== "business") throw new NotFoundException();
    const row = await this.prisma.businessProfile.findUnique({ where: { userId } });
    if (!row || !this.isPaid(row) || !this.isReady(row)) throw new NotFoundException();
    return this.toPage(row, user.phoneE164, false);
  }

  async update(user: User, body: UpdateBusinessDto) {
    this.assertBusiness(user);
    const row = await this.ensureProfile(user.id);
    if (!this.isPaid(row)) throw new BadRequestException("צריך לשלם את מנוי העסק לפני השמירה");
    let landline = row.landlineE164;
    if (body.landline !== undefined) {
      if (!body.landline) landline = null;
      else {
        const e164 = toE164(body.landline);
        if (!e164 || !isLandline(e164)) throw new BadRequestException("מספר נייח לא תקין");
        landline = e164;
      }
    }
    const next = await this.prisma.businessProfile.update({
      where: { userId: user.id },
      data: {
        ...(body.name !== undefined ? { name: body.name.trim() } : {}),
        ...(body.about !== undefined ? { about: body.about.trim() } : {}),
        ...(body.menuText !== undefined ? { menuText: body.menuText.trim() } : {}),
        ...(body.address !== undefined ? { address: body.address.trim() } : {}),
        ...(body.lat !== undefined ? { lat: body.lat } : {}),
        ...(body.lng !== undefined ? { lng: body.lng } : {}),
        ...(body.landline !== undefined ? { landlineE164: landline } : {}),
        ...(body.allowChat !== undefined ? { allowChat: body.allowChat } : {}),
        ...(body.allowWalkie !== undefined ? { allowWalkie: body.allowWalkie } : {}),
        ...(body.allowCall !== undefined ? { allowCall: body.allowCall } : {}),
      },
    });
    const ready = this.isReady(next);
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        businessReady: ready,
        ...(next.name ? { displayName: next.name.slice(0, 40) } : {}),
      },
    });
    forgetUser(user.id);
    this.liveAt = 0;
    return this.toPage(next, user.phoneE164, true);
  }

  async savePhoto(user: User, file: Express.Multer.File, kind: "photo" | "price") {
    this.assertBusiness(user);
    if (!file?.buffer?.length) throw new BadRequestException("לא נבחרה תמונה");
    if (file.size > 5_000_000) throw new BadRequestException("התמונה גדולה מדי");
    const row = await this.ensureProfile(user.id);
    const saved = await this.storage.save(file.buffer, imageExt(file), "avatars");
    if (kind === "photo") {
      const next = await this.prisma.businessProfile.update({ where: { userId: user.id }, data: { photoUrl: saved } });
      this.liveAt = 0;
      return this.toPage(next, user.phoneE164, true);
    }
    const photos = readPhotos(row.pricePhotos);
    if (photos.length >= 8) throw new BadRequestException("אפשר עד 8 תמונות מחיר");
    photos.push(saved);
    const next = await this.prisma.businessProfile.update({
      where: { userId: user.id },
      data: { pricePhotos: JSON.stringify(photos) },
    });
    return this.toPage(next, user.phoneE164, true);
  }

  async checkout(user: User) {
    this.assertBusiness(user);
    const current = await this.ensureProfile(user.id);
    if (this.isPaid(current)) return { url: "", amountIls: BUSINESS_MONTH_ILS, payId: current.payId, paid: true };
    const cfg = this.cardcom();
    const payId = randomUUID().replace(/-/g, "").slice(0, 24);
    const base = currentLanBase();
    await this.prisma.businessProfile.update({
      where: { userId: user.id },
      data: { payId },
    });
    const body: Record<string, unknown> = {
      TerminalNumber: cfg.terminal,
      ApiName: cfg.apiName,
      Operation: "ChargeAndCreateToken",
      Amount: BUSINESS_MONTH_ILS,
      ISOCoinId: 1,
      Language: cardcomLang(user.speakLang || user.listenLang),
      ProductName: "TalkHim business",
      ReturnValue: payId,
      SuccessRedirectUrl: `${base}/business/done?ok=1`,
      FailedRedirectUrl: `${base}/business/done?ok=0`,
      WebHookUrl: `${base}/business/webhook`,
      UIDefinition: {
        CardOwnerNameValue: user.displayName || "",
        CardOwnerPhoneValue: user.phoneE164 || "",
        IsHideCardOwnerIdentityNumber: true,
      },
      AdvancedDefinition: {
        ...(cfg.apiPassword ? { ApiPassword: cfg.apiPassword } : {}),
        MaxNumOfPayments: 1,
        MinNumOfPayments: 1,
        ISOCoinName: "ILS",
      },
    };
    let created = await this.cardcomPost("https://secure.cardcom.solutions/api/v11/LowProfile/Create", body);
    let code = Number(created.ResponseCode ?? created.responseCode ?? -1);
    let url = String(created.Url || created.url || "").trim();
    if (code !== 0 || !url) {
      created = await this.cardcomPost("https://secure.cardcom.solutions/api/v11/LowProfile/Create", {
        TerminalNumber: cfg.terminal,
        ApiName: cfg.apiName,
        Operation: "ChargeOnly",
        Amount: BUSINESS_MONTH_ILS,
        ISOCoinId: 1,
        Language: cardcomLang(user.speakLang || user.listenLang),
        ProductName: "TalkHim business",
        ReturnValue: payId,
        SuccessRedirectUrl: `${base}/business/done?ok=1`,
        FailedRedirectUrl: `${base}/business/done?ok=0`,
        WebHookUrl: `${base}/business/webhook`,
      });
      code = Number(created.ResponseCode ?? created.responseCode ?? -1);
      url = String(created.Url || created.url || "").trim();
    }
    const lowProfileId = String(created.LowProfileId || created.lowProfileId || "").trim() || null;
    if (code !== 0 || !url) {
      this.log.warn(`cardcom business create failed code=${code} desc=${String(created.Description || "")}`);
      throw new BadRequestException("לא ניתן לפתוח את דף התשלום כרגע");
    }
    if (lowProfileId) {
      await this.prisma.businessProfile.update({ where: { userId: user.id }, data: { lowProfileId } });
    }
    return { url, amountIls: BUSINESS_MONTH_ILS, payId };
  }

  async payStatus(user: User) {
    this.assertBusiness(user);
    const row = await this.ensureProfile(user.id);
    if (!this.isPaid(row) && row.lowProfileId) await this.markPaid(row.lowProfileId, row.payId || "");
    const fresh = await this.ensureProfile(user.id);
    return { paid: this.isPaid(fresh), paidUntil: fresh.paidUntil?.toISOString() ?? null, ready: this.isReady(fresh) };
  }

  async webhook(raw: Record<string, unknown>) {
    const lowProfileId = String(raw.LowProfileId || raw.lowProfileId || raw.lowprofilecode || raw.LowProfileCode || "").trim();
    const returnValue = String(raw.ReturnValue || raw.returnValue || "").trim();
    if (!lowProfileId && !returnValue) return { ok: true };
    await this.markPaid(lowProfileId, returnValue);
    return { ok: true };
  }

  async openWebQr(user: User) {
    this.assertBusiness(user);
    await this.ensureWebTable();
    const code = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await this.prisma.$executeRaw`
      INSERT INTO "BusinessWebCode" ("code", "userId", "expiresAt", "createdAt")
      VALUES (${code}, ${user.id}, ${expiresAt}, CURRENT_TIMESTAMP)
    `;
    const url = `${currentLanBase()}/business/site?code=${code}`;
    return { code, url, expiresAt: expiresAt.toISOString() };
  }

  async claimWebQr(code: string) {
    await this.ensureWebTable();
    const clean = (code || "").trim().toUpperCase();
    const rows = await this.prisma.$queryRaw<Array<{ userId: string; expiresAt: Date; usedAt: Date | null }>>`
      SELECT "userId", "expiresAt", "usedAt" FROM "BusinessWebCode" WHERE "code" = ${clean} LIMIT 1
    `;
    const row = rows[0];
    if (!row || row.usedAt || new Date(row.expiresAt).getTime() < Date.now()) {
      throw new UnauthorizedException("הקוד לא תקף");
    }
    const user = await this.prisma.user.findUnique({ where: { id: row.userId } });
    if (!user || user.bannedAt || user.accountKind !== "business") throw new UnauthorizedException("הקוד לא תקף");
    await this.prisma.$executeRaw`
      UPDATE "BusinessWebCode" SET "usedAt" = CURRENT_TIMESTAMP WHERE "code" = ${clean} AND "usedAt" IS NULL
    `;
    const token = await this.jwt.signAsync({
      sub: user.id,
      phone: user.phoneE164,
      sv: user.sessionVersion,
    });
    const { toPublicUser } = await import("../users/user.mapper");
    return { token, user: toPublicUser(user) };
  }

  siteHtml() {
    const { existsSync, readFileSync } = require("fs") as typeof import("fs");
    const { join } = require("path") as typeof import("path");
    const paths = [
      join(process.cwd(), "business-web", "index.html"),
      join(process.cwd(), "apps", "api", "business-web", "index.html"),
    ];
    const file = paths.find((path) => existsSync(path));
    if (!file) throw new NotFoundException("דף האתר לא נמצא");
    return readFileSync(file, "utf8");
  }

  async livePins() {
    if (Date.now() - this.liveAt > 20_000) await this.refreshLive();
    return this.live;
  }

  private async refreshLive() {
    await this.ensureTable();
    const rows = await this.prisma.businessProfile.findMany({
      where: { status: "ACTIVE", lat: { not: null }, lng: { not: null } },
      include: { user: { select: { phoneE164: true, accountKind: true, businessPaidUntil: true, businessReady: true } } },
    });
    const now = Date.now();
    this.live = rows
      .filter((row) => row.user.accountKind === "business" && row.user.businessReady && row.paidUntil && row.paidUntil.getTime() > now && row.lat != null && row.lng != null)
      .map((row) => ({
        ...this.toPage(row, row.user.phoneE164, false),
        phoneE164: row.user.phoneE164,
      }));
    this.liveAt = Date.now();
  }

  private async renewDue() {
    const due = await this.prisma.businessProfile.findMany({
      where: { status: "ACTIVE", paidUntil: { lte: new Date() }, cardcomToken: { not: null } },
    });
    for (const row of due) {
      const ok = await this.chargeToken(row);
      if (!ok) {
        await this.prisma.businessProfile.update({ where: { userId: row.userId }, data: { status: "LAPSED" } });
        await this.prisma.user.update({
          where: { id: row.userId },
          data: { businessPaidUntil: null, planTier: "free", planPaidUntil: null },
        });
        forgetUser(row.userId);
      }
    }
    this.liveAt = 0;
  }

  private async chargeToken(row: ProfileRow) {
    if (!row.cardcomToken) return false;
    try {
      const cfg = this.cardcom();
      const result = await this.cardcomPost("https://secure.cardcom.solutions/api/v11/Transactions/Transaction", {
        TerminalNumber: cfg.terminal,
        ApiName: cfg.apiName,
        Amount: BUSINESS_MONTH_ILS,
        Token: row.cardcomToken,
        ...(row.cardMonth ? { CardValidityMonth: row.cardMonth } : {}),
        ...(row.cardYear ? { CardValidityYear: row.cardYear } : {}),
        ...(cfg.apiPassword ? { ApiPassword: cfg.apiPassword } : {}),
      });
      const ok = Number(result.ResponseCode ?? result.responseCode ?? -1) === 0;
      if (!ok) return false;
      await this.activate(row.userId, new Date(Date.now() + BUSINESS_PERIOD_MS), row.cardcomToken, row.cardMonth, row.cardYear);
      return true;
    } catch (error) {
      this.log.warn(`token charge ${row.userId}: ${(error as Error).message}`);
      return false;
    }
  }

  private async markPaid(lowProfileId: string, returnValue: string) {
    await this.ensureTable();
    const cfg = this.cardcom();
    let row = lowProfileId
      ? await this.prisma.businessProfile.findFirst({ where: { lowProfileId } })
      : null;
    if (!row && returnValue) row = await this.prisma.businessProfile.findFirst({ where: { payId: returnValue } });
    const profileId = lowProfileId || row?.lowProfileId;
    if (!profileId || !row) return;
    const result = await this.cardcomPost("https://secure.cardcom.solutions/api/v11/LowProfile/GetLpResult", {
      TerminalNumber: cfg.terminal,
      ApiName: cfg.apiName,
      LowProfileId: profileId,
      ...(cfg.apiPassword ? { ApiPassword: cfg.apiPassword } : {}),
    });
    const ok = Number(result.ResponseCode ?? result.responseCode ?? -1) === 0;
    const txId = String(result.TranzactionId || result.TransactionId || result.tranzactionId || "").trim();
    const dealOk =
      ok &&
      (txId || Number((result.TranzactionInfo as { ResponseCode?: number } | undefined)?.ResponseCode ?? 0) === 0);
    if (!dealOk) return;
    const tokenInfo = (result.TokenInfo || result.tokenInfo || {}) as {
      Token?: string;
      token?: string;
      CardMonth?: string | number;
      CardYear?: string | number;
      TokenExpirationMonth?: string | number;
      TokenExpirationYear?: string | number;
    };
    const token = String(tokenInfo.Token || tokenInfo.token || "").trim() || row.cardcomToken;
    const month = String(tokenInfo.CardMonth || tokenInfo.TokenExpirationMonth || row.cardMonth || "").trim() || null;
    const year = String(tokenInfo.CardYear || tokenInfo.TokenExpirationYear || row.cardYear || "").trim() || null;
    await this.activate(row.userId, new Date(Date.now() + BUSINESS_PERIOD_MS), token, month, year);
  }

  private async activate(userId: string, paidUntil: Date, token: string | null, month: string | null, year: string | null) {
    await this.prisma.businessProfile.update({
      where: { userId },
      data: {
        status: "ACTIVE",
        paidUntil,
        ...(token ? { cardcomToken: token } : {}),
        ...(month ? { cardMonth: month } : {}),
        ...(year ? { cardYear: year } : {}),
      },
    });
    await this.prisma.user.update({
      where: { id: userId },
      data: { businessPaidUntil: paidUntil, planTier: "business", planPaidUntil: paidUntil, accountKind: "business" },
    });
    forgetUser(userId);
    this.liveAt = 0;
  }

  private async publicUser(id: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException();
    const { toPublicUser } = await import("../users/user.mapper");
    return toPublicUser(user);
  }

  private async ensureProfile(userId: string) {
    await this.ensureTable();
    return this.prisma.businessProfile.upsert({
      where: { userId },
      create: { userId },
      update: {},
    });
  }

  private assertBusiness(user: User) {
    if (user.accountKind !== "business") throw new BadRequestException("החשבון הזה אינו חשבון עסק");
  }

  private isPaid(row: { status: string; paidUntil: Date | null }) {
    return row.status === "ACTIVE" && Boolean(row.paidUntil && row.paidUntil.getTime() > Date.now());
  }

  private isReady(row: { name: string; lat: number | null; lng: number | null; photoUrl?: string | null }) {
    return Boolean(row.name.trim() && row.photoUrl && row.lat != null && row.lng != null);
  }

  private toPage(row: ProfileRow, phoneE164: string, _owner: boolean): BusinessPage {
    const photos = readPhotos(row.pricePhotos).map((path) => mediaUrl(path) || path);
    return {
      userId: row.userId,
      name: row.name,
      about: row.about,
      photo: mediaUrl(row.photoUrl),
      menuText: row.menuText,
      pricePhotos: photos,
      address: row.address,
      lat: row.lat,
      lng: row.lng,
      callPhone: row.landlineE164 || phoneE164,
      landline: row.landlineE164,
      allowChat: row.allowChat,
      allowWalkie: row.allowWalkie,
      allowCall: row.allowCall,
      paid: this.isPaid(row),
      ready: this.isReady(row),
    };
  }

  private cardcom() {
    const terminal = Number((process.env.CARDCOM_TERMINAL || "").trim());
    const apiName = (process.env.CARDCOM_API_NAME || "").trim();
    const apiPassword = (process.env.CARDCOM_API_PASSWORD || "").trim();
    if (!terminal || !apiName) throw new ServiceUnavailableException("Cardcom is not configured");
    return { terminal, apiName, apiPassword };
  }

  private async cardcomPost(url: string, body: Record<string, unknown>) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      this.log.warn(`cardcom non-json ${res.status} ${text.slice(0, 180)}`);
      return { ResponseCode: -1, Description: text.slice(0, 180) };
    }
  }

  private async ensureWebTable() {
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "BusinessWebCode" (
        "code" TEXT PRIMARY KEY,
        "userId" TEXT NOT NULL,
        "expiresAt" TIMESTAMP(3) NOT NULL,
        "usedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  private async ensureTable() {
    await this.prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "accountKind" TEXT NOT NULL DEFAULT 'private'`);
    await this.prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "businessPaidUntil" TIMESTAMP(3)`);
    await this.prisma.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "businessReady" BOOLEAN NOT NULL DEFAULT false`);
    await this.prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "BusinessProfile" (
        "userId" TEXT PRIMARY KEY,
        "name" TEXT NOT NULL DEFAULT '',
        "about" TEXT NOT NULL DEFAULT '',
        "photoUrl" TEXT,
        "menuText" TEXT NOT NULL DEFAULT '',
        "pricePhotos" TEXT NOT NULL DEFAULT '[]',
        "address" TEXT NOT NULL DEFAULT '',
        "lat" DOUBLE PRECISION,
        "lng" DOUBLE PRECISION,
        "landlineE164" TEXT,
        "whatsappE164" TEXT,
        "allowChat" BOOLEAN NOT NULL DEFAULT true,
        "allowWalkie" BOOLEAN NOT NULL DEFAULT false,
        "allowCall" BOOLEAN NOT NULL DEFAULT true,
        "status" TEXT NOT NULL DEFAULT 'PENDING',
        "paidUntil" TIMESTAMP(3),
        "cardcomToken" TEXT,
        "cardMonth" TEXT,
        "cardYear" TEXT,
        "lowProfileId" TEXT,
        "payId" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }
}

function readPhotos(raw: string) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mediaUrl(path?: string | null) {
  if (!path) return null;
  if (path.startsWith("http")) return path;
  return `${currentLanBase()}${path}`;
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
