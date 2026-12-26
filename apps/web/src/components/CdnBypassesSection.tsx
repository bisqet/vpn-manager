import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type CSSProperties } from "react";
import {
  cdnEndpointsQueryKey,
  configureCdnEndpointOrigin,
  deleteCdnEndpoint,
  fetchCdnEndpoints,
  testCdnEndpoint,
  type CdnEndpointDto,
  type CdnEndpointTestResult,
  type ConfigureOriginResult,
} from "../api/cdnEndpoints";
import { ApiError } from "../api/client";
import { CdnEndpointModal } from "./CdnEndpointModal";

function getErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Request failed";
}

function providerLabel(provider: string): string {
  if (provider === "yandex-cdn") return "Yandex Cloud CDN";
  if (provider === "vk-cdn") return "VK Cloud CDN";
  return "Custom CDN";
}

function formatLastTest(endpoint: CdnEndpointDto): string {
  const steps = endpoint.lastTest?.steps;
  if (!steps?.length) return "Not tested yet";
  const ok = endpoint.lastTest?.ok;
  const when = endpoint.lastTest?.testedAt
    ? new Date(endpoint.lastTest.testedAt).toLocaleString()
    : "";
  return `${ok ? "Passed" : "Failed"}${when ? ` · ${when}` : ""}`;
}

