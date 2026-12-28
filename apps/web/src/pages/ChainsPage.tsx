import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CSSProperties, FormEvent } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ApiError, apiFetch } from "../api/client";
import {
  chainsQueryKey,
  fetchChains,
  type Chain,
  type ChainWritePayload,
} from "../api/chains";
import {
  CdnBypassChainEditor,
  newRandomCdnXhttpPath,
} from "../components/CdnBypassChainEditor";
import {
  ChainRelayPanel,
  statusBadgeInfo,
} from "../components/ChainRelayPanel";
import { ChainSegmentTunnelPanel } from "../components/ChainObservabilityPanels";
import {
  ChainTrafficDiagram,
  type ChainTrafficDiagramHandle,
} from "../components/ChainTrafficDiagram";
import type { ChainHopInput, RoutingProfileInput } from "../chainTrafficGraph";
import { chainRailStyle, chainsPageRootStackStyle } from "../chainsPageLayout";
import { trafficDiagramKey } from "../trafficDiagramKey";
import {
  fetchProtocolProfilesCatalog,
  protocolProfilesQueryKey,
} from "../api/protocolProfiles";
import { ChainRelayProfileChecklist } from "../components/ChainRelayProfileChecklist";
import { ChainDetailsHeader } from "../components/ChainDetailsHeader";

const profilesQueryKey = ["profiles"] as const;

type DefaultAction = "use_chain" | "direct" | "block";
type MatchKind = "domain" | "cidr";
type RuleAction = "direct" | "use_chain" | "block";

type RoutingRule = {
  id: number;
  position: number;
  matchKind: MatchKind;
  matchValue: string;
  action: RuleAction;
};

type RoutingProfile = {
  id: number;
  name: string;
  chainId: number;
  chainHopId: number;
  defaultAction: DefaultAction;
  rules: RoutingRule[];
};

type VpnProfile = {
  id: number;
  label: string;
  host: string;
  sshPort: number;
  sshUser: string;
  createdAt: string;
  updatedAt: string;
};

function allCatalogKindsSelected(catalogKinds: string[], selected: Set<string>): boolean {
  return catalogKinds.length > 0 && catalogKinds.every((kind) => selected.has(kind));
}

function enabledKindsForSave(catalogKinds: string[], selected: Set<string>): string[] | null {
  if (selected.size === 0) {
    return null;
  }
  if (allCatalogKindsSelected(catalogKinds, selected)) {
    return null;
  }
  return [...selected].sort();
}

type ClientAccessPayload = {
  vlessShareLink: string;
  subscriptionUrl: string;
};

type HopRow = {
  key: number;
  vpnProfileId: string;
};

type EditorState =
  | { mode: "create" }
  | { mode: "view"; chainId: number }
  | { mode: "edit"; chainId: number };

function editorTargetKey(state: EditorState): string {
  if (state.mode === "create") {
    return "create";
  }
  return `${state.mode}:${state.chainId}`;
}

const CHAIN_ID_PARAM_PATTERN = /^[1-9]\d*$/;

function parseChainIdParam(value: string | null): number | null {
  if (!value || !CHAIN_ID_PARAM_PATTERN.test(value)) {
    return null;
  }
  return Number(value);
}

const EMPTY_VPN_PROFILES: VpnProfile[] = [];
const EMPTY_CHAINS: Chain[] = [];

function fetchProfiles() {
  return apiFetch<VpnProfile[]>("/api/profiles");
}

function fetchRoutingByHop(chainHopId: number) {
  return apiFetch<RoutingProfile>(`/api/routing/by-hop/${chainHopId}`);
}

function createChain(payload: ChainWritePayload) {
  return apiFetch<Chain>("/api/chains", {
    method: "POST",
    body: payload,
  });
}

function updateChain(id: number, payload: ChainWritePayload) {
  return apiFetch<Chain>(`/api/chains/${id}`, {
    method: "PATCH",
    body: payload,
  });
}

type DeleteChainResponse = {
  ok: true;
  teardown?: {
    attempted: boolean;
    hosts: Array<{
      profileId: number;
      label: string;
      host: string;
      side?: "entry" | "exit";
      ok: boolean;
      stoppedUnits: string[];
      removedPaths: string[];
      closedFirewall: string[];
      warnings: string[];
      error?: string;
    }>;
  };
};

function deleteChain(id: number, cleanupServers: boolean) {
  const qs = cleanupServers ? "?cleanupServers=1" : "";
  return apiFetch<DeleteChainResponse>(`/api/chains/${id}${qs}`, {
    method: "DELETE",
  });
}

function ensureChainRelay(
  chainId: number,
  body: {
    cdnEndpointId?: number | null;
    cdnFallback?: {
      enabled: boolean;
      provider?: "yandex-cdn" | "vk-cdn" | "custom";
      deliveryDomain?: string;
      xhttpPath?: string;
    };
  } = {},
) {
  return apiFetch<{ chain: Chain; relayPairId: number; created: boolean }>(
    `/api/chains/${chainId}/relay`,
    { method: "POST", body },
  );
}

function postGenerateProfile(chainId: number) {
  return apiFetch<ClientAccessPayload>(`/api/chains/${chainId}/generate-profile`, {
    method: "POST",
  });
}

function getErrorMessage(error: unknown) {
  if (error instanceof ApiError) {
    return error.message;
  }

  if (error instanceof Error) {
    return error.message;
  }

  return "Something went wrong. Please try again.";
}

function validateChain(name: string, hopRows: HopRow[]) {
  const trimmedName = name.trim();
  if (trimmedName === "") {
    return { error: "Chain name is required." };
  }

  if (hopRows.length === 0) {
    return { error: "Add at least one hop before saving." };
  }

  const vpnProfileIds: number[] = [];
  for (const row of hopRows) {
    const vpnProfileId = Number(row.vpnProfileId);
    if (!Number.isInteger(vpnProfileId) || vpnProfileId < 1) {
      return { error: "Each hop must reference a valid VPN profile." };
    }
    vpnProfileIds.push(vpnProfileId);
  }

  if (new Set(vpnProfileIds).size !== vpnProfileIds.length) {
    return { error: "Each hop must use a unique VPN profile." };
  }

  return {
    payload: {
      name: trimmedName,
      vpnProfileIds,
    },
  };
}

function hasValidationError(
  result: ReturnType<typeof validateChain>,
): result is { error: string } {
  return "error" in result;
}

