import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const REPO_ROOT = join(ROOT, "..", "..");
const XRAY_BIN = join(REPO_ROOT, "tools/xray/xray");
const HAS_XRAY_BIN = existsSync(XRAY_BIN);
const INSTALLER = join(ROOT, "install-cdn-xray-profile.sh");
const FIXTURE_BUILD = join(ROOT, "fixtures", "synthetic_build.py");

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

type Outbound = {
  tag: string;
  protocol: string;
  settings?: { vnext?: { address?: string; port?: number; users?: { id: string }[] }[] };
};

function assertProxyVnextShape(profile: Record<string, unknown>): Outbound["settings"] {
  const outbounds = profile.outbounds as Outbound[] | undefined;
  if (!Array.isArray(outbounds) || outbounds.length === 0) {
    throw new Error("profile.outbounds missing or empty");
  }
  const proxy = outbounds[0];
  if (proxy?.protocol !== "vless" || proxy.tag !== "proxy") {
    throw new Error("first outbound must be vless proxy");
  }
  const vnext = proxy.settings?.vnext;
  if (!Array.isArray(vnext) || vnext.length === 0) {
    throw new Error("expected settings.vnext on proxy outbound");
  }
  const hop = vnext[0];
  if (!hop?.address || hop.port == null || !hop.users?.[0]?.id) {
    throw new Error("settings.vnext[0] must include address, port, and user id");
  }
  return proxy.settings;
}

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
    assertProxyVnextShape(profile);
    const outbounds = profile.outbounds as Outbound[];
    expect(outbounds[0]?.tag).toBe("proxy");
    expect(outbounds[0]?.protocol).toBe("vless");
    const vnext = outbounds[0]?.settings?.vnext ?? [];
    expect(vnext[0]?.address).toBe("cdn.example.test");
    expect(vnext[0]?.users?.[0]?.id).toBe("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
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

  test.skipIf(!HAS_XRAY_BIN)("generated CDN profile passes xray run -test", () => {
    const xrayValidationBase = {
      ...baseConfig,
      observatory: undefined,
      burstObservatory: undefined,
      routing: {
        domainStrategy: "IPIfNonMatch",
        rules: [
          { type: "field", ip: ["10.0.0.0/8"], outboundTag: "direct" },
          { type: "field", domain: ["cdn.example.test"], outboundTag: "proxy" },
        ],
      },
    };
    const out = pyEval(`
import copy, json, sys, tempfile, os, subprocess
sys.path.insert(0, ${JSON.stringify(ROOT)})
from cdn_xray_profile import build_cdn_xray_profile
base = json.loads(${JSON.stringify(JSON.stringify(xrayValidationBase))})
link = ${JSON.stringify(SYNTHETIC_LINK)}
profile = build_cdn_xray_profile(base, link, "CDN fallback")
outbounds = profile.get("outbounds") or []
vnext = (outbounds[0].get("settings") or {}).get("vnext") if outbounds else None
if not vnext:
    raise SystemExit("expected settings.vnext on proxy outbound")

def for_xray_test(cfg):
    cfg = copy.deepcopy(cfg)
    for ob in cfg.get("outbounds") or []:
        if ob.get("protocol") != "vless":
            continue
        st = ob.get("settings") or {}
        hop_list = st.get("vnext")
        if not hop_list:
            continue
        hop = hop_list[0]
        user = (hop.get("users") or [{}])[0]
        ob["settings"] = {
            "address": hop["address"],
            "port": hop["port"],
            "id": user.get("id"),
            "encryption": user.get("encryption", "none"),
        }
    return cfg

path = tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False)
path.write(json.dumps(for_xray_test(profile)))
path.close()
bin = ${JSON.stringify(XRAY_BIN)}
proc = subprocess.run([bin, "run", "-test", "-c", path.name], capture_output=True, text=True)
os.unlink(path.name)
if proc.returncode != 0:
    raise SystemExit(proc.stderr or proc.stdout or "xray -test failed")
print("ok")
`);
    expect(out.trim()).toBe("ok");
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