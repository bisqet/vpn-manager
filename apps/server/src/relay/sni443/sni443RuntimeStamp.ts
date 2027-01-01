import { createHash } from "node:crypto";

export const SNI443_FRONT_RUNTIME_STAMP_PATH = "/var/lib/vpn-manager-relay/host-sni443-front.applied-sha256";

export function computeSni443FrontApplyFingerprint(input: {
  streamConf: string;
  httpsBackendPort: number;
  disableFront: boolean;
}): string {
  const h = createHash("sha256");
  h.update(input.disableFront ? "0" : "1");
  h.update("\0");
  h.update(String(input.httpsBackendPort));
  h.update("\0");
  h.update(input.streamConf);
  return h.digest("hex");
}