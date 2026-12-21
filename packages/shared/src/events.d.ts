export declare const SOCKET_EVENTS: {
    readonly PTT_START: "ptt:start";
    readonly PTT_AUDIO: "ptt:audio";
    /** One finished WAV for this press. The server does not stitch PCM frames. */
    readonly PTT_CLIP: "ptt:clip";
    /** Finished walkie clip over the existing socket — skips the HTTP multipart round trip. */
    readonly WALKIE_SEND: "walkie:send";
    /** Chat voice clip over the socket — emit-first to peers, HTTP/DB persist in background. */
    readonly VOICE_SEND: "voice:send";
    /** Translated phrase for one listener. free = text for the phone's TTS. plus = cloned voice file. */
    readonly PTT_CAPTION: "ptt:caption";
    readonly PTT_SPEAKING: "ptt:speaking";
    readonly PTT_FLOOR_BUSY: "ptt:floor-busy";
    readonly PTT_RELEASED: "ptt:released";
    readonly TRANSMISSION_PROCESSING: "transmission:processing";
    readonly TRANSMISSION_READY: "transmission:ready";
    readonly TRANSMISSION_FAILED: "transmission:failed";
    readonly TRANSMISSION_REMOVED: "transmission:removed";
    readonly PRESENCE: "presence:update";
    readonly PRESENCE_APP: "presence:app";
    readonly CHAT_TYPING: "chat:typing";
    readonly CHAT_REACTION: "chat:reaction";
    readonly CHAT_RECEIPT: "chat:receipt";
    readonly CHAT_EDIT: "chat:edit";
    readonly INCOMING: "incoming:transmission";
    readonly CONTACT_REQUEST: "contact:request";
    readonly CONTACT_ACCEPTED: "contact:accepted";
    /** Peer changed their profile photo — refresh every surface that shows them. */
    readonly USER_UPDATED: "user:updated";
    readonly MAP_TOKTOK: "map:toktok";
    readonly MAP_TOKTOK_ANSWER: "map:toktok-answer";
    /** Group photo / members / name changed. New joiners get this plus GET /channels. */
    readonly CHANNEL_UPDATE: "channel:update";
    /** Previous device must drop auth — another device claimed this phone's session. */
    readonly SESSION_REPLACED: "session:replaced";
    readonly CALL_USER: "call-user";
    readonly INCOMING_CALL: "incoming-call";
    readonly ACCEPT_CALL: "accept-call";
    readonly REJECT_CALL: "reject-call";
    readonly END_CALL: "end-call";
    readonly CALL_OFFER: "call-offer";
    readonly CALL_ANSWER: "call-answer";
    readonly CALL_ICE: "call-ice";
    /** A reaction shown to everyone in the live call, then dropped. */
    readonly CALL_EMOJI: "call-emoji";
    readonly CALL_UNAVAILABLE: "call-unavailable";
    readonly CALL_BUSY: "call-busy";
    /** Callee is already in another call. Their dial stays up. Not CALL_BUSY. */
    readonly CALL_WAITING: "call-waiting";
    /** Caller plays one short busy mark. The outgoing call stays open. */
    readonly CALL_WAIT_TONE: "call-wait-tone";
    /** The waiting call ended. Clears the card only. Does not hang up the live call. */
    readonly CALL_WAIT_END: "call-wait-end";
    /** Open a mesh line between the two calls. Does not start a second call engine. */
    readonly CALL_MERGE: "call-merge";
    readonly CALL_PEER_JOINED: "call-peer-joined";
    readonly CALL_PEER_LEFT: "call-peer-left";
    /** Missed calls that arrived while this phone had no socket. Sent once on reconnect. */
    readonly CALL_MISSED_SYNC: "call-missed-sync";
};
export type CallPerson = {
    id: string;
    name: string;
    /** E.164 number shown as the system caller id. */
    phone?: string;
    avatarUrl?: string | null;
    gender?: "male" | "female" | "child";
};
export type IncomingCallPayload = {
    callId: string;
    callerName: string;
    callerPhone: string;
    caller: CallPerson;
};
export type PttStartPayload = {
    channelId: string;
};
export type PttCaptionPayload = {
    speakerId: string;
    seq: number;
    text: string;
    lang: string;
    mode: "free" | "plus";
    audioUrl?: string | null;
    voiceGender?: "male" | "female" | "child";
    /** What STT heard in the speaker's language. Shown to the sender. */
    sttText?: string;
    /** Translation that was delivered to the listener. */
    translatedText?: string;
    /** Receipt for the sender. The phone shows it and does not speak it. */
    forSpeaker?: boolean;
    /** BCP-47 tag for the listener TTS, such as ru-RU. */
    targetLanguage?: string;
};
export type PttSpeakingPayload = {
    channelId: string;
    speakerId: string;
    speakerName: string;
    speakerAvatarUrl?: string | null;
    voiceGender?: "male" | "female" | "child";
    /** True when this listener must hear a translation, never the original voice. */
    translate?: boolean;
};
export type PttFloorBusyPayload = {
    channelId: string;
    speakerId: string;
    speakerName: string;
};
export type TransmissionReadyPayload = {
    transmissionId: string;
    channelId: string;
    senderId: string;
    senderName: string;
    language: string;
    speakLang: string;
    mode: "free" | "plus";
    audioUrl: string | null;
    /** Original clip bytes when the socket already has them — play without a second download. */
    audioB64?: string;
    originalText?: string | null;
    translatedText?: string | null;
    durationMs?: number | null;
    usedOriginalVoice: boolean;
    needsAccept?: boolean;
    /** Live walkie: both accepted each other and both online. Otherwise queue until tap. */
    live?: boolean;
    senderPhone?: string;
    senderAvatarUrl?: string | null;
    voiceGender?: "male" | "female" | "child";
    kind?: "walkie" | "voice" | "text" | "image" | "video";
    viewOnce?: boolean;
    releasedAt?: number;
    readyAt?: number;
    /** Listener language differs: do not play the original recording. */
    suppressOriginal?: boolean;
    replyToId?: string | null;
    replyToName?: string | null;
    replyToText?: string | null;
    receipt?: "sent" | "delivered" | "read";
    expiresAt?: string | null;
    /** Sender phone local-* id so READY replaces the matching bubble only. */
    clientLocalId?: string | null;
    /** True when this clip belongs on a GROUP/BROADCAST thread, not a 1:1. */
    group?: boolean;
    /** Group title when the listener may not have that channel cached yet. */
    groupName?: string | null;
    /** Byte size of a chat image or video, so the receiver can show it before download. */
    mediaBytes?: number;
    /** Tiny base64 JPEG. Photos only, never view-once. */
    previewJpeg?: string | null;
};
export type ChatReceiptPayload = {
    transmissionId: string;
    peerId: string;
    receipt: "delivered" | "read";
};
