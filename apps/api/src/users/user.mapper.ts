import { User } from "@prisma/client";
import { isLanguageCode, PublicUser } from "@talk/shared";
import { currentLanBase } from "../lan-base";
import { talkHimTier } from "../plans/plan";

function mediaUrl(path?: string | null) {
  if (!path) return null;
  if (path.startsWith("http")) return path;
  return `${currentLanBase()}${path}`;
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    phoneE164: user.phoneE164,
    email: user.email ?? null,
    displayName: user.displayName,
    avatarUrl: mediaUrl(user.avatarUrl),
    speakLang: isLanguageCode(user.speakLang) ? user.speakLang : "he",
    listenLang: isLanguageCode(user.listenLang) ? user.listenLang : "he",
    voiceGender:
      user.voiceGender === "female" || user.voiceGender === "child" ? user.voiceGender : "male",
    voiceCloneStatus: user.voiceCloneStatus,
    plan: talkHimTier(user) !== "free" || user.plan === "PLUS" ? "PLUS" : "FREE",
    planTier: talkHimTier(user),
    planPaidUntil: user.planPaidUntil?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    mapAge: user.mapAge ?? null,
    mapGender: user.mapGender === "female" || user.mapGender === "male" ? user.mapGender : null,
    mapCity: user.mapCity ?? null,
    mapNation: user.mapNation ?? null,
    mapShowPhoto: user.mapShowPhoto !== false,
    accountKind: user.accountKind === "business" ? "business" : user.accountKind === "private" ? "private" : null,
    businessPaid: user.accountKind === "business" && Boolean(user.businessPaidUntil && user.businessPaidUntil.getTime() > Date.now()),
    businessReady: Boolean(user.businessReady),
  };
}