export default function ChainsPage() {
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const nextHopKeyRef = useRef(0);
  const diagramContainerRef = useRef<HTMLDivElement>(null);
  const [diagramWidth, setDiagramWidth] = useState(0);
  const [diagramModalOpen, setDiagramModalOpen] = useState(false);
  const modalDiagramContainerRef = useRef<HTMLDivElement>(null);
  const [modalDiagramWidth, setModalDiagramWidth] = useState(0);
  const modalCloseButtonRef = useRef<HTMLButtonElement>(null);
  const expandDiagramButtonRef = useRef<HTMLButtonElement>(null);
  const modalDiagramRef = useRef<ChainTrafficDiagramHandle | null>(null);
  const diagramModalPrevOpenRef = useRef(false);
  const [clientAccessModalOpen, setClientAccessModalOpen] = useState(false);
  const [clientAccessPayload, setClientAccessPayload] = useState<ClientAccessPayload | null>(
    null,
  );
  const clientAccessModalCloseRef = useRef<HTMLButtonElement>(null);
  const [clientAccessCopyError, setClientAccessCopyError] = useState<string | null>(null);

  function chainHopRowsFromChain(chain: Chain): HopRow[] {
    if (chain.hops.length > 0) {
      return [...chain.hops]
        .sort((a, b) => a.position - b.position)
        .map((h) => ({
          key: nextHopKeyRef.current++,
          vpnProfileId: String(h.vpnProfileId),
        }));
    }

    return chain.vpnProfileIds.map((vpnProfileId) => ({
      key: nextHopKeyRef.current++,
      vpnProfileId: String(vpnProfileId),
    }));
  }

  const chainsQuery = useQuery({
    queryKey: chainsQueryKey,
    queryFn: fetchChains,
  });

  const profilesQuery = useQuery({
    queryKey: profilesQueryKey,
    queryFn: fetchProfiles,
  });

  const protocolCatalogQuery = useQuery({
    queryKey: protocolProfilesQueryKey,
    queryFn: fetchProtocolProfilesCatalog,
  });

  const protocolCatalog = protocolCatalogQuery.data?.profiles ?? [];
  const catalogKindIds = useMemo(
    () => protocolCatalog.map((entry) => entry.kind),
    [protocolCatalog],
  );

  const [draftEnabledKinds, setDraftEnabledKinds] = useState<Set<string>>(() => new Set());

  const [editorState, setEditorState] = useState<EditorState>({ mode: "create" });
  const [chainName, setChainName] = useState("");
  const [hopRows, setHopRows] = useState<HopRow[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [relayPanelAlert, setRelayPanelAlert] = useState<string | null>(null);
  const userRequestedCreateRef = useRef(false);
  const hasInitializedSelectionRef = useRef(false);
  const editorLoadedTargetRef = useRef<string | null>(null);
  const createHopsUserEditedRef = useRef(false);
  const kindsUserTouchedRef = useRef(false);
  const [createCdnEnabled, setCreateCdnEnabled] = useState(false);
  const [createCdnProvider, setCreateCdnProvider] = useState<"yandex-cdn" | "vk-cdn" | "custom">(
    "yandex-cdn",
  );
  const [createCdnDomain, setCreateCdnDomain] = useState("");
  const [createCdnPath, setCreateCdnPath] = useState(() => newRandomCdnXhttpPath());
  const [createCdnEndpointId, setCreateCdnEndpointId] = useState<number | null>(null);

  const profiles = profilesQuery.data ?? EMPTY_VPN_PROFILES;
  const chains = chainsQuery.data ?? EMPTY_CHAINS;
  const selectedChain =
    editorState.mode === "view" || editorState.mode === "edit"
      ? chains.find((chain) => chain.id === editorState.chainId) ?? null
      : null;

  const createHopProfileIds = useMemo(() => {
    if (hopRows.length !== 2) {
      return { entryProfileId: null as number | null, exitProfileId: null as number | null };
    }
    const entryId = Number(hopRows[0]?.vpnProfileId);
    const exitId = Number(hopRows[1]?.vpnProfileId);
    return {
      entryProfileId: Number.isInteger(entryId) && entryId > 0 ? entryId : null,
      exitProfileId: Number.isInteger(exitId) && exitId > 0 ? exitId : null,
    };
  }, [hopRows]);

  const createExitHost = useMemo(() => {
    const exitId = createHopProfileIds.exitProfileId;
    if (exitId == null) return "";
    return profiles.find((p) => p.id === exitId)?.host ?? "";
  }, [createHopProfileIds.exitProfileId, profiles]);

  const syncChainQueryParam = useCallback(
    (chainId: number | null) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (chainId === null) {
            next.delete("chain");
          } else {
            next.set("chain", String(chainId));
          }
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  useEffect(() => {
    const targetKey = editorTargetKey(editorState);
    if (editorLoadedTargetRef.current === targetKey) {
      return;
    }

    if (editorState.mode === "edit") {
      const chain = chains.find((item) => item.id === editorState.chainId);
      if (!chain) {
        return;
      }
      editorLoadedTargetRef.current = targetKey;
      createHopsUserEditedRef.current = false;
      kindsUserTouchedRef.current = false;
      setChainName(chain.name);
      setHopRows(chainHopRowsFromChain(chain));
      applyDraftEnabledKindsForChain(chain);
      setFormError(null);
      return;
    }

    editorLoadedTargetRef.current = targetKey;
    createHopsUserEditedRef.current = false;
    kindsUserTouchedRef.current = false;
    setChainName("");
    setFormError(null);
    setHopRows([]);
    if (catalogKindIds.length > 0) {
      setDraftEnabledKinds(new Set(catalogKindIds));
    } else {
      setDraftEnabledKinds(new Set());
    }
  }, [catalogKindIds, chains, editorState]);

  useEffect(() => {
    if (editorState.mode !== "create") {
      return;
    }
    if (editorLoadedTargetRef.current !== "create") {
      return;
    }
    if (createHopsUserEditedRef.current) {
      return;
    }
    if (hopRows.length > 0) {
      return;
    }
    if (profiles.length === 0) {
      return;
    }
    fillDefaultCreateHopRows();
  }, [editorState.mode, hopRows.length, profiles]);

  useEffect(() => {
    if (kindsUserTouchedRef.current) {
      return;
    }
    if (draftEnabledKinds.size > 0) {
      return;
    }
    if (catalogKindIds.length === 0) {
      return;
    }
    if (editorState.mode === "edit") {
      const chain = chains.find((item) => item.id === editorState.chainId);
      if (!chain) {
        return;
      }
      applyDraftEnabledKindsForChain(chain);
      return;
    }
    setDraftEnabledKinds(new Set(catalogKindIds));
  }, [catalogKindIds, chains, draftEnabledKinds.size, editorState]);

  useEffect(() => {
    if (editorState.mode === "create") {
      return;
    }
    if (!chainsQuery.isSuccess) {
      return;
    }
    if (chains.some((chain) => chain.id === editorState.chainId)) {
      return;
    }
    if (chains.length > 0) {
      const nextId = chains[0].id;
      setEditorState({ mode: "view", chainId: nextId });
      syncChainQueryParam(nextId);
      return;
    }
    setEditorState({ mode: "create" });
    syncChainQueryParam(null);
  }, [chains, chainsQuery.isSuccess, editorState, syncChainQueryParam]);

  useEffect(() => {
    if (!chainsQuery.isSuccess) {
      return;
    }

    if (!hasInitializedSelectionRef.current) {
      hasInitializedSelectionRef.current = true;
      if (
        editorState.mode === "create" &&
        !userRequestedCreateRef.current &&
        chains.length > 0
      ) {
        const paramId = parseChainIdParam(searchParams.get("chain"));
        const fromUrl =
          paramId !== null && chains.some((chain) => chain.id === paramId) ? paramId : null;
        const preferred = chains.find((c) => c.relay) ?? chains[0];
        const chainId = fromUrl ?? preferred.id;
        setEditorState({ mode: "view", chainId });
        if (fromUrl === null) {
          syncChainQueryParam(chainId);
        }
      }
      return;
    }

    const rawChainParam = searchParams.get("chain");
    const paramId = parseChainIdParam(rawChainParam);
    if (rawChainParam !== null && paramId === null) {
      if (chains.length === 0) {
        syncChainQueryParam(null);
        return;
      }
      const preferred = chains.find((c) => c.relay) ?? chains[0];
      syncChainQueryParam(preferred.id);
      if (userRequestedCreateRef.current && editorState.mode === "create") {
        return;
      }
      editorLoadedTargetRef.current = editorTargetKey({ mode: "view", chainId: preferred.id });
      setEditorState({ mode: "view", chainId: preferred.id });
      return;
    }
    if (paramId === null) {
      return;
    }
    if (!chains.some((chain) => chain.id === paramId)) {
      return;
    }
    if (userRequestedCreateRef.current && editorState.mode === "create") {
      return;
    }
    const activeChainId =
      editorState.mode === "view" || editorState.mode === "edit"
        ? editorState.chainId
        : null;
    if (activeChainId === paramId && editorState.mode !== "create") {
      return;
    }

    editorLoadedTargetRef.current = editorTargetKey({ mode: "view", chainId: paramId });
    setEditorState({ mode: "view", chainId: paramId });
  }, [
    chains,
    chainsQuery.isSuccess,
    editorState,
    searchParams,
    syncChainQueryParam,
  ]);

  const createMutation = useMutation({
    mutationFn: createChain,
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: chainsQueryKey });
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, payload }: { id: number; payload: ChainWritePayload }) =>
      updateChain(id, payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: chainsQueryKey });
    },
  });

  const [deleteTarget, setDeleteTarget] = useState<Chain | null>(null);
  const [cleanupServersOnDelete, setCleanupServersOnDelete] = useState(true);
  const [deleteTeardownNotice, setDeleteTeardownNotice] = useState<{
    chainName: string;
    hosts: NonNullable<DeleteChainResponse["teardown"]>["hosts"];
  } | null>(null);

  const deleteMutation = useMutation({
    mutationFn: ({ id, cleanupServers }: { id: number; cleanupServers: boolean }) =>
      deleteChain(id, cleanupServers),
    onSuccess: async (data, vars) => {
      await queryClient.invalidateQueries({ queryKey: chainsQueryKey });
      if (data.teardown?.attempted && deleteTarget) {
        setDeleteTeardownNotice({
          chainName: deleteTarget.name,
          hosts: data.teardown.hosts,
        });
      }
      if (editorState.mode !== "create" && editorState.chainId === vars.id) {
        const remaining = chains.filter((chain) => chain.id !== vars.id);
        if (remaining.length > 0) {
          const nextId = remaining[0].id;
          setEditorState({ mode: "view", chainId: nextId });
          syncChainQueryParam(nextId);
        } else {
          setEditorState({ mode: "create" });
          syncChainQueryParam(null);
        }
      }
      setDeleteTarget(null);
    },
  });

  const generateProfileMutation = useMutation({
    mutationFn: postGenerateProfile,
    onSuccess: (data) => {
      setClientAccessPayload(data);
      setClientAccessModalOpen(true);
      setClientAccessCopyError(null);
    },
  });

  const closeClientAccessModal = useCallback(() => {
    setClientAccessModalOpen(false);
    setClientAccessPayload(null);
    setClientAccessCopyError(null);
  }, []);

  const mutationError =
    createMutation.error ??
    updateMutation.error ??
    deleteMutation.error ??
    generateProfileMutation.error ??
    null;
  const isSaving = createMutation.isPending || updateMutation.isPending;
  const isDeleting = deleteMutation.isPending;
  const isCreateMode = editorState.mode === "create";
  const isEditMode = editorState.mode === "edit";
  const isViewMode = editorState.mode === "view";
  const showEditorForm = isCreateMode || isEditMode;

  const sortedHopsForDiagram = useMemo((): ChainHopInput[] => {
    if (!selectedChain) {
      return [];
    }
    return [...selectedChain.hops].sort((a, b) => a.position - b.position);
  }, [selectedChain]);

  const routingQueries = useQueries({
    queries: sortedHopsForDiagram.map((h) => ({
      queryKey: ["routing", "by-hop", h.id] as const,
      queryFn: () => fetchRoutingByHop(h.id),
      enabled:
        (editorState.mode === "view" || editorState.mode === "edit") &&
        sortedHopsForDiagram.length > 0,
    })),
  });

  const routingByChainHopId = useMemo(() => {
    const map = new Map<number, RoutingProfileInput>();
    sortedHopsForDiagram.forEach((h, index) => {
      const query = routingQueries[index];
      if (!query?.data) {
        return;
      }
      map.set(h.id, {
        chainHopId: query.data.chainHopId,
        defaultAction: query.data.defaultAction,
        rules: query.data.rules.map((rule) => ({
          position: rule.position,
          matchKind: rule.matchKind,
          matchValue: rule.matchValue,
          action: rule.action,
        })),
      });
    });
    return map;
  }, [routingQueries, sortedHopsForDiagram]);

  const routingFailedChainHopIds = useMemo(() => {
    const failed = new Set<number>();
    sortedHopsForDiagram.forEach((h, index) => {
      const query = routingQueries[index];
      if (query?.isError) {
        failed.add(h.id);
      }
    });
    return failed;
  }, [routingQueries, sortedHopsForDiagram]);

  const routingLoading = useMemo(
    () => routingQueries.some((query) => query.isPending || query.isFetching),
    [routingQueries],
  );

  const draftDiagramLabels = useMemo(() => {
    if (!isCreateMode) {
      return undefined;
    }

    return hopRows
      .map((row) => profiles.find((profile) => String(profile.id) === row.vpnProfileId)?.label)
      .filter((label): label is string => Boolean(label));
  }, [hopRows, isCreateMode, profiles]);

  const trafficDiagramKeyValue = useMemo(() => {
    if (editorState.mode === "create") {
      return trafficDiagramKey({
        mode: "create",
        draftVpnProfileIdsInOrder: hopRows.map((row) => row.vpnProfileId),
      });
    }
    return trafficDiagramKey({
      mode: "edit",
      chainId: editorState.chainId,
      hopIdsInOrder: sortedHopsForDiagram.map((h) => h.id),
    });
  }, [editorState, hopRows, sortedHopsForDiagram]);

  function openChainInView(chain: Chain) {
    if (editorState.mode === "edit" && editorState.chainId === chain.id) {
      return;
    }
    userRequestedCreateRef.current = false;
    setEditorState({ mode: "view", chainId: chain.id });
    syncChainQueryParam(chain.id);
    setRelayPanelAlert(null);
  }

  function handleChainCardBackgroundClick(chain: Chain) {
    openChainInView(chain);
  }

  function openChainInViewAfterSave(chain: Chain) {
    userRequestedCreateRef.current = false;
    editorLoadedTargetRef.current = editorTargetKey({ mode: "view", chainId: chain.id });
    setEditorState({ mode: "view", chainId: chain.id });
    syncChainQueryParam(chain.id);
  }

  useLayoutEffect(() => {
    const element = diagramContainerRef.current;
    if (!element) {
      return;
    }

    const observer = new ResizeObserver(() => {
      setDiagramWidth(element.getBoundingClientRect().width);
    });

    observer.observe(element);
    setDiagramWidth(element.getBoundingClientRect().width);

    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!diagramModalOpen) {
      return;
    }
    const el = modalDiagramContainerRef.current;
    if (!el) {
      return;
    }
    const ro = new ResizeObserver(() => {
      setModalDiagramWidth(el.getBoundingClientRect().width);
    });
    ro.observe(el);
    setModalDiagramWidth(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  }, [diagramModalOpen]);

  useEffect(() => {
    if (!diagramModalOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setDiagramModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [diagramModalOpen]);

  useEffect(() => {
    const wasOpen = diagramModalPrevOpenRef.current;
    if (wasOpen && !diagramModalOpen) {
      expandDiagramButtonRef.current?.focus();
    }
    if (diagramModalOpen) {
      modalCloseButtonRef.current?.focus();
    }
    diagramModalPrevOpenRef.current = diagramModalOpen;
  }, [diagramModalOpen]);

  useEffect(() => {
    if (!clientAccessModalOpen) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        closeClientAccessModal();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [clientAccessModalOpen, closeClientAccessModal]);

  useEffect(() => {
    if (clientAccessModalOpen) {
      clientAccessModalCloseRef.current?.focus();
    }
  }, [clientAccessModalOpen]);

  function makeHopRow() {
    return {
      key: nextHopKeyRef.current++,
      vpnProfileId: String(profiles[0]?.id ?? ""),
    };
  }

  function applyDraftEnabledKindsForChain(chain: Chain) {
    if (chain.enabledRelayProfileKinds && chain.enabledRelayProfileKinds.length > 0) {
      setDraftEnabledKinds(new Set(chain.enabledRelayProfileKinds));
      return;
    }
    if (catalogKindIds.length > 0) {
      setDraftEnabledKinds(new Set(catalogKindIds));
    }
  }

  function loadChainIntoEditor(chain: Chain) {
    editorLoadedTargetRef.current = editorTargetKey({ mode: "edit", chainId: chain.id });
    kindsUserTouchedRef.current = false;
    userRequestedCreateRef.current = false;
    setEditorState({ mode: "edit", chainId: chain.id });
    syncChainQueryParam(chain.id);
    setChainName(chain.name);
    setHopRows(chainHopRowsFromChain(chain));
    applyDraftEnabledKindsForChain(chain);
    setFormError(null);
    setRelayPanelAlert(null);
  }

  function fillDefaultCreateHopRows() {
    if (profiles.length >= 2) {
      setHopRows([
        { key: nextHopKeyRef.current++, vpnProfileId: String(profiles[0].id) },
        { key: nextHopKeyRef.current++, vpnProfileId: String(profiles[1].id) },
      ]);
    } else if (profiles.length === 1) {
      setHopRows([{ key: nextHopKeyRef.current++, vpnProfileId: String(profiles[0].id) }]);
    } else {
      setHopRows([]);
    }
  }

  function resetCreateDraftKinds() {
    kindsUserTouchedRef.current = false;
    if (catalogKindIds.length > 0) {
      setDraftEnabledKinds(new Set(catalogKindIds));
    } else {
      setDraftEnabledKinds(new Set());
    }
  }

  function handleResetEditor() {
    setFormError(null);
    if (editorState.mode === "edit") {
      if (!selectedChain) {
        return;
      }
      loadChainIntoEditor(selectedChain);
      return;
    }

    editorLoadedTargetRef.current = "create";
    createHopsUserEditedRef.current = false;
    kindsUserTouchedRef.current = false;
    setChainName("");
    setCreateCdnEnabled(false);
    setCreateCdnDomain("");
    setCreateCdnProvider("yandex-cdn");
    setCreateCdnPath(newRandomCdnXhttpPath());
    setCreateCdnEndpointId(null);
    if (catalogKindIds.length > 0) {
      setDraftEnabledKinds(new Set(catalogKindIds));
    } else {
      setDraftEnabledKinds(new Set());
    }
    fillDefaultCreateHopRows();
  }

  function handleToggleDraftProfileKind(kind: string) {
    kindsUserTouchedRef.current = true;
    setDraftEnabledKinds((current) => {
      const next = new Set(current);
      if (next.has(kind)) {
        if (next.size <= 1) {
          return current;
        }
        next.delete(kind);
      } else {
        next.add(kind);
      }
      return next;
    });
    setFormError(null);
  }

  function handleNewChain() {
    userRequestedCreateRef.current = true;
    editorLoadedTargetRef.current = null;
    resetCreateDraftKinds();
    setEditorState({ mode: "create" });
    syncChainQueryParam(null);
    setRelayPanelAlert(null);
    setCreateCdnEnabled(false);
    setCreateCdnDomain("");
    setCreateCdnProvider("yandex-cdn");
    setCreateCdnPath(newRandomCdnXhttpPath());
    setCreateCdnEndpointId(null);
  }

  function markCreateHopsEdited() {
    if (editorState.mode === "create") {
      createHopsUserEditedRef.current = true;
    }
  }

  function handleAddHop() {
    markCreateHopsEdited();
    setHopRows((current) => [...current, makeHopRow()]);
    setFormError(null);
  }

  function handleRemoveHop(key: number) {
    markCreateHopsEdited();
    setHopRows((current) => current.filter((row) => row.key !== key));
    setFormError(null);
  }

  function handleMoveHop(index: number, direction: -1 | 1) {
    markCreateHopsEdited();
    setHopRows((current) => {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= current.length) {
        return current;
      }

      const next = [...current];
      const [moved] = next.splice(index, 1);
      next.splice(nextIndex, 0, moved);
      return next;
    });
  }

  function handleHopChange(key: number, vpnProfileId: string) {
    markCreateHopsEdited();
    setHopRows((current) =>
      current.map((row) => (row.key === key ? { ...row, vpnProfileId } : row)),
    );
    setFormError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    setRelayPanelAlert(null);

    const result = validateChain(chainName, hopRows);
    if (hasValidationError(result)) {
      setFormError(result.error);
      return;
    }

    const relayKindPayload =
      hopRows.length === 2 && catalogKindIds.length > 0
        ? enabledKindsForSave(catalogKindIds, draftEnabledKinds)
        : undefined;
    if (hopRows.length === 2 && draftEnabledKinds.size === 0) {
      setFormError("Enable at least one protocol profile for this chain.");
      return;
    }

    const savePayload: ChainWritePayload = {
      ...result.payload,
      ...(relayKindPayload !== undefined ? { enabledRelayProfileKinds: relayKindPayload } : {}),
    };

    if (editorState.mode === "create") {
      if (
        result.payload.vpnProfileIds.length === 2 &&
        createCdnEnabled &&
        createCdnEndpointId == null &&
        !createCdnDomain.trim()
      ) {
        setFormError("Delivery domain is required when Whitelist / CDN bypass is enabled.");
        return;
      }
      const created = await createMutation.mutateAsync(savePayload);
      let nextChain = created;
      if (result.payload.vpnProfileIds.length === 2) {
        const relayBody =
          createCdnEndpointId != null
            ? { cdnEndpointId: createCdnEndpointId, cdnFallback: { enabled: false as const } }
            : createCdnEnabled
              ? {
                  cdnFallback: {
                    enabled: true as const,
                    provider: createCdnProvider,
                    deliveryDomain: createCdnDomain.trim(),
                    xhttpPath: createCdnPath.trim() || newRandomCdnXhttpPath(),
                  },
                }
              : {};
        try {
          const ensured = await ensureChainRelay(created.id, relayBody);
          nextChain = ensured.chain;
          await queryClient.invalidateQueries({ queryKey: chainsQueryKey });
          await queryClient.invalidateQueries({ queryKey: ["cdn-domains"] });
        } catch (err) {
          await queryClient.invalidateQueries({ queryKey: chainsQueryKey });
          userRequestedCreateRef.current = false;
          loadChainIntoEditor(created);
          setRelayPanelAlert(
            `Chain created, but CDN settings were not saved: ${getErrorMessage(err)}`,
          );
          return;
        }
      }
      userRequestedCreateRef.current = false;
      openChainInViewAfterSave(nextChain);
      return;
    }

    const updated = await updateMutation.mutateAsync({
      id: editorState.chainId,
      payload: savePayload,
    });
    openChainInViewAfterSave(updated);
  }

  function handleDelete(chain: Chain) {
    setCleanupServersOnDelete(true);
    setDeleteTarget(chain);
  }

  async function confirmDeleteChain() {
    if (!deleteTarget) return;
    await deleteMutation.mutateAsync({
      id: deleteTarget.id,
      cleanupServers: cleanupServersOnDelete,
    });
  }

  async function copyClientAccessField(label: string, text: string) {
    setClientAccessCopyError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        const message = "Clipboard is not available in this browser.";
        setClientAccessCopyError(message);
        window.alert(message);
        return;
      }
      await navigator.clipboard.writeText(text);
    } catch {
      const message = `Could not copy ${label}.`;
      setClientAccessCopyError(message);
      window.alert(message);
    }
  }

  const saveLabel = isCreateMode
    ? isSaving
      ? "Creating..."
      : "Create chain"
    : isSaving
      ? "Saving..."
      : "Save changes";

  function getGenerateProfileDisabledReason(chain: Chain): string | null {
    if (profilesQuery.isPending) {
      return "Loading VPN profiles…";
    }
    if (profilesQuery.isError) {
      return "VPN profiles could not be loaded.";
    }
    if (chain.hops.length === 0) {
      return "Add at least one hop before generating a client profile.";
    }
    for (const hop of chain.hops) {
      const profile = profilesQuery.data?.find((p) => p.id === hop.vpnProfileId);
      if (!profile) {
        return "A hop VPN profile was not found. Refresh or fix the chain.";
      }
    }
    return null;
  }

  return (
    <div style={chainsPageRootStackStyle}>
      <section className="vm-card" style={cardStyle}>
        <div className="vm-page-header" style={headerRowStyle}>
          <div>
            <div style={eyebrowStyle}>Chains</div>
            <h2 style={pageTitleStyle}>VPN chains</h2>
            <p style={helperTextStyle}>
              Set up multi-hop VPN chains (Entry → Exit), apply protocols, and share
              subscription links from one place.
            </p>
          </div>
          <button
            disabled={isSaving}
            onClick={handleNewChain}
            style={primaryButtonStyle}
            type="button"
          >
            New chain
          </button>
        </div>

        {chainsQuery.isPending ? (
          <div style={emptyStateStyle}>Loading chains...</div>
        ) : chainsQuery.isError ? (
          <div style={errorStyle}>{getErrorMessage(chainsQuery.error)}</div>
        ) : chains.length === 0 ? (
          <div style={emptyStateStyle}>No chains yet. Create one to get started.</div>
        ) : (
          <div style={{ marginTop: "20px" }}>
            <div style={chainRailStyle}>
              {chains.map((chain) => {
                const isSelected =
                  (editorState.mode === "view" || editorState.mode === "edit") &&
                  editorState.chainId === chain.id;
                const isEditingThisChain =
                  editorState.mode === "edit" && editorState.chainId === chain.id;
                const isDeletingThisChain =
                  isDeleting && deleteMutation.variables?.id === chain.id;
                const generateDisabledReason = getGenerateProfileDisabledReason(chain);
                const canGenerateProfile = generateDisabledReason === null;
                const isGeneratingThisChain =
                  generateProfileMutation.isPending &&
                  generateProfileMutation.variables === chain.id;
                const generateProfileErrorThisChain =
                  generateProfileMutation.isError &&
                  generateProfileMutation.variables === chain.id
                    ? getErrorMessage(generateProfileMutation.error)
                    : null;

                return (
                  <article
                    key={chain.id}
                    className="vm-chain-rail-card"
                    onClick={() => handleChainCardBackgroundClick(chain)}
                    style={{
                      ...chainCardStyle,
                      borderColor: isSelected ? "#111827" : "#e5e7eb",
                      background: isSelected ? "#f9fafb" : "#ffffff",
                      minWidth: "240px",
                      flex: "0 0 auto",
                      cursor: "pointer",
                    }}
                  >
                    <div className="vm-chain-rail-card-content" style={chainCardContentStyle}>
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="vm-chain-card-name-btn"
                            aria-current={isSelected ? "true" : undefined}
                            onClick={(event) => {
                              event.stopPropagation();
                              openChainInView(chain);
                            }}
                            style={chainNameButtonStyle}
                          >
                            {chain.name}
                          </button>
                          {chain.hops.length === 2 ? (() => {
                            const st = statusBadgeInfo(chain.relay);
                            return (
                              <span
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  padding: "2px 8px",
                                  borderRadius: "999px",
                                  fontSize: "11px",
                                  fontWeight: 600,
                                  background: st.bg,
                                  color: st.fg,
                                  border: `1px solid ${st.border}`,
                                }}
                              >
                                {st.label}
                              </span>
                            );
                          })() : null}
                        </div>
                        <div style={chainMetaStyle}>
                          {chain.hops.length > 0
                            ? [...chain.hops]
                                .sort((a, b) => a.position - b.position)
                                .map((h) => h.label)
                                .join(" → ")
                            : `${chain.vpnProfileIds.length} ${chain.vpnProfileIds.length === 1 ? "hop" : "hops"}`}
                          {chain.relay
                            ? ` · ${chain.relay.subscriberCount} ${chain.relay.subscriberCount === 1 ? "subscriber" : "subscribers"}`
                            : ""}
                        </div>
                      </div>
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                          alignItems: "flex-end",
                          minWidth: 0,
                        }}
                      >
                        <div style={actionRowStyle}>
                          <button
                            disabled={isSaving || isDeletingThisChain}
                            onClick={(event) => {
                              event.stopPropagation();
                              loadChainIntoEditor(chain);
                            }}
                            style={secondaryButtonStyle}
                            type="button"
                          >
                            {isEditingThisChain ? "Editing" : "Edit"}
                          </button>
                          {!chain.relay ? (
                          <button
                            disabled={
                              !canGenerateProfile ||
                              isSaving ||
                              isDeletingThisChain ||
                              isGeneratingThisChain
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              generateProfileMutation.mutate(chain.id);
                            }}
                            title={
                              canGenerateProfile
                                ? "Generate VLESS share link and subscription URL"
                                : (generateDisabledReason ?? undefined)
                            }
                            style={secondaryButtonStyle}
                            type="button"
                          >
                            {isGeneratingThisChain ? "Generating..." : "Generate profile"}
                          </button>
                          ) : null}
                          <button
                            disabled={isDeletingThisChain}
                            onClick={(event) => {
                              event.stopPropagation();
                              handleDelete(chain);
                            }}
                            style={dangerButtonStyle}
                            type="button"
                          >
                            {isDeletingThisChain ? "Deleting..." : "Delete"}
                          </button>
                        </div>
                        {generateProfileErrorThisChain ? (
                          <div
                            style={{
                              ...errorStyle,
                              marginTop: 0,
                              width: "100%",
                              maxWidth: "280px",
                              boxSizing: "border-box",
                            }}
                          >
                            {generateProfileErrorThisChain}
                          </div>
                        ) : null}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {relayPanelAlert ? (
        <div style={{ ...errorStyle, marginBottom: "12px" }} role="alert" data-testid="relay-panel-alert">
          {relayPanelAlert}
        </div>
      ) : null}

      {isViewMode && selectedChain ? (
        <ChainDetailsHeader
          chain={selectedChain}
          protocolCatalog={protocolCatalog.map((entry) => ({
            kind: entry.kind,
            label: entry.label,
          }))}
        />
      ) : null}

      {!isCreateMode && selectedChain && selectedChain.hops.length === 2 ? (
        <ChainRelayPanel
          key={selectedChain.id}
          chainId={selectedChain.id}
          chainName={selectedChain.name}
          hopCount={selectedChain.hops.length}
          entryLabel={sortedHopsForDiagram[0]?.label ?? "Entry"}
          exitLabel={sortedHopsForDiagram[1]?.label ?? "Exit"}
          entryProfileId={sortedHopsForDiagram[0]?.vpnProfileId ?? null}
          exitProfileId={sortedHopsForDiagram[1]?.vpnProfileId ?? null}
          exitHost={
            profiles.find((p) => p.id === sortedHopsForDiagram[1]?.vpnProfileId)?.host ?? ""
          }
          relay={selectedChain.relay}
          viewMode={isViewMode}
          onChainUpdated={async () => {
            await queryClient.invalidateQueries({ queryKey: chainsQueryKey });
          }}
        />
      ) : null}

      {!isCreateMode && selectedChain && selectedChain.hops.length > 2 ? (
        <section className="vm-card" style={cardStyle}>
          <ChainSegmentTunnelPanel
            key={selectedChain.id}
            chainId={selectedChain.id}
            hopCount={selectedChain.hops.length}
          />
        </section>
      ) : null}

      {showEditorForm ? (
      <section className="vm-card" style={cardStyle}>
        <div style={editorHeaderStyle}>
          <div>
            <div style={eyebrowStyle}>
              {isCreateMode ? "New chain" : `Editing #${selectedChain?.id ?? ""}`}
            </div>
            <h2 style={pageTitleStyle}>{isCreateMode ? "Chain builder" : "Edit chain"}</h2>
            <p style={helperTextStyle}>
              Choose an ordered list of VPN profile hops. The first hop is the chain
              entry point.
            </p>
          </div>
        </div>

        {mutationError ? <div style={errorStyle}>{getErrorMessage(mutationError)}</div> : null}

        <form onSubmit={(event) => void handleSubmit(event)} style={formStyle}>
          <label style={labelStyle}>
            Chain name
            <input
              onChange={(event) => {
                setChainName(event.target.value);
                setFormError(null);
              }}
              style={inputStyle}
              value={chainName}
            />
          </label>

          <div style={sectionHeaderStyle}>
            <div>
              <h3 style={sectionTitleStyle}>Hops</h3>
              <p style={helperTextStyle}>Reorder the selected VPN profiles to define the path.</p>
            </div>
            <button
              disabled={profilesQuery.isPending || profiles.length === 0}
              onClick={handleAddHop}
              style={secondaryButtonStyle}
              type="button"
            >
              Add hop
            </button>
          </div>

          {profilesQuery.isPending ? (
            <div style={emptyStateStyle}>Loading VPN profiles...</div>
          ) : profilesQuery.isError ? (
            <div style={errorStyle}>{getErrorMessage(profilesQuery.error)}</div>
          ) : profiles.length === 0 ? (
            <div style={emptyStateStyle}>
              No VPN profiles available yet. Create one on the VPNs page before building a
              chain.
            </div>
          ) : hopRows.length === 0 ? (
            <div style={emptyStateStyle}>Add your first hop to start building the chain.</div>
          ) : (
            <div style={hopListStyle}>
              {hopRows.map((row, index) => {
                const selectedProfileExists = profiles.some(
                  (profile) => String(profile.id) === row.vpnProfileId,
                );

                return (
                  <div key={row.key} className="vm-hop-row" style={hopRowStyle}>
                    <div style={hopIndexStyle}>
                      {hopRows.length === 2
                        ? index === 0
                          ? "Entry (Hop 1)"
                          : "Exit (Hop 2)"
                        : `Hop ${index + 1}`}
                    </div>
                    <select
                      onChange={(event) => handleHopChange(row.key, event.target.value)}
                      style={selectStyle}
                      value={row.vpnProfileId}
                    >
                      {!selectedProfileExists && row.vpnProfileId !== "" ? (
                        <option value={row.vpnProfileId}>
                          Profile {row.vpnProfileId} (unavailable)
                        </option>
                      ) : null}
                      {profiles.map((profile) => (
                        <option key={profile.id} value={String(profile.id)}>
                          #{profile.id} {profile.label}
                        </option>
                      ))}
                    </select>
                    <div style={actionRowStyle}>
                      <button
                        disabled={index === 0}
                        onClick={() => handleMoveHop(index, -1)}
                        style={secondaryButtonStyle}
                        type="button"
                      >
                        Up
                      </button>
                      <button
                        disabled={index === hopRows.length - 1}
                        onClick={() => handleMoveHop(index, 1)}
                        style={secondaryButtonStyle}
                        type="button"
                      >
                        Down
                      </button>
                      <button
                        onClick={() => handleRemoveHop(row.key)}
                        style={dangerButtonStyle}
                        type="button"
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {isCreateMode && hopRows.length === 2 ? (
            <div
              style={{
                padding: "14px",
                borderRadius: "12px",
                border: "1px solid #e5e7eb",
                background: "#f9fafb",
                display: "grid",
                gap: "10px",
              }}
            >
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  fontSize: "14px",
                  fontWeight: 600,
                  color: "#111827",
                  cursor: "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={createCdnEnabled}
                  onChange={(e) => setCreateCdnEnabled(e.target.checked)}
                />
                Whitelist / CDN bypass — optional
              </label>
              {createCdnEnabled ? (
                <CdnBypassChainEditor
                  entryProfileId={createHopProfileIds.entryProfileId}
                  exitProfileId={createHopProfileIds.exitProfileId}
                  exitLabel={
                    profiles.find((p) => p.id === createHopProfileIds.exitProfileId)?.label ??
                    "this exit"
                  }
                  originHost={createExitHost}
                  provider={createCdnProvider}
                  onProviderChange={setCreateCdnProvider}
                  deliveryDomain={createCdnDomain}
                  onDeliveryDomainChange={setCreateCdnDomain}
                  xhttpPath={createCdnPath}
                  onXhttpPathChange={setCreateCdnPath}
                  createFormMode
                  attachedCdnEndpointId={createCdnEndpointId}
                  onAttachCdnEndpoint={(id) => {
                    setCreateCdnEndpointId(id);
                    setCreateCdnEnabled(true);
                  }}
                  onClearCdnEndpoint={() => setCreateCdnEndpointId(null)}
                  disabled={isSaving}
                />
              ) : null}
            </div>
          ) : null}

          {hopRows.length === 2 ? (
            <div style={{ display: "grid", gap: "12px" }}>
              <div>
                <h3 style={sectionTitleStyle}>Protocol profiles</h3>
                <p style={helperTextStyle}>
                  Choose which client protocol profiles this chain exposes. Changes apply when you
                  save the chain (not on each checkbox).
                </p>
              </div>
              {protocolCatalogQuery.isPending ? (
                <div style={emptyStateStyle}>Loading protocol catalog…</div>
              ) : protocolCatalogQuery.isError ? (
                <div style={errorStyle}>Could not load protocol catalog.</div>
              ) : (
                <ChainRelayProfileChecklist
                  catalog={protocolCatalog}
                  disabled={isSaving}
                  enabledKinds={draftEnabledKinds}
                  onToggle={handleToggleDraftProfileKind}
                />
              )}
            </div>
          ) : null}

          {formError ? <div style={errorStyle}>{formError}</div> : null}

          <div style={editorActionsStyle}>
            <button
              disabled={isSaving}
              onClick={handleResetEditor}
              style={ghostButtonStyle}
              type="button"
            >
              Reset editor
            </button>
            <button
              disabled={isSaving || profilesQuery.isPending}
              style={primaryButtonStyle}
              type="submit"
            >
              {saveLabel}
            </button>
          </div>
        </form>
      </section>
      ) : null}

      <section className="vm-card" style={cardStyle}>
        <div style={sectionHeaderStyle}>
          <h3 style={{ ...sectionTitleStyle, margin: 0 }}>Traffic diagram</h3>
          <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
            <button
              ref={expandDiagramButtonRef}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={diagramModalOpen}
              aria-label="Expand diagram"
              onClick={() => setDiagramModalOpen(true)}
              style={ghostButtonStyle}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 14 14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                style={{ display: "block" }}
              >
                <path d="M1 5V1h4M9 1h4v4M13 9v4H9M5 13H1V9" />
              </svg>
            </button>
          </div>
        </div>
        <p style={helperTextStyle}>
          VPN hop order and per-hop routing. Edit routing rules on the Routing page.
        </p>
        <div ref={diagramContainerRef} style={diagramMeasureStyle}>
          {diagramWidth > 0 ? (
            <ChainTrafficDiagram
              diagramKey={trafficDiagramKeyValue}
              draftLabels={draftDiagramLabels}
              hops={isCreateMode ? [] : sortedHopsForDiagram}
              routingByChainHopId={routingByChainHopId}
              routingFailedChainHopIds={routingFailedChainHopIds}
              routingLoading={routingLoading}
              width={diagramWidth}
            />
          ) : null}
        </div>
      </section>

      {diagramModalOpen ? (
        <div
          className="vm-modal-backdrop"
          role="presentation"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 50,
            background: "rgba(15, 23, 42, 0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "24px",
          }}
        >
          <div
            className="vm-modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="traffic-diagram-dialog-title"
            style={{
              width: "min(96vw, 1100px)",
              maxHeight: "90vh",
              overflow: "auto",
              borderRadius: "16px",
              background: "#ffffff",
              boxShadow: "0 24px 64px rgba(15, 23, 42, 0.2)",
              padding: "20px",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "12px",
              }}
            >
              <h3
                id="traffic-diagram-dialog-title"
                style={{ ...sectionTitleStyle, margin: 0 }}
              >
                Traffic diagram
              </h3>
              <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                <button
                  type="button"
                  onClick={() => modalDiagramRef.current?.resetView()}
                  style={ghostButtonStyle}
                >
                  Reset view
                </button>
                <button
                  ref={modalCloseButtonRef}
                  type="button"
                  aria-label="Close diagram"
                  onClick={() => setDiagramModalOpen(false)}
                  style={ghostButtonStyle}
                >
                  Close
                </button>
              </div>
            </div>
            <div ref={modalDiagramContainerRef} style={{ width: "100%", minHeight: 240 }}>
              {modalDiagramWidth > 0 ? (
                <ChainTrafficDiagram
                  ref={modalDiagramRef}
                  diagramKey={trafficDiagramKeyValue}
                  draftLabels={draftDiagramLabels}
                  hideInternalReset
                  hops={isCreateMode ? [] : sortedHopsForDiagram}
                  routingByChainHopId={routingByChainHopId}
                  routingFailedChainHopIds={routingFailedChainHopIds}
                  routingLoading={routingLoading}
                  width={modalDiagramWidth}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {clientAccessModalOpen && clientAccessPayload ? (
        <div
          className="vm-modal-backdrop"
          role="presentation"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 50,
            background: "rgba(15, 23, 42, 0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "24px",
          }}
        >
          <div
            className="vm-modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="client-access-dialog-title"
            style={{
              width: "min(96vw, 640px)",
              maxHeight: "90vh",
              overflow: "auto",
              borderRadius: "16px",
              background: "#ffffff",
              boxShadow: "0 24px 64px rgba(15, 23, 42, 0.2)",
              padding: "20px",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "16px",
              }}
            >
              <h3
                id="client-access-dialog-title"
                style={{ ...sectionTitleStyle, margin: 0 }}
              >
                Client access
              </h3>
              <button
                ref={clientAccessModalCloseRef}
                type="button"
                aria-label="Close client access"
                onClick={closeClientAccessModal}
                style={ghostButtonStyle}
              >
                Close
              </button>
            </div>
            {clientAccessCopyError ? (
              <div style={{ ...errorStyle, marginTop: 0, marginBottom: "12px" }}>
                {clientAccessCopyError}
              </div>
            ) : null}
            <div style={{ display: "grid", gap: "16px" }}>
              <label style={labelStyle}>
                VLESS share link
                <div style={readonlyFieldRowStyle}>
                  <textarea
                    readOnly
                    rows={3}
                    style={readonlyTextareaStyle}
                    value={clientAccessPayload.vlessShareLink}
                  />
                  <button
                    onClick={() =>
                      void copyClientAccessField(
                        "VLESS share link",
                        clientAccessPayload.vlessShareLink,
                      )
                    }
                    style={secondaryButtonStyle}
                    type="button"
                  >
                    Copy
                  </button>
                </div>
              </label>
              <label style={labelStyle}>
                Subscription URL
                <div style={readonlyFieldRowStyle}>
                  <textarea
                    readOnly
                    rows={3}
                    style={readonlyTextareaStyle}
                    value={clientAccessPayload.subscriptionUrl}
                  />
                  <button
                    onClick={() =>
                      void copyClientAccessField(
                        "subscription URL",
                        clientAccessPayload.subscriptionUrl,
                      )
                    }
                    style={secondaryButtonStyle}
                    type="button"
                  >
                    Copy
                  </button>
                </div>
              </label>
            </div>
          </div>
        </div>
      ) : null}

      {deleteTarget ? (
        <div
          className="vm-modal-backdrop"
          role="presentation"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 1000,
            background: "rgba(15, 23, 42, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
          }}
        >
          <div
            className="vm-modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-chain-dialog-title"
            style={{
              width: "min(96vw, 520px)",
              borderRadius: "16px",
              background: "#ffffff",
              boxShadow: "0 24px 64px rgba(15, 23, 42, 0.2)",
              padding: "20px",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "12px",
              }}
            >
              <h3 id="delete-chain-dialog-title" style={{ ...sectionTitleStyle, margin: 0 }}>
                Delete chain “{deleteTarget.name}”?
              </h3>
              <button
                type="button"
                aria-label="Close delete chain dialog"
                disabled={isDeleting}
                onClick={() => setDeleteTarget(null)}
                style={ghostButtonStyle}
              >
                Close
              </button>
            </div>

            <p style={{ margin: "0 0 14px", color: "#4b5563", fontSize: "0.9rem", lineHeight: 1.5 }}>
              This deletes the chain configuration from vpn-manager.
            </p>

            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "10px",
                padding: "12px",
                borderRadius: "10px",
                border: "1px solid #e5e7eb",
                background: "#f9fafb",
                cursor: "pointer",
                fontSize: "0.875rem",
                color: "#111827",
              }}
            >
              <input
                type="checkbox"
                checked={cleanupServersOnDelete}
                disabled={isDeleting}
                onChange={(e) => setCleanupServersOnDelete(e.target.checked)}
                style={{ marginTop: "3px" }}
              />
              <span>
                <strong>Also stop &amp; remove chain services, configs, and firewall rules on Entry/Exit servers</strong>
                <span style={{ display: "block", marginTop: "4px", color: "#6b7280", fontSize: "0.8rem" }}>
                  Uncheck to delete only the database record (for example, if a server is offline).
                </span>
              </span>
            </label>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "18px" }}>
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeleteTarget(null)}
                style={secondaryButtonStyle}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => void confirmDeleteChain()}
                style={{
                  ...dangerButtonStyle,
                  background: "#dc2626",
                  color: "#ffffff",
                  borderColor: "#b91c1c",
                }}
              >
                {isDeleting ? "Deleting..." : "Delete chain"}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {deleteTeardownNotice ? (
        <div
          role="status"
          style={{
            position: "fixed",
            bottom: "20px",
            right: "20px",
            zIndex: 900,
            maxWidth: "460px",
            padding: "14px 16px",
            borderRadius: "12px",
            border: "1px solid #cbd5e1",
            background: "#ffffff",
            boxShadow: "0 16px 36px rgba(15, 23, 42, 0.16)",
            fontSize: "0.85rem",
            color: "#1e293b",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "center" }}>
            <strong>Deleted “{deleteTeardownNotice.chainName}”</strong>
            <button
              type="button"
              onClick={() => setDeleteTeardownNotice(null)}
              style={ghostButtonStyle}
            >
              Dismiss
            </button>
          </div>
          <ul style={{ margin: "8px 0 0", paddingLeft: "18px", display: "grid", gap: "4px" }}>
            {deleteTeardownNotice.hosts.map((h) => (
              <li key={`${h.profileId}-${h.side ?? "host"}`}>
                <strong>{h.label}</strong> ({h.side ?? h.host}):{" "}
                {h.ok
                  ? `stopped ${h.stoppedUnits.length} unit(s), removed ${h.removedPaths.length} path(s), closed ${h.closedFirewall.length} fw rule(s)`
                  : `cleanup failed (${h.error ?? "unreachable"})`}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

const cardStyle: CSSProperties = {
  padding: "24px",
  borderRadius: "16px",
  background: "#ffffff",
  boxShadow: "0 16px 40px rgba(15, 23, 42, 0.08)",
};

const headerRowStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "16px",
};

const editorHeaderStyle: CSSProperties = {
  marginBottom: "24px",
};

const diagramMeasureStyle: CSSProperties = {
  marginTop: "12px",
  width: "100%",
};

const sectionHeaderStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "16px",
};

const pageTitleStyle: CSSProperties = {
  margin: "8px 0 12px",
  fontSize: "1.75rem",
  color: "#111827",
};

const sectionTitleStyle: CSSProperties = {
  margin: "0 0 8px",
  fontSize: "1.15rem",
  color: "#111827",
};

const eyebrowStyle: CSSProperties = {
  fontSize: "0.75rem",
  fontWeight: 700,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  color: "#6b7280",
};

const helperTextStyle: CSSProperties = {
  margin: 0,
  color: "#4b5563",
  lineHeight: 1.5,
};

const chainCardStyle: CSSProperties = {
  padding: "16px",
  border: "1px solid #e5e7eb",
  borderRadius: "14px",
};

const chainCardContentStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  alignItems: "flex-start",
  gap: "16px",
};

const chainNameStyle: CSSProperties = {
  margin: 0,
  fontSize: "1rem",
  color: "#111827",
};

const chainNameButtonStyle: CSSProperties = {
  ...chainNameStyle,
  display: "inline",
  border: "none",
  background: "transparent",
  padding: 0,
  cursor: "pointer",
  textAlign: "left",
  font: "inherit",
  fontWeight: 600,
};

const chainMetaStyle: CSSProperties = {
  marginTop: "6px",
  color: "#4b5563",
  fontSize: "0.95rem",
};

const formStyle: CSSProperties = {
  display: "grid",
  gap: "20px",
};

const labelStyle: CSSProperties = {
  display: "grid",
  gap: "8px",
  fontWeight: 600,
  color: "#111827",
};

const inputStyle: CSSProperties = {
  width: "100%",
  padding: "12px 14px",
  border: "1px solid #d1d5db",
  borderRadius: "10px",
  fontSize: "1rem",
  boxSizing: "border-box",
};

const selectStyle: CSSProperties = {
  ...inputStyle,
  minWidth: 0,
};

const hopListStyle: CSSProperties = {
  display: "grid",
  gap: "12px",
};

const hopRowStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "auto minmax(0, 1fr) auto",
  gap: "12px",
  alignItems: "center",
  padding: "14px",
  borderRadius: "14px",
  border: "1px solid #e5e7eb",
  background: "#f9fafb",
};

const hopIndexStyle: CSSProperties = {
  minWidth: "56px",
  fontWeight: 700,
  color: "#374151",
};

const actionRowStyle: CSSProperties = {
  display: "flex",
  gap: "8px",
  flexWrap: "wrap",
};

const baseButtonStyle: CSSProperties = {
  padding: "10px 14px",
  borderRadius: "10px",
  fontSize: "0.95rem",
  fontWeight: 600,
  cursor: "pointer",
  border: "1px solid transparent",
};

const primaryButtonStyle: CSSProperties = {
  ...baseButtonStyle,
  background: "#111827",
  color: "#ffffff",
};

const secondaryButtonStyle: CSSProperties = {
  ...baseButtonStyle,
  background: "#ffffff",
  color: "#111827",
  borderColor: "#d1d5db",
};

const ghostButtonStyle: CSSProperties = {
  ...baseButtonStyle,
  background: "#ffffff",
  color: "#111827",
  borderColor: "#d1d5db",
};

const dangerButtonStyle: CSSProperties = {
  ...baseButtonStyle,
  background: "#fef2f2",
  color: "#b91c1c",
  borderColor: "#fecaca",
};

const editorActionsStyle: CSSProperties = {
  display: "flex",
  justifyContent: "space-between",
  gap: "12px",
  flexWrap: "wrap",
};

const emptyStateStyle: CSSProperties = {
  marginTop: "24px",
  padding: "24px",
  borderRadius: "14px",
  background: "#f9fafb",
  color: "#4b5563",
  border: "1px dashed #d1d5db",
};

const errorStyle: CSSProperties = {
  marginTop: "16px",
  padding: "12px 14px",
  borderRadius: "10px",
  background: "#fef2f2",
  color: "#b91c1c",
  border: "1px solid #fecaca",
};

const readonlyFieldRowStyle: CSSProperties = {
  display: "flex",
  gap: "10px",
  alignItems: "flex-start",
};

const readonlyTextareaStyle: CSSProperties = {
  ...inputStyle,
  flex: 1,
  minWidth: 0,
  resize: "vertical",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  lineHeight: 1.4,
};
