import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { CSSProperties } from "react";
import {
  fetchProtocolProfilesCatalog,
  protocolProfilesQueryKey,
  type ProtocolProfileCatalogEntry,
} from "../api/protocolProfiles";

function healthLabel(entry: ProtocolProfileCatalogEntry): string {
  const { availabilityPct24h, probeOk24h, probeFail24h, lastProbeAt } = entry.health;
  if (availabilityPct24h !== null) {
    return `${availabilityPct24h}% probes (24h)`;
  }
  if (probeOk24h + probeFail24h === 0) {
    return lastProbeAt ? "No recent probes" : "No probe data";
  }
  return `${probeOk24h} ok / ${probeFail24h} fail (24h)`;
}

export default function ProtocolProfilesPage() {
  const catalogQuery = useQuery({
    queryKey: protocolProfilesQueryKey,
    queryFn: fetchProtocolProfilesCatalog,
  });

  return (
    <div style={stackStyle}>
      <section className="vm-card" style={cardStyle}>
        <div style={eyebrowStyle}>Profiles</div>
        <h1 style={titleStyle}>Protocol profiles</h1>
        <p style={helperStyle}>
          Client-facing relay protocols defined in the VPN Manager codebase. Use per-chain selection on
          the Chains page to control which profiles each two-hop chain exposes in subscriptions.
        </p>
      </section>

      {catalogQuery.isPending ? (
        <section className="vm-card" style={cardStyle}>
          Loading catalog…
        </section>
      ) : catalogQuery.isError ? (
        <section className="vm-card" style={cardStyle}>
          Could not load protocol profiles.
        </section>
      ) : (
        <div style={gridStyle}>
          {catalogQuery.data.profiles.map((entry) => (
            <article key={entry.kind} className="vm-card" style={cardStyle}>
              <div style={cardHeaderStyle}>
                <h2 id={`profile-${entry.kind}`} style={cardTitleStyle}>
                  {entry.label}
                </h2>
                <span style={keyPillStyle}>{entry.kind}</span>
              </div>
              <p style={roleStyle}>{entry.role}</p>
              <dl style={dlStyle}>
                <div>
                  <dt style={dtStyle}>Transport</dt>
                  <dd style={ddStyle}>{entry.transport}</dd>
                </div>
                <div>
                  <dt style={dtStyle}>Default port(s)</dt>
                  <dd style={ddStyle}>
                    {entry.defaultPorts.length ? entry.defaultPorts.join(", ") : "—"}
                  </dd>
                </div>
                <div>
                  <dt style={dtStyle}>Health (aggregated)</dt>
                  <dd style={ddStyle}>{healthLabel(entry)}</dd>
                </div>
              </dl>
              <div style={chainsBlockStyle}>
                <div style={chainsTitleStyle}>Chains using this profile</div>
                <ChainsUsedList entry={entry} />
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}

function ChainsUsedList({ entry }: { entry: ProtocolProfileCatalogEntry }) {
  if (entry.chains.length === 0) {
    return <p style={mutedStyle}>Not enabled on any relay chain yet.</p>;
  }
  return (
    <ul style={chainListStyle}>
      {entry.chains.map((chain) => (
        <li key={chain.id}>
          <Link style={chainLinkStyle} to={`/chains?chain=${chain.id}`}>
            #{chain.id} {chain.name}
          </Link>
          {entry.kind === "cdn" && chain.cdnDeliveryDomain ? (
            <span style={chainCdnMetaStyle}>
              {" "}
              — {chain.cdnDeliveryDomain}
              {chain.cdnProviderLabel ? ` (${chain.cdnProviderLabel})` : null}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

const stackStyle: CSSProperties = { display: "grid", gap: "16px" };
const cardStyle: CSSProperties = {
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  border: "1px solid #e5e7eb",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
};
const gridStyle: CSSProperties = {
  display: "grid",
  gap: "16px",
  gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
};
const eyebrowStyle: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: "#6b7280",
};
const titleStyle: CSSProperties = { margin: "8px 0", fontSize: "1.75rem" };
const helperStyle: CSSProperties = { margin: 0, color: "#4b5563", lineHeight: 1.5 };
const cardHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: "8px",
  alignItems: "flex-start",
};
const cardTitleStyle: CSSProperties = { margin: 0, fontSize: "1.15rem" };
const keyPillStyle: CSSProperties = {
  fontSize: "0.7rem",
  fontFamily: "ui-monospace, monospace",
  background: "#f3f4f6",
  padding: "4px 8px",
  borderRadius: "6px",
};
const roleStyle: CSSProperties = { color: "#374151", lineHeight: 1.45, margin: "12px 0" };
const dlStyle: CSSProperties = { display: "grid", gap: "8px", margin: "0 0 16px" };
const dtStyle: CSSProperties = { fontSize: "0.7rem", textTransform: "uppercase", color: "#6b7280" };
const ddStyle: CSSProperties = { margin: "2px 0 0", color: "#111827" };
const chainsBlockStyle: CSSProperties = {
  borderTop: "1px solid #e5e7eb",
  paddingTop: "12px",
};
const chainsTitleStyle: CSSProperties = { fontSize: "0.8rem", fontWeight: 600, marginBottom: "8px" };
const chainListStyle: CSSProperties = { margin: 0, paddingLeft: "18px", display: "grid", gap: "4px" };
const chainLinkStyle: CSSProperties = { color: "#2563eb", textDecoration: "none", fontWeight: 500 };
const chainCdnMetaStyle: CSSProperties = { fontSize: "0.88rem", color: "#4b5563", fontWeight: 400 };
const mutedStyle: CSSProperties = { margin: 0, color: "#6b7280", fontSize: "0.9rem" };