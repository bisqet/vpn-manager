/** Validate operator-supplied panel host override (hostname, FQDN, or literal IP). */
export function isValidPanelHostOverride(host: string): boolean {
  const th = host.trim();
  if (!th || th.length > 253 || /\s/.test(th)) return false;
  if (th.startsWith("[") && th.endsWith("]")) {
    const inner = th.slice(1, -1);
    return inner.length > 0 && /^[0-9a-fA-F:.]+$/.test(inner);
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(th)) {
    return th.split(".").every((oct) => {
      const n = Number(oct);
      return Number.isInteger(n) && n >= 0 && n <= 255;
    });
  }
  return /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(th);
}