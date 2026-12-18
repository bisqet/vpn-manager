import { requestPathToRelative, safeStaticFilePath } from "./staticPath";

export { requestPathToRelative, safeStaticFilePath };

export function injectSpaBasePath(html: string, webBasePathSlug: string): string {
  const prefix = webBasePathSlug === "" ? "/" : `/${webBasePathSlug}/`;
  const baseTag = `<base href="${prefix}">`;
  const script = `<script>window.__VPN_MANAGER_BASE_PATH__=${JSON.stringify(prefix)};</script>`;
  if (html.includes("<head>")) {
    return html.replace("<head>", `<head>\n    ${baseTag}\n    ${script}`);
  }
  return `${baseTag}\n${script}\n${html}`;
}