import type { CSSProperties } from "react";
import ImportPage from "../pages/ImportPage";
import ExportPage from "../pages/ExportPage";

const sectionStyle: CSSProperties = {
  display: "grid",
  gap: "24px",
};

const cardSurfaceStyle: CSSProperties = {
  padding: "24px",
  display: "grid",
  gap: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  border: "1px solid #e5e7eb",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: "#6b7280",
};

const titleStyle: CSSProperties = {
  margin: "8px 0 0",
  fontSize: "1.25rem",
  color: "#111827",
};

const helperStyle: CSSProperties = {
  margin: "8px 0 0",
  color: "#4b5563",
  lineHeight: 1.5,
};

/** Self-contained Import / Export block for Settings (keeps merge conflicts localized). */
export default function ImportExportSettingsSection() {
  return (
    <section className="vm-card" style={cardSurfaceStyle}>
      <div>
        <div style={eyebrowStyle}>Data transfer</div>
        <h2 style={titleStyle}>Import &amp; export</h2>
        <p style={helperStyle}>
          Backup or restore chains, routing, and VPN profiles. Legacy top-nav links redirect here;
          direct routes <code>/import</code> and <code>/export</code> remain available.
        </p>
      </div>
      <div style={sectionStyle}>
        <ImportPage compact />
        <ExportPage compact />
      </div>
    </section>
  );
}