import type { NginxListenSslStyle } from "../../nginx/vpnManagerNginx";

/** Front-aware `listen` lines for nginx http vhosts that would otherwise bind public :443. */
export function renderFrontAwareHttpsListenLines(input: {
  frontEnabled: boolean;
  backendPort: number;
  includeIpv6?: boolean;
  listenSslStyle?: NginxListenSslStyle;
}): string {
  const style = input.listenSslStyle ?? "legacy_http2_on_listen";
  const http2OnListen = style === "legacy_http2_on_listen" ? " http2" : "";
  const proxy = input.frontEnabled ? " proxy_protocol" : "";
  const v4 = input.frontEnabled
    ? `listen 127.0.0.1:${input.backendPort} ssl${http2OnListen}${proxy};`
    : `listen 443 ssl${http2OnListen};`;
  const lines = [v4];
  if (input.includeIpv6 !== false) {
    lines.push(
      input.frontEnabled
        ? `listen [::1]:${input.backendPort} ssl${http2OnListen}${proxy};`
        : `listen [::]:443 ssl${http2OnListen};`,
    );
  }
  if (input.frontEnabled) {
    lines.unshift(
      "set_real_ip_from 127.0.0.1;",
      "set_real_ip_from ::1;",
      "real_ip_header proxy_protocol;",
    );
  }
  return lines.join("\n  ");
}