import type { CSSProperties } from "react";
import type { ProtocolProfileCatalogEntry } from "../api/protocolProfiles";

type Props = {
  catalog: ProtocolProfileCatalogEntry[];
  enabledKinds: Set<string>;
  onToggle: (kind: string) => void;
  disabled?: boolean;
};

export function ChainRelayProfileChecklist({
  catalog,
  enabledKinds,
  onToggle,
  disabled = false,
}: Props) {
  return (
    <div style={listStyle}>
      {catalog.map((entry) => {
        const checked = enabledKinds.has(entry.kind);
        return (
          <label key={entry.kind} style={rowStyle}>
            <input
              checked={checked}
              disabled={disabled}
              onChange={() => onToggle(entry.kind)}
              type="checkbox"
            />
            <div>
              <div style={labelStyle}>{entry.label}</div>
              <div style={metaStyle}>
                <span>{entry.transport}</span>
                {entry.defaultPorts.length > 0 ? (
                  <span> · ports {entry.defaultPorts.join(", ")}</span>
                ) : null}
              </div>
              <div style={roleStyle}>{entry.role}</div>
            </div>
          </label>
        );
      })}
    </div>
  );
}

const listStyle: CSSProperties = {
  display: "grid",
  gap: "10px",
};

const rowStyle: CSSProperties = {
  display: "flex",
  gap: "12px",
  alignItems: "flex-start",
  padding: "10px 12px",
  borderRadius: "10px",
  border: "1px solid #e5e7eb",
  background: "#fafafa",
  cursor: "pointer",
};

const labelStyle: CSSProperties = {
  fontWeight: 600,
  color: "#111827",
};

const metaStyle: CSSProperties = {
  fontSize: "0.85rem",
  color: "#4b5563",
  marginTop: "2px",
};

const roleStyle: CSSProperties = {
  fontSize: "0.8rem",
  color: "#6b7280",
  marginTop: "4px",
  lineHeight: 1.4,
};