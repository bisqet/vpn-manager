import { describe, expect, test } from "bun:test";
import { defaultTcpConnect } from "./lightProbe";

describe("defaultTcpConnect", () => {
  test("accepts Bun.connect socket handler with data callback", async () => {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        open(sock) {
          sock.end();
        },
        data() {},
      },
    });
    const port = (server.port as number) ?? 0;
    const result = await defaultTcpConnect("127.0.0.1", port, 3000);
    server.stop();
    expect(result.ok).toBe(true);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });
});