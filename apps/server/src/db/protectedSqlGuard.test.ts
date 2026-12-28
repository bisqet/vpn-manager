import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const SRC_ROOT = join(import.meta.dir, "..");

const ALLOWED = new Set([
  "db/migrateSecretFields.ts",
  "db/migrateCdnEndpoints.ts",
  "db/migrateMgmtTunnels.ts",
  "db/migrateRelayTopology.ts",
  "db/vpnUserTokens.ts",
  "db/relaySubscriberSecrets.ts",
  "db/fieldCodec.ts",
  "cdnEndpoints/rowSecrets.ts",
  "cdnEndpoints/db.ts",
  "cdnEndpoints/schema.ts",
  "cdnEndpoints/dto.ts",
  "vpn/mgmtTunnelClientUuid.ts",
  "vpn/mgmtTunnelDb.ts",
  "crypto/fieldCipher.ts",
]);

const PATTERNS: { re: RegExp; label: string }[] = [
  { re: /subscription_token\s*=/i, label: "subscription_token assignment" },
  { re: /WHERE\s+subscription_token\s*=/i, label: "subscription_token WHERE" },
  { re: /relay_subscribers\.token/i, label: "relay_subscribers.token reference" },
  { re: /WHERE\s+token\s*=\s*\?/i, label: "token = ? WHERE (relay)" },
  { re: /links_b64_lines/i, label: "links_b64_lines" },
  { re: /xray_json/i, label: "xray_json" },
  { re: /singbox_json/i, label: "singbox_json" },
  { re: /clash_json/i, label: "clash_json" },
  { re: /amneziawg_config/i, label: "amneziawg_config" },
  { re: /SELECT\s+\*\s+FROM\s+(vpn_users|relay_subscribers|vpn_profile_mgmt_tunnels|cdn_endpoints)\b/i, label: "SELECT * on protected table" },
  { re: /edge_token_hex/i, label: "edge_token_hex" },
  { re: /vlessenc_server_decryption/i, label: "vlessenc_server_decryption" },
  { re: /client_uuid/i, label: "client_uuid" },
];

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules") continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkTsFiles(full, out);
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("protected SQL guard", () => {
  test("no raw protected-column SQL outside approved helpers", () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const rel = file.slice(SRC_ROOT.length + 1);
      if (ALLOWED.has(rel)) continue;
      const text = readFileSync(file, "utf8");
      for (const { re, label } of PATTERNS) {
        if (re.test(text)) {
          violations.push(`${rel}: ${label}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});