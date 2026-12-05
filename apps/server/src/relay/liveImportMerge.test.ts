import { describe, expect, test } from "bun:test";
import { detectSidecarAdoptionsFromImportFiles } from "./liveImportMerge";

describe("liveImportMerge sidecar inference", () => {
  test("detectSidecarAdoptionsFromImportFiles marks slots external when host configs exist", () => {
    const adoptions = detectSidecarAdoptionsFromImportFiles({
      "/opt/vpn-manager/test-hy2/config.yaml": "listen: 443\n",
      "/opt/vpn-manager/test-hy2-b/config.yaml": "listen: 16443\n",
      "/opt/vpn-manager/test-tuic/config.json": "{}",
      "/opt/vpn-manager/test-selfsteal/Caddyfile": ":8443",
      "/etc/vpn-relay/ruexit-awg.nft": "table inet filter { }",
    });
    expect(adoptions?.map((a) => a.slot).sort()).toEqual(["awg", "hy2", "hy2b", "selfsteal", "tuic"]);
    expect(adoptions?.every((a) => a.mode === "external")).toBe(true);
  });
});