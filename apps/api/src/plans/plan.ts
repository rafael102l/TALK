export type TalkHimTier = "free" | "premium" | "vip" | "business";

export const PLAN_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

export const PLAN_PRICE_ILS: Record<Exclude<TalkHimTier, "free">, number> = {
  premium: 10.9,
  vip: 20.15,
  business: 29.9,
};

export const PLAN_TOK_MONTH: Record<Exclude<TalkHimTier, "free">, number> = {
  premium: 100,
  vip: 250,
  business: 250,
};

export type PlanUser = {
  plan?: string | null;
  planTier?: string | null;
  planPaidUntil?: Date | string | null;
};

function paidUntilMs(value: Date | string | null | undefined) {
  if (!value) return 0;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/** Active TalkHim+ tier. Legacy PLUS without a paid tier counts as VIP. */
export function talkHimTier(user: PlanUser | null | undefined): TalkHimTier {
  if (!user) return "free";
  const tier = String(user.planTier || "").trim().toLowerCase();
  if ((tier === "premium" || tier === "vip" || tier === "business") && paidUntilMs(user.planPaidUntil) > Date.now()) {
    return tier;
  }
  if (user.plan === "PLUS") return "vip";
  return "free";
}

export function hearsClearVoice(user: PlanUser | null | undefined) {
  return talkHimTier(user) !== "free";
}

export function usesOwnVoice(user: PlanUser | null | undefined) {
  return talkHimTier(user) !== "free";
}

export function monthlyTokCap(user: PlanUser | null | undefined) {
  const tier = talkHimTier(user);
  if (tier === "free") return 0;
  return PLAN_TOK_MONTH[tier];
}

export function noAds(user: PlanUser | null | undefined) {
  return talkHimTier(user) !== "free";
}

export function canSendTranslatedVideo(user: PlanUser | null | undefined) {
  return usesOwnVoice(user);
}

export function legacyPlusWalkie(user: PlanUser | null | undefined) {
  if (!user || user.plan !== "PLUS") return false;
  const tier = String(user.planTier || "").trim().toLowerCase();
  return tier !== "premium" && tier !== "vip" && tier !== "business";
}

export function receiveMode(user: PlanUser | null | undefined): "plus" | "free" {
  return hearsClearVoice(user) ? "plus" : "free";
}

export function monthKeyNow(at = new Date()) {
  return `${at.getUTCFullYear()}-${String(at.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function isPaidTier(value: string): value is Exclude<TalkHimTier, "free"> {
  return value === "premium" || value === "vip" || value === "business";
}
