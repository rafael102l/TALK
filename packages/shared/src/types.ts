import type { LanguageCode } from "./languages";

export type VoiceCloneStatus = "NONE" | "PENDING" | "READY" | "FAILED";
export type AccountPlan = "FREE" | "PLUS";
export type TalkHimTier = "free" | "premium" | "vip" | "business";
export type ChannelType = "DIRECT" | "GROUP" | "BROADCAST";
export type TransmissionStatus = "UPLOADING" | "PROCESSING" | "READY" | "FAILED";
export type ReceiveMode = "free" | "plus";
export type VoiceGender = "male" | "female" | "child";

export type PublicUser = {
  id: string;
  phoneE164: string;
  email?: string | null;
  displayName: string;
  avatarUrl: string | null;
  /** True when this viewer must not see the photo (they were blocked by this user). */
  avatarHidden?: boolean;
  speakLang: LanguageCode;
  listenLang: LanguageCode;
  voiceGender: VoiceGender;
  voiceCloneStatus: VoiceCloneStatus;
  plan: AccountPlan;
  planTier?: TalkHimTier;
  planPaidUntil?: string | null;
  createdAt: string;
  mapAge?: number | null;
  mapGender?: "male" | "female" | null;
  mapCity?: string | null;
  mapNation?: string | null;
  mapShowPhoto?: boolean;
  /** Empty until the first signup choice. Existing accounts stay private. */
  accountKind?: "private" | "business" | null;
  businessPaid?: boolean;
  businessReady?: boolean;
};

export type BusinessPage = {
  userId: string;
  name: string;
  about: string;
  photo: string | null;
  menuText: string;
  pricePhotos: string[];
  address: string;
  lat: number | null;
  lng: number | null;
  callPhone: string | null;
  landline: string | null;
  allowChat: boolean;
  allowWalkie: boolean;
  allowCall: boolean;
  paid: boolean;
  ready: boolean;
};

export type MapPersonCard = {
  id: string;
  name: string;
  photo: string | null;
  age: number | null;
  gender: "male" | "female" | null;
  city: string | null;
  nation: string | null;
  hasMyPhone: boolean;
  hasTheirPhone: boolean;
  walkieOpen: boolean;
  tokApproved?: boolean;
  blocked?: boolean;
};

export type MapTokAsk = {
  id: string;
  fromId: string;
  name: string;
  photo: string | null;
};

/** Returned when phone OTP succeeds but the account is already active on another device. */
export type DeviceTransferChallenge = {
  requiresDeviceTransfer: true;
  challengeToken: string;
  phoneE164: string;
  emailMasked: string | null;
  hasEmail: boolean;
};

export type ContactStatus = "PENDING" | "ACCEPTED" | "BLOCKED";

export type MatchedContact = {
  id: string;
  displayName: string;
  phoneE164: string | null;
  matchedUser: PublicUser | null;
  status: ContactStatus;
  incoming: boolean;
};

export type PhoneLookupResult = {
  phoneE164: string | null;
  self: boolean;
  user: PublicUser | null;
};

export type ChannelMember = {
  userId: string;
  displayName: string;
  listenLang: LanguageCode;
  online: boolean;
  avatarUrl?: string | null;
  admin?: boolean;
};

export type ChannelSummary = {
  id: string;
  type: ChannelType;
  name: string | null;
  members: ChannelMember[];
  avatarUrl?: string | null;
  ownerId?: string | null;
  createdAt?: string;
  disappearAfterSec?: number;
};

export type MessageReceipt = "sent" | "delivered" | "read";

export type HistoryItem = {
  id: string;
  senderName: string;
  senderId: string;
  originalText: string | null;
  translatedText: string | null;
  audioUrl: string | null;
  language: string;
  speakLang?: string;
  mode?: ReceiveMode;
  createdAt: string;
  durationMs: number | null;
  mine?: boolean;
  peerId?: string;
  peerName?: string;
  peerPhone?: string | null;
  peerAvatar?: string | null;
  peerGender?: VoiceGender;
  kind?: "walkie" | "voice" | "text" | "image" | "video";
  viewOnce?: boolean;
  openedOnce?: boolean;
  replyToId?: string | null;
  replyToName?: string | null;
  replyToText?: string | null;
  receipt?: MessageReceipt;
  edited?: boolean;
  channelId?: string | null;
  expiresAt?: string | null;
  /** Byte size of a chat image or video, known before the file is downloaded. */
  mediaBytes?: number | null;
  /** Tiny base64 JPEG shown blurred until the full photo is downloaded. */
  previewJpeg?: string | null;
};
