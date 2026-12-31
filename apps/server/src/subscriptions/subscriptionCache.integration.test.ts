import { beforeAll, afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { refreshSubscriptionCacheAll } from "./subscriptionCache";
import { renderPanelSubscriptionCacheServerPy } from "./subscriptionCacheServerPy";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
  seedVpnUser,
} from "../testHelpers/protectedSeed";

const masterKey = DEFAULT_TEST_MASTER_KEY;
const token = "cccccccc-cccc-4ccc-8ddd-eeeeeeeeeeee";

const FORMAT_PARAMS: (string | null)[] = [
  null,
  "raw",
  "b64",
  "base64",
  "sub",
  "links",
  "v2rayn",
  "json",
  "xray",
  "clash",
  "yaml",
  "singbox",
  "sing-box",
  "hiddify",
  "throne-routing",
];

const USER_AGENTS = [
  "Nekoray/1.0",
  "Throne/1.4.1",
  "v2rayN/6.42",
  "curl/8.0",
  "clash-verge/v2",
  "HiddifyNext/1.0",
  "SFI/1.0 sing-box",
];

function pickFreePort(): number {
  const proc = spawnSync(
    "python3",
    [
      "-c",
      "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1]);s.close()",
    ],
    { encoding: "utf8" },
  );
  return Number(proc.stdout.trim());
}

function seedIntegrationDb(db: Database): void {
  prepareProtectedDb(db, masterKey);
  seedVpnUser(db, { id: "u-int", name: "Integration", subscriptionToken: token });
  db.query("INSERT INTO chains (id, name) VALUES (1, 'c1')").run();
  db.query(
    `INSERT INTO vpn_profiles (id, label, host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce)
     VALUES (1, 'entry', 'entry.test', 22, 'root', x'00', x'00'), (2, 'exit', 'exit.test', 22, 'root', x'00', x'00')`,
  ).run();
  db.query(
    `INSERT INTO relay_pairs (id, name, entry_profile_id, exit_profile_id, config_json, secrets_ciphertext, secrets_nonce)
     VALUES (1, 'pair', 1, 2, '{}', NULL, NULL)`,
  ).run();
  const line = "vless://aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee@example.test:443?type=tcp#t";
  seedRelaySubscriber(db, {
    id: 9,
    relayPairId: 1,
    displayName: "Integration",
    token: "subtok0123456789abcd",
    linksB64Lines: Buffer.from(line, "utf8").toString("base64"),
  });
  db.query(
    `INSERT INTO vpn_user_chains (user_id, chain_id, relay_subscriber_id) VALUES ('u-int', 1, 9)`,
  ).run();
}

describe("subscription cache integration", () => {
  let prevCache: string | undefined;
  let prevDir: string | undefined;

  beforeAll(() => {
    prevCache = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    prevDir = process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR;
    process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = "1";
  });

  afterAll(() => {
    if (prevCache === undefined) delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE;
    else process.env.VPN_MANAGER_SUBSCRIPTION_CACHE = prevCache;
    if (prevDir === undefined) delete process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR;
    else process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR = prevDir;
  });

  test(
    "fallback server matches live route for format aliases x User-Agent",
    async () => {
      const db = new Database(":memory:");
      seedIntegrationDb(db);

      const root = mkdtempSync(join(tmpdir(), "subcache-int-"));
      process.env.VPN_MANAGER_SUBSCRIPTION_CACHE_DIR = root;
      await refreshSubscriptionCacheAll(db, masterKey, { root, throwOnError: true });
      const port = pickFreePort();
      const scriptPath = join(root, "subcache-server.py");
      writeFileSync(
        scriptPath,
        renderPanelSubscriptionCacheServerPy({ root: join(root, "current"), listenPort: port }),
      );
      chmodSync(scriptPath, 0o755);

      const server = Bun.spawn(["python3", scriptPath], {
        stdout: "ignore",
        stderr: "pipe",
      });
      await Bun.sleep(500);

      for (const ua of USER_AGENTS) {
        for (const formatParam of FORMAT_PARAMS) {
          const live = await renderUnifiedUserSubscription({
            db,
            masterKey,
            token,
            userAgent: ua,
            formatParam,
          });
          if (!live) continue;

          const q = formatParam ? `?format=${encodeURIComponent(formatParam)}` : "";
          const cacheRes = await fetch(`http://127.0.0.1:${port}/sub/${token}${q}`, {
            headers: { "User-Agent": ua },
          });
          expect(cacheRes.status).toBe(200);
          const cacheBody = await cacheRes.text();
          expect(cacheBody).toBe(live.body);

          const liveRouting = live.headers.routing ?? live.headers.Routing;
          const cacheRouting = cacheRes.headers.get("routing");
          expect(cacheRouting).toBe(liveRouting ?? null);
        }
      }

      const throneRawRes = await fetch(`http://127.0.0.1:${port}/sub/${token}?format=raw`, {
        headers: { "User-Agent": "Throne/1.4.1" },
      });
      expect(throneRawRes.status).toBe(200);
      expect(throneRawRes.headers.get("routing")).not.toBeNull();

      const routingOnlyRes = await fetch(
        `http://127.0.0.1:${port}/sub/${token}?format=throne-routing`,
        { headers: { "User-Agent": "curl/8.0" } },
      );
      expect(routingOnlyRes.status).toBe(200);
      expect(routingOnlyRes.headers.get("routing")).toBeNull();

      server.kill();
    },
    60_000,
  );
});