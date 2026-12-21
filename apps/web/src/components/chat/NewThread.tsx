import { CheckIcon, ChevronDownIcon, FolderGit2Icon, FolderXIcon, GitBranchIcon, GitBranchPlusIcon, PlusIcon, RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import type { AgentInfo, ConfigOption, SlashCommand, WorktreeInfo, WorktreesResult } from "~/api/types";
import { useT } from "~/i18n";
import { basename, samePath, tildePath } from "~/lib/format";
import { cn } from "~/lib/utils";
import { getPrefs, rememberAgentOption, resolveSavedAgentOptions, savePrefs, usePrefs } from "~/state/prefs";
import { actions, newDraftKey, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { ProjectMonogram } from "../ProjectMonogram";
import { SignInMethods } from "../SignIn";
import { FolderBrowser } from "../FolderBrowser";
import { MobileSidebarButton } from "../Shell";
import { isQuickChatFolder, isScratchOrTempPath } from "../sidebar/Sidebar";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle, Menu, MenuGroupLabel, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger } from "../ui/overlay";
import { Input, Spinner } from "../ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { ThreadTabs } from "../ThreadTabs";
import { AgentModelPicker } from "./AgentModelPicker";
import { Composer } from "./Composer";
import { ProjectPicker, projectActivityAt } from "./ProjectPicker";
import { composerControlClass } from "./OptionPicker";


function usable(agent: AgentInfo) {
  return agent.installed && !agent.error;
}

export function NewThread({ projectPath, agentId: routeAgent, tabRoot = null }: { projectPath: string | null; agentId: string | null; tabRoot?: string | null }) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const agentsLoading = useStore((s) => s.agentsLoading);
  const settings = useStore((s) => s.settings);
  const projects = useStore((s) => s.projects);
  const home = useStore((s) => s.app?.homeDir);
  const app = useStore((s) => s.app);
  const [agentId, setAgentId] = useState<string | null>(routeAgent ?? getPrefs().lastAgent ?? null);
  const isEnabled = (id: string) => settings?.agents[id]?.enabled !== false;
  const enabledInstalled = agents.filter((a) => isEnabled(a.id) && a.installed);
  const pickerAgents = enabledInstalled.length > 0 ? enabledInstalled : agents.filter((a) => isEnabled(a.id));
  const [baseOptions, setBaseOptions] = useState<ConfigOption[]>([]);
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const [needsSession, setNeedsSession] = useState(false);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [optionsAttempt, setOptionsAttempt] = useState(0);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [optionsReadyFor, setOptionsReadyFor] = useState<string | null>(null);
  const [defaultModelAcceptedFor, setDefaultModelAcceptedFor] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const bypassMemoryScope = usePrefs((s) => s.bypassMemoryScope);
  const activityDays = usePrefs((s) => s.sidebarActivityDays);
  const reqSeqRef = useRef(0);
  const pendingModelRef = useRef<{ agentId: string; optionId?: string; value: string } | null>(null);

  const selectCwd = (next: string | null) => {
    actions.retargetNewDraft(projectPath, next);
    actions.navigate({ view: "new", projectPath: next, agentId: routeAgent, tabRoot }, true);
  };
  useEffect(() => {
    if (routeAgent) setAgentId(routeAgent);
  }, [routeAgent]);

  const agent =
    agents.find((a) => a.id === agentId && isEnabled(a.id) && usable(a)) ??
    agents.find((a) => isEnabled(a.id) && usable(a) && a.auth.state !== "required") ??
    agents.find((a) => isEnabled(a.id) && usable(a)) ??
    agents.find((a) => a.id === agentId && usable(a)) ??
    agents.find((a) => usable(a) && a.auth.state !== "required") ??
    agents.find(usable);
  const canPrepare = agent && (agent.kind !== "acp" || agent.capabilities.sessionManagement.delete);
  const optionsRevision = useStore((s) => (agent ? (s.optionsRevision[agent.id] ?? 0) : 0));
  const visibleProjects = useMemo(() => {
    return projects
      .filter((p) => p.exists && !p.hidden && !isScratchOrTempPath(p.path) && !isQuickChatFolder(p.path, projects, app))
      .sort((a, b) => {
        const pinnedDiff = Number(b.pinned) - Number(a.pinned);
        if (pinnedDiff !== 0) return pinnedDiff;
        const activityDiff = (projectActivityAt(b) ?? 0) - (projectActivityAt(a) ?? 0);
        if (activityDiff !== 0) return activityDiff;
        return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.path.localeCompare(b.path);
      });
  }, [projects, app]);
  const selectedProject = useMemo(
    () => (projectPath ? projects.find((p) => samePath(p.path, projectPath)) : undefined),
    [projectPath, projects],
  );
  const effectiveCwd = selectedProject?.path ?? projectPath;
  const draftKey = newDraftKey(effectiveCwd);
  const missingFolder = !!selectedProject && !selectedProject.exists;
  const selectedName = effectiveCwd ? (selectedProject?.name ?? (basename(effectiveCwd) || tildePath(effectiveCwd, home))) : null;
  const duplicateProjectName = useMemo(
    () => !!selectedName && visibleProjects.filter((p) => p.name.toLowerCase() === selectedName.toLowerCase()).length > 1,
    [selectedName, visibleProjects],
  );
  const optionContext = JSON.stringify([agent?.id, agent?.version, effectiveCwd]);
  const realProjectCwd = effectiveCwd && !isScratchOrTempPath(effectiveCwd) && !isQuickChatFolder(effectiveCwd, projects, app) ? effectiveCwd : null;
  const worktreeCwd = effectiveCwd && !missingFolder && !isQuickChatFolder(effectiveCwd, projects, app) ? effectiveCwd : null;
  const worktrees = useStore((s) => {
    if (!worktreeCwd) return undefined;
    const direct = s.worktrees[worktreeCwd];
    if (direct) return direct;
    return Object.values(s.worktrees).find((result) => result.worktrees.some((wt) => samePath(wt.path, worktreeCwd)));
  });

  useEffect(() => {
    if (worktreeCwd) void actions.refreshWorktrees(worktreeCwd);
  }, [worktreeCwd]);

  const hydrateLoadedOptions = (
    targetAgentId: string,
    targetCwd: string | null,
    targetRealCwd: string | null,
    result: { options: ConfigOption[]; commands: SlashCommand[]; needsSession?: boolean },
    seq: number,
    prepareModel = false,
  ) => {
    setBaseOptions(result.options);
    const baseDefaults = Object.fromEntries(result.options.map((option) => [option.id, option.currentValue]));
    setDefaults(baseDefaults);
    setCommands(result.commands);
    setNeedsSession(!!result.needsSession);
    const saved = resolveSavedAgentOptions(targetAgentId, targetRealCwd, result.options, bypassMemoryScope);
    if (pendingModelRef.current && pendingModelRef.current.agentId === targetAgentId) {
      const mOpt = result.options.find((o) => o.category === "model" || o.id === pendingModelRef.current?.optionId);
      if (mOpt && mOpt.choices.some((c) => c.value === pendingModelRef.current?.value)) {
        saved[mOpt.id] = pendingModelRef.current.value;
        rememberAgentOption(targetAgentId, targetRealCwd, mOpt, pendingModelRef.current.value, baseDefaults[mOpt.id], pendingModelRef.current.value, bypassMemoryScope);
      }
      pendingModelRef.current = null;
    }
    setOverrides(saved);

    const modelOption = result.options.find((option) => option.category === "model");
    const savedModel = modelOption ? saved[modelOption.id] : undefined;
    if (!modelOption || !savedModel || savedModel === modelOption.currentValue) return;

    return client()
      .request("agents.options", {
        agentId: targetAgentId,
        ...(targetCwd ? { cwd: targetCwd } : {}),
        selected: { [modelOption.id]: savedModel },
        ...(prepareModel ? { prepare: true } : {}),
      })
      .then((modelResult) => {
        if (reqSeqRef.current !== seq) return;
        if (modelResult.needsSession) {
          setNeedsSession(true);
          setBaseOptions((current) => {
            const options = new Map(current.filter((option) => option.category !== "thought_level").map((option) => [option.id, option]));
            for (const option of modelResult.options) {
              if (option.category !== "model") options.set(option.id, option);
            }
            return [...options.values()];
          });
          return;
        }
        const selectedModel = modelResult.options.find((option) => option.category === "model");
        if (selectedModel?.currentValue !== savedModel) {
          setBaseOptions(modelResult.options);
          setDefaults(Object.fromEntries(modelResult.options.map((option) => [option.id, option.currentValue])));
          const available = resolveSavedAgentOptions(targetAgentId, targetRealCwd, modelResult.options, bypassMemoryScope);
          if (selectedModel) delete available[selectedModel.id];
          for (const option of modelResult.options) {
            if (option.category === "thought_level") delete available[option.id];
          }
          setOverrides(available);
          return;
        }
        setBaseOptions(modelResult.options);
        setDefaults((current) => {
          const nextDefaults = { ...current };
          for (const option of modelResult.options) {
            if (option.category !== "model") nextDefaults[option.id] = option.currentValue;
          }
          return nextDefaults;
        });
        const mergedSaved = resolveSavedAgentOptions(targetAgentId, targetRealCwd, modelResult.options, bypassMemoryScope);
        setOverrides((current) => {
          const updated = { ...current };
          for (const option of modelResult.options.filter((option) => option.category === "thought_level")) {
            delete updated[option.id];
            const value = mergedSaved[option.id];
            if (value) updated[option.id] = value;
          }
          return updated;
        });
      })
      .catch((error) => {
        if (reqSeqRef.current !== seq) return;
        setOptionsError(errorMessage(error));
      });
  };

  useEffect(() => {
    const seq = ++reqSeqRef.current;
    setOptionsError(null);
    if (!agent || agent.auth.state === "required" || missingFolder) {
      setBaseOptions([]);
      setDefaults({});
      setCommands([]);
      setOverrides({});
      setNeedsSession(false);
      setLoadingOptions(false);
      return;
    }
    setLoadingOptions(true);
    setBaseOptions([]);
    setDefaults({});
    setCommands([]);
    setNeedsSession(false);
    setOverrides({});
    client()
      .request("agents.options", { agentId: agent.id, ...(effectiveCwd ? { cwd: effectiveCwd } : {}) })
      .then((result) => {
        if (reqSeqRef.current !== seq) return;
        return hydrateLoadedOptions(agent.id, effectiveCwd, realProjectCwd, result, seq);
      })
      .catch((error) => {
        if (reqSeqRef.current === seq) setOptionsError(errorMessage(error));
      })
      .finally(() => {
        if (reqSeqRef.current === seq) {
          setOptionsReadyFor(optionContext);
          setLoadingOptions(false);
        }
      });
  }, [agent?.id, agent?.auth.state, agent?.version, effectiveCwd, realProjectCwd, bypassMemoryScope, missingFolder, optionsAttempt, optionsRevision]);

  const options = useMemo(
    () =>
      baseOptions.map((option) => {
        const value = overrides[option.id];
        return value && option.choices.some((choice) => choice.value === value) ? { ...option, currentValue: value } : option;
      }),
    [baseOptions, overrides],
  );
  const model = options.find((option) => option.category === "model");
  const modelMemory = agent && getPrefs().agentOptions?.[agent.id];
  const savedModel = modelMemory && (modelMemory.model ?? modelMemory.options?.[model?.id ?? "model"]);
  const missingModel = !!savedModel && model?.currentValue !== savedModel && defaultModelAcceptedFor !== optionContext;

  const prepareOptions = () => {
    if (!agent) return;
    const seq = ++reqSeqRef.current;
    setLoadingOptions(true);
    client()
      .request("agents.options", { agentId: agent.id, ...(effectiveCwd ? { cwd: effectiveCwd } : {}), prepare: true })
      .then((result) => {
        if (reqSeqRef.current !== seq) return;
        setOptionsError(null);
        return hydrateLoadedOptions(agent.id, effectiveCwd, realProjectCwd, result, seq, true);
      })
      .catch((error) => toast.error(errorMessage(error)))
      .finally(() => {
        if (reqSeqRef.current === seq) setLoadingOptions(false);
      });
  };

  const changeOption = (optionId: string, value: string) => {
    const changed = baseOptions.find((option) => option.id === optionId);
    if (!agent || !changed) return;
    if (changed.category !== "model") {
      setOverrides((current) => ({ ...current, [optionId]: value }));
      rememberAgentOption(agent.id, realProjectCwd, changed, value, defaults[optionId], model?.currentValue, bypassMemoryScope);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoadingOptions(true);
    client()
      .request("agents.options", {
        agentId: agent.id,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        selected: { [optionId]: value },
        ...(canPrepare ? { prepare: true } : {}),
      })
      .then((result) => {
        if (reqSeqRef.current !== seq) return;
        if (!canPrepare && result.needsSession) {
          setDefaultModelAcceptedFor(null);
          setNeedsSession(true);
          setBaseOptions((options) => options.filter((option) => option.category !== "thought_level"));
          setOverrides((current) => {
            const next = { ...current, [optionId]: value };
            for (const option of baseOptions) if (option.category === "thought_level") delete next[option.id];
            return next;
          });
          rememberAgentOption(agent.id, realProjectCwd, changed, value, defaults[optionId], value, bypassMemoryScope);
          return;
        }
        const applied = result.options.find((option) => option.id === optionId);
        if (result.needsSession || applied?.currentValue !== value) throw new Error(t("composer.modelUnavailable"));
        setDefaultModelAcceptedFor(null);
        rememberAgentOption(agent.id, realProjectCwd, changed, value, defaults[optionId], value, bypassMemoryScope);
        setBaseOptions(result.options);
        setCommands(result.commands);
        setNeedsSession(false);
        setDefaults((current) => {
          const nextDefaults = { ...current };
          for (const option of result.options) {
            if (option.category !== "model" || !(option.id in nextDefaults)) nextDefaults[option.id] = option.currentValue;
          }
          return nextDefaults;
        });
        const rememberedForModel = resolveSavedAgentOptions(agent.id, realProjectCwd, result.options, bypassMemoryScope);
        setOverrides((current) => {
          const kept: Record<string, string> = {};
          for (const [id, chosen] of Object.entries(current)) {
            const option = result.options.find((o) => o.id === id);
            if (option?.choices.some((choice) => choice.value === chosen)) kept[id] = chosen;
          }
          for (const option of result.options) {
            if (option.category === "thought_level") {
              const savedLevel = rememberedForModel[option.id];
              if (savedLevel) kept[option.id] = savedLevel;
              else delete kept[option.id];
            }
          }
          kept[optionId] = value;
          return kept;
        });
      })
      .catch((error) => {
        if (reqSeqRef.current === seq) toast.error(errorMessage(error));
      })
      .finally(() => {
        if (reqSeqRef.current === seq) setLoadingOptions(false);
      });
  };

  const chooseProject = async (path: string) => {
    try {
      const added = await actions.addProject(path);
      selectCwd(added.path);
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const needsSignIn = agent?.auth.state === "required";
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const unknownFolder = remoteClient && !!effectiveCwd && !selectedProject;
  const sendBlocked = needsSignIn ? t("composer.needsSignIn")
    : unknownFolder ? t("remote.knownProject")
      : missingFolder ? t("sidebar.missing")
        : loadingOptions || optionsReadyFor !== optionContext ? t("common.loading")
          : missingModel ? t("composer.modelUnavailable") : null;
  const agentName = agent?.name ?? "";
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main-full");

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header
        {...drag}
        className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 px-(--workspace-gutter)", chromeClass)}
      >
        <MobileSidebarButton />
        {tabRoot ? <ThreadTabs activeId={null} tabRoot={tabRoot} projectPath={effectiveCwd ?? null} quickChat={!realProjectCwd} /> : null}
      </header>
      <div className="flex min-h-0 flex-1 flex-col justify-center overflow-y-auto px-(--workspace-gutter) pb-[calc(1rem+env(safe-area-inset-bottom))] max-sm:justify-end">
        <div className="mx-auto mb-6 w-full max-w-(--chat-content-max-width) text-center max-sm:mb-4 max-sm:text-left">
          {effectiveCwd && selectedName ? (
            <>
              <h1
                title={tildePath(effectiveCwd, home)}
                className="inline-flex max-w-full items-center justify-center gap-2.5 text-2xl font-semibold tracking-tight text-foreground max-sm:justify-start max-sm:text-xl"
              >
                {selectedProject && !selectedProject.exists ? (
                  <FolderXIcon className="size-7 shrink-0 text-muted-foreground/70 max-sm:size-6" />
                ) : (
                  <ProjectMonogram name={selectedName} className="size-7 shrink-0 max-sm:size-6" />
                )}
                <span className="min-w-0 truncate">{selectedName}</span>
              </h1>
              {duplicateProjectName ? (
                <p className="mt-1 truncate font-mono text-xs text-muted-foreground/75">{tildePath(effectiveCwd, home)}</p>
              ) : null}
            </>
          ) : (
            <h1 className="text-2xl font-semibold tracking-tight text-foreground max-sm:text-xl">{t("new.title")}</h1>
          )}
        </div>
        {needsSignIn && agent ? <SignInCard key={agent.id} agent={agent} /> : null}
        <Composer
          key={draftKey}
          draftKey={draftKey}
          agentName={agentName}
          cwd={effectiveCwd}
          options={options}
          defaultOptions={defaults}
          commands={commands}
          onOptionChange={changeOption}
          onSubmit={async (content) => {
            if (!agent) return;
            const changed: Record<string, string> = {};
            for (const [id, value] of Object.entries(overrides)) {
              const option = options.find((o) => o.id === id);
              if (option?.currentValue === value && value !== defaults[id]) changed[id] = value;
            }
            savePrefs({ lastAgent: agent.id, ...(realProjectCwd ? { lastProject: realProjectCwd } : {}) });
            await actions.start(agent.id, effectiveCwd ?? "", content, changed, tabRoot);
          }}
          imageInput={agent?.capabilities.imageInput ?? false}
          agent={agent}
          readOnly={!agent}
          sendBlocked={sendBlocked}
          placeholder={t("composer.placeholderNew", { agent: agentName || t("composer.agent") })}
          autoFocus
          hideModelOption
          leading={
            <>
              <AgentModelPicker
                agents={pickerAgents.length > 0 ? pickerAgents : agents}
                activeAgentId={agent?.id ?? null}
                activeModelOption={model}
                activeModelValue={model?.currentValue}
                cwd={effectiveCwd}
                disabled={agentsLoading && agents.length === 0}
                onSelect={(selection) => {
                  if (selection.agentId === agent?.id) {
                    if (selection.modelOptionId && selection.modelValue) {
                      changeOption(selection.modelOptionId, selection.modelValue);
                    }
                    return;
                  }
                  if (selection.modelValue) {
                    pendingModelRef.current = {
                      agentId: selection.agentId,
                      optionId: selection.modelOptionId,
                      value: selection.modelValue,
                    };
                  } else {
                    pendingModelRef.current = null;
                  }
                  setAgentId(selection.agentId);
                }}
              />
              {loadingOptions ? <Spinner className="mx-1.5 size-3.5 text-muted-foreground" /> : null}
              {optionsError && !loadingOptions && agent ? (
                <button
                  type="button"
                  title={optionsError}
                  onClick={() => setOptionsAttempt((attempt) => attempt + 1)}
                  className={cn(composerControlClass, "text-destructive-foreground")}
                >
                  <RefreshCwIcon />
                  <span>{t("composer.optionsFailed")}</span>
                </button>
              ) : null}
              {needsSession && !loadingOptions && agent && !canPrepare ? (
                <span className="text-xs text-muted-foreground">{t("composer.optionsAfterSend")}</span>
              ) : null}
              {needsSession && !loadingOptions && canPrepare ? (
                <button
                  type="button"
                  onClick={prepareOptions}
                  className={composerControlClass}
                >
                  <SlidersHorizontalIcon />
                  <span>{t("composer.loadOptions")}</span>
                </button>
              ) : null}
              {missingModel && !loadingOptions && !needsSignIn ? (
                <button
                  type="button"
                  title={t("composer.modelUnavailable")}
                  onClick={() => setDefaultModelAcceptedFor(optionContext)}
                  className={composerControlClass}
                >
                  {t("composer.useDefaultModel")}
                </button>
              ) : null}
            </>
          }
          below={
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              <ProjectPicker
                projects={visibleProjects}
                allProjects={projects}
                value={effectiveCwd}
                home={home}
                activityDays={activityDays}
                onChange={selectCwd}
                onAddFolder={() => setBrowsing(true)}
              />
              {effectiveCwd && !missingFolder && worktrees?.isRepo ? (
                <WorktreePicker result={worktrees} cwd={effectiveCwd} home={home} onChange={selectCwd} />
              ) : null}
            </div>
          }
        />
      </div>
      <FolderBrowser open={browsing} onOpenChange={setBrowsing} onChoose={(path) => void chooseProject(path)} />
    </div>
  );
}


function WorktreePicker({
  result,
  cwd,
  home,
  onChange,
}: {
  result: WorktreesResult;
  cwd: string;
  home: string | undefined;
  onChange: (path: string) => void;
}) {
  const t = useT();
  const list = result.worktrees;
  const current = list.find((wt) => samePath(wt.path, cwd)) ?? list.find((wt) => wt.isCurrent);
  const label = (wt: WorktreeInfo) => wt.branch ?? (wt.detached && wt.head ? wt.head.slice(0, 7) : basename(wt.path));
  const [busy, setBusy] = useState(false);
  const [newWtOpen, setNewWtOpen] = useState(false);
  const [wtBranch, setWtBranch] = useState("");
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [newBranchName, setNewBranchName] = useState("");

  const createWorktree = async (branch: string | null) => {
    if (busy) return;
    setBusy(true);
    try {
      const created = await client().request("workspace.createWorktree", {
        cwd,
        branch: branch && branch.trim() ? branch.trim() : null,
        baseRef: null,
      });
      actions.setWorktrees(created.worktree.path, created.worktrees);
      setNewWtOpen(false);
      setWtBranch("");
      onChange(created.worktree.path);
      toast.success(t("worktree.created", { branch: created.worktree.branch ?? basename(created.worktree.path) }));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const openBranchesDialog = () => {
    setBranchOpen(true);
    setNewBranchName("");
    setBranchesLoading(true);
    void client()
      .request("workspace.branches", { cwd })
      .then((res) => {
        setCurrentBranch(res.current);
        setBranches(res.branches);
      })
      .catch((error) => toast.error(errorMessage(error)))
      .finally(() => setBranchesLoading(false));
  };

  const switchBranch = async (branch: string, create: boolean) => {
    const trimmed = branch.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const res = await client().request("workspace.switchBranch", { cwd, branch: trimmed, create });
      actions.setWorktrees(cwd, res.worktrees);
      void actions.refreshGitStatus(cwd);
      setBranchOpen(false);
      setNewBranchName("");
      toast.success(t("worktree.switchedBranch", { branch: res.branch }));
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Menu>
        <MenuTrigger className={cn(composerControlClass, "min-w-0 max-w-[12rem] shrink")} aria-label={t("worktree.switch")} disabled={busy}>
          {busy ? <Spinner className="size-3.5 shrink-0" /> : <FolderGit2Icon className="shrink-0" />}
          <span className="min-w-0 truncate">{current ? label(current) : t("worktree.badge")}</span>
          {current && !current.isMain ? <span className="shrink-0 text-2xs text-muted-foreground">{t("worktree.badge")}</span> : null}
          <ChevronDownIcon className="-me-1 size-3 opacity-70" />
        </MenuTrigger>
        <MenuPopup side="top" align="start" className="w-80">
          <MenuGroupLabel>{t("worktree.switch")}</MenuGroupLabel>
          <MenuRadioGroup
            value={current?.path ?? ""}
            onValueChange={(value) => {
              const path = String(value);
              if (path && !samePath(path, cwd)) onChange(path);
            }}
          >
            {list.map((wt) => (
              <MenuRadioItem key={wt.path} value={wt.path} className="items-start py-1.5">
                <span className="flex min-w-0 flex-col">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate font-mono text-xs">{label(wt)}</span>
                    {wt.isMain ? <span className="shrink-0 text-2xs text-muted-foreground">{t("worktree.main")}</span> : null}
                    {wt.detached ? <span className="shrink-0 text-2xs text-muted-foreground">{t("worktree.detached")}</span> : null}
                  </span>
                  <span className="truncate font-mono text-[11px] text-muted-foreground" title={wt.path}>
                    {tildePath(wt.path, home)}
                  </span>
                </span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem disabled={busy} onClick={() => void createWorktree(null)}>
            <GitBranchPlusIcon />
            {busy ? t("worktree.creating") : t("worktree.newAuto")}
          </MenuItem>
          <MenuItem
            disabled={busy}
            onClick={() => {
              setWtBranch("");
              setNewWtOpen(true);
            }}
          >
            <PlusIcon />
            {t("worktree.newNamed")}
          </MenuItem>
          <MenuSeparator />
          <MenuItem disabled={busy} onClick={openBranchesDialog}>
            <GitBranchIcon />
            {t("worktree.branches")}
          </MenuItem>
        </MenuPopup>
      </Menu>

      <Dialog open={newWtOpen} onOpenChange={(open) => !busy && setNewWtOpen(open)}>
        <DialogPopup className="w-full max-w-sm">
          <div className="flex items-start gap-2.5 px-4 pt-4 pe-11">
            <span className="mt-px flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <FolderGit2Icon className="size-4" />
            </span>
            <div className="min-w-0 flex-1">
              <DialogTitle className="text-sm font-semibold leading-7">{t("worktree.newTitle")}</DialogTitle>
              <DialogDescription className="text-xs leading-snug">{t("worktree.newDesc")}</DialogDescription>
            </div>
          </div>
          <form
            className="flex flex-col gap-3 px-4 pt-3.5 pb-4"
            onSubmit={(event) => {
              event.preventDefault();
              void createWorktree(wtBranch);
            }}
          >
            <div className="relative">
              <GitBranchIcon className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                autoFocus
                value={wtBranch}
                onChange={(event) => setWtBranch(event.target.value)}
                placeholder={t("worktree.branchPlaceholder")}
                disabled={busy}
                className="ps-8 font-mono text-xs sm:text-xs"
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button type="button" variant="ghost" size="sm" onClick={() => setNewWtOpen(false)} disabled={busy}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={busy || !wtBranch.trim()}>
                {busy ? <Spinner className="size-3.5" /> : null}
                {t("worktree.create")}
              </Button>
            </div>
          </form>
        </DialogPopup>
      </Dialog>

      <Dialog open={branchOpen} onOpenChange={(open) => !busy && setBranchOpen(open)}>
        <DialogPopup className="w-full max-w-sm">
          <div className="flex items-center gap-2.5 px-4 pt-4 pe-11">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <GitBranchIcon className="size-4" />
            </span>
            <DialogTitle className="min-w-0 truncate text-sm font-semibold">{t("worktree.branchesTitle")}</DialogTitle>
            {currentBranch ? (
              <span className="ms-auto inline-flex max-w-[45%] shrink-0 items-center rounded-full border border-border/70 bg-muted/60 px-2 py-0.5 font-mono text-[11px] text-muted-foreground" title={currentBranch}>
                <span className="truncate">{currentBranch}</span>
              </span>
            ) : null}
          </div>
          <DialogDescription className="sr-only">{t("worktree.branchesDesc")}</DialogDescription>
          <form
            className="flex items-center gap-2 px-4 pt-3.5"
            onSubmit={(event) => {
              event.preventDefault();
              void switchBranch(newBranchName, true);
            }}
          >
            <div className="relative min-w-0 flex-1">
              <PlusIcon className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                autoFocus
                value={newBranchName}
                onChange={(event) => setNewBranchName(event.target.value)}
                placeholder={t("worktree.newBranchPlaceholder")}
                disabled={busy}
                className="ps-8 font-mono text-xs sm:text-xs"
              />
            </div>
            <Button type="submit" size="sm" disabled={busy || !newBranchName.trim()} className="shrink-0">
              {busy ? <Spinner className="size-3.5" /> : null}
              {t("worktree.createAndSwitch")}
            </Button>
          </form>
          <div className="px-4 pt-3.5 pb-3">
            <div className="mb-1 flex items-center justify-between px-2 text-[11px] font-medium tracking-wide text-muted-foreground">
              <span>{t("worktree.localBranches")}</span>
              {branches.length > 0 ? <span className="tabular-nums">{branches.length}</span> : null}
            </div>
            {branchesLoading ? (
              <div className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
                <Spinner className="size-3.5" />
                <span>{t("worktree.loadingBranches")}</span>
              </div>
            ) : branches.length === 0 ? (
              <div className="px-2 py-3 text-xs text-muted-foreground">{t("worktree.noBranches")}</div>
            ) : (
              <div className="-mx-1 flex max-h-64 flex-col gap-px overflow-y-auto px-1">
                {branches.map((branch) => {
                  const active = branch === currentBranch;
                  return (
                    <button
                      key={branch}
                      type="button"
                      disabled={busy || active}
                      onClick={() => void switchBranch(branch, false)}
                      className={cn(
                        "flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left text-[13px] outline-none transition-colors focus-visible:bg-accent disabled:cursor-default",
                        active ? "bg-accent/60 text-foreground" : "text-foreground/90 hover:bg-accent",
                      )}
                    >
                      <GitBranchIcon className={cn("size-3.5 shrink-0", active ? "text-foreground" : "text-muted-foreground")} />
                      <span className="min-w-0 flex-1 truncate">{branch}</span>
                      {active ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                          <CheckIcon className="size-3" />
                          {t("worktree.current")}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </DialogPopup>
      </Dialog>
    </>
  );
}

export function SignInCard({ agent, onDone }: { agent: AgentInfo; onDone?: () => void }) {
  const t = useT();
  return (
    <div className="mx-auto mb-3 w-full max-w-(--chat-content-max-width) rounded-xl border border-warning/40 bg-warning-surface/60 px-4 py-3">
      <div className="flex items-start gap-3">
        <AgentIcon agentId={agent.id} className="mt-0.5 size-5" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{t("composer.needsSignIn")}</div>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("composer.signInHint", { agent: agent.name })}</p>
          <div className="mt-2.5">
            <SignInMethods agent={agent} onDone={onDone} />
          </div>
        </div>
      </div>
    </div>
  );
}
