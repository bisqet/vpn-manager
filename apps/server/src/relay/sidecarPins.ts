/** Pinned third-party binaries for relay exit sidecars (verified at install time). */
export type SidecarBinaryPin = {
  id: string;
  installPath: string;
  downloadUrl: string;
  /** hex sha256 of the installed binary file */
  sha256Hex: string;
  archive?: "zip" | "tar.gz";
  archiveMember?: string;
};

export const HYSTERIA_PIN: SidecarBinaryPin = {
  id: "hysteria2",
  installPath: "/usr/local/bin/hysteria",
  downloadUrl:
    "https://github.com/apernet/hysteria/releases/download/app/v2.5.2/hysteria-linux-amd64",
  sha256Hex: "3a1a9a46bfbcd2adfd0825dd59d51a26a884b9a9917a8e83a6161cb260bcaed9",
};

export const CADDY_PIN: SidecarBinaryPin = {
  id: "caddy",
  installPath: "/usr/local/bin/caddy",
  downloadUrl:
    "https://github.com/caddyserver/caddy/releases/download/v2.8.4/caddy_2.8.4_linux_amd64.tar.gz",
  sha256Hex: "d3491373b2d78e4eaa3f498b42852d399d404b0df3f274bbee66d62c12084be0",
  archive: "tar.gz",
  archiveMember: "caddy",
};

/** Placeholder checksums are replaced in tests via mocked install; production script verifies when set. */
export const RELAY_EXIT_SIDECAR_PINS: SidecarBinaryPin[] = [HYSTERIA_PIN, CADDY_PIN];

/** OCI reference for exit AWG docker sidecar; set digest suffix in production when pinned. */
export const AMNEZIA_WG_IMAGE = "ghcr.io/amnezia-vpn/amnezia-wg:latest";
/** When non-empty, install script compares `docker inspect` RepoDigests to this value. */
export const AMNEZIA_WG_REPO_DIGEST = "";