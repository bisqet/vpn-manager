import { expect, test, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { migrate } from "./migrate";
import { getAppSettings, patchAppSettings, putTestAppSettings } from "./appSettings";

let db: Database;

beforeEach(() => {
  db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  migrate(db);
});

test("getAppSettings bootstraps from env when row missing", () => {
  process.env.ACME_EMAIL = "  seed@example.com  ";
  process.env.VPN_SSH_ENABLED = "true";
  process.env.SSH_KNOWN_HOSTS_FILE = "/tmp/kh";
  const s = getAppSettings(db);
  expect(s.acmeEmail).toBe("seed@example.com");
  expect(s.vpnSshEnabled).toBe(true);
  expect(s.sshKnownHostsFile).toBe("/tmp/kh");
  delete process.env.ACME_EMAIL;
  delete process.env.VPN_SSH_ENABLED;
  delete process.env.SSH_KNOWN_HOSTS_FILE;
});

test("patchAppSettings allows live SSH with empty ACME email", () => {
  putTestAppSettings(db, { acmeEmail: "", vpnSshEnabled: false, sshKnownHostsFile: null });
  const after = patchAppSettings(db, { vpnSshEnabled: true });
  expect(after.vpnSshEnabled).toBe(true);
  expect(after.acmeEmail).toBe("");
});

test("patchAppSettings happy path updates a field and updatedAt changes", async () => {
  putTestAppSettings(db, {
    acmeEmail: "a@b.co",
    vpnSshEnabled: false,
    sshKnownHostsFile: null,
  });
  const before = getAppSettings(db);
  await Bun.sleep(5);
  const after = patchAppSettings(db, { acmeEmail: "  new@example.com  " });
  expect(after.acmeEmail).toBe("new@example.com");
  expect(after.updatedAt).not.toBe(before.updatedAt);
});

test("normalizeSubscriptionBaseUrl validates and normalizes origins", async () => {
  const { normalizeSubscriptionBaseUrl } = await import("./appSettings");
  expect(normalizeSubscriptionBaseUrl("")).toBe("");
  expect(normalizeSubscriptionBaseUrl("   ")).toBe("");
  expect(normalizeSubscriptionBaseUrl("https://sub.example.test/")).toBe("https://sub.example.test");
  expect(normalizeSubscriptionBaseUrl("https://sub.example.test:443")).toBe("https://sub.example.test");
  expect(normalizeSubscriptionBaseUrl("https://sub.example.test:8443/")).toBe("https://sub.example.test:8443");
  expect(normalizeSubscriptionBaseUrl("http://sub.example.test:8080")).toBe("http://sub.example.test:8080");
  expect(() => normalizeSubscriptionBaseUrl("sub.example.test")).toThrow();
  expect(() => normalizeSubscriptionBaseUrl("ftp://sub.example.test")).toThrow();
  expect(() => normalizeSubscriptionBaseUrl("https://sub.example.test/sub")).toThrow();
  expect(() => normalizeSubscriptionBaseUrl("https://sub.example.test?a=1")).toThrow();
  expect(() => normalizeSubscriptionBaseUrl("https://user:pass@sub.example.test")).toThrow();
});

test("subscriptionBaseUrl DB override takes precedence over PUBLIC_SUBSCRIPTION_BASE_URL env and falls back when cleared", () => {
  const prev = process.env.PUBLIC_SUBSCRIPTION_BASE_URL;
  try {
    process.env.PUBLIC_SUBSCRIPTION_BASE_URL = "https://env-sub.example.test/";
    putTestAppSettings(db, { acmeEmail: "", vpnSshEnabled: false, sshKnownHostsFile: null });
    const fromEnv = getAppSettings(db);
    expect(fromEnv.subscriptionBaseUrl).toBe("");
    expect(fromEnv.effectiveSubscriptionBaseUrl).toBe("https://env-sub.example.test");
    expect(fromEnv.subscriptionBaseUrlSource).toBe("env");

    const fromDb = patchAppSettings(db, { subscriptionBaseUrl: "https://db-sub.example.test:8443/" });
    expect(fromDb.subscriptionBaseUrl).toBe("https://db-sub.example.test:8443");
    expect(fromDb.effectiveSubscriptionBaseUrl).toBe("https://db-sub.example.test:8443");
    expect(fromDb.subscriptionBaseUrlSource).toBe("database");

    const cleared = patchAppSettings(db, { subscriptionBaseUrl: "" });
    expect(cleared.subscriptionBaseUrl).toBe("");
    expect(cleared.effectiveSubscriptionBaseUrl).toBe("https://env-sub.example.test");
    expect(cleared.subscriptionBaseUrlSource).toBe("env");

    delete process.env.PUBLIC_SUBSCRIPTION_BASE_URL;
    const none = getAppSettings(db);
    expect(none.effectiveSubscriptionBaseUrl).toBe("");
    expect(none.subscriptionBaseUrlSource).toBe("none");
  } finally {
    if (prev === undefined) delete process.env.PUBLIC_SUBSCRIPTION_BASE_URL;
    else process.env.PUBLIC_SUBSCRIPTION_BASE_URL = prev;
  }
});
