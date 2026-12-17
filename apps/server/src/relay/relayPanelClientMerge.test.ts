import { describe, expect, test } from "bun:test";
import { inferSubscriberDefaultPanelInboundTags } from "./liveImportParse";
import type { DockerProbeResult } from "./liveImportDockerProbe";
import {
  appendPanelImportedClientsForSubscriber,
  inboundIdsForNewSubscriber,
  panelEmailsForSubscriber,
  panelImportedRowsForSubscriber,
} from "./relayPanelClientMerge";
import type { RelayPairSecrets } from "./types";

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

  test("panelImportedRowsForSubscriber uses subscriberPanelEmailsByToken", () => {
    const secrets: RelayPairSecrets = {
      subscriberPanelEmailsByToken: {
        "aaaa1111-1111-4111-8111-111111111111": ["sub-a@relay.local", "sub-a-vis@relay.local"],
      },
      panelImportedClients: [
        { email: "sub-a@relay.local", inboundId: 2, enable: true, uuid: "x", subscriberToken: "aaaa1111-1111-4111-8111-111111111111" },
        { email: "sub-a-vis@relay.local", inboundId: 4, enable: true, uuid: "x", subscriberToken: "aaaa1111-1111-4111-8111-111111111111" },
        { email: "foreign@operator.example", inboundId: 9, enable: true, uuid: "y" },
      ],
    };
    const rows = panelImportedRowsForSubscriber(
      { token: "aaaa1111-1111-4111-8111-111111111111", displayName: "Sub A" },
      secrets,
    );
    expect(rows.map((r) => r.email).sort()).toEqual(["sub-a-vis@relay.local", "sub-a@relay.local"].sort());
  });

  test("appendPanelImportedClientsForSubscriber stores created clients for rotate/delete", () => {
    const secrets: RelayPairSecrets = {};
    const next = appendPanelImportedClientsForSubscriber(secrets, "bbbb2222-2222-4222-8222-222222222222", [
      { email: "vpnmgr-sub-bbbb@relay.local", inboundId: 2, enable: true, uuid: "bbbb2222-2222-4222-8222-222222222222" },
    ]);
    const rows = panelImportedRowsForSubscriber(
      { token: "bbbb2222-2222-4222-8222-222222222222", displayName: "New" },
      next,
    );
    expect(rows).toHaveLength(1);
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
  test("keeps only inbounds shared by most imported subscribers", () => {
    const subA = "aaaa1111-1111-4111-8111-111111111111";
    const subB = "bbbb2222-2222-4222-8222-222222222222";
    const foreignClients = Array.from({ length: 8 }, (_, i) => ({
      id: `cccc3333-3333-4333-8333-3333333333${i.toString().padStart(2, "0")}`,
      email: `foreign-${i}@operator.example`,
    }));
    const probe = {
      panel: {
        inbounds: [
          { id: 1, tag: "empty-a", port: 10440, settings: JSON.stringify({ clients: [] }) },
          { id: 2, tag: "empty-b", port: 10441, settings: JSON.stringify({ clients: [] }) },
          {
            id: 3,
            tag: "shared-one",
            port: 443,
            settings: JSON.stringify({
              clients: [
                { id: subA, email: "sub-a@relay.local" },
                { id: subB, email: "sub-b@relay.local" },
              ],
            }),
          },
          {
            id: 4,
            tag: "shared-two",
            port: 444,
            settings: JSON.stringify({
              clients: [
                { id: subA, email: "sub-a-vis@relay.local" },
                { id: subB, email: "sub-b-vis@relay.local" },
              ],
            }),
          },
          {
            id: 5,
            tag: "unrelated",
            port: 5443,
            settings: JSON.stringify({ clients: foreignClients }),
          },
          {
            id: 6,
            tag: "single-sub",
            port: 6453,
            settings: JSON.stringify({ clients: [{ id: subA, email: "solo@relay.local" }] }),
          },
        ],
        clients: [
          { id: subA, uuid: subA, email: "sub-a@relay.local" },
          { id: subB, uuid: subB, email: "sub-b@relay.local" },
        ],
        clientInbounds: [],
      },
    } as unknown as DockerProbeResult;
    const adoptions = [
      { catalogTag: "empty-a", existingInboundId: 1, existingInboundTag: "empty-a", port: 10440, kind: "vision-reality-tcp" },
      { catalogTag: "empty-b", existingInboundId: 2, existingInboundTag: "empty-b", port: 10441, kind: "vision-reality-tcp" },
      { catalogTag: "shared-one", existingInboundId: 3, existingInboundTag: "shared-one", port: 443, kind: "vision-reality-tcp" },
      { catalogTag: "shared-two", existingInboundId: 4, existingInboundTag: "shared-two", port: 444, kind: "vision-reality-tcp" },
      { catalogTag: "unrelated", existingInboundId: 5, existingInboundTag: "unrelated", port: 5443, kind: "vision-reality-tcp" },
      { catalogTag: "single-sub", existingInboundId: 6, existingInboundTag: "single-sub", port: 6453, kind: "vision-reality-tcp" },
    ];
    const subsUsers = JSON.stringify([
      {
        name: "Sub A",
        token: subA,
        emails: ["sub-a@relay.local", "sub-a-vis@relay.local"],
        links: [],
        xray: {},
        singbox: {},
        clash: null,
      },
      {
        name: "Sub B",
        token: subB,
        emails: ["sub-b@relay.local", "sub-b-vis@relay.local"],
        links: [],
        xray: {},
        singbox: {},
        clash: null,
      },
    ]);
    const tags = inferSubscriberDefaultPanelInboundTags(probe, adoptions, subsUsers);
    expect(tags.sort()).toEqual(["shared-one", "shared-two"].sort());
  });
});