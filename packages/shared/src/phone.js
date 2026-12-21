"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_COUNTRY = exports.isSupportedCountry = void 0;
exports.toE164 = toE164;
exports.isLandline = isLandline;
exports.guessE164 = guessE164;
exports.parsePastedPhone = parsePastedPhone;
exports.hashPhone = hashPhone;
exports.maskPhone = maskPhone;
const libphonenumber_js_1 = require("libphonenumber-js");
Object.defineProperty(exports, "isSupportedCountry", { enumerable: true, get: function () { return libphonenumber_js_1.isSupportedCountry; } });
const max_1 = require("libphonenumber-js/max");
const js_sha256_1 = require("js-sha256");
exports.DEFAULT_COUNTRY = "IL";
function phoneCandidates(input, defaultCountry) {
    const trimmed = input.trim().replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "");
    if (!trimmed)
        return [];
    const compact = trimmed.replace(/[^\d+]/g, "");
    const candidates = [trimmed];
    if (compact.startsWith("+"))
        candidates.unshift(compact);
    if (compact.startsWith("00"))
        candidates.unshift(`+${compact.slice(2)}`);
    // 9725... without a plus, and local 054... / 54..., all become the same +972 number.
    if (!compact.startsWith("+") && compact.startsWith("972"))
        candidates.unshift(`+${compact}`);
    if (defaultCountry === "IL" && /^5\d{8}$/.test(compact))
        candidates.unshift(`0${compact}`);
    return [...new Set(candidates.filter(Boolean))];
}
function toE164(input, defaultCountry = exports.DEFAULT_COUNTRY) {
    for (const candidate of phoneCandidates(input, defaultCountry)) {
        const parsed = candidate.startsWith("+")
            ? (0, libphonenumber_js_1.parsePhoneNumberFromString)(candidate)
            : (0, libphonenumber_js_1.parsePhoneNumberFromString)(candidate, defaultCountry);
        if (parsed?.isValid())
            return parsed.number;
    }
    return null;
}
/** True for a fixed line. Mobile and mixed numbers stay false. */
function isLandline(input, defaultCountry = exports.DEFAULT_COUNTRY) {
    const e164 = toE164(input, defaultCountry);
    if (!e164)
        return false;
    const parsed = (0, max_1.parsePhoneNumberFromString)(e164);
    const type = parsed?.getType();
    return type === "FIXED_LINE" || type === "VOIP";
}
function guessE164(input) {
    const trimmed = input.trim().replace(/[\s()-]/g, "");
    if (!trimmed)
        return null;
    if (trimmed.startsWith("+"))
        return toE164(trimmed);
    return toE164(trimmed, exports.DEFAULT_COUNTRY) ?? toE164(trimmed, "US");
}
function parsePastedPhone(input, fallbackCountry = exports.DEFAULT_COUNTRY) {
    const trimmed = input.trim();
    if (!trimmed)
        return null;
    const parsed = trimmed.startsWith("+")
        ? (0, libphonenumber_js_1.parsePhoneNumberFromString)(trimmed)
        : (0, libphonenumber_js_1.parsePhoneNumberFromString)(trimmed, fallbackCountry);
    if (!parsed || !parsed.isValid())
        return null;
    return {
        e164: parsed.number,
        country: (parsed.country ?? fallbackCountry),
        national: parsed.nationalNumber,
    };
}
function hashPhone(e164, salt) {
    return (0, js_sha256_1.sha256)(`${salt}:${e164}`);
}
function maskPhone(e164) {
    if (e164.length < 6)
        return e164;
    return `${e164.slice(0, 4)}••••${e164.slice(-3)}`;
}
