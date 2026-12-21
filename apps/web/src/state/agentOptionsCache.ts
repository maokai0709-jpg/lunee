import { useSyncExternalStore } from "react";
import { client } from "~/api/client";
import type { AgentInfo, ConfigOption, SlashCommand } from "~/api/types";
import { errorMessage } from "./toast";

export type CachedAgentOptions = {
  options: ConfigOption[];
  commands: SlashCommand[];
  needsSession: boolean;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  revision: number;
};

const EMPTY: CachedAgentOptions = {
  options: [],
  commands: [],
  needsSession: false,
  loading: false,
  loaded: false,
  error: null,
  revision: 0,
};

let snapshotMap: Record<string, CachedAgentOptions> = {};
const inflight = new Map<string, Promise<CachedAgentOptions>>();
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function agentOptionsCacheKey(agentId: string, cwd: string | null | undefined) {
  return agentId + "::" + (cwd?.trim() ?? "");
}

export function getCachedAgentOptions(agentId: string, cwd?: string | null): CachedAgentOptions {
  return snapshotMap[agentOptionsCacheKey(agentId, cwd)] ?? EMPTY;
}

export function useAllCachedAgentOptions(): Record<string, CachedAgentOptions> {
  return useSyncExternalStore(subscribe, () => snapshotMap, () => snapshotMap);
}

export function setCachedAgentOptions(
  agentId: string,
  cwd: string | null | undefined,
  options: ConfigOption[],
  commands: SlashCommand[] = [],
  needsSession = false,
  revision = 0,
) {
  const key = agentOptionsCacheKey(agentId, cwd);
  snapshotMap = {
    ...snapshotMap,
    [key]: { options, commands, needsSession, loading: false, loaded: true, error: null, revision },
  };
  emit();
}

export function loadAgentOptions(
  agentId: string,
  cwd?: string | null,
  opts?: { prepare?: boolean; force?: boolean; revision?: number },
): Promise<CachedAgentOptions> {
  const key = agentOptionsCacheKey(agentId, cwd);
  const rev = opts?.revision ?? 0;
  const existing = snapshotMap[key];
  if (!opts?.force && !opts?.prepare && existing && existing.loaded && !existing.error && existing.revision === rev) {
    return Promise.resolve(existing);
  }
  const inflightKey = key + "::" + (opts?.prepare ? "prep" : "norm");
  const running = inflight.get(inflightKey);
  if (running) return running;

  snapshotMap = {
    ...snapshotMap,
    [key]: { ...(existing ?? EMPTY), loading: true, error: null, revision: rev },
  };
  emit();

  const task = client()
    .request("agents.options", {
      agentId,
      ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
      ...(opts?.prepare ? { prepare: true } : {}),
    })
    .then((result) => {
      const next: CachedAgentOptions = {
        options: result.options,
        commands: result.commands,
        needsSession: !!result.needsSession,
        loading: false,
        loaded: true,
        error: null,
        revision: rev,
      };
      snapshotMap = { ...snapshotMap, [key]: next };
      emit();
      return next;
    })
    .catch((error) => {
      const next: CachedAgentOptions = {
        ...(snapshotMap[key] ?? EMPTY),
        loading: false,
        loaded: true,
        error: errorMessage(error),
        revision: rev,
      };
      snapshotMap = { ...snapshotMap, [key]: next };
      emit();
      return next;
    })
    .finally(() => {
      inflight.delete(inflightKey);
    });

  inflight.set(inflightKey, task);
  return task;
}

export function prefetchAgentsOptions(
  agents: AgentInfo[],
  cwd: string | null | undefined,
  revisions: Record<string, number>,
) {
  for (const agent of agents) {
    if (!agent.installed || agent.error || agent.auth.state === "required") continue;
    void loadAgentOptions(agent.id, cwd, { revision: revisions[agent.id] ?? 0 });
  }
}
