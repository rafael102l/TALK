"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SOCKET_EVENTS = void 0;
exports.SOCKET_EVENTS = {
    PTT_START: "ptt:start",
    PTT_AUDIO: "ptt:audio",
    /** One finished WAV for this press. The server does not stitch PCM frames. */
    PTT_CLIP: "ptt:clip",
    /** Finished walkie clip over the existing socket — skips the HTTP multipart round trip. */
    WALKIE_SEND: "walkie:send",
    /** Chat voice clip over the socket — emit-first to peers, HTTP/DB persist in background. */
    VOICE_SEND: "voice:send",
    /** Translated phrase for one listener. free = text for the phone's TTS. plus = cloned voice file. */
    PTT_CAPTION: "ptt:caption",
    PTT_SPEAKING: "ptt:speaking",
    PTT_FLOOR_BUSY: "ptt:floor-busy",
    PTT_RELEASED: "ptt:released",
    TRANSMISSION_PROCESSING: "transmission:processing",
    TRANSMISSION_READY: "transmission:ready",
    TRANSMISSION_FAILED: "transmission:failed",
    TRANSMISSION_REMOVED: "transmission:removed",
    PRESENCE: "presence:update",
    PRESENCE_APP: "presence:app",
    CHAT_TYPING: "chat:typing",
    CHAT_REACTION: "chat:reaction",
    CHAT_RECEIPT: "chat:receipt",
    CHAT_EDIT: "chat:edit",
    INCOMING: "incoming:transmission",
    CONTACT_REQUEST: "contact:request",
    CONTACT_ACCEPTED: "contact:accepted",
    /** Peer changed their profile photo — refresh every surface that shows them. */
    USER_UPDATED: "user:updated",
    MAP_TOKTOK: "map:toktok",
    MAP_TOKTOK_ANSWER: "map:toktok-answer",
    /** Group photo / members / name changed. New joiners get this plus GET /channels. */
    CHANNEL_UPDATE: "channel:update",
    /** Previous device must drop auth — another device claimed this phone's session. */
    SESSION_REPLACED: "session:replaced",
    CALL_USER: "call-user",
    INCOMING_CALL: "incoming-call",
    ACCEPT_CALL: "accept-call",
    REJECT_CALL: "reject-call",
    END_CALL: "end-call",
    CALL_OFFER: "call-offer",
    CALL_ANSWER: "call-answer",
    CALL_ICE: "call-ice",
    /** A reaction shown to everyone in the live call, then dropped. */
    CALL_EMOJI: "call-emoji",
    CALL_UNAVAILABLE: "call-unavailable",
    CALL_BUSY: "call-busy",
    /** Callee is already in another call. Their dial stays up. Not CALL_BUSY. */
    CALL_WAITING: "call-waiting",
    /** Caller plays one short busy mark. The outgoing call stays open. */
    CALL_WAIT_TONE: "call-wait-tone",
    /** The waiting call ended. Clears the card only. Does not hang up the live call. */
    CALL_WAIT_END: "call-wait-end",
    /** Open a mesh line between the two calls. Does not start a second call engine. */
    CALL_MERGE: "call-merge",
    CALL_PEER_JOINED: "call-peer-joined",
    CALL_PEER_LEFT: "call-peer-left",
    /** Missed calls that arrived while this phone had no socket. Sent once on reconnect. */
    CALL_MISSED_SYNC: "call-missed-sync",
};
