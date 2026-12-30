import { useSyncExternalStore } from "react";
import { client } from "~/api/client";
import type { AgentInfo, ConfigOption, SlashCommand } from "~/api/types";
import { translate } from "~/i18n";
import { resolvedLanguage, usePrefs } from "./prefs";
import { errorMessage } from "./toast";

export type AgentOptionSelection = { optionId: string; value: string };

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

export function agentOptionsCacheKey(
  agentId: string,
  cwd: string | null | undefined,
  selected?: AgentOptionSelection | null,
) {
  const key = agentId + "::" + (cwd?.trim() ?? "");
  return selected ? key + "::" + selected.optionId + "::" + selected.value : key;
}

export function getCachedAgentOptions(
  agentId: string,
  cwd?: string | null,
  selected?: AgentOptionSelection | null,
): CachedAgentOptions {
  return snapshotMap[agentOptionsCacheKey(agentId, cwd, selected)] ?? EMPTY;
}

export function useAllCachedAgentOptions(): Record<string, CachedAgentOptions> {
  return useSyncExternalStore(subscribe, () => snapshotMap, () => snapshotMap);
}
export type SelectedModelOptions = {
  options: ConfigOption[] | undefined;
  loading: boolean;
  error: string | null;
};

export function selectedModelOptions(
  selected: AgentOptionSelection | null | undefined,
  entry: CachedAgentOptions | undefined,
): SelectedModelOptions {
  if (!selected) return { options: undefined, loading: false, error: null };
  const options = entry?.loaded && !entry.error && entry.options.length > 0 ? entry.options : undefined;
  return {
    options,
    loading: !options && (!entry || entry.loading),
    error: entry?.error ?? null,
  };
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
  opts?: { prepare?: boolean; force?: boolean; revision?: number; selected?: AgentOptionSelection | null; agentName?: string },
): Promise<CachedAgentOptions> {
  const key = agentOptionsCacheKey(agentId, cwd, opts?.selected);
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

  const request = (prepare: boolean) =>
    client().request("agents.options", {
      agentId,
      ...(cwd?.trim() ? { cwd: cwd.trim() } : {}),
      ...(opts?.selected ? { selected: { [opts.selected.optionId]: opts.selected.value } } : {}),
      ...(prepare ? { prepare: true } : {}),
    });
  const selected = opts?.selected ?? null;
  const initial = request(!!opts?.prepare);
  const task = (selected && !opts?.prepare ? initial.then((result) => (result.needsSession ? request(true) : result)) : initial)
    .then((result) => {
      if (selected) {
        const applied = result.options.find((option) => option.id === selected.optionId);
        if (result.needsSession || !applied) {
          throw new Error(translate(resolvedLanguage(usePrefs.getState().language), "composer.modelUnavailable"));
        }
        if (applied.currentValue !== selected.value) {
          throw new Error(
            translate(resolvedLanguage(usePrefs.getState().language), "composer.modelWithdrawn", {
              agent: opts?.agentName ?? agentId,
            }),
          );
        }
      }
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
