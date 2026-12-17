import { describe, expect, test } from "bun:test";
import { inferSubscriberDefaultPanelInboundTags } from "./liveImportParse";
import type { DockerProbeResult } from "./liveImportDockerProbe";
import {
  inboundIdsForNewSubscriber,
  panelEmailsForSubscriber,
} from "./relayPanelClientMerge";

describe("relayPanelClientMerge adopted panel scope", () => {
  const secrets = {
    panelImportedClients: [
      { email: "sub-a@relay.local", inboundId: 2, enable: true, uuid: "aaaa1111-1111-4111-8111-111111111111" },
      { email: "sub-a-vis@relay.local", inboundId: 4, enable: true, uuid: "aaaa1111-1111-4111-8111-111111111111" },
    ],
  } as const;

  test("panelEmailsForSubscriber returns all imported emails", () => {
    const emails = panelEmailsForSubscriber(
      { token: "aaaa1111-1111-4111-8111-111111111111", displayName: "Sub A" },
      secrets,
    );
    expect(emails.sort()).toEqual(["sub-a-vis@relay.local", "sub-a@relay.local"].sort());
  });

  test("inboundIdsForNewSubscriber respects subscriberDefaultPanelInboundTags", () => {
    const ids = inboundIdsForNewSubscriber({
      adoption: {
        subscriberDefaultPanelInboundTags: ["vision-reality-tcp"],
        panelInboundAdoptions: [
          { catalogTag: "vision-reality-tcp", existingInboundId: 2, existingInboundTag: "vless-tcp", port: 443, kind: "vision-reality-tcp" },
          { catalogTag: "empty-inbound", existingInboundId: 99, existingInboundTag: "empty", port: 10443, kind: "vision-reality-tcp" },
        ],
      },
    });
    expect(ids).toEqual([2]);
  });
});

describe("inferSubscriberDefaultPanelInboundTags", () => {
  test("excludes empty and unrelated-only inbounds", () => {
    const probe = {
      panel: {
        inbounds: [
          { id: 1, tag: "empty", port: 10443, settings: JSON.stringify({ clients: [] }) },
          {
            id: 2,
            tag: "shared",
            port: 443,
            settings: JSON.stringify({
              clients: [{ id: "aaaa1111-1111-4111-8111-111111111111", email: "sub@local" }],
            }),
          },
          {
            id: 3,
            tag: "foreign-only",
            port: 5443,
            settings: JSON.stringify({
              clients: [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", email: "operator@foreign.example" }],
            }),
          },
        ],
        clients: [{ id: "aaaa1111-1111-4111-8111-111111111111", uuid: "aaaa1111-1111-4111-8111-111111111111", email: "sub@local" }],
        clientInbounds: [],
      },
    } as unknown as DockerProbeResult;
    const adoptions = [
      { catalogTag: "empty", existingInboundId: 1, existingInboundTag: "empty", port: 10443, kind: "vision-reality-tcp" },
      { catalogTag: "shared", existingInboundId: 2, existingInboundTag: "shared", port: 443, kind: "vision-reality-tcp" },
      { catalogTag: "foreign", existingInboundId: 3, existingInboundTag: "foreign-only", port: 5443, kind: "vision-reality-tcp" },
    ];
    const tags = inferSubscriberDefaultPanelInboundTags(probe, adoptions);
    expect(tags).toEqual(["shared"]);
  });
});