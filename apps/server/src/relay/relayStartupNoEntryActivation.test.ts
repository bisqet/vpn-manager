import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("server startup does not activate entry termination", () => {
  test("index/bootstrap does not import entry termination apply", () => {
    const serverSrc = join(import.meta.dir, "..");
    const indexTs = readFileSync(join(serverSrc, "index.ts"), "utf8");
    expect(indexTs).not.toContain("applyEntryTermination");
    expect(indexTs).not.toContain("relayEntryTerminationApply");
  });

  test("migrate module does not call entry termination apply", () => {
    const migrateDir = join(import.meta.dir, "../db");
    const files = ["migrate.ts", "migrateRoutingTerminationMode.ts"];
    for (const f of files) {
      const raw = readFileSync(join(migrateDir, f), "utf8");
      expect(raw).not.toContain("applyEntryTermination");
    }
  });
});