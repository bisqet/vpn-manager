import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "./migrate";
import {
  attachFieldCodec,
  decodeProtectedColumn,
  encodeProtectedColumn,
  hashTokenForLookup,
} from "./fieldCodec";
import { findVpnUserIdBySubscriptionToken } from "./vpnUserTokens";
import {
  findRelaySubscriberIdByPairAndToken,
  findRelaySubscriberIdByToken,
} from "./relaySubscriberSecrets";

const masterKey = new Uint8Array(32).fill(11);

describe("fieldCodec fail-closed", () => {
  test("encode/decode/hash throw when codec is not attached", () => {
    const db = new Database(":memory:");
    migrate(db);
    expect(() => encodeProtectedColumn(db, "vpn_users.subscription_token", "t")).toThrow(
      /field codec is not attached/i,
    );
    expect(() =>
      decodeProtectedColumn(db, "vpn_users.subscription_token", "enc:v1:abc"),
    ).toThrow(/field codec is not attached/i);
    expect(() => hashTokenForLookup(db, "t")).toThrow(/field codec is not attached/i);
  });

  test("token lookups throw when codec is not attached", () => {
    const db = new Database(":memory:");
    migrate(db);
    expect(() => findVpnUserIdBySubscriptionToken(db, "t")).toThrow(
      /field codec is not attached/i,
    );
    expect(() => findRelaySubscriberIdByToken(db, "t")).toThrow(
      /field codec is not attached/i,
    );
    expect(() => findRelaySubscriberIdByPairAndToken(db, 1, "t")).toThrow(
      /field codec is not attached/i,
    );
  });

  test("round-trip works with codec attached", () => {
    const db = new Database(":memory:");
    migrate(db);
    attachFieldCodec(db, masterKey);
    const enc = encodeProtectedColumn(db, "vpn_users.subscription_token", "plain-token")!;
    expect(decodeProtectedColumn(db, "vpn_users.subscription_token", enc)).toBe("plain-token");
    expect(hashTokenForLookup(db, "plain-token")).toMatch(/^[a-f0-9]+$/);
  });
});