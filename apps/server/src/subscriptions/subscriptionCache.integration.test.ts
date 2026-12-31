import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { refreshSubscriptionCacheAll } from "./subscriptionCache";
import { renderPanelSubscriptionCacheServerPy } from "./subscriptionCacheServerPy";
import { renderUnifiedUserSubscription } from "../users/unifiedSubscription";
import {
  DEFAULT_TEST_MASTER_KEY,
  prepareProtectedDb,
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
    "cache server serves 200 while panel route is not used",
    async () => {
    const db = new Database(":memory:");
    prepareProtectedDb(db, masterKey);
    seedVpnUser(db, { id: "u-int", name: "Integration", subscriptionToken: token });

    const root = mkdtempSync(join(tmpdir(), "subcache-int-"));
    await refreshSubscriptionCacheAll(db, masterKey, { root });
    const port = pickFreePort();
    const scriptPath = join(root, "subcache-server.py");
    writeFileSync(scriptPath, renderPanelSubscriptionCacheServerPy({ root: join(root, "current"), listenPort: port }));
    chmodSync(scriptPath, 0o755);

    const server = Bun.spawn(["python3", scriptPath], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await Bun.sleep(500);

    const res = await fetch(`http://127.0.0.1:${port}/sub/${token}`, {
      headers: { "User-Agent": "v2rayN/6.42" },
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    const live = await renderUnifiedUserSubscription({
      db,
      masterKey,
      token,
      userAgent: "v2rayN/6.42",
    });
    expect(body).toBe(live!.body);
    expect(res.headers.get("vary")).toBe("User-Agent");

    server.kill();
    },
    15_000,
  );
});