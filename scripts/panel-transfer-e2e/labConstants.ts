/** Shared lab constants (RFC 5737 / example.test only — not production). */

export const E2E_SSH_PASSWORD = "panel-e2e-test";
export const E2E_ADMIN_USER = "panel-e2e-admin";
export const E2E_ADMIN_PASS = "panel-e2e-admin-pass";
export const E2E_WEB_BASE_SLUG = "e2epanel";
export const E2E_SUBSCRIPTION_TOKEN = "e2e-sub-token-aaaaaaaaaaaa";
export const E2E_SUB_HOST = "sub.example.test";
export const E2E_SUB_BASE = "https://sub.example.test";

export const SOURCE = {
  dockerIp: "203.0.113.10",
  panelHost: "panel-source.example.test",
  panelPort: 2053,
  localHttpsPort: 12050,
  sshPort: 22210,
} as const;

export const STANDBY_TARGET = {
  dockerIp: "203.0.113.11",
  panelHost: "panel-standby.example.test",
  panelPort: 2053,
  localHttpsPort: 12053,
  sshPort: 22211,
} as const;

export const TRANSFER_TARGET = {
  dockerIp: "203.0.113.12",
  panelHost: "panel-transfer.example.test",
  panelPort: 2053,
  localHttpsPort: 12054,
  sshPort: 22212,
} as const;