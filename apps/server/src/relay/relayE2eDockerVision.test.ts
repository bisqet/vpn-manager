import { describe, expect, test } from "bun:test";
import { withDefaultRelayConfig } from "./defaults";
import { generateRelayPairSecrets } from "./keys";
import { shouldRenderVisionSidecar } from "./relaySidecarAuth";
import { relayE2eDockerVisionEnabled } from "./relayE2eDockerVision";

const baseConfig = withDefaultRelayConfig({
  name: "lab",
  entryAddresses: { ipv4: "203.0.113.10" },
  exitAddresses: { ipv4: "203.0.113.20", tlsName: "exit.test" },
});

describe("relayE2eDockerVision", () => {
  test("RELAY_E2E_DOCKER_VISION alone does not enable docker vision or change prod render", async () => {
    const secrets = await generateRelayPairSecrets();
    const prev = process.env.RELAY_E2E_DOCKER_VISION;
    process.env.RELAY_E2E_DOCKER_VISION = "1";

    expect(relayE2eDockerVisionEnabled(baseConfig)).toBe(false);
    expect(relayE2eDockerVisionEnabled({ ...baseConfig, relayE2eDockerMode: true })).toBe(true);

    expect(shouldRenderVisionSidecar({ ...baseConfig, adoption: {} }, secrets)).toBe(false);
    expect(shouldRenderVisionSidecar({ ...baseConfig, relayE2eDockerMode: true }, secrets)).toBe(true);
    expect(shouldRenderVisionSidecar(baseConfig, secrets)).toBe(true);

    process.env.RELAY_E2E_DOCKER_VISION = prev;
  });
});