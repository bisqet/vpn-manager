import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  parseNginxPanelHostPort,
  readPanelIdentityFile,
  writePanelIdentityFile,
} from "./panelIdentity";

describe("panelIdentity", () => {
  test("parseNginxPanelHostPort reads listen port and first server_name", () => {
    const text = `
server {
  listen 2053 ssl http2;
  server_name panel-source.example.test _;
}
`;
    expect(parseNginxPanelHostPort(text)).toEqual({
      host: "panel-source.example.test",
      port: 2053,
    });
  });

  test("write and read panel identity round-trip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-id-"));
    const path = join(dir, "panel-identity.json");
    await writePanelIdentityFile(
      { panelUrl: "https://panel.example.test:2053/e2e/", profileId: 3 },
      path,
    );
    const read = await readPanelIdentityFile(path);
    expect(read?.panelUrl).toBe("https://panel.example.test:2053/e2e/");
    expect(read?.profileId).toBe(3);
  });

  test("readPanelIdentityFile rejects invalid JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "panel-id-bad-"));
    const path = join(dir, "panel-identity.json");
    writeFileSync(path, "not json");
    expect(await readPanelIdentityFile(path)).toBeNull();
  });
});