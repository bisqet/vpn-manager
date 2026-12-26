import type { Database } from "bun:sqlite";
import {
  resolveEffectiveBackboneNetworkMode,
  type EffectiveBackboneNetworkMode,
  type NetworkEnvironment,
} from "../vpn/networkEnvironment";
import type { RelayPairConfig } from "./types";

type ProfileEnvRow = { network_environment: string };

function loadProfileNetworkEnv(db: Database, profileId: number): NetworkEnvironment {
  const row = db
    .query<ProfileEnvRow, [number]>(`SELECT network_environment FROM vpn_profiles WHERE id = ?`)
    .get(profileId);
  const raw = row?.network_environment ?? "auto";
  if (raw === "free" || raw === "censored" || raw === "auto") return raw;
  return "auto";
}

export function resolvePairEffectiveBackboneMode(
  db: Database,
  entryProfileId: number,
  exitProfileId: number,
  config: Pick<RelayPairConfig, "backboneNetworkMode">,
): EffectiveBackboneNetworkMode {
  const entryEnv = loadProfileNetworkEnv(db, entryProfileId);
  const exitEnv = loadProfileNetworkEnv(db, exitProfileId);
  const override = config.backboneNetworkMode ?? "inherit";
  return resolveEffectiveBackboneNetworkMode(entryEnv, exitEnv, override);
}