import type { Database } from "bun:sqlite";
import { getHostSni443Front } from "./hostSni443Db";

export type Sni443FrontOpts = { enabled: boolean; backendPort: number };

/** Front state for nginx vhost renderers on a given entry/profile host. */
export function sni443FrontOptsForProfile(db: Database, profileId: number): Sni443FrontOpts | undefined {
  const front = getHostSni443Front(db, profileId);
  if (!front?.enabled) return undefined;
  return { enabled: true, backendPort: front.https_backend_port };
}