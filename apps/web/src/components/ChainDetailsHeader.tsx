import type { CSSProperties } from "react";
import type { Chain } from "../api/chains";
import { chainRouteLabel } from "../api/chains";
import { statusBadgeInfo } from "./ChainRelayPanel";

export type ProtocolCatalogEntry = {
  kind: string;
  label: string;
};

export type ChainDetailsHeaderProps = {
  chain: Chain;
  protocolCatalog: ProtocolCatalogEntry[];
};

function formatEnabledProtocols(
  chain: Chain,
  protocolCatalog: ProtocolCatalogEntry[],
): string {
  const relayProtocols = chain.relay?.protocols;
  if (relayProtocols && relayProtocols.length > 0) {
    return relayProtocols.join(", ");
  }

  if (chain.enabledRelayProfileKinds && chain.enabledRelayProfileKinds.length > 0) {
    const labelByKind = new Map(protocolCatalog.map((entry) => [entry.kind, entry.label]));
    return chain.enabledRelayProfileKinds
      .map((kind) => labelByKind.get(kind) ?? kind)
      .join(", ");
  }

  if (protocolCatalog.length > 0) {
    return "All protocol profiles";
  }

  return "—";
}

function formatLastApplied(lastApplyAt: string | null | undefined): {
  display: string;
  title?: string;
} {
  const raw = lastApplyAt?.trim();
  if (!raw) {
    return { display: "Never" };
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return { display: raw, title: raw };
  }
  return { display: parsed.toLocaleString(), title: raw };
}

function formatApplyErrorMessage(lastApplyError: string | null | undefined): string {
  const trimmed = lastApplyError?.trim();
  if (trimmed) {
    return trimmed;
  }
  return "Apply failed without an error message.";
}

function formatCdnStatus(chain: Chain): string {
  const relay = chain.relay;
  if (!relay) {
    return "—";
  }
  if (!relay.cdnFallbackEnabled) {
    return "Off";
  }
  const domain = relay.cdnDeliveryDomain?.trim();
  return domain ? `On · ${domain}` : "On";
}

export function ChainDetailsHeader({ chain, protocolCatalog }: ChainDetailsHeaderProps) {
  const route = chainRouteLabel(chain);
  const isTwoHop = chain.hops.length === 2;
  const status = isTwoHop ? statusBadgeInfo(chain.relay) : null;
  const showSubscribers = chain.hops.length <= 2;
  const subscriberLabel =
    chain.relay != null
      ? `${chain.relay.subscriberCount} ${
          chain.relay.subscriberCount === 1 ? "subscriber" : "subscribers"
        }`
      : "—";
  const lastApplied = formatLastApplied(chain.relay?.lastApplyAt);
  const applyErrorMessage =
    chain.relay?.applyStatus === "error"
      ? formatApplyErrorMessage(chain.relay.lastApplyError)
      : null;

  return (
    <section className="vm-card" style={cardStyle}>
      <div style={headerRowStyle}>
        <div>
          <div style={eyebrowStyle}>Chain details</div>
          <div style={titleRowStyle}>
            <h2 data-testid="chain-details-heading" style={pageTitleStyle}>
              {chain.name}
            </h2>
            {status ? (
              <span style={statusBadgeStyle(status)}>{status.label}</span>
            ) : null}
          </div>
        </div>
      </div>

      <dl style={detailsGridStyle}>
        <div style={detailItemStyle}>
          <dt style={detailLabelStyle}>Route</dt>
          <dd style={detailValueStyle}>{route}</dd>
        </div>
        {showSubscribers ? (
          <div style={detailItemStyle}>
            <dt style={detailLabelStyle}>Subscribers</dt>
            <dd style={detailValueStyle}>{subscriberLabel}</dd>
          </div>
        ) : null}
        <div style={detailItemStyle}>
          <dt style={detailLabelStyle}>Enabled protocols</dt>
          <dd style={detailValueStyle}>
            {formatEnabledProtocols(chain, protocolCatalog)}
          </dd>
        </div>
        {isTwoHop ? (
          <div style={detailItemStyle}>
            <dt style={detailLabelStyle}>CDN bypass</dt>
            <dd style={detailValueStyle}>{formatCdnStatus(chain)}</dd>
          </div>
        ) : null}
        {isTwoHop ? (
          <div style={detailItemStyle}>
            <dt style={detailLabelStyle}>Last applied</dt>
            <dd style={detailValueStyle} title={lastApplied.title}>
              {lastApplied.display}
            </dd>
          </div>
        ) : null}
      </dl>

      {applyErrorMessage ? (
        <div style={errorBoxStyle}>Last apply error: {applyErrorMessage}</div>
      ) : null}

      {chain.hops.length === 1 ? (
        <div style={singleHopBoxStyle}>
          <div style={detailLabelStyle}>Single-hop chain</div>
          <p style={helperTextStyle}>
            This chain has one VPN profile hop ({chain.hops[0]?.label ?? "profile"}). Relay
            controls apply to two-hop chains only; use Edit to change the hop or add another.
          </p>
        </div>
      ) : null}
    </section>
  );
}

function statusBadgeStyle(status: ReturnType<typeof statusBadgeInfo>): CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    padding: "4px 10px",
    borderRadius: "999px",
    fontSize: "12px",
    fontWeight: 600,
    background: status.bg,
    color: status.fg,
    border: `1px solid ${status.border}`,
    flexShrink: 0,
  };
}

const cardStyle: CSSProperties = {
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
};

const headerRowStyle: CSSProperties = {
  marginBottom: "20px",
};

const titleRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: "12px",
};

const pageTitleStyle: CSSProperties = {
  margin: "8px 0 0",
  fontSize: "1.75rem",
  color: "#111827",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: "#6b7280",
};

const detailsGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
  gap: "16px 24px",
  margin: 0,
};

const detailItemStyle: CSSProperties = {
  margin: 0,
  minWidth: 0,
};

const detailLabelStyle: CSSProperties = {
  margin: 0,
  fontSize: "0.75rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.06em",
  color: "#6b7280",
};

const detailValueStyle: CSSProperties = {
  margin: "6px 0 0",
  fontSize: "0.95rem",
  color: "#111827",
  lineHeight: 1.45,
};

const errorBoxStyle: CSSProperties = {
  marginTop: "16px",
  padding: "12px 14px",
  borderRadius: "10px",
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#b91c1c",
  fontSize: "0.9rem",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  overflowWrap: "anywhere",
};

const singleHopBoxStyle: CSSProperties = {
  marginTop: "16px",
  padding: "14px",
  borderRadius: "12px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
};

const helperTextStyle: CSSProperties = {
  margin: "8px 0 0",
  color: "#4b5563",
  lineHeight: 1.5,
  fontSize: "0.95rem",
};