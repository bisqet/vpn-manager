import { expect, test } from "bun:test";
import { renderExitSubsBuildScript, renderExitSubsUsersJson } from "./relaySubsExitSync";

test("subs exit sync scripts", () => {
  expect(renderExitSubsBuildScript()).toContain("bundle.tar.gz");
  expect(renderExitSubsUsersJson([{ displayName: "a", token: "t".repeat(20) }])).toContain("users");
});