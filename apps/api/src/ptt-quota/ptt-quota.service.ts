import { BadRequestException, ForbiddenException, HttpException, HttpStatus, Injectable } from "@nestjs/common";
import { User } from "@prisma/client";
import { createVerify, randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { RedisService } from "../redis/redis.service";
import { forgetUser } from "../auth/load-user";
import { legacyPlusWalkie, monthKeyNow, monthlyTokCap, noAds, talkHimTier } from "../plans/plan";

const FREE_START = 3;
const REWARD = 3;
const TOK_MODE = "toktok";
const TOK_INIT = "toktok-v2";
const AD_MIN_MS = 28_000;
const DIRECT_LIMIT = 10;
const DIRECT_WINDOW_SEC = 60;
const ADMOB_KEYS_URL = "https://www.gstatic.com/admob/reward/verifier-keys.json";

type QuotaRow = { userId: string; credits: number; monthKey?: string; monthUsed?: number };
type LedgerRow = { creditsAfter: number };
type IntentRow = {
  id: string;
  userId: string;
  idempotencyKey: string;
  status: string;
  verifiedAt: Date | null;
  grantedAt: Date | null;
  createdAt: Date;
};
type TokKeyRow = { idempotencyKey: string };

@Injectable()
export class PttQuotaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async snapshot(user: User) {
    const quota = await this.ensureQuota(user.id);
    const tier = talkHimTier(user);
    const cap = monthlyTokCap(user);
    const month = await this.monthState(user.id);
    const credits = cap ? Math.max(0, cap - month.monthUsed) : quota.credits;
    return {
      userId: user.id,
      plan: tier !== "free" || user.plan === "PLUS" ? "PLUS" : "FREE",
      planTier: tier,
      tier: tier !== "free" ? "premium" : "free",
      credits,
      tokCap: cap || null,
      ads: !noAds(user),
      unlimited: legacyPlusWalkie(user),
      tokIds: await this.tokIds(user.id),
      mode: TOK_MODE,
      verified: true,
      source: "server" as const,
    };
  }

  async consume(user: User, idempotencyKey: string, source?: string) {
    if (source === "direct_number") {
      await this.allowDirectNumber(user, idempotencyKey);
      return { ...(await this.snapshot(user)), consumed: false, source: "direct_number" as const };
    }
    if (source === "toktok") {
      return this.consumeTokTok(user, idempotencyKey.replace(/^toktok:/, ""));
    }
    return { ...(await this.snapshot(user)), consumed: false, source: source || "other" };
  }

  async consumeTokTok(user: User, toUserId: string) {
    const target = toUserId.trim();
    if (!target) throw new BadRequestException("TOKTOK_TARGET");
    if (legacyPlusWalkie(user)) return this.snapshot(user);
    await this.ensureQuota(user.id);
    const key = `toktok:${target}`;
    const existing = await this.ledger(user.id, key);
    if (existing) return { ...(await this.snapshot(user)), credits: existing.creditsAfter, replayed: true };
    const cap = monthlyTokCap(user);
    if (cap) {
      const credits = await this.consumeMonth(user.id, key, cap);
      return { ...(await this.snapshot(user)), credits, replayed: false };
    }
    const credits = await this.applyDelta(user.id, key, "toktok", -1);
    return { ...(await this.snapshot(user)), credits, replayed: false };
  }

  /**
   * TALKHIM1 walkie gate. TALK requests omit `source`, so this stays off for app.talk.ptt.
   * Allowed: PLUS, existing non-blocked contact, or approved tok-tok. Group send needs membership.
   */
  async assertWalkieTalk(
    user: User,
    input: { personIds?: string[]; channelIds?: string[]; source?: string },
  ) {
    if (!input.source) return;
    if (legacyPlusWalkie(user)) return;
    const channelIds = [...new Set((input.channelIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
    for (const channelId of channelIds) {
      const member = await this.prisma.channelMember.findFirst({
        where: { channelId, userId: user.id },
        select: { userId: true },
      });
      if (!member) throw new ForbiddenException("WALKIE_TARGET_LOCKED");
    }
    const personIds = [...new Set((input.personIds || []).map((id) => String(id || "").trim()).filter((id) => id && id !== user.id))];
    for (const personId of personIds) {
      if (await this.walkieTalkOpen(user, personId)) continue;
      throw new ForbiddenException("WALKIE_TARGET_LOCKED");
    }
  }

  private async walkieTalkOpen(viewer: User, otherId: string) {
    const other = await this.prisma.user.findUnique({
      where: { id: otherId },
      select: { id: true, phoneHash: true },
    });
    if (!other) return false;
    const contact = await this.prisma.contact.findFirst({
      where: {
        status: { not: "BLOCKED" },
        OR: [
          { ownerId: viewer.id, matchedUserId: other.id },
          { ownerId: other.id, matchedUserId: viewer.id },
          { ownerId: viewer.id, phoneHash: other.phoneHash },
          { ownerId: other.id, phoneHash: viewer.phoneHash },
        ],
      },
      select: { id: true },
    });
    if (contact) return true;
    const tok = await this.prisma.mapTok.findFirst({
      where: {
        status: "APPROVED",
        OR: [
          { fromId: viewer.id, toId: other.id },
          { fromId: other.id, toId: viewer.id },
        ],
      },
      select: { id: true },
    });
    return Boolean(tok);
  }

  async allowDirectNumber(user: User, idempotencyKey: string) {
    const key = `ptt:direct:${user.id}`;
    const seenKey = `ptt:direct:seen:${user.id}:${idempotencyKey.trim()}`;
    const seen = await this.redis.get(seenKey);
    if (seen) return { ok: true as const, source: "direct_number" as const, limited: false as const, replayed: true };
    const raw = await this.redis.get(key);
    const next = (Number(raw) || 0) + 1;
    if (next > DIRECT_LIMIT) {
      throw new HttpException("PTT_DIRECT_RATE_LIMIT", HttpStatus.TOO_MANY_REQUESTS);
    }
    await this.redis.set(key, String(next), DIRECT_WINDOW_SEC);
    await this.redis.set(seenKey, "1", DIRECT_WINDOW_SEC);
    return { ok: true as const, source: "direct_number" as const, limited: false as const, replayed: false };
  }

  async startReward(user: User, idempotencyKey?: string) {
    if (noAds(user) || legacyPlusWalkie(user)) throw new BadRequestException("PTT_QUOTA_PREMIUM");
    const key = (idempotencyKey || `reward-${randomUUID()}`).trim();
    const existing = await this.intentByKey(key);
    if (existing && existing.userId !== user.id) throw new ForbiddenException("PTT_REWARD_KEY");
    if (!existing) {
      await this.prisma.$executeRaw`
        INSERT INTO "PttRewardIntent" ("id", "userId", "idempotencyKey", "status", "createdAt")
        VALUES (${randomUUID()}, ${user.id}, ${key}, 'PENDING', CURRENT_TIMESTAMP)
      `;
    }
    return { idempotencyKey: key, status: existing?.status || "PENDING", customData: key };
  }

  async completeReward(user: User, idempotencyKey: string, testProof?: string) {
    if (noAds(user) || legacyPlusWalkie(user)) return this.snapshot(user);
    const intent = await this.intentByKey(idempotencyKey.trim());
    if (!intent || intent.userId !== user.id) throw new BadRequestException("PTT_REWARD_INTENT");
    const ledger = await this.ledger(user.id, intent.idempotencyKey);
    if (ledger) {
      return { ...(await this.snapshot(user)), credits: ledger.creditsAfter, granted: false, replayed: true };
    }
    const watched = Date.now() - new Date(intent.createdAt).getTime() >= AD_MIN_MS;
    const verified =
      intent.status === "VERIFIED" || intent.status === "GRANTED" || watched || this.allowTestProof(testProof);
    if (!verified) throw new ForbiddenException("PTT_REWARD_UNVERIFIED");
    return this.grantReward(user, intent);
  }

  async handleSsv(query: Record<string, string>, rawQuery = "") {
    const customData = String(query.custom_data || query.customData || "").trim();
    if (!customData) throw new BadRequestException("PTT_SSV_CUSTOM");
    const ok = await this.verifyAdmobSsv(query, rawQuery);
    if (!ok) throw new ForbiddenException("PTT_SSV_INVALID");
    const intent = await this.intentByKey(customData);
    if (!intent) throw new BadRequestException("PTT_REWARD_INTENT");
    if (intent.status === "PENDING") {
      await this.prisma.$executeRaw`
        UPDATE "PttRewardIntent"
        SET "status" = 'VERIFIED', "verifiedAt" = CURRENT_TIMESTAMP
        WHERE "idempotencyKey" = ${customData} AND "status" = 'PENDING'
      `;
    }
    return { ok: true };
  }

  async verifyPremium(
    user: User,
    input: { purchaseToken: string; productId: string; packageName: string },
  ) {
    const expectedProduct = (process.env.PLAY_PREMIUM_PRODUCT_ID || "").trim();
    const expectedPackage = (process.env.PLAY_PACKAGE_NAME || "app.talk.him1").trim();
    if (!expectedProduct) throw new BadRequestException("PLAY_PREMIUM_PRODUCT_UNCONFIGURED");
    if (input.productId !== expectedProduct || input.packageName !== expectedPackage) {
      throw new ForbiddenException("PLAY_PREMIUM_MISMATCH");
    }
    const verified = await this.verifyPlayPurchase(input);
    if (!verified) throw new ForbiddenException("PLAY_PREMIUM_UNVERIFIED");
    const key = `premium-${input.purchaseToken.slice(0, 80)}`;
    const existing = await this.ledger(user.id, key);
    if (!existing) {
      await this.prisma.user.update({ where: { id: user.id }, data: { plan: "PLUS" } });
      forgetUser(user.id);
      const quota = await this.ensureQuota(user.id);
      await this.writeLedger(user.id, key, "premium", 0, quota.credits);
    }
    return { ...(await this.snapshot({ ...user, plan: "PLUS" })), plan: "PLUS", tier: "premium" };
  }

  private allowTestProof(testProof?: string) {
    return process.env.PTT_QUOTA_TEST_VERIFY === "1" && testProof === "dev-callback";
  }

  private async grantReward(user: User, intent: IntentRow) {
    const credits = await this.setCredits(user.id, intent.idempotencyKey, "reward", REWARD);
    await this.prisma.$executeRaw`
      UPDATE "PttRewardIntent"
      SET "status" = 'GRANTED', "grantedAt" = CURRENT_TIMESTAMP, "verifiedAt" = COALESCE("verifiedAt", CURRENT_TIMESTAMP)
      WHERE "idempotencyKey" = ${intent.idempotencyKey}
    `;
    return { ...(await this.snapshot(user)), credits, granted: true, replayed: false };
  }

  private async applyDelta(userId: string, idempotencyKey: string, kind: string, delta: number) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.$queryRaw<LedgerRow[]>`
        SELECT "creditsAfter" FROM "PttQuotaLedger"
        WHERE "userId" = ${userId} AND "idempotencyKey" = ${idempotencyKey}
      `;
      if (existing[0]) return existing[0].creditsAfter;
      await tx.$executeRaw`
        INSERT INTO "PttQuota" ("userId", "credits", "updatedAt")
        VALUES (${userId}, ${FREE_START}, CURRENT_TIMESTAMP)
        ON CONFLICT ("userId") DO NOTHING
      `;
      const rows = await tx.$queryRaw<QuotaRow[]>`
        SELECT "userId", "credits" FROM "PttQuota" WHERE "userId" = ${userId} FOR UPDATE
      `;
      const again = await tx.$queryRaw<LedgerRow[]>`
        SELECT "creditsAfter" FROM "PttQuotaLedger"
        WHERE "userId" = ${userId} AND "idempotencyKey" = ${idempotencyKey}
      `;
      if (again[0]) return again[0].creditsAfter;
      const current = rows[0]?.credits ?? FREE_START;
      if (delta < 0 && current <= 0) throw new ForbiddenException("TOKTOK_QUOTA_EMPTY");
      const credits = Math.max(0, current + delta);
      await tx.$executeRaw`
        UPDATE "PttQuota" SET "credits" = ${credits}, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = ${userId}
      `;
      await tx.$executeRaw`
        INSERT INTO "PttQuotaLedger" ("id", "userId", "idempotencyKey", "kind", "delta", "creditsAfter", "createdAt")
        VALUES (${randomUUID()}, ${userId}, ${idempotencyKey}, ${kind}, ${delta}, ${credits}, CURRENT_TIMESTAMP)
        ON CONFLICT ("userId", "idempotencyKey") DO NOTHING
      `;
      const written = await tx.$queryRaw<LedgerRow[]>`
        SELECT "creditsAfter" FROM "PttQuotaLedger"
        WHERE "userId" = ${userId} AND "idempotencyKey" = ${idempotencyKey}
      `;
      return written[0]?.creditsAfter ?? credits;
    });
  }

  private async setCredits(userId: string, idempotencyKey: string, kind: string, credits: number) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.$queryRaw<LedgerRow[]>`
        SELECT "creditsAfter" FROM "PttQuotaLedger"
        WHERE "userId" = ${userId} AND "idempotencyKey" = ${idempotencyKey}
      `;
      if (existing[0]) return existing[0].creditsAfter;
      await tx.$executeRaw`
        INSERT INTO "PttQuota" ("userId", "credits", "updatedAt")
        VALUES (${userId}, ${FREE_START}, CURRENT_TIMESTAMP)
        ON CONFLICT ("userId") DO NOTHING
      `;
      await tx.$executeRaw`
        UPDATE "PttQuota" SET "credits" = ${credits}, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = ${userId}
      `;
      await tx.$executeRaw`
        INSERT INTO "PttQuotaLedger" ("id", "userId", "idempotencyKey", "kind", "delta", "creditsAfter", "createdAt")
        VALUES (${randomUUID()}, ${userId}, ${idempotencyKey}, ${kind}, ${credits}, ${credits}, CURRENT_TIMESTAMP)
        ON CONFLICT ("userId", "idempotencyKey") DO NOTHING
      `;
      return credits;
    });
  }

  private async tokIds(userId: string) {
    const rows = await this.prisma.$queryRaw<TokKeyRow[]>`
      SELECT "idempotencyKey" FROM "PttQuotaLedger"
      WHERE "userId" = ${userId} AND "kind" = 'toktok'
    `;
    return rows.map((row) => row.idempotencyKey.replace(/^toktok:/, "")).filter(Boolean);
  }

  private async ensureQuota(userId: string): Promise<QuotaRow> {
    const rows = await this.prisma.$queryRaw<QuotaRow[]>`
      SELECT "userId", "credits", "monthKey", "monthUsed" FROM "PttQuota" WHERE "userId" = ${userId}
    `;
    if (!rows[0]) {
      await this.prisma.$executeRaw`
        INSERT INTO "PttQuota" ("userId", "credits", "updatedAt")
        VALUES (${userId}, ${FREE_START}, CURRENT_TIMESTAMP)
        ON CONFLICT ("userId") DO NOTHING
      `;
    }
    const init = await this.ledger(userId, TOK_INIT);
    if (!init) {
      await this.prisma.$executeRaw`
        UPDATE "PttQuota" SET "credits" = ${FREE_START}, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = ${userId}
      `;
      await this.writeLedger(userId, TOK_INIT, "init", 0, FREE_START);
    }
    const created = await this.prisma.$queryRaw<QuotaRow[]>`
      SELECT "userId", "credits", "monthKey", "monthUsed" FROM "PttQuota" WHERE "userId" = ${userId}
    `;
    return created[0] || { userId, credits: FREE_START };
  }

  private async monthState(userId: string) {
    const key = monthKeyNow();
    const rows = await this.prisma.$queryRaw<Array<{ monthKey: string; monthUsed: number }>>`
      SELECT "monthKey", "monthUsed" FROM "PttQuota" WHERE "userId" = ${userId}
    `;
    const row = rows[0];
    if (!row || row.monthKey !== key) {
      await this.prisma.$executeRaw`
        UPDATE "PttQuota" SET "monthKey" = ${key}, "monthUsed" = 0, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = ${userId}
      `;
      return { monthKey: key, monthUsed: 0 };
    }
    return { monthKey: row.monthKey, monthUsed: row.monthUsed || 0 };
  }

  private async consumeMonth(userId: string, idempotencyKey: string, cap: number) {
    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.$queryRaw<LedgerRow[]>`
        SELECT "creditsAfter" FROM "PttQuotaLedger"
        WHERE "userId" = ${userId} AND "idempotencyKey" = ${idempotencyKey}
      `;
      if (existing[0]) return existing[0].creditsAfter;
      const key = monthKeyNow();
      await tx.$executeRaw`
        INSERT INTO "PttQuota" ("userId", "credits", "updatedAt")
        VALUES (${userId}, ${FREE_START}, CURRENT_TIMESTAMP)
        ON CONFLICT ("userId") DO NOTHING
      `;
      const rows = await tx.$queryRaw<Array<{ monthKey: string; monthUsed: number }>>`
        SELECT "monthKey", "monthUsed" FROM "PttQuota" WHERE "userId" = ${userId} FOR UPDATE
      `;
      const used = rows[0]?.monthKey === key ? rows[0].monthUsed || 0 : 0;
      if (used >= cap) throw new ForbiddenException("TOKTOK_QUOTA_EMPTY");
      const nextUsed = used + 1;
      const left = Math.max(0, cap - nextUsed);
      await tx.$executeRaw`
        UPDATE "PttQuota" SET "monthKey" = ${key}, "monthUsed" = ${nextUsed}, "updatedAt" = CURRENT_TIMESTAMP WHERE "userId" = ${userId}
      `;
      await tx.$executeRaw`
        INSERT INTO "PttQuotaLedger" ("id", "userId", "idempotencyKey", "kind", "delta", "creditsAfter", "createdAt")
        VALUES (${randomUUID()}, ${userId}, ${idempotencyKey}, 'toktok-month', -1, ${left}, CURRENT_TIMESTAMP)
        ON CONFLICT ("userId", "idempotencyKey") DO NOTHING
      `;
      return left;
    });
  }

  private async ledger(userId: string, idempotencyKey: string) {
    const rows = await this.prisma.$queryRaw<LedgerRow[]>`
      SELECT "creditsAfter" FROM "PttQuotaLedger"
      WHERE "userId" = ${userId} AND "idempotencyKey" = ${idempotencyKey}
    `;
    return rows[0] || null;
  }

  private async writeLedger(userId: string, idempotencyKey: string, kind: string, delta: number, creditsAfter: number) {
    await this.prisma.$executeRaw`
      INSERT INTO "PttQuotaLedger" ("id", "userId", "idempotencyKey", "kind", "delta", "creditsAfter", "createdAt")
      VALUES (${randomUUID()}, ${userId}, ${idempotencyKey}, ${kind}, ${delta}, ${creditsAfter}, CURRENT_TIMESTAMP)
      ON CONFLICT ("userId", "idempotencyKey") DO NOTHING
    `;
  }

  private async intentByKey(idempotencyKey: string) {
    const rows = await this.prisma.$queryRaw<IntentRow[]>`
      SELECT "id", "userId", "idempotencyKey", "status", "verifiedAt", "grantedAt", "createdAt"
      FROM "PttRewardIntent" WHERE "idempotencyKey" = ${idempotencyKey}
    `;
    return rows[0] || null;
  }

  private async verifyAdmobSsv(query: Record<string, string>, rawQuery: string) {
    const signature = query.signature;
    const keyId = query.key_id;
    if (!signature || !keyId) return false;
    const keys = await this.admobKeys();
    const pem = keys[keyId];
    if (!pem) return false;
    const payload = rawQuery
      ? rawQuery
          .split("&")
          .filter((part) => part && !part.startsWith("signature=") && !part.startsWith("key_id="))
          .join("&")
      : Object.keys(query)
          .filter((name) => name !== "signature" && name !== "key_id")
          .map((name) => `${name}=${query[name]}`)
          .join("&");
    try {
      const verifier = createVerify("SHA256");
      verifier.update(payload);
      verifier.end();
      return verifier.verify(pem, signature, "base64");
    } catch {
      return false;
    }
  }

  private async admobKeys(): Promise<Record<string, string>> {
    const response = await fetch(ADMOB_KEYS_URL);
    if (!response.ok) return {};
    const body = (await response.json()) as { keys?: Array<{ keyId?: number | string; pem?: string }> };
    const out: Record<string, string> = {};
    for (const row of body.keys || []) {
      if (row.keyId != null && row.pem) out[String(row.keyId)] = row.pem;
    }
    return out;
  }

  private async verifyPlayPurchase(input: { purchaseToken: string; productId: string; packageName: string }) {
    const access = (process.env.PLAY_BILLING_ACCESS_TOKEN || "").trim();
    if (!access) return false;
    const url =
      `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/` +
      `${encodeURIComponent(input.packageName)}/purchases/subscriptions/` +
      `${encodeURIComponent(input.productId)}/tokens/${encodeURIComponent(input.purchaseToken)}`;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${access}` } });
    if (!response.ok) return false;
    const body = (await response.json()) as { paymentState?: number; expiryTimeMillis?: string };
    if (body.paymentState != null && body.paymentState !== 1 && body.paymentState !== 2) return false;
    if (body.expiryTimeMillis && Number(body.expiryTimeMillis) < Date.now()) return false;
    return true;
  }
}
