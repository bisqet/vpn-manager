import { describe, expect, test } from "bun:test";
import { diffFileMaps, diffHasChanges } from "./fileDiff";

test("diffFileMaps", () => {
  const d = diffFileMaps({ "/a": "1" }, { "/a": "2" });
  expect(diffHasChanges(d)).toBe(true);
  expect(d.find((x) => x.path === "/a")?.status).toBe("changed");
});