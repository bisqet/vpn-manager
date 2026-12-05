import { describe, expect, test } from "bun:test";
import { diffFileMaps, diffHasFunctionalChanges } from "./fileDiff";

describe("fileDiff nginx", () => {
  test("directive order only in server block is cosmetic", () => {
    const a = `server {
  listen 8443 ssl;
  server_name _;
  location /sub/ { proxy_pass http://127.0.0.1:8790; }
}
`;
    const b = `server {
  server_name _;
  listen 8443 ssl;
  location /sub/ { proxy_pass http://127.0.0.1:8790; }
}
`;
    const diff = diffFileMaps(
      { "/etc/nginx/conf.d/vpn-subs.conf": a },
      { "/etc/nginx/conf.d/vpn-subs.conf": b },
    );
    expect(diffHasFunctionalChanges(diff)).toBe(false);
  });
});