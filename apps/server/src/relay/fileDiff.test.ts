import { describe, expect, test } from "bun:test";
import { diffFileMaps, diffHasFunctionalChanges, redactForDiff } from "./fileDiff";

describe("fileDiff redaction", () => {
  test("redacts base64 private_key values with padding", () => {
    const padded = "YWJjZGVmZ2hpamtsbW5vcHFyc3Q=";
    const json = `{"private_key":"${padded}","pre_shared_key":"cHNrMTIzNDU2Nzg5MA=="}`;
    const redacted = redactForDiff(json);
    expect(redacted).not.toContain(padded);
    expect(redacted).not.toContain("cHNrMTIzNDU2Nzg5MA==");
    expect(redacted).toContain('"***"');
  });

  test("cosmetic-only json key reorder does not count as functional", () => {
    const a = '{"b":1,"a":2}\n';
    const b = '{"a":2,"b":1}\n';
    const diff = diffFileMaps({ "/x.json": a }, { "/x.json": b });
    expect(diffHasFunctionalChanges(diff)).toBe(false);
  });
});