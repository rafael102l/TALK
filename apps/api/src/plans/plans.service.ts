import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import type { User } from "@prisma/client";
import { randomUUID } from "crypto";
import { forgetUser } from "../auth/load-user";
import { BUSINESS_PERIOD_MS, cardcomLang } from "../business/business.constants";
import { currentLanBase } from "../lan-base";
import { PrismaService } from "../prisma/prisma.service";
import {
  PLAN_PERIOD_MS,
  PLAN_PRICE_ILS,
  isPaidTier,
  monthlyTokCap,
  talkHimTier,
  type TalkHimTier,
} from "./plan";

@Injectable()
export class PlansService {
  private readonly log = new Logger(PlansService.name);

  constructor(private readonly prisma: PrismaService) {}

  async status(user: User) {
    const fresh = (await this.prisma.user.findUnique({ where: { id: user.id } })) || user;
    if (fresh.planLowProfileId) await this.markPaid(fresh.planLowProfileId, fresh.planPayId || "");
    const row = (await this.prisma.user.findUnique({ where: { id: user.id } })) || fresh;
    const tier = talkHimTier(row);
    const quota = await this.prisma.$queryRaw<Array<{ credits: number; monthUsed: number; monthKey: string }>>`
      SELECT "credits", "monthUsed", "monthKey" FROM "PttQuota" WHERE "userId" = ${user.id}
    `.catch(() => [] as Array<{ credits: number; monthUsed: number; monthKey: string }>);
    const cap = monthlyTokCap(row);
    const monthUsed = quota[0]?.monthUsed ?? 0;
    return {
      tier,
      paidUntil: row.planPaidUntil?.toISOString() ?? null,
      tokLeft: cap ? Math.max(0, cap - monthUsed) : quota[0]?.credits ?? 3,
      tokCap: cap || null,
      ads: tier === "free",
      cloneReady: row.voiceCloneStatus === "READY",
      businessPaid: Boolean(row.businessPaidUntil && row.businessPaidUntil.getTime() > Date.now()),
      prices: PLAN_PRICE_ILS,
    };
  }

  async checkout(user: User, tier: string) {
    if (!isPaidTier(tier)) throw new BadRequestException("PLAN_TIER");
    const current = talkHimTier(user);
    if (current === tier) {
      return { url: "", amountIls: PLAN_PRICE_ILS[tier], paid: true, tier };
    }
    const cfg = this.cardcom();
    const payId = randomUUID().replace(/-/g, "").slice(0, 24);
    const base = currentLanBase();
    await this.prisma.user.update({
      where: { id: user.id },
      data: { planPayId: payId },
    });
    const amount = Number(PLAN_PRICE_ILS[tier].toFixed(2));
    const productName = tier === "premium" ? "TalkHim Premium" : tier === "vip" ? "TalkHim Premium VIP" : "TalkHim Business";
    const returnValue = `${payId}-${tier}`;
    const body: Record<string, unknown> = {
      TerminalNumber: cfg.terminal,
      ApiName: cfg.apiName,
      Operation: "ChargeAndCreateToken",
      Amount: amount,
      ISOCoinId: 1,
      Language: cardcomLang(user.speakLang || user.listenLang),
      ProductName: productName,
      ReturnValue: returnValue,
      SuccessRedirectUrl: `${base}/plans/done?ok=1`,
      FailedRedirectUrl: `${base}/plans/done?ok=0`,
      WebHookUrl: `${base}/plans/webhook`,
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
        Amount: amount,
        ISOCoinId: 1,
        Language: cardcomLang(user.speakLang || user.listenLang),
        ProductName: productName,
        ReturnValue: returnValue,
        SuccessRedirectUrl: `${base}/plans/done?ok=1`,
        FailedRedirectUrl: `${base}/plans/done?ok=0`,
        WebHookUrl: `${base}/plans/webhook`,
      });
      code = Number(created.ResponseCode ?? created.responseCode ?? -1);
      url = String(created.Url || created.url || "").trim();
    }
    const lowProfileId = String(created.LowProfileId || created.lowProfileId || "").trim() || null;
    if (code !== 0 || !url) {
      const desc = String(created.Description || created.description || created.raw || "").trim();
      this.log.warn(`cardcom plan create failed code=${code} desc=${desc}`);
      throw new BadRequestException(
        /650|LowProfile|permission/i.test(desc)
          ? "קארדקום לא פתח את דף התשלום. במסוף צריך להפעיל את מודול הפרופיל הנמוך."
          : "לא ניתן לפתוח את דף התשלום כרגע",
      );
    }
    if (lowProfileId) {
      await this.prisma.user.update({ where: { id: user.id }, data: { planLowProfileId: lowProfileId } });
    }
    return { url, amountIls: amount, payId, paid: false, tier };
  }

  async webhook(raw: Record<string, unknown>) {
    const lowProfileId = String(raw.LowProfileId || raw.lowProfileId || raw.lowprofilecode || raw.LowProfileCode || "").trim();
    const returnValue = String(raw.ReturnValue || raw.returnValue || "").trim();
    if (!lowProfileId && !returnValue) return { ok: true };
    await this.markPaid(lowProfileId, returnValue);
    return { ok: true };
  }

  async markPaid(lowProfileId: string, returnValue: string) {
    const cfg = this.cardcom();
    const sep = returnValue.includes(":") ? ":" : "-";
    const payId = returnValue.split(sep)[0] || "";
    const tierHint = returnValue.split(sep)[1] || "";
    let row = lowProfileId
      ? await this.prisma.user.findFirst({ where: { planLowProfileId: lowProfileId } })
      : null;
    if (!row && payId) row = await this.prisma.user.findFirst({ where: { planPayId: payId } });
    const profileId = lowProfileId || row?.planLowProfileId;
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
    const tier = isPaidTier(tierHint) ? tierHint : isPaidTier(String(row.planTier || "")) ? (row.planTier as TalkHimTier) : "premium";
    if (!isPaidTier(tier)) return;
    await this.activate(row.id, tier);
  }

  async activate(userId: string, tier: Exclude<TalkHimTier, "free">) {
    const paidUntil = new Date(Date.now() + PLAN_PERIOD_MS);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        planTier: tier,
        planPaidUntil: paidUntil,
        ...(tier === "business"
          ? { accountKind: "business", businessPaidUntil: new Date(Date.now() + BUSINESS_PERIOD_MS) }
          : {}),
      },
    });
    if (tier === "business") {
      await this.prisma.businessProfile.upsert({
        where: { userId },
        create: { userId, status: "ACTIVE", paidUntil },
        update: { status: "ACTIVE", paidUntil },
      });
    }
    forgetUser(userId);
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
      this.log.warn(`cardcom non-json ${text.slice(0, 180)}`);
      return { ResponseCode: res.status || -1, Description: text.slice(0, 180), raw: text.slice(0, 180) };
    }
  }
}
