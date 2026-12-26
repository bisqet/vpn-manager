import type { Database } from "bun:sqlite";
import { migratePerHopRoutingIfNeeded } from "./migratePerHopRouting";
import { migrateRoutingDefaultActionsIfNeeded } from "./migrateRoutingDefaultActions";
import { migrateVpnProfile3xUiIfNeeded } from "./migrateVpnProfile3xUi";
import { migrateVpnProfileXuiPanelPortIfNeeded } from "./migrateVpnProfileXuiPanelPort";
import { migrateVpnProfilePanelReachabilityIfNeeded } from "./migrateVpnProfilePanelReachability";
import { migrateVpnProfileServerStatusIfNeeded } from "./migrateVpnProfileServerStatus";
import { migrateVpnProfileOperationalStatusIfNeeded } from "./migrateVpnProfileOperationalStatus";
import { migrateRelayTopologyIfNeeded } from "./migrateRelayTopology";
import { migrateVpnUsersIfNeeded } from "./migrateVpnUsers";
import { migrateUserTrafficStatsIfNeeded } from "./migrateUserTrafficStats";
import { migrateSecurityHardeningIfNeeded } from "./migrateSecurityHardening";
import { migrateDiscordMonitoringIfNeeded } from "./migrateDiscordMonitoring";
import { migrateMgmtTunnelsIfNeeded } from "./migrateMgmtTunnels";
import { migrateObservabilityIfNeeded } from "./migrateObservability";
import { migrateChainEnabledRelayProfilesIfNeeded } from "./migrateChainEnabledRelayProfiles";
import { migrateHostPortAllocationsIfNeeded } from "./migrateHostPortAllocations";
import schema from "./schema.sql" with { type: "text" };

export function migrate(db: Database): void {
  db.exec(schema);
  migrateDiscordMonitoringIfNeeded(db);
  migrateRelayTopologyIfNeeded(db);
  migrateVpnUsersIfNeeded(db);
  migrateUserTrafficStatsIfNeeded(db);
  migratePerHopRoutingIfNeeded(db);
  migrateRoutingDefaultActionsIfNeeded(db);
  migrateVpnProfileOperationalStatusIfNeeded(db);
  migrateVpnProfile3xUiIfNeeded(db);
  migrateVpnProfileXuiPanelPortIfNeeded(db);
  migrateVpnProfilePanelReachabilityIfNeeded(db);
  migrateVpnProfileServerStatusIfNeeded(db);
  migrateSecurityHardeningIfNeeded(db);
  migrateMgmtTunnelsIfNeeded(db);
  migrateObservabilityIfNeeded(db);
  migrateChainEnabledRelayProfilesIfNeeded(db);
  migrateHostPortAllocationsIfNeeded(db);
}
