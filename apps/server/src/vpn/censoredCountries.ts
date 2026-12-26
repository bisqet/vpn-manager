/** ISO 3166-1 alpha-2 codes treated as censored / DPI-heavy for backbone defaults. */
export const CENSORED_COUNTRY_CODES = new Set([
  "RU",
  "CN",
  "IR",
  "BY",
  "TM",
  "KP",
  "VE",
  "MM",
  "CU",
  "SY",
]);

export function isCensoredCountryCode(code: string | null | undefined): boolean {
  if (!code) return false;
  const norm = code.trim().toUpperCase();
  return CENSORED_COUNTRY_CODES.has(norm);
}