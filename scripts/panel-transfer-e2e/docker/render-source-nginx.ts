#!/usr/bin/env bun
import { writeFileSync, mkdirSync } from "node:fs";
import {
  PANEL_NGINX_ENABLED_LINK,
  PANEL_NGINX_VHOST_PATH,
  SUBSCRIPTION_NGINX_VHOST_PATH,
  renderPanelNginxVhost,
  renderSubscriptionNginxVhost,
  shouldProvisionSubscriptionNginxVhost,
} from "../../../apps/server/src/panel/panelNginx";

function arg(name: string): string {
  const idx = process.argv.indexOf(name);
  if (idx < 0 || !process.argv[idx + 1]) {
    throw new Error(`missing ${name}`);
  }
  return process.argv[idx + 1]!;
}

const panelHost = arg("--panel-host");
const panelPort = Number(arg("--panel-port"));
const appPort = Number(arg("--app-port"));
const webSlug = arg("--web-slug");
const subBase = arg("--sub-base");
const panelCert = arg("--panel-cert");
const panelKey = arg("--panel-key");
const subCert = arg("--sub-cert");
const subKey = arg("--sub-key");

const panelConf = renderPanelNginxVhost({
  panelHost,
  panelPort,
  appPort,
  webBasePathSlug: webSlug,
  sslCertPath: panelCert,
  sslKeyPath: panelKey,
}).replace(/ ssl http2/g, " ssl");

mkdirSync("/etc/nginx/sites-available", { recursive: true });
mkdirSync("/etc/nginx/sites-enabled", { recursive: true });
mkdirSync("/etc/nginx/conf.d", { recursive: true });

writeFileSync(PANEL_NGINX_VHOST_PATH, panelConf, "utf8");
writeFileSync(PANEL_NGINX_ENABLED_LINK, panelConf, "utf8");

const defaultSite = `server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  # listen 443 ssl default_server;
  location / {
    return 404;
  }
}
`;
writeFileSync("/etc/nginx/sites-enabled/default", defaultSite, "utf8");

const subHost = "sub.example.test";
if (shouldProvisionSubscriptionNginxVhost({ subHost, panelHost, panelPort })) {
  const subConf = renderSubscriptionNginxVhost({
    subHost,
    appPort,
    sslCertPath: subCert,
    sslKeyPath: subKey,
    subscriptionBaseUrl: subBase,
  }).replace(/ ssl http2/g, " ssl");
  writeFileSync(SUBSCRIPTION_NGINX_VHOST_PATH, subConf, "utf8");
}