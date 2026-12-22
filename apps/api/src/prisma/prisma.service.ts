import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";

/** Keep enough connections for a recording. A short socket timeout was cutting SSL and Postgres logged "unexpected eof". */
function pooledDatabaseUrl(raw: string | undefined) {
  const url = raw?.trim() ?? "";
  if (!url.startsWith("postgres")) return url;
  const [base, query = ""] = url.split("?");
  const kept = query
    .split("&")
    .filter((part) => part && !/^(connection_limit|pool_timeout|connect_timeout|socket_timeout)=/.test(part));
  if (!kept.some((part) => part.startsWith("sslmode="))) kept.push("sslmode=require");
  kept.push("connection_limit=10", "pool_timeout=20");
  return `${base}?${kept.join("&")}`;
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    const url = pooledDatabaseUrl(process.env.DATABASE_URL);
    super(url ? { datasources: { db: { url } } } : undefined);
  }

  async onModuleInit() {
    // Do not wait on the database before listening. A stuck connect was failing the deploy.
    void this.$connect()
      .then(() => this.ensureColumns())
      .catch((error: Error) => {
        console.error(`[db] connect failed: ${error.message}`);
      });
  }

  private async ensureColumns() {
    try {
      await this.$executeRawUnsafe(`ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "avatarUrl" TEXT`);
      await this.$executeRawUnsafe(
        `ALTER TABLE "Channel" ADD COLUMN IF NOT EXISTS "disappearAfterSec" INTEGER NOT NULL DEFAULT 0`,
      );
      await this.$executeRawUnsafe(`ALTER TABLE "Transmission" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3)`);
      await this.$executeRawUnsafe(`ALTER TABLE "TransmissionTarget" ADD COLUMN IF NOT EXISTS "fetchedAt" TIMESTAMP(3)`);
      await this.$executeRawUnsafe(`ALTER TABLE "Transmission" ADD COLUMN IF NOT EXISTS "clientLocalId" TEXT`);
      await this.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "Transmission_senderId_clientLocalId_key" ON "Transmission"("senderId", "clientLocalId")`,
      );
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "fcmToken" TEXT`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mapAge" INTEGER`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mapGender" TEXT`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mapCity" TEXT`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mapNation" TEXT`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "accountKind" TEXT NOT NULL DEFAULT 'private'`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "businessPaidUntil" TIMESTAMP(3)`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "businessReady" BOOLEAN NOT NULL DEFAULT false`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "planTier" TEXT NOT NULL DEFAULT 'free'`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "planPaidUntil" TIMESTAMP(3)`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "planPayId" TEXT`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "planLowProfileId" TEXT`);
      await this.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "mapShowPhoto" BOOLEAN NOT NULL DEFAULT true`);
      await this.$executeRawUnsafe(`ALTER TABLE "PttQuota" ADD COLUMN IF NOT EXISTS "monthKey" TEXT NOT NULL DEFAULT ''`);
      await this.$executeRawUnsafe(`ALTER TABLE "PttQuota" ADD COLUMN IF NOT EXISTS "monthUsed" INTEGER NOT NULL DEFAULT 0`);
      await this.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "BusinessWebCode" (
          "code" TEXT PRIMARY KEY,
          "userId" TEXT NOT NULL,
          "expiresAt" TIMESTAMP(3) NOT NULL,
          "usedAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await this.$executeRawUnsafe(`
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
      await this.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "PttQuota" (
          "userId" TEXT PRIMARY KEY,
          "credits" INTEGER NOT NULL DEFAULT 3,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await this.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "PttQuotaLedger" (
          "id" TEXT PRIMARY KEY,
          "userId" TEXT NOT NULL,
          "idempotencyKey" TEXT NOT NULL,
          "kind" TEXT NOT NULL,
          "delta" INTEGER NOT NULL,
          "creditsAfter" INTEGER NOT NULL,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await this.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "PttQuotaLedger_userId_idempotencyKey_key" ON "PttQuotaLedger"("userId", "idempotencyKey")`,
      );
      await this.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS "PttQuotaLedger_userId_createdAt_idx" ON "PttQuotaLedger"("userId", "createdAt")`,
      );
      await this.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "PttRewardIntent" (
          "id" TEXT PRIMARY KEY,
          "userId" TEXT NOT NULL,
          "idempotencyKey" TEXT NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'PENDING',
          "verifiedAt" TIMESTAMP(3),
          "grantedAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await this.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "PttRewardIntent_idempotencyKey_key" ON "PttRewardIntent"("idempotencyKey")`,
      );
      await this.$executeRawUnsafe(
        `CREATE INDEX IF NOT EXISTS "PttRewardIntent_userId_status_idx" ON "PttRewardIntent"("userId", "status")`,
      );
      await this.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "MapTok" (
          "id" TEXT PRIMARY KEY,
          "fromId" TEXT NOT NULL,
          "toId" TEXT NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'PENDING',
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await this.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "MapTok_fromId_toId_key" ON "MapTok"("fromId", "toId")`,
      );
      await this.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "MapTok_toId_status_idx" ON "MapTok"("toId", "status")`);
      await this.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "WalkieBlock" (
          "id" TEXT PRIMARY KEY,
          "ownerId" TEXT NOT NULL,
          "blockedId" TEXT NOT NULL,
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
        )
      `);
      await this.$executeRawUnsafe(
        `CREATE UNIQUE INDEX IF NOT EXISTS "WalkieBlock_ownerId_blockedId_key" ON "WalkieBlock"("ownerId", "blockedId")`,
      );
      await this.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "WalkieBlock_blockedId_idx" ON "WalkieBlock"("blockedId")`);
      await this.$executeRawUnsafe(
        `CREATE TABLE IF NOT EXISTS "CallDevice" (
          "userId" TEXT PRIMARY KEY,
          "fcmToken" TEXT,
          "voipToken" TEXT,
          "updatedAt" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
        )`,
      );
      await this.$executeRawUnsafe(`
        CREATE TABLE IF NOT EXISTS "Investment" (
          "id" TEXT NOT NULL,
          "userId" TEXT NOT NULL,
          "phoneE164" TEXT NOT NULL,
          "displayName" TEXT NOT NULL DEFAULT '',
          "amountUsd" DOUBLE PRECISION NOT NULL,
          "percent" TEXT NOT NULL,
          "status" TEXT NOT NULL DEFAULT 'PENDING',
          "lowProfileId" TEXT,
          "cardcomTxId" TEXT,
          "paidAt" TIMESTAMP(3),
          "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT "Investment_pkey" PRIMARY KEY ("id")
        )
      `);
      await this.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "Investment_lowProfileId_key" ON "Investment"("lowProfileId")`);
      await this.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Investment_userId_status_idx" ON "Investment"("userId", "status")`);
      await this.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "Investment_status_createdAt_idx" ON "Investment"("status", "createdAt")`);
      console.log("[db] optional columns ready");
    } catch (error) {
      console.error(`[db] alter columns: ${(error as Error).message}`);
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
