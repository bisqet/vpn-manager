import { HY2B_PORT, XHTTP_REALITY_PORT } from "../relayProfilePorts";

export type SubscriptionLinkDiff = {
  subscriberId: number;
  before: string[];
  after: string[];
  added: string[];
  removed: string[];
};

export function diffSubscriptionLinkLines(before: string[], after: string[]): Omit<SubscriptionLinkDiff, "subscriberId"> {
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  return {
    before,
    after,
    added: after.filter((l) => !beforeSet.has(l)),
    removed: before.filter((l) => !afterSet.has(l)),
  };
}

/** Legacy listener ports absent after switch that are truly dead (not re-homed, e.g. hy2b backup). */
export function deadLegacyListenerPortsAfterSwitch(before: string[], after: string[]): number[] {
  const DEAD = [24443, XHTTP_REALITY_PORT, HY2B_PORT] as const;
  const afterText = after.join("\n");
  const beforeText = before.join("\n");
  const dead: number[] = [];
  for (const port of DEAD) {
    const needle = `:${port}`;
    if (!beforeText.includes(needle)) continue;
    if (afterText.includes(needle)) continue;
    if (port === HY2B_PORT && /Hysteria2(%20| )Backup/i.test(afterText)) {
      continue;
    }
    dead.push(port);
  }
  return dead;
}