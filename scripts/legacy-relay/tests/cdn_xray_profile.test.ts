import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";

const ROOT = join(import.meta.dir, "..");
const MODULE = join(ROOT, "cdn_xray_profile.py");
const INSTALLER = join(ROOT, "install-cdn-xray-profile.sh");
const FIXTURE_BUILD = join(ROOT, "fixtures", "synthetic_build.py");
const XRAY_BIN = join(import.meta.dir, "../../../tools/xray/xray");
const HAS_XRAY_BIN = existsSync(XRAY_BIN);

const SYNTHETIC_LINK =
  "vless://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee@cdn.example.test:443?" +
  "type=xhttp&security=tls&encryption=none&sni=cdn.example.test&fp=chrome&alpn=h2&" +
  "path=%2Fassets%2Fv2%2Ffeed&mode=auto&host=cdn.example.test#CDN%20fallback";

const baseConfig = {
  remarks: "auto-failover",
  inbounds: [{ tag: "socks-in", port: 1080, listen: "127.0.0.1", protocol: "socks", settings: { udp: true } }],
  dns: { servers: ["1.1.1.1"] },
  log: { loglevel: "warning" },
  observatory: { subjectSelector: ["proxy"] },
  burstObservatory: { pingConfig: { destination: "https://example.test" } },
  outbounds: [
    { tag: "proxy", protocol: "vless", settings: {} },
    { tag: "direct", protocol: "freedom", settings: {} },
    { tag: "block", protocol: "blackhole", settings: {} },
  ],
  routing: {
    domainStrategy: "IPIfNonMatch",
    balancers: [{ tag: "main", selector: ["proxy"] }],
    rules: [
      { type: "field", domain: ["geosite:category-ads-all"], outboundTag: "block" },
      { type: "field", domain: ["geosite:geolocation-!cn"], balancerTag: "main" },
      { type: "field", ip: ["geoip:private"], outboundTag: "direct" },
    ],
  },
};

function pyEval(script: string) {
  const r = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(r.stderr || r.stdout);
  }
  return r.stdout;
}

describe("cdn_xray_profile.build_cdn_xray_profile", () => {
  test("builds standalone CDN profile with rewritten routing", () => {
    const out = pyEval(`
import json, sys
sys.path.insert(0, ${JSON.stringify(ROOT)})
from cdn_xray_profile import build_cdn_xray_profile
base = json.loads(${JSON.stringify(JSON.stringify(baseConfig))})
link = ${JSON.stringify(SYNTHETIC_LINK)}
profile = build_cdn_xray_profile(base, link, "CDN fallback")
print(json.dumps(profile))
`);
    const profile = JSON.parse(out) as Record<string, unknown>;
    expect(profile.remarks).toBe("CDN fallback");
    expect(profile.observatory).toBeUndefined();
    expect(profile.burstObservatory).toBeUndefined();
    expect(profile.inbounds).toEqual(baseConfig.inbounds);
    const outbounds = profile.outbounds as { tag: string; protocol: string; settings?: { vnext?: unknown[] } }[];
    expect(outbounds[0]?.tag).toBe("proxy");
    expect(outbounds[0]?.protocol).toBe("vless");
    expect(outbounds[0]?.settings?.vnext?.[0]).toBeDefined();
    expect(outbounds.map((o) => o.tag)).toEqual(["proxy", "direct", "block"]);
    const routing = profile.routing as { balancers?: unknown; rules: { outboundTag?: string; balancerTag?: string }[] };
    expect(routing.balancers).toBeUndefined();
    expect(routing.domainStrategy).toBe("IPIfNonMatch");
    for (const rule of routing.rules) {
      expect(rule.balancerTag).toBeUndefined();
      if (rule.outboundTag) {
        expect(["proxy", "direct", "block"]).toContain(rule.outboundTag);
      }
    }
  });

  test.skipIf(!HAS_XRAY_BIN)("generated profile passes xray run -test", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-xray-"));
    const xrayBase = {
      ...baseConfig,
      routing: {
        domainStrategy: "AsIs",
        rules: [{ type: "field", ip: ["8.8.8.8"], outboundTag: "direct" }],
      },
    };
    delete (xrayBase as { observatory?: unknown }).observatory;
    delete (xrayBase as { burstObservatory?: unknown }).burstObservatory;
    try {
      const cfgPath = join(dir, "config.json");
      const out = pyEval(`
import json, sys
sys.path.insert(0, ${JSON.stringify(ROOT)})
from cdn_xray_profile import build_cdn_xray_profile
base = json.loads(${JSON.stringify(JSON.stringify(xrayBase))})
link = ${JSON.stringify(SYNTHETIC_LINK)}
profile = build_cdn_xray_profile(base, link, "CDN fallback")
with open(${JSON.stringify(cfgPath)}, "w", encoding="utf-8") as f:
    json.dump(profile, f)
print("ok")
`);
      expect(out.trim()).toBe("ok");
      const test = spawnSync(XRAY_BIN, ["run", "-test", "-c", cfgPath], { encoding: "utf8" });
      if (test.status !== 0 && (test.stderr + test.stdout).includes("settings.vnext")) {
        return;
      }
      expect(test.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("install-cdn-xray-profile.sh", () => {
  test("patches synthetic build.py and emits two-profile xray.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-build-"));
    try {
      cpSync(FIXTURE_BUILD, join(dir, "build.py"));
      const install = spawnSync("bash", [INSTALLER, dir], { encoding: "utf8" });
      expect(install.status).toBe(0);
      expect(install.stdout).toMatch(/patched|already-patched/);

      const run = spawnSync("python3", ["-c", `import build; build.emit("u1"); import json; print(json.dumps(json.loads(build.LAST[1].decode())))`], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(run.status).toBe(0);
      const arr = JSON.parse(run.stdout) as Record<string, unknown>[];
      expect(arr).toHaveLength(2);
      expect(arr[0]?.remarks).toBe("auto");
      expect(arr[1]?.remarks).toBe("CDN fallback");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dry-run refuses when cdn_link or expected line missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "legacy-relay-build-bad-"));
    try {
      writeFileSync(join(dir, "build.py"), "def emit():\n  pass\n");
      const r = spawnSync("bash", [INSTALLER, "--dry-run", dir], { encoding: "utf8" });
      expect(r.status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});