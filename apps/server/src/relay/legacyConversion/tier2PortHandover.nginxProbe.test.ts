import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  assertTier2NginxProbeRecordAcceptable,
  renderProbeTier2ThroughNginxScript,
  tier2NginxProbeLooksLikeNginxErrorPage,
} from "./tier2PortHandover";

/** Pair-1 exit: healthy legacy xray XHTTP via nginx tier2 vhost. */
const HEALTHY_XRAY_404 = {
  httpCode: 404,
  bodyB64: "",
  headerLine: "",
} as const;

const NGINX_HTML_404_BODY =
  "<html>\r\n<head><title>404 Not Found</title></head>\r\n<body>\r\n<center><h1>404 Not Found</h1></center>\r\n<center>nginx</center>\r\n</body>\r\n</html>\r\n";

const NGINX_HTML_502_BODY =
  "<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<center>nginx</center>\r\n</body>\r\n</html>\r\n";

function installCurlFake(
  dir: string,
  opts: { code: number; body: string; hdr: string },
): void {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
hdr=""
body=""
while [ $# -gt 0 ]; do
  case "$1" in
    -D) hdr="$2"; shift 2;;
    -o) body="$2"; shift 2;;
    -w) shift 2;;
    *) shift;;
  esac
done
printf '%s' "${opts.body.replace(/'/g, `'\\''`)}" > "$body"
printf '%s\\n' "${opts.hdr.replace(/'/g, `'\\''`)}" > "$hdr"
printf '%s' "${opts.code}"
exit 0
`,
  );
  chmodSync(join(bin, "curl"), 0o755);
}

function runProbeScript(script: string, dir: string): { code: number | null; stderr: string } {
  const r = spawnSync("bash", ["-c", script.replace(/^#!\/bin\/bash\n/, "")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH ?? ""}` },
  });
  return { code: r.status, stderr: r.stderr ?? "" };
}

describe("tier2 nginx probe record/verify", () => {
  test("accepts healthy xray 404 with empty body and no Content-Type", () => {
    const baseline = { path: "/cdn-cgi/trace", ...HEALTHY_XRAY_404 };
    expect(tier2NginxProbeLooksLikeNginxErrorPage(baseline.bodyB64, baseline.headerLine)).toBe(false);
    expect(() => assertTier2NginxProbeRecordAcceptable(baseline)).not.toThrow();
    const dir = mkdtempSync("/tmp/tier2-ng-record-");
    installCurlFake(dir, { code: 404, body: "", hdr: "" });
    const script = renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "record");
    expect(runProbeScript(script, dir).code).toBe(0);
  });

  test("rejects nginx HTML 404 and 502 on record", () => {
    expect(
      tier2NginxProbeLooksLikeNginxErrorPage(
        Buffer.from(NGINX_HTML_404_BODY.slice(0, 96), "utf8").toString("base64"),
        "content-type: text/html",
      ),
    ).toBe(true);
    expect(() =>
      assertTier2NginxProbeRecordAcceptable({
        path: "/cdn-cgi/trace",
        httpCode: 404,
        bodyB64: Buffer.from(NGINX_HTML_404_BODY.slice(0, 96), "utf8").toString("base64"),
        headerLine: "content-type: text/html",
      }),
    ).toThrow(/nginx error page/i);

    const dir = mkdtempSync("/tmp/tier2-ng-bad-");
    installCurlFake(dir, {
      code: 404,
      body: NGINX_HTML_404_BODY,
      hdr: "content-type: text/html",
    });
    const bad404 = runProbeScript(
      renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "record"),
      dir,
    );
    expect(bad404.code).not.toBe(0);

    installCurlFake(dir, {
      code: 502,
      body: NGINX_HTML_502_BODY,
      hdr: "content-type: text/html",
    });
    const bad502 = runProbeScript(
      renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "record"),
      dir,
    );
    expect(bad502.code).not.toBe(0);
  });

  test("verify requires exact code, body prefix, and Content-Type line", () => {
    const baseline = { path: "/cdn-cgi/trace", ...HEALTHY_XRAY_404 };
    const dir = mkdtempSync("/tmp/tier2-ng-verify-");
    installCurlFake(dir, { code: 404, body: "", hdr: "" });
    const ok = runProbeScript(
      renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "verify", baseline),
      dir,
    );
    expect(ok.code).toBe(0);

    installCurlFake(dir, {
      code: 404,
      body: NGINX_HTML_404_BODY,
      hdr: "content-type: text/html",
    });
    const htmlMismatch = runProbeScript(
      renderProbeTier2ThroughNginxScript(2083, "exit.example.test", "/cdn-cgi/trace", "verify", baseline),
      dir,
    );
    expect(htmlMismatch.code).not.toBe(0);
  });
});