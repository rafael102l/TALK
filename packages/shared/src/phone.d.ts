import { isSupportedCountry, type CountryCode } from "libphonenumber-js";
export { isSupportedCountry, type CountryCode };
export declare const DEFAULT_COUNTRY: CountryCode;
export declare function toE164(input: string, defaultCountry?: CountryCode): string | null;
/** True for a fixed line. Mobile and mixed numbers stay false. */
export declare function isLandline(input: string, defaultCountry?: CountryCode): boolean;
export declare function guessE164(input: string): string | null;
export declare function parsePastedPhone(input: string, fallbackCountry?: CountryCode): {
    e164: string;
    country: CountryCode;
    national: string;
} | null;
export declare function hashPhone(e164: string, salt: string): string;
export declare function maskPhone(e164: string): string;
