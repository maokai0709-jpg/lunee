import { ArrowUpIcon, BookmarkIcon, CheckIcon, ChevronDownIcon, FolderGit2Icon, FolderIcon, FolderXIcon, GitBranchIcon, GitBranchPlusIcon, MessageSquareIcon, RefreshCwIcon, SearchIcon, SlidersHorizontalIcon, SquareTerminalIcon, Trash2Icon, UsersIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { client } from "~/api/client";
import type { AgentInfo, ConfigOption, SlashCommand, TeamSetup, WorktreeInfo, WorktreesResult } from "~/api/types";
import { useT } from "~/i18n";
import { basename, samePath, tildePath } from "~/lib/format";
import { memberFor, mentionedMembers, withRecipient } from "~/lib/team";
import { cn } from "~/lib/utils";
import { getPrefs, rememberAgentOption, removeSessionPreset, resolveSavedAgentOptions, savePrefs, saveSessionPreset, type SessionPreset, usePrefs } from "~/state/prefs";
import { actions, newDraftKey, useStore, shownOutgoing } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { Button } from "../ui/button";
import { ProjectMonogram } from "../ProjectMonogram";
import { SignInMethods } from "../SignIn";
import { FolderBrowser } from "../FolderBrowser";
import { MobileSidebarButton } from "../Shell";
import { isQuickChatFolder, isScratchOrTempPath } from "~/lib/quickChats";
import { Menu, MenuGroupLabel, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuSeparator, MenuTrigger, Popover, PopoverPopup, PopoverTrigger, Tip } from "../ui/overlay";
import { Spinner, Switch } from "../ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "../WindowChrome";
import { usePaneFocused } from "../splitPaneContext";
import { ThreadTabs } from "../ThreadTabs";
import { AgentModelPicker } from "./AgentModelPicker";
import { Composer } from "./Composer";
import { OutgoingMessage } from "./OutgoingMessage";
import { ProjectPicker, projectActivityAt } from "./ProjectPicker";
import { composerControlClass } from "./OptionPicker";
import { finishSetup, RecipientPicker, TeamEditor, useSetupProblem, useTeamAgents } from "./TeamEditor";


const NO_OPTIONS: ConfigOption[] = [];
const NO_COMMANDS: SlashCommand[] = [];

function usable(agent: AgentInfo) {
  return agent.installed && !agent.error;
}

export function NewThread({
  projectPath,
  agentId: routeAgent,
  tabRoot = null,
  embedded = false,
  onStarted,
}: {
  projectPath: string | null;
  agentId: string | null;
  tabRoot?: string | null;
  embedded?: boolean;
  onStarted?: (threadId: string) => void;
}) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const agentsLoading = useStore((s) => s.agentsLoading);
  const settings = useStore((s) => s.settings);
  const projects = useStore((s) => s.projects);
  const home = useStore((s) => s.app?.homeDir);
  const app = useStore((s) => s.app);
  const [agentId, setAgentId] = useState<string | null>(routeAgent ?? getPrefs().lastAgent ?? null);
  const isEnabled = (id: string) => settings?.agents[id]?.enabled === true;
  const enabledInstalled = agents.filter((a) => isEnabled(a.id) && a.installed);
  const pickerAgents = enabledInstalled.length > 0 ? enabledInstalled : agents.filter((a) => isEnabled(a.id));
  const [baseOptions, setBaseOptions] = useState<ConfigOption[]>([]);
  const [commands, setCommands] = useState<SlashCommand[]>([]);
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [launchKind, setLaunchKind] = useState<"chat" | "terminal">("chat");
  const [termCommand, setTermCommand] = useState("");
  const [launchingTerm, setLaunchingTerm] = useState(false);

  const launchTerminal = async () => {
    if (!effectiveCwd || missingFolder || launchingTerm) return;
    setLaunchingTerm(true);
    try {
      let targetCwd = effectiveCwd;
      let createdWorktree = false;
      if (worktrees?.isRepo && pendingWorktree) {
        const created = await client().request("workspace.createWorktree", {
          cwd: targetCwd,
          branch: pendingWorktree.branch,
          baseRef: pendingWorktree.intent === "branchOff" ? pendingWorktree.baseRef : null,
        });
        actions.setWorktrees(created.worktree.path, created.worktrees);
        setPendingWorktree(null);
        targetCwd = created.worktree.path;
        createdWorktree = true;
      }
      const tab = tabRoot ?? targetCwd;
      if (createdWorktree && selectedProject) {
        for (const script of selectedProject.scripts.filter((entry) => entry.autoRun)) {
          void actions.runProjectScript(selectedProject.path, script, tab, targetCwd, false);
        }
      }
      const cmd = termCommand.trim();
      setTermCommand("");
      actions.openNewTerminalTab(tab, targetCwd, undefined, cmd || undefined);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setLaunchingTerm(false);
    }
  };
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
  const sessionPresets = usePrefs((s) => s.sessionPresets);
  const [presetOpen, setPresetOpen] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [team, setTeam] = useState<TeamSetup | null>(null);
  const [teamOn, setTeamOn] = useState(false);
  const teamAgents = useTeamAgents();
  const reqSeqRef = useRef(0);
  const pendingModelRef = useRef<{
    agentId: string;
    optionId?: string;
    value?: string;
    options?: Record<string, string>;
  } | null>(null);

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
    agents.find((a) => isEnabled(a.id) && usable(a));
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
  const worktreesResult = useStore((s) => {
    if (!worktreeCwd) return undefined;
    const direct = s.worktrees[worktreeCwd];
    if (direct) return direct;
    return Object.values(s.worktrees).find((result) => result.worktrees.some((wt) => samePath(wt.path, worktreeCwd)));
  });
  const [pendingWorktree, setPendingWorktree] = useState<PendingWorktree | null>(null);

  useEffect(() => {
    setPendingWorktree(null);
  }, [worktreeCwd]);

  // Git keeps listing a worktree whose folder was deleted. Older hosts do not report `exists`.
  const worktrees = worktreesResult;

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
      const pending = pendingModelRef.current;
      const mOpt = pending.value
        ? result.options.find((o) => o.category === "model" || o.id === pending.optionId)
        : undefined;
      if (mOpt && pending.value && mOpt.choices.some((c) => c.value === pending.value)) {
        saved[mOpt.id] = pending.value;
        rememberAgentOption(targetAgentId, targetRealCwd, mOpt, pending.value, baseDefaults[mOpt.id], pending.value, bypassMemoryScope);
      }
      if (pending.options) {
        const currentModelVal = saved[mOpt?.id ?? ""] ?? result.options.find((option) => option.category === "model")?.currentValue;
        for (const [optId, optVal] of Object.entries(pending.options)) {
          const targetOpt = result.options.find((o) => o.id === optId);
          if (targetOpt && targetOpt.choices.some((c) => c.value === optVal)) {
            saved[targetOpt.id] = optVal;
            rememberAgentOption(targetAgentId, targetRealCwd, targetOpt, optVal, baseDefaults[targetOpt.id], currentModelVal, bypassMemoryScope);
          }
        }
      }
      pendingModelRef.current = null;
    }
    setOverrides(saved);

    const modelOption = result.options.find((option) => option.category === "model");
    const savedModel = modelOption ? saved[modelOption.id] : undefined;
    if (!modelOption || !savedModel || savedModel === modelOption.currentValue) return;

    const requestModelOptions = (prepare: boolean) =>
      client().request("agents.options", {
        agentId: targetAgentId,
        ...(targetCwd ? { cwd: targetCwd } : {}),
        selected: { [modelOption.id]: savedModel },
        ...(prepare ? { prepare: true } : {}),
      });

    return requestModelOptions(prepareModel)
      .then((modelResult) =>
        reqSeqRef.current === seq && modelResult.needsSession && !prepareModel
          ? requestModelOptions(true)
          : modelResult,
      )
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
        if (!result.needsSession) {
          return hydrateLoadedOptions(agent.id, effectiveCwd, realProjectCwd, result, seq);
        }
        return client()
          .request("agents.options", {
            agentId: agent.id,
            ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
            prepare: true,
          })
          .then((prepared) => {
            if (reqSeqRef.current !== seq) return;
            return hydrateLoadedOptions(agent.id, effectiveCwd, realProjectCwd, prepared, seq, true);
          });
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

  const missingModelMessage = model && savedModel && !model.choices.some((choice) => choice.value === savedModel)
    ? t("composer.modelWithdrawn", { agent: agent?.name ?? "" })
    : t("composer.modelUnavailable");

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

  const changeOption = (optionId: string, value: string, pendingOptions?: Record<string, string>) => {
    const changed = baseOptions.find((option) => option.id === optionId);
    if (!agent || !changed) return;
    if (changed.category !== "model") {
      setOverrides((current) => ({ ...current, [optionId]: value }));
      rememberAgentOption(agent.id, realProjectCwd, changed, value, defaults[optionId], model?.currentValue, bypassMemoryScope);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoadingOptions(true);
    const requestModelOptions = (prepare: boolean) =>
      client().request("agents.options", {
        agentId: agent.id,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        selected: { [optionId]: value },
        ...(prepare ? { prepare: true } : {}),
      });
    requestModelOptions(false)
      .then((result) => (result.needsSession ? requestModelOptions(true) : result))
      .then((result) => {
        if (reqSeqRef.current !== seq) return;
        const applied = result.options.find((option) => option.id === optionId);
        if (result.needsSession || !applied) throw new Error(t("composer.modelUnavailable"));
        if (applied.currentValue !== value) {
          toast.error(t("composer.modelWithdrawn", { agent: agent.name }));
          return hydrateLoadedOptions(agent.id, effectiveCwd, realProjectCwd, result, seq);
        }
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
          if (pendingOptions) {
            for (const [optId, optVal] of Object.entries(pendingOptions)) {
              const targetOpt = result.options.find((option) => option.id === optId);
              if (targetOpt && targetOpt.choices.some((choice) => choice.value === optVal)) {
                kept[targetOpt.id] = optVal;
                rememberAgentOption(agent.id, realProjectCwd, targetOpt, optVal, targetOpt.currentValue, value, bypassMemoryScope);
              }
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

  const setup = teamOn ? team : null;
  const teamProblem = useSetupProblem(setup);
  const draftText = useStore((s) => s.drafts[draftKey]?.text ?? "");
  const named = setup ? mentionedMembers(draftText, setup.members) : [];
  const recipient = setup?.members[named[0] ?? 0];
  const recipientAgent = recipient ? agents.find((entry) => entry.id === recipient.agentId) : undefined;
  const signInAgent = setup
    ? setup.members.map((member) => agents.find((entry) => entry.id === member.agentId)).find((entry) => entry?.auth.state === "required")
    : agent?.auth.state === "required" ? agent : undefined;
  const changedOptions = () => {
    const changed: Record<string, string> = {};
    for (const [id, value] of Object.entries(overrides)) {
      const option = options.find((o) => o.id === id);
      if (option?.currentValue === value && value !== defaults[id]) changed[id] = value;
    }
    return changed;
  };
  const toggleTeam = (on: boolean) => {
    setTeamOn(on);
    if (!on || !agent) return;
    const other = teamAgents.find((entry) => entry.id !== agent.id && entry.auth.state !== "required") ?? agent;
    setTeam((current) => current ?? {
      members: [{ ...memberFor("design", agent.id, t), options: changedOptions() }, memberFor("develop", other.id, t)],
      rules: t("team.rules"),
      askEach: false,
    });
  };
  const needsSignIn = agent?.auth.state === "required";
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const unknownFolder = remoteClient && !!effectiveCwd && !selectedProject;
  const sendBlocked = setup
    ? teamProblem ?? (named.length > 1 ? t("team.oneAtATime") : unknownFolder ? t("remote.knownProject") : missingFolder ? t("sidebar.missing") : null)
    : needsSignIn ? t("composer.needsSignIn")
    : unknownFolder ? t("remote.knownProject")
      : missingFolder ? t("sidebar.missing")
        : loadingOptions || optionsReadyFor !== optionContext ? t("common.loading")
          : missingModel ? missingModelMessage : null;
  const agentName = (setup ? recipientAgent : agent)?.name ?? "";
  const outgoing = useStore((s) => shownOutgoing(s, draftKey));
  const drag = useWindowDragProps();
  const chromeClass = useHeaderChromeClass("main-full");
  const paneFocused = usePaneFocused();

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {embedded ? null : (
        <header
          {...drag}
          className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 px-(--workspace-gutter)", chromeClass)}
        >
          <MobileSidebarButton />
          {tabRoot ? <ThreadTabs activeId={null} tabRoot={tabRoot} projectPath={effectiveCwd ?? null} quickChat={!realProjectCwd} /> : null}
        </header>
      )}
      <div className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto pb-[calc(0.75rem+env(safe-area-inset-bottom))]", embedded ? "justify-between px-2.5 pt-4" : "justify-center px-(--workspace-gutter) pb-[calc(1rem+env(safe-area-inset-bottom))] max-sm:justify-end", setup && "justify-start max-sm:justify-start", outgoing && "justify-end")}>
        {outgoing ? (
          <div className="mx-auto min-h-0 w-full max-w-(--chat-content-max-width) flex-1 overflow-y-auto px-(--workspace-gutter) pt-4 pb-8">
            <OutgoingMessage key={outgoing.id} message={outgoing} agentName={agentName} />
          </div>
        ) : null}
        <div className={cn("mx-auto w-full max-w-(--chat-content-max-width) text-center", embedded ? "my-auto px-2 py-8" : "mb-6 max-sm:mb-4 max-sm:text-left", outgoing && "hidden")}>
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
        {signInAgent ? <SignInCard key={signInAgent.id} agent={signInAgent} /> : null}
        {embedded ? null : (
        <div className="mx-auto mb-2 flex w-full max-w-(--chat-content-max-width) flex-wrap items-center gap-1">
          <ProjectPicker
            projects={visibleProjects}
            allProjects={projects}
            value={effectiveCwd}
            home={home}
            activityDays={activityDays}
            side="bottom"
            onChange={selectCwd}
            onAddFolder={() => setBrowsing(true)}
          />
          {effectiveCwd && !missingFolder && worktrees?.isRepo ? (
            <WorktreeControls
              result={worktrees}
              cwd={effectiveCwd}
              home={home}
              pending={pendingWorktree}
              onPendingChange={setPendingWorktree}
              onChangeCwd={(path) => {
                setPendingWorktree(null);
                selectCwd(path);
              }}
            />
          ) : null}
          <Popover open={presetOpen} onOpenChange={setPresetOpen}>
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label={t("preset.title")}
                  className="ms-auto inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
              <BookmarkIcon className="size-3.5 shrink-0" />
              <span className="hidden sm:inline">{t("preset.title")}</span>
            </PopoverTrigger>
            <PopoverPopup align="end" side="bottom" className="w-64 p-2">
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">{t("preset.title")}</div>
              {sessionPresets.length === 0 ? (
                <div className="px-1 py-2 text-xs text-muted-foreground">{t("preset.empty")}</div>
              ) : (
                <div className="mb-2 max-h-48 space-y-0.5 overflow-y-auto">
                  {sessionPresets.map((preset: SessionPreset) => (
                    <div key={preset.id} className="flex items-center gap-1 rounded-sm px-1 py-0.5 hover:bg-accent">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-xs"
                        onClick={() => {
                          setAgentId(preset.agentId);
                          if (preset.model) {
                            pendingModelRef.current = { agentId: preset.agentId, value: preset.model };
                          }
                          if (preset.options) setOverrides({ ...preset.options });
                          setLaunchKind("chat");
                          setPresetOpen(false);
                        }}
                      >
                        <AgentIcon agentId={preset.agentId} className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{preset.name}</span>
                      </button>
                      <button
                        type="button"
                        aria-label={t("preset.delete")}
                        className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground hover:text-destructive-foreground"
                        onClick={() => removeSessionPreset(preset.id)}
                      >
                        <Trash2Icon className="size-3" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {agent ? (
                <form
                  className="flex items-center gap-1 border-t pt-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const trimmed = presetName.trim();
                    if (!trimmed) return;
                    const changed: Record<string, string> = {};
                    for (const [id, value] of Object.entries(overrides)) {
                      if (value !== defaults[id]) changed[id] = value;
                    }
                    saveSessionPreset({
                      id: `preset:${Date.now()}`,
                      name: trimmed,
                      agentId: agent.id,
                      ...(model?.currentValue ? { model: model.currentValue } : {}),
                      ...(Object.keys(changed).length > 0 ? { options: changed } : {}),
                    });
                    setPresetName("");
                  }}
                >
                  <input
                    value={presetName}
                    onChange={(event) => setPresetName(event.target.value)}
                    placeholder={t("preset.namePlaceholder")}
                    className="h-7 min-w-0 flex-1 rounded border bg-background px-2 text-xs outline-none focus:border-ring"
                  />
                  <Button type="submit" size="xs" disabled={!presetName.trim()}>
                    {t("preset.save")}
                  </Button>
                </form>
              ) : null}
            </PopoverPopup>
          </Popover>
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  aria-label={t("new.launchType")}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors outline-none hover:bg-accent/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
              {launchKind === "terminal" ? (
                <>
                  <SquareTerminalIcon className="size-3.5 shrink-0" />
                  <span>{t("new.modeTerminal")}</span>
                </>
              ) : (
                <>
                  <MessageSquareIcon className="size-3.5 shrink-0" />
                  <span>{t("new.modeChat")}</span>
                </>
              )}
              <ChevronDownIcon className="size-3 shrink-0 opacity-70" />
            </MenuTrigger>
            <MenuPopup align="end" side="bottom" className="w-36">
              <MenuRadioGroup value={launchKind} onValueChange={(v) => setLaunchKind(v === "terminal" ? "terminal" : "chat")}>
                <MenuRadioItem value="chat">
                  <MessageSquareIcon className="size-3.5" />
                  {t("new.modeChat")}
                </MenuRadioItem>
                <MenuRadioItem value="terminal">
                  <SquareTerminalIcon className="size-3.5" />
                  {t("new.modeTerminal")}
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </div>
        )}
        {!embedded && launchKind === "terminal" ? (
          <div className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col rounded-(--composer-radius,1rem) border bg-card px-4 pt-4 pb-3 shadow-xs transition-colors focus-within:border-ring/50">
            <textarea
              autoFocus
              rows={2}
              value={termCommand}
              disabled={!effectiveCwd || missingFolder}
              placeholder={t("new.terminalPlaceholder")}
              onChange={(e) => setTermCommand(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void launchTerminal();
                }
              }}
              className="field-sizing-content block max-h-48 min-h-14 w-full resize-none bg-transparent text-sm leading-relaxed text-foreground outline-none placeholder:text-placeholder disabled:cursor-not-allowed"
            />
            <div className="mt-2 flex items-center justify-end">
              <Button
                size="icon-sm"
                aria-label={t("new.startTerminal")}
                disabled={launchingTerm || !effectiveCwd || missingFolder}
                onClick={() => void launchTerminal()}
                className="rounded-full"
              >
                {launchingTerm ? <Spinner className="size-3.5" /> : <ArrowUpIcon className="size-4" />}
              </Button>
            </div>
          </div>
        ) : (
        <>
        {setup ? (
          <div className="mx-auto mb-2 w-full max-w-(--chat-content-max-width)">
            <TeamEditor setup={setup} onChange={setTeam} cwd={effectiveCwd} />
          </div>
        ) : null}
        <Composer
          key={draftKey}
          draftKey={draftKey}
          agentName={agentName}
          cwd={effectiveCwd}
          options={setup ? NO_OPTIONS : options}
          defaultOptions={defaults}
          commands={setup ? NO_COMMANDS : commands}
          members={setup?.members}
          below={setup && sendBlocked ? <span className="text-xs text-warning-foreground">{sendBlocked}</span> : undefined}
          onOptionChange={changeOption}
          onSubmit={async (content) => {
            if (!agent) return;
            savePrefs({ ...(setup ? {} : { lastAgent: agent.id }), ...(realProjectCwd ? { lastProject: realProjectCwd } : {}) });
            let targetCwd = effectiveCwd ?? "";
            let createdWorktree = false;
            if (worktrees?.isRepo && pendingWorktree) {
              const created = await client().request("workspace.createWorktree", {
                cwd: targetCwd,
                branch: pendingWorktree.branch,
                baseRef: pendingWorktree.intent === "branchOff" ? pendingWorktree.baseRef : null,
              });
              actions.setWorktrees(created.worktree.path, created.worktrees);
              setPendingWorktree(null);
              targetCwd = created.worktree.path;
              createdWorktree = true;
            }
            const created = setup
              ? await actions.startTeam(finishSetup(setup, effectiveCwd), targetCwd, content, tabRoot, !embedded)
              : await actions.start(agent.id, targetCwd, content, changedOptions(), tabRoot, !embedded);
            if (created && createdWorktree && selectedProject) {
              for (const script of selectedProject.scripts.filter((entry) => entry.autoRun)) {
                void actions.runProjectScript(selectedProject.path, script, created.id, targetCwd, false);
              }
            }
            if (embedded && created) onStarted?.(created.id);
          }}
          imageInput={(setup ? recipientAgent : agent)?.capabilities.imageInput ?? false}
          agent={setup ? recipientAgent : agent}
          readOnly={!agent}
          sendBlocked={sendBlocked}
          placeholder={t("composer.placeholderNew", { agent: recipient?.role || agentName || t("composer.agent") })}
          autoFocus={paneFocused}
          hideModelOption
          leading={
            <>
              {setup ? (
                <RecipientPicker
                  members={setup.members}
                  recipient={recipient}
                  onPick={(member) => actions.updateDraft(draftKey, (now) => ({ ...now, text: withRecipient(now.text, setup.members, member) }))}
                />
              ) : (
              <AgentModelPicker
                agents={pickerAgents}
                activeAgentId={agent?.id ?? null}
                activeOptions={options}
                activeModelOption={model}
                activeModelValue={model?.currentValue}
                cwd={effectiveCwd}
                disabled={agentsLoading && agents.length === 0}
                onSelect={(selection) => {
                  const changes = selection.optionChanges;
                  if (selection.agentId === agent?.id) {
                    const modelChanged =
                      !!selection.modelOptionId &&
                      !!selection.modelValue &&
                      selection.modelValue !== model?.currentValue;
                    if (modelChanged && selection.modelOptionId && selection.modelValue) {
                      changeOption(selection.modelOptionId, selection.modelValue, changes);
                    } else if (changes) {
                      for (const [optId, optVal] of Object.entries(changes)) {
                        changeOption(optId, optVal);
                      }
                    }
                    return;
                  }
                  if (selection.modelValue || (changes && Object.keys(changes).length > 0)) {
                    pendingModelRef.current = {
                      agentId: selection.agentId,
                      optionId: selection.modelOptionId,
                      value: selection.modelValue,
                      options: changes,
                    };
                  } else {
                    pendingModelRef.current = null;
                  }
                  setAgentId(selection.agentId);
                }}
              />
              )}
              <Tip label={t("team.switchHint")}>
                <label className="flex h-7 shrink-0 cursor-pointer items-center gap-1.5 px-1.5 text-xs text-muted-foreground">
                  <UsersIcon className="size-3.5" />
                  <span className="@max-sm:hidden">{t("team.name")}</span>
                  <Switch aria-label={t("team.name")} checked={teamOn} disabled={!agent} onCheckedChange={toggleTeam} />
                </label>
              </Tip>
              {setup ? null : <>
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
              {needsSession && !loadingOptions && agent ? (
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
                  title={missingModelMessage}
                  onClick={() => setDefaultModelAcceptedFor(optionContext)}
                  className={composerControlClass}
                >
                  {t("composer.useDefaultModel")}
                </button>
              ) : null}
              </>}
            </>
          }
        />
        </>
        )}
      </div>
      <FolderBrowser open={browsing} onOpenChange={setBrowsing} onChoose={(path) => void chooseProject(path)} />
    </div>
  );
}


type PendingWorktree = { intent: "branchOff" | "checkout"; baseRef: string | null; branch: string | null };

const NEW_WORKTREE_VALUE = "__new_worktree__";

function WorktreeControls({
  result,
  cwd,
  home,
  pending,
  onPendingChange,
  onChangeCwd,
}: {
  result: WorktreesResult;
  cwd: string;
  home: string | undefined;
  pending: PendingWorktree | null;
  onPendingChange: (next: PendingWorktree | null) => void;
  onChangeCwd: (path: string) => void;
}) {
  const t = useT();
  const list = result.worktrees.filter((wt) => wt.exists !== false);
  const mainWorktree = list.find((wt) => wt.isMain) ?? list[0];
  const extraWorktrees = list.filter((wt) => !mainWorktree || !samePath(wt.path, mainWorktree.path));
  const current = list.find((wt) => samePath(wt.path, cwd)) ?? list.find((wt) => wt.isCurrent);
  const label = (wt: WorktreeInfo) => wt.branch ?? (wt.detached && wt.head ? wt.head.slice(0, 7) : basename(wt.path));
  const inExistingWorktree = !pending && !!current && !!mainWorktree && !samePath(current.path, mainWorktree.path);
  const [branchOpen, setBranchOpen] = useState(false);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branches, setBranches] = useState<string[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string | null>(mainWorktree?.branch ?? current?.branch ?? null);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setCurrentBranch(mainWorktree?.branch ?? current?.branch ?? null);
  }, [cwd, mainWorktree?.branch, current?.branch]);

  const loadBranches = () => {
    setBranchesLoading(true);
    void client()
      .request("workspace.branches", { cwd: mainWorktree?.path ?? cwd })
      .then((res) => {
        setCurrentBranch(res.current);
        setBranches(res.branches);
      })
      .catch((error) => toast.error(errorMessage(error)))
      .finally(() => setBranchesLoading(false));
  };

  const handleOpenChange = (open: boolean) => {
    setBranchOpen(open);
    if (open) {
      setQuery("");
      loadBranches();
    }
  };

  const intent: "branchOff" | "checkout" = pending?.intent ?? "branchOff";
  const baseBranch = pending?.baseRef ?? currentBranch ?? mainWorktree?.branch ?? null;
  const trimmedQuery = query.trim();
  const q = trimmedQuery.toLowerCase();
  const filteredBranches = useMemo(
    () => (q ? branches.filter((branch) => branch.toLowerCase().includes(q)) : branches),
    [branches, q],
  );
  const exactMatch = trimmedQuery.length > 0 && branches.some((branch) => branch === trimmedQuery);

  const branchTriggerLabel = pending
    ? pending.intent === "checkout"
      ? (pending.branch ?? baseBranch ?? "HEAD")
      : (pending.branch ?? t("worktree.fromBranch", { branch: baseBranch ?? "HEAD" }))
    : "";

  const selectBranch = (branch: string) => {
    if (!pending) return;
    if (intent === "branchOff") {
      onPendingChange({ intent: "branchOff", baseRef: branch, branch: null });
    } else {
      onPendingChange({ intent: "checkout", baseRef: null, branch });
    }
    setBranchOpen(false);
    setQuery("");
  };

  const createFromQuery = () => {
    if (!trimmedQuery || !pending) return;
    onPendingChange({ intent: "branchOff", baseRef: baseBranch, branch: trimmedQuery });
    setBranchOpen(false);
    setQuery("");
  };

  return (
    <>
      <Menu>
        <MenuTrigger className={cn(composerControlClass, "min-w-0 max-w-[14rem] shrink font-normal text-muted-foreground")} aria-label={t("worktree.switch")}>
          {pending ? (
            <GitBranchIcon className="shrink-0" />
          ) : inExistingWorktree ? (
            <FolderGit2Icon className="shrink-0" />
          ) : (
            <FolderIcon className="shrink-0" />
          )}
          <span className="min-w-0 truncate">
            {pending
              ? t("worktree.newMode")
              : inExistingWorktree && current
                ? label(current)
                : t("worktree.projectDir")}
          </span>
          <ChevronDownIcon className="-me-1 size-3 opacity-70" />
        </MenuTrigger>
        <MenuPopup side="bottom" align="start" sideOffset={6} className="w-[min(24rem,calc(100vw-2rem))]">
          <MenuRadioGroup
            value={pending ? NEW_WORKTREE_VALUE : (current?.path ?? mainWorktree?.path ?? "")}
            onValueChange={(value) => {
              const selected = String(value);
              if (selected === NEW_WORKTREE_VALUE) {
                onPendingChange({
                  intent: "branchOff",
                  baseRef: currentBranch ?? mainWorktree?.branch ?? null,
                  branch: null,
                });
                return;
              }
              if (selected) onChangeCwd(selected);
            }}
          >
            {mainWorktree ? (
              <MenuRadioItem value={mainWorktree.path} className="py-1.5">
                <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="shrink-0">{t("worktree.projectDir")}</span>
                  <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={mainWorktree.path}>
                    {tildePath(mainWorktree.path, home)}
                  </span>
                </span>
              </MenuRadioItem>
            ) : null}
            <MenuRadioItem value={NEW_WORKTREE_VALUE} className="py-1.5">
              <GitBranchIcon className="size-4 shrink-0 text-muted-foreground" />
              <span>{t("worktree.newMode")}</span>
            </MenuRadioItem>
            {extraWorktrees.length > 0 ? (
              <>
                <MenuSeparator />
                <MenuGroupLabel>{t("worktree.switch")}</MenuGroupLabel>
                {extraWorktrees.map((wt) => (
                  <MenuRadioItem key={wt.path} value={wt.path} className="items-start py-1.5">
                    <span className="flex min-w-0 flex-col">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-xs">{label(wt)}</span>
                        {wt.detached ? <span className="shrink-0 text-2xs text-muted-foreground">{t("worktree.detached")}</span> : null}
                      </span>
                      <span className="truncate font-mono text-[11px] text-muted-foreground" title={wt.path}>
                        {tildePath(wt.path, home)}
                      </span>
                    </span>
                  </MenuRadioItem>
                ))}
              </>
            ) : null}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>

      {pending ? (
        <Popover open={branchOpen} onOpenChange={handleOpenChange}>
          <PopoverTrigger
            className={cn(composerControlClass, "min-w-0 max-w-[14rem] shrink font-normal text-muted-foreground")}
            aria-label={t("worktree.branches")}
          >
            <GitBranchIcon className="shrink-0" />
            <span className="min-w-0 truncate">{branchTriggerLabel}</span>
            <ChevronDownIcon className="-me-1 size-3 opacity-70" />
          </PopoverTrigger>
          <PopoverPopup
            side="bottom"
            align="start"
            sideOffset={6}
            initialFocus={inputRef}
            className="w-[min(22rem,calc(100vw-2rem))] flex-col overflow-hidden p-0"
          >
            <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3">
              <SearchIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                ref={inputRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && trimmedQuery) {
                    event.preventDefault();
                    if (exactMatch) selectBranch(trimmedQuery);
                    else createFromQuery();
                  }
                }}
                placeholder={t("worktree.searchBranches")}
                aria-label={t("worktree.searchBranches")}
                className="h-9 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-placeholder"
              />
            </div>
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-2.5 py-2">
              <span className="inline-flex h-6 items-center rounded-full bg-muted px-2.5 text-xs font-medium text-foreground">
                {t("worktree.tabBranches")}
              </span>
              <div className="inline-flex rounded-full bg-muted/70 p-0.5" role="radiogroup" aria-label={t("worktree.branches")}>
                <Tip label={t("worktree.branchOffHint")} side="bottom">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={intent === "branchOff"}
                    onClick={() =>
                      onPendingChange({
                        intent: "branchOff",
                        baseRef: pending.baseRef ?? pending.branch ?? currentBranch ?? mainWorktree?.branch ?? null,
                        branch: null,
                      })
                    }
                    className={cn(
                      "h-6 rounded-full px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      intent === "branchOff" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t("worktree.intentNew")}
                  </button>
                </Tip>
                <Tip label={t("worktree.checkoutHint")} side="bottom">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={intent === "checkout"}
                    onClick={() =>
                      onPendingChange({
                        intent: "checkout",
                        baseRef: null,
                        branch: pending.branch ?? pending.baseRef ?? currentBranch ?? mainWorktree?.branch ?? null,
                      })
                    }
                    className={cn(
                      "h-6 rounded-full px-2.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      intent === "checkout" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {t("worktree.intentCheckout")}
                  </button>
                </Tip>
              </div>
            </div>
            <div className="max-h-64 min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
              {trimmedQuery && !exactMatch ? (
                <button
                  type="button"
                  onClick={createFromQuery}
                  className="flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-sm text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent"
                >
                  <GitBranchPlusIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{t("worktree.useBranchItem", { branch: trimmedQuery })}</span>
                </button>
              ) : null}
              {branchesLoading ? (
                <div className="flex items-center gap-2 px-2.5 py-3 text-xs text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>{t("worktree.loadingBranches")}</span>
                </div>
              ) : filteredBranches.length === 0 ? (
                trimmedQuery && !exactMatch ? null : (
                  <div className="px-2.5 py-3 text-xs text-muted-foreground">{t("worktree.noBranches")}</div>
                )
              ) : (
                filteredBranches.map((branch) => {
                  const selected = intent === "branchOff"
                    ? !pending.branch && branch === baseBranch
                    : branch === pending.branch;
                  return (
                    <button
                      key={branch}
                      type="button"
                      onClick={() => selectBranch(branch)}
                      className={cn(
                        "flex h-8 w-full items-center gap-2 rounded-sm px-2 text-left text-sm outline-none transition-colors focus-visible:bg-accent",
                        selected ? "bg-accent/70 text-foreground" : "text-foreground/90 hover:bg-accent",
                      )}
                    >
                      <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{branch}</span>
                      {selected ? <CheckIcon className="size-3.5 shrink-0 text-foreground" /> : null}
                    </button>
                  );
                })
              )}
            </div>
          </PopoverPopup>
        </Popover>
      ) : null}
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
