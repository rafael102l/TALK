export const BUSINESS_MONTH_ILS = 17.9;
export const BUSINESS_PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

export function cardcomLang(code?: string | null) {
  const base = (code || "he").split("-")[0].toLowerCase();
  if (base === "he" || base === "ar" || base === "ru" || base === "en") return base;
  return "en";
}