/** Settings block for first-class CDN bypass endpoints (origin + delivery domain). */
export default function CdnBypassesSection() {
  const queryClient = useQueryClient();
  const endpointsQuery = useQuery({
    queryKey: cdnEndpointsQueryKey,
    queryFn: async () => (await fetchCdnEndpoints()).endpoints,
  });

  const [editor, setEditor] = useState<"create" | CdnEndpointDto | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [configureState, setConfigureState] = useState<
    Record<number, { steps: ConfigureOriginResult["steps"]; manualFallbackNginx?: string }>
  >({});
  const [testState, setTestState] = useState<Record<number, CdnEndpointTestResult>>({});

  const removeMutation = useMutation({
    mutationFn: async ({ id, force }: { id: number; force: boolean }) => deleteCdnEndpoint(id, force),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: cdnEndpointsQueryKey });
      setActionError(null);
    },
    onError: (e) => setActionError(getErrorMessage(e)),
  });

  async function handleConfigureOrigin(id: number) {
    setActionError(null);
    setBusyId(id);
    try {
      const result = await configureCdnEndpointOrigin(id);
      setConfigureState((prev) => ({
        ...prev,
        [id]: {
          steps: result.steps,
          ...(result.manualFallbackNginx ? { manualFallbackNginx: result.manualFallbackNginx } : {}),
        },
      }));
      if (!result.ok) {
        setActionError(result.error ?? "Configure origin failed");
      } else if (result.manualFallbackNginx === undefined) {
        setConfigureState((prev) => {
          const { [id]: _drop, ...rest } = prev;
          return { ...rest, [id]: { steps: result.steps } };
        });
      }
      void queryClient.invalidateQueries({ queryKey: cdnEndpointsQueryKey });
    } catch (e) {
      setActionError(getErrorMessage(e));
    } finally {
      setBusyId(null);
    }
  }

  async function handleTest(id: number) {
    setActionError(null);
    setBusyId(id);
    try {
      const result = await testCdnEndpoint(id);
      setTestState((prev) => ({
        ...prev,
        [id]: result,
      }));
      void queryClient.invalidateQueries({ queryKey: cdnEndpointsQueryKey });
    } catch (e) {
      setActionError(getErrorMessage(e));
    } finally {
      setBusyId(null);
    }
  }

  function handleDelete(endpoint: CdnEndpointDto) {
    setActionError(null);
    const force =
      endpoint.attachedChainCount > 0
        ? window.confirm(
            `This endpoint is attached to ${endpoint.attachedChainCount} chain relay(s). Delete anyway?`,
          )
        : window.confirm(`Delete CDN bypass "${endpoint.label}"?`);
    if (!force) return;
    removeMutation.mutate({ id: endpoint.id, force: endpoint.attachedChainCount > 0 });
  }

  const endpoints = endpointsQuery.data ?? [];

  return (
    <section className="vm-card" style={cardStyle}>
      <div>
        <div style={eyebrowStyle}>Whitelist bypass</div>
        <h2 style={sectionTitleStyle}>CDN bypass endpoints</h2>
        <p style={mutedStyle}>
          Reusable CDN origins (exit server nginx + Xray XHTTP) for chain subscriptions and backbone
          tier-6. Create a resource in Yandex or VK Cloud, paste values here, then attach endpoints on
          each chain&apos;s relay panel.
        </p>
      </div>

      {actionError ? <p style={errorStyle}>{actionError}</p> : null}

      {endpointsQuery.isPending ? (
        <p style={mutedStyle}>Loading CDN endpoints…</p>
      ) : endpointsQuery.isError ? (
        <p style={errorStyle}>{getErrorMessage(endpointsQuery.error)}</p>
      ) : endpoints.length === 0 ? (
        <p style={mutedStyle}>No CDN bypass endpoints yet.</p>
      ) : (
        <ul style={listStyle}>
          {endpoints.map((endpoint) => {
            const cfg = configureState[endpoint.id];
            const test = testState[endpoint.id];
            const isBusy = busyId === endpoint.id;
            return (
              <li key={endpoint.id} style={listItemStyle}>
                <div style={listItemHeaderStyle}>
                  <div>
                    <strong style={{ color: "#111827" }}>{endpoint.label}</strong>
                    <span style={metaPillStyle}>{providerLabel(endpoint.provider)}</span>
                    {endpoint.attachedChainCount > 0 ? (
                      <span style={metaPillStyle}>{endpoint.attachedChainCount} chain(s)</span>
                    ) : null}
                  </div>
                  <div style={rowActionsStyle}>
                    <button type="button" style={smallButtonStyle} onClick={() => setEditor(endpoint)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      style={smallButtonStyle}
                      disabled={isBusy}
                      onClick={() => void handleConfigureOrigin(endpoint.id)}
                    >
                      {isBusy ? "Working…" : "Configure origin"}
                    </button>
                    <button
                      type="button"
                      style={smallButtonStyle}
                      disabled={isBusy}
                      onClick={() => void handleTest(endpoint.id)}
                    >
                      Test
                    </button>
                    <button
                      type="button"
                      style={dangerSmallButtonStyle}
                      disabled={removeMutation.isPending}
                      onClick={() => handleDelete(endpoint)}
                    >
                      Delete
                    </button>
                  </div>
                </div>
                <div style={detailGridStyle}>
                  <div>
                    <span style={detailLabelStyle}>Delivery domain</span>
                    <code>{endpoint.deliveryDomain}</code>
                  </div>
                  <div>
                    <span style={detailLabelStyle}>Origin</span>
                    <span>
                      {endpoint.originLabel ?? "Profile"} ({endpoint.originHost ?? endpoint.originProfileId})
                    </span>
                  </div>
                  <div>
                    <span style={detailLabelStyle}>XHTTP path</span>
                    <code>{endpoint.xhttpPath}</code>
                  </div>
                  <div>
                    <span style={detailLabelStyle}>Last test</span>
                    <span>{formatLastTest(endpoint)}</span>
                  </div>
                </div>

                {cfg?.steps?.length ? (
                  <div style={stepsBoxStyle}>
                    <div style={stepsTitleStyle}>Configure origin</div>
                    <ul style={stepsListStyle}>
                      {cfg.steps.map((step) => (
                        <li key={step.id} style={{ color: step.ok ? "#065f46" : "#b91c1c" }}>
                          <strong>{step.id}</strong>: {step.detail ?? "—"}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {cfg?.manualFallbackNginx ? (
                  <div data-testid="cdn-manual-fallback-nginx" style={manualNginxBoxStyle}>
                    <div style={stepsTitleStyle}>Manual nginx fallback</div>
                    <p style={mutedStyle}>
                      Automatic origin configuration failed. Apply this snippet on the origin server, then
                      run <strong>Configure origin</strong> again or verify with <strong>Test</strong>.
                    </p>
                    <pre style={nginxPreStyle}>{cfg.manualFallbackNginx}</pre>
                  </div>
                ) : null}

                {test?.steps?.length ? (
                  <div style={stepsBoxStyle}>
                    <div style={stepsTitleStyle}>Connectivity test {test.ok ? "· OK" : "· Failed"}</div>
                    <ul style={stepsListStyle}>
                      {test.steps.map((step) => (
                        <li key={step.id} style={{ color: step.ok ? "#065f46" : "#b91c1c" }}>
                          <strong>{step.id}</strong>: {step.detail ?? "—"}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <div style={actionsRowStyle}>
        <button type="button" style={primaryButtonStyle} onClick={() => setEditor("create")}>
          Add CDN bypass
        </button>
      </div>

      {editor !== null ? (
        <CdnEndpointModal
          endpoint={editor === "create" ? null : editor}
          onClose={() => setEditor(null)}
          onSaved={() => {
            void queryClient.invalidateQueries({ queryKey: cdnEndpointsQueryKey });
            setEditor(null);
          }}
        />
      ) : null}
    </section>
  );
}

const cardStyle: CSSProperties = {
  display: "grid",
  gap: "20px",
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
  marginTop: "20px",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: "#6b7280",
};

const sectionTitleStyle: CSSProperties = {
  margin: "8px 0 0",
  fontSize: "1.25rem",
  color: "#111827",
};

const mutedStyle: CSSProperties = {
  margin: "8px 0 0",
  color: "#6b7280",
  fontSize: "0.9rem",
  lineHeight: 1.5,
};

const errorStyle: CSSProperties = {
  margin: 0,
  color: "#b91c1c",
  fontSize: "0.9rem",
};

const actionsRowStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "12px",
};

const primaryButtonStyle: CSSProperties = {
  padding: "10px 18px",
  borderRadius: "10px",
  border: "none",
  background: "#111827",
  color: "#ffffff",
  fontWeight: 600,
  cursor: "pointer",
};

const listStyle: CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "grid",
  gap: "14px",
};

const listItemStyle: CSSProperties = {
  border: "1px solid #e5e7eb",
  borderRadius: "12px",
  padding: "14px 16px",
  display: "grid",
  gap: "10px",
};

const listItemHeaderStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  justifyContent: "space-between",
  gap: "10px",
  alignItems: "flex-start",
};

const metaPillStyle: CSSProperties = {
  display: "inline-block",
  marginLeft: "8px",
  padding: "2px 8px",
  borderRadius: "999px",
  background: "#f3f4f6",
  color: "#4b5563",
  fontSize: "11px",
  fontWeight: 600,
};

const rowActionsStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: "8px",
};

const smallButtonStyle: CSSProperties = {
  padding: "6px 12px",
  borderRadius: "8px",
  border: "1px solid #d1d5db",
  background: "#ffffff",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};

const dangerSmallButtonStyle: CSSProperties = {
  ...smallButtonStyle,
  border: "1px solid #fecaca",
  background: "#fef2f2",
  color: "#b91c1c",
};

const detailGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
  gap: "10px",
  fontSize: "13px",
  color: "#374151",
};

const detailLabelStyle: CSSProperties = {
  display: "block",
  fontSize: "11px",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.04em",
  color: "#9ca3af",
  marginBottom: "2px",
};

const stepsBoxStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
  padding: "10px 12px",
  fontSize: "13px",
};

const stepsTitleStyle: CSSProperties = {
  fontWeight: 600,
  color: "#111827",
  marginBottom: "6px",
};

const stepsListStyle: CSSProperties = {
  margin: 0,
  paddingLeft: "18px",
  display: "grid",
  gap: "4px",
};

const manualNginxBoxStyle: CSSProperties = {
  borderRadius: "10px",
  border: "1px solid #fcd34d",
  background: "#fffbeb",
  padding: "10px 12px",
};

const nginxPreStyle: CSSProperties = {
  margin: "8px 0 0",
  padding: "10px 12px",
  borderRadius: "8px",
  background: "#0f172a",
  color: "#f8fafc",
  fontSize: "12px",
  overflowX: "auto",
  whiteSpace: "pre-wrap",
};