import { describe, expect, test } from "bun:test";
import { renderExitSidecarInstallScript } from "./relaySidecarInstall";
import { HYSTERIA_PIN } from "./sidecarPins";

describe("relaySidecarInstall", () => {
  test("install script pins hysteria url and checksum", () => {
    const sh = renderExitSidecarInstallScript();
    expect(sh).toContain(HYSTERIA_PIN.downloadUrl);
    expect(sh).toContain(HYSTERIA_PIN.sha256Hex);
    expect(sh).toContain("/usr/local/bin/hysteria");
  });
});