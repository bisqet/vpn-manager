import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, type CSSProperties } from "react";
import { Navigate, NavLink, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { authQueryKey, fetchCurrentUser } from "./api/client";
import ChainsPage from "./pages/ChainsPage";
import LoginPage from "./pages/LoginPage";
import ProtocolProfilesPage from "./pages/ProtocolProfilesPage";
import RoutingPage from "./pages/RoutingPage";
import RelayPairsPage from "./pages/RelayPairsPage";
import SettingsPage from "./pages/SettingsPage";
import UsersPage from "./pages/UsersPage";
import VpnsPage from "./pages/VpnsPage";
import StandbyBanner from "./components/StandbyBanner";

const navItems = [
  { path: "/vpns", label: "Servers" },
  { path: "/chains", label: "Chains" },
  { path: "/routing", label: "Routing" },
  { path: "/profiles", label: "Profiles" },
  { path: "/users", label: "Users" },
  { path: "/settings", label: "Settings" },
] as const;

const mobilePrimaryNav = [
  { path: "/vpns", label: "Servers", icon: "server" },
  { path: "/chains", label: "Chains", icon: "chain" },
  { path: "/profiles", label: "Profiles", icon: "profiles" },
  { path: "/users", label: "Users", icon: "users" },
  { path: "/settings", label: "Settings", icon: "settings" },
] as const;

const mobileMoreNav = [{ path: "/routing", label: "Routing" }] as const;

function NavIcon({
  name,
}: {
  name: "server" | "chain" | "users" | "settings" | "more" | "profiles";
}) {
  const common = {
    width: 20,
    height: 20,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };

  switch (name) {
    case "server":
      return (
        <svg {...common}>
          <rect x="2" y="3" width="20" height="7" rx="2" />
          <rect x="2" y="14" width="20" height="7" rx="2" />
          <line x1="6" y1="6.5" x2="6.01" y2="6.5" />
          <line x1="6" y1="17.5" x2="6.01" y2="17.5" />
        </svg>
      );
    case "chain":
      return (
        <svg {...common}>
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
      );
    case "users":
      return (
        <svg {...common}>
          <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
          <circle cx="9" cy="7" r="4" />
          <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
        </svg>
      );
    case "settings":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      );
    case "profiles":
      return (
        <svg {...common}>
          <path d="M4 6h16M4 12h10M4 18h14" />
          <circle cx="19" cy="12" r="2" fill="currentColor" stroke="none" />
        </svg>
      );
    case "more":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="1.5" fill="currentColor" />
          <circle cx="5" cy="12" r="1.5" fill="currentColor" />
          <circle cx="19" cy="12" r="1.5" fill="currentColor" />
        </svg>
      );
  }
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<ProtectedLayout />}>
        <Route index element={<Navigate to="/vpns" replace />} />
        <Route path="/vpns" element={<VpnsPage />} />
        <Route path="/relays" element={<RelayPairsPage />} />
        <Route path="/chains" element={<ChainsPage />} />
        <Route path="/users" element={<UsersPage />} />
        <Route path="/profiles" element={<ProtocolProfilesPage />} />
        <Route path="/routing" element={<RoutingPage />} />
        <Route path="/import" element={<Navigate to="/settings" replace />} />
        <Route path="/export" element={<Navigate to="/settings" replace />} />
        <Route path="/import-export" element={<Navigate to="/settings" replace />} />
        <Route path="/settings" element={<SettingsPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/vpns" replace />} />
    </Routes>
  );
}

function ProtectedLayout() {
  const location = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);

  const sessionQuery = useQuery({
    queryKey: authQueryKey,
    queryFn: fetchCurrentUser,
    retry: false,
  });

  useEffect(() => {
    setMoreOpen(false);
  }, [location.pathname]);

  if (sessionQuery.isPending) {
    return <FullScreenMessage title="Checking session..." />;
  }

  if (sessionQuery.isError) {
    return (
      <FullScreenMessage
        title="Unable to load your session"
        message="Make sure the API server is running on http://localhost:3000."
      />
    );
  }

  if (!sessionQuery.data.user) {
    return <Navigate to="/login" replace />;
  }

  const activeNavItem = navItems.find((item) => location.pathname.startsWith(item.path));
  const isMoreRouteActive = mobileMoreNav.some((item) => location.pathname.startsWith(item.path));

  return (
    <div className="vm-app-shell">
      <StandbyBanner />
      <div className="vm-shell">
      <header className="vm-mobile-header">
        <div className="vm-mobile-header-brand">
          <span className="vm-mobile-header-title">VPN Manager</span>
          {activeNavItem ? (
            <span className="vm-mobile-header-pill">{activeNavItem.label}</span>
          ) : null}
        </div>
        <span className="vm-mobile-header-user">{sessionQuery.data.user.username}</span>
      </header>

      <aside className="vm-sidebar">
        <div>
          <div style={eyebrowStyle}>VPN Manager</div>
          <h1 style={sidebarTitleStyle}>Control panel</h1>
          <p style={sidebarCopyStyle}>Signed in as {sessionQuery.data.user.username}</p>
        </div>
        <nav style={navStyle} aria-label="Primary navigation">
          {navItems.map((item) => (
            <NavLink
              key={item.path}
              to={item.path}
              style={({ isActive }) => ({
                ...navLinkStyle,
                background: isActive ? "#111827" : "transparent",
                color: isActive ? "#ffffff" : "#111827",
              })}
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
      </aside>

      <main className="vm-main">
        <Outlet />
      </main>

      <nav className="vm-mobile-bottom-nav" aria-label="Mobile navigation">
        {mobilePrimaryNav.map((item) => (
          <NavLink
            key={item.path}
            to={item.path}
            className={({ isActive }) =>
              `vm-bottom-nav-item${isActive ? " active" : ""}`
            }
          >
            <NavIcon name={item.icon} />
            <span>{item.label}</span>
          </NavLink>
        ))}
        <button
          type="button"
          className={`vm-bottom-nav-item${moreOpen || isMoreRouteActive ? " active" : ""}`}
          onClick={() => setMoreOpen((open) => !open)}
          aria-expanded={moreOpen}
          aria-controls="mobile-more-menu"
        >
          <NavIcon name="more" />
          <span>More</span>
        </button>
      </nav>

      {moreOpen ? (
        <div
          className="vm-mobile-drawer-backdrop"
          role="presentation"
          onClick={() => setMoreOpen(false)}
        >
          <div
            id="mobile-more-menu"
            className="vm-mobile-drawer"
            role="dialog"
            aria-modal="true"
            aria-label="More navigation"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="vm-mobile-drawer-header">
              <div>
                <div style={eyebrowStyle}>More tools</div>
                <div style={{ fontSize: "0.9rem", color: "#4b5563", marginTop: "2px" }}>
                  Signed in as {sessionQuery.data.user.username}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setMoreOpen(false)}
                style={drawerCloseButtonStyle}
              >
                Close
              </button>
            </div>
            {mobileMoreNav.map((item) => (
              <NavLink
                key={item.path}
                to={item.path}
                className={({ isActive }) =>
                  `vm-mobile-drawer-link${isActive ? " active" : ""}`
                }
                onClick={() => setMoreOpen(false)}
              >
                <span>{item.label}</span>
                <span aria-hidden="true">→</span>
              </NavLink>
            ))}
          </div>
        </div>
      ) : null}
      </div>
    </div>
  );
}

function FullScreenMessage({
  title,
  message,
}: {
  title: string;
  message?: string;
}) {
  return (
    <div style={fullScreenStyle}>
      <section className="vm-card" style={messageCardStyle}>
        <h1 style={pageTitleStyle}>{title}</h1>
        {message ? <p style={helperTextStyle}>{message}</p> : null}
      </section>
    </div>
  );
}

const fullScreenStyle: CSSProperties = {
  minHeight: "100dvh",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "16px",
};

const navStyle: CSSProperties = {
  display: "grid",
  gap: "8px",
};

const navLinkStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: "10px",
  textDecoration: "none",
  fontWeight: 600,
};

const drawerCloseButtonStyle: CSSProperties = {
  padding: "8px 14px",
  borderRadius: "10px",
  border: "1px solid #d1d5db",
  background: "#ffffff",
  color: "#111827",
  fontWeight: 600,
  cursor: "pointer",
};

const messageCardStyle: CSSProperties = {
  width: "100%",
  maxWidth: "440px",
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
};

const sidebarTitleStyle: CSSProperties = {
  margin: "8px 0 0",
  fontSize: "1.5rem",
  color: "#111827",
};

const pageTitleStyle: CSSProperties = {
  margin: "8px 0 12px",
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

const sidebarCopyStyle: CSSProperties = {
  margin: "12px 0 0",
  color: "#4b5563",
};

const helperTextStyle: CSSProperties = {
  margin: 0,
  color: "#4b5563",
  lineHeight: 1.5,
};
