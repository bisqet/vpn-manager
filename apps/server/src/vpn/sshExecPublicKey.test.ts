import { describe, expect, test } from "bun:test";
// @ts-expect-error TS7016 -- ssh2 has no bundled declarations in this workspace
import { Server as SshServer } from "ssh2";
import { buildSshExecUsingSpawn } from "./sshExec";
import { encodeSshKeyCredential, decodeSshCredential } from "./sshCredential";

const TEST_ED25519_PRIVATE_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACADvDQpFkLoaKpdDOwPMPBc34eFkGHv+RvciBbVy6x5LwAAAJA0IPS0NCD0
tAAAAAtzc2gtZWQyNTUxOQAAACADvDQpFkLoaKpdDOwPMPBc34eFkGHv+RvciBbVy6x5Lw
AAAEDMrBF/N9y+2HZMNENAewXqelRfidA/oIg71Susc955zgO8NCkWQuhoql0M7A8w8Fzf
h4WQYe/5G9yIFtXLrHkvAAAADXVidW50dUBjdXJzb3I=
-----END OPENSSH PRIVATE KEY-----
`;

describe("sshExec publickey auth", () => {
  test("sshExec connects when only publickey auth is enabled", async () => {
    const sshServer = new SshServer(
      { hostKeys: [TEST_ED25519_PRIVATE_KEY] },
      (client) => {
        client.on("authentication", (ctx) => {
          if (ctx.method === "publickey") {
            ctx.accept();
            return;
          }
          ctx.reject();
        });

        client.on("session", (accept) => {
          const session = accept();
          session.on("exec", (acceptExec) => {
            const stream = acceptExec();
            stream.write("ok-envelope\n");
            stream.exit(0);
            stream.end();
          });
        });
      },
    );

    const listenPort = await new Promise<number>((resolve, reject) => {
      sshServer.listen(0, "127.0.0.1", () => {
        const addr = sshServer.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("no port"));
          return;
        }
        resolve(addr.port);
      });
    });

    try {
      const envelope = encodeSshKeyCredential({ privateKey: TEST_ED25519_PRIVATE_KEY });
      const credential = decodeSshCredential(envelope);
      const exec = buildSshExecUsingSpawn();
      const res = await exec({
        host: "127.0.0.1",
        port: listenPort,
        user: "ubuntu",
        credential,
        remoteScript: 'echo "via-envelope"',
        timeoutMs: 15_000,
      });
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe("ok-envelope");
    } finally {
      sshServer.close();
    }
  });
});