import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { refreshSubscriptionCacheAll } from "./subscriptionCache";
import { renderPanelSubscriptionCacheServerPy } from "./subscriptionCacheServerPy";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import { subscriptionCacheTokenDirKey } from "./subscriptionCacheTokenKey";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
  seedRelaySubscriber,
  seedVpnUser,
} from "../testHelpers/protectedSeed";

const masterKey = DEFAULT_TEST_MASTER_KEY;
const token = "cccccccc-cccc-4ccc-8ddd-eeeeeeeeeeee";

function pickFreePort(): number {
  const proc = spawnSync("python3", ["-c", "import socket;s=socket.socket();s.bind(('127.0.0.1',0));print(s.getsockname()[1]);s.close()"], {
    encoding: "utf8",
  });
  return Number(proc.stdout.trim());
}

describe("subscription cache integration", () => {
  test(
    "cache server honours ?format= and serves while panel is unused",
    async () => {
      const db = new Database(":memory:");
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

      const root = mkdtempSync(join(tmpdir(), "subcache-int-"));
      await refreshSubscriptionCacheAll(db, masterKey, { root, throwOnError: true });
      const port = pickFreePort();
      const scriptPath = join(root, "subcache-server.py");
      writeFileSync(scriptPath, renderPanelSubscriptionCacheServerPy({ root: join(root, "current"), listenPort: port }));
      chmodSync(scriptPath, 0o755);

      const server = Bun.spawn(["python3", scriptPath], {
        stdout: "ignore",
        stderr: "pipe",
      });
      await Bun.sleep(500);

      const rawRes = await fetch(
        `http://127.0.0.1:${port}/sub/${token}?format=raw`,
        { headers: { "User-Agent": "curl/8.0" } },
      );
      expect(rawRes.status).toBe(200);
      const liveRaw = await renderUnifiedUserSubscription({
        db,
        masterKey,
        token,
        formatParam: "raw",
      });
      expect(await rawRes.text()).toBe(liveRaw!.body);

      const nekoRes = await fetch(`http://127.0.0.1:${port}/sub/${token}`, {
        headers: { "User-Agent": "Nekoray/1.0" },
      });
      expect(nekoRes.status).toBe(200);
      expect(nekoRes.headers.get("routing")).toBeNull();

      const throneRes = await fetch(`http://127.0.0.1:${port}/sub/${token}`, {
        headers: { "User-Agent": "Throne/1.4.1" },
      });
      expect(throneRes.status).toBe(200);
      expect(throneRes.headers.get("routing")).not.toBeNull();

      const expiredDir = join(root, "current", subscriptionCacheTokenDirKey(token));
      const metaPath = join(expiredDir, "meta.json");
      writeFileSync(metaPath, JSON.stringify({ enabled: true, expire_at: 1, limit_blocked: false }));
      const expiredRes = await fetch(`http://127.0.0.1:${port}/sub/${token}`, {
        headers: { "User-Agent": "v2rayN/6.42" },
      });
      expect(expiredRes.status).toBe(404);

      server.kill();
    },
    20_000,
  );
});