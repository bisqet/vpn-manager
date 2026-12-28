import type { Database } from "bun:sqlite";
import { decryptSshCredential } from "../vpn/sshCredential";
import {
  buildProfileSshTarget,
  execSshWithMgmtTunnelFallback,
  resolveProfileSshEndpoint,
} from "../vpn/mgmtTunnelTransport";
import type { SshExecFn } from "../vpn/sshExec";
import { ensureChainSegmentMetricRows, listChainTunnelSegments } from "./chainSegmentList";
import { ingestJournalSection, loadObservabilityJournalState } from "./onChainCursorStore";
import { buildJournalReadSection, parseDelimitedSections } from "./onChainJournalScript";
import { CHAIN_HOP_ON_CHAIN_UNITS } from "./onChainLogSources";
import { parseOnChainLogBatch } from "./onChainLogParser";
import { recordChainSegmentOnChainDelta } from "./onChainRecord";
import { isPrimaryPanel } from "../panel/controlPlaneDb";

type HopRow = {
  chain_id: number;
  position: number;
  vpn_profile_id: number;
  hop_count: number;
};

function listChainHops(db: Database): HopRow[] {
  return db
    .query<HopRow, []>(
      `SELECT ch.chain_id, ch.position, ch.vpn_profile_id,
              (SELECT COUNT(*) FROM chain_hops ch2 WHERE ch2.chain_id = ch.chain_id) AS hop_count
       FROM chain_hops ch
       ORDER BY ch.chain_id ASC, ch.position ASC`,
    )
    .all();
}

export async function syncChainHopOnChainLogs(
  db: Database,
  masterKey: Uint8Array,
  sshExec: SshExecFn,
): Promise<{ hops: number; updatedSegments: number }> {
  if (!isPrimaryPanel(db)) {
    return { hops: 0, updatedSegments: 0 };
  }
  const segments = listChainTunnelSegments(db);
  ensureChainSegmentMetricRows(db, segments);
  const hops = listChainHops(db);
  const nowMs = Date.now();
  let hopProbes = 0;
  let updatedSegments = 0;

  for (const hop of hops) {
    if (hop.hop_count < 2) continue;

    const row = db
      .query<
        {
          host: string;
          ssh_port: number;
          ssh_user: string;
          ssh_password_ciphertext: Uint8Array;
          ssh_password_nonce: Uint8Array;
        },
        [number]
      >(
        `SELECT host, ssh_port, ssh_user, ssh_password_ciphertext, ssh_password_nonce
         FROM vpn_profiles WHERE id = ?`,
      )
      .get(hop.vpn_profile_id);
    if (!row) continue;

    const credential = await decryptSshCredential(
      masterKey,
      row.ssh_password_ciphertext,
      row.ssh_password_nonce,
    );
    const endpoint = await resolveProfileSshEndpoint(db, hop.vpn_profile_id, {
      host: row.host,
      port: row.ssh_port,
    });
    const conn = buildProfileSshTarget(endpoint, {
      host: row.host,
      port: row.ssh_port,
      user: row.ssh_user,
      credential,
    });

    const sectionKey = `onchain_chain_${hop.chain_id}_hop_${hop.position}`;
    const sourceKey = `chain:${hop.chain_id}:hop:${hop.position}`;
    const state = loadObservabilityJournalState(db, sourceKey);
    const script = buildJournalReadSection({
      sectionKey,
      units: CHAIN_HOP_ON_CHAIN_UNITS,
      cursor: state.journalCursor,
    });

    try {
      const res = await execSshWithMgmtTunnelFallback(sshExec, conn, {
        remoteScript: script,
        timeoutMs: 25_000,
      });
      hopProbes += 1;
      const sections = parseDelimitedSections(res.stdout);
      const { newLines } = ingestJournalSection({
        db,
        sourceKey,
        logBody: sections[sectionKey] ?? "",
        cursorBody: sections[`${sectionKey}_cursor`] ?? "",
      });

      const lastSegmentIndex = hop.hop_count - 2;
      const exitSegIndex = lastSegmentIndex;
      const delta = parseOnChainLogBatch(
        newLines.join("\n"),
        {
          engine: "xray",
          chainId: hop.chain_id,
          hopPosition: hop.position,
          hopCount: hop.hop_count,
          requireAuthentication: true,
        },
        { chainExitSegmentIndex: exitSegIndex },
      );

      const segmentsForHop =
        hop.position === hop.hop_count - 1
          ? [[hop.chain_id, exitSegIndex] as const]
          : [[hop.chain_id, hop.position] as const];

      for (const [chainId, segmentIndex] of segmentsForHop) {
        const key = `${chainId}:${segmentIndex}`;
        const counts = delta.chainSegment.get(key);
        if (!counts || (counts.requests <= 0 && counts.failures <= 0)) continue;
        recordChainSegmentOnChainDelta({
          db,
          chainId,
          segmentIndex,
          nowMs,
          delta: counts,
        });
        updatedSegments += 1;
      }
    } catch {
      /* unreachable hop — skip */
    }
  }

  return { hops: hopProbes, updatedSegments };
}

let chainOnChainInterval: ReturnType<typeof setInterval> | null = null;

export function startChainOnChainCollector(opts: {
  db: Database;
  masterKey: Uint8Array;
  sshExec: SshExecFn;
  intervalMs?: number;
}): void {
  stopChainOnChainCollector();
  const intervalMs = opts.intervalMs ?? 180_000;
  const run = () => {
    void syncChainHopOnChainLogs(opts.db, opts.masterKey, opts.sshExec).catch(() => {
      /* best-effort */
    });
  };
  chainOnChainInterval = setInterval(run, intervalMs);
  run();
}

export function stopChainOnChainCollector(): void {
  if (chainOnChainInterval) {
    clearInterval(chainOnChainInterval);
    chainOnChainInterval = null;
  }
}