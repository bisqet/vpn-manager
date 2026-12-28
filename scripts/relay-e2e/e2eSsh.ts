import type { DecodedSshCredential } from "../../apps/server/src/vpn/sshCredential";

export const E2E_DOCKER_SSH_CREDENTIAL: DecodedSshCredential = {
  kind: "password",
  password: "e2e",
};

export type E2eDockerSshConn = {
  host: string;
  port: number;
  user: string;
  credential: DecodedSshCredential;
};

export const E2E_ENTRY_DOCKER_SSH: E2eDockerSshConn = {
  host: "127.0.0.1",
  port: 10022,
  user: "root",
  credential: E2E_DOCKER_SSH_CREDENTIAL,
};

export const E2E_EXIT_DOCKER_SSH: E2eDockerSshConn = {
  host: "127.0.0.1",
  port: 10023,
  user: "root",
  credential: E2E_DOCKER_SSH_CREDENTIAL,
};