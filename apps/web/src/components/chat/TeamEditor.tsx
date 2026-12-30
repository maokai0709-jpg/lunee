import { BookmarkIcon, ChevronDownIcon, PlusIcon, Trash2Icon, TriangleAlertIcon, UsersIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { AgentInfo, TeamMember, TeamSetup } from "~/api/types";
import { useT } from "~/i18n";
import { BUILT_IN_TEAMS, freeRoleName, MAX_MEMBERS, memberFor, MIN_MEMBERS, mergeMemberOptions, nextMember, readOnlyChoice, ROLES, setupProblem, withReadOnly, withRole } from "~/lib/team";
import { cn, randomId } from "~/lib/utils";
import { agentOptionsCacheKey, getCachedAgentOptions, loadAgentOptions, selectedModelOptions, useAllCachedAgentOptions } from "~/state/agentOptionsCache";
import { removeTeamPreset, saveTeamPreset, usePrefs } from "~/state/prefs";
import { useStore } from "~/state/store";
import { toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger, Popover, PopoverPopup, PopoverTrigger, Tip } from "../ui/overlay";
import { Input, Switch, Textarea } from "../ui/primitives";
import { AgentModelPicker } from "./AgentModelPicker";
import { composerControlClass } from "./OptionPicker";

export function useTeamAgents(): AgentInfo[] {
  const agents = useStore((s) => s.agents);
  const settings = useStore((s) => s.settings);
  return useMemo(() => agents.filter((agent) => settings?.agents[agent.id]?.enabled === true && agent.installed && !agent.error), [agents, settings]);
}

/** The setup to send: read-only members use their agent's own read-only setting where it has one. */
export function finishSetup(setup: TeamSetup, cwd: string | null): TeamSetup {
  return { ...setup, members: setup.members.map((member) => withReadOnly(member, getCachedAgentOptions(member.agentId, cwd).options)) };
}

/** Why the setup cannot be used yet, in the user's words. */
export function useSetupProblem(setup: TeamSetup | null): string | null {
  const t = useT();
  const agents = useTeamAgents();
  if (!setup) return null;
  const problem = setupProblem(setup.members);
  if (problem) return t(`team.problem.${problem.kind}`, { min: MIN_MEMBERS, max: MAX_MEMBERS });
  for (const member of setup.members) {
    if (member.threadId) continue;
    const agent = agents.find((entry) => entry.id === member.agentId);
    if (!agent) return t("team.problem.agent", { role: member.role });
    if (agent.auth.state === "required") return t("team.problem.signIn", { role: member.role, agent: agent.name });
  }
  return null;
}

export function TeamEditor({ setup, onChange, cwd, lockedAgent }: { setup: TeamSetup; onChange: (setup: TeamSetup) => void; cwd: string | null; /** The member that keeps its agent, by index. */ lockedAgent?: number }) {
  const t = useT();
  const agents = useTeamAgents();
  const revisions = useStore((s) => s.optionsRevision);
  const cache = useAllCachedAgentOptions();
  const [showRules, setShowRules] = useState(false);
  const { members } = setup;
  const agentIds = [...new Set(members.map((member) => member.agentId))].join("\n");

  useEffect(() => {
    for (const id of agentIds.split("\n")) {
      const agent = agents.find((entry) => entry.id === id);
      if (agent && agent.auth.state !== "required") void loadAgentOptions(id, cwd, { revision: revisions[id] ?? 0 });
    }
  }, [agentIds, agents, cwd, revisions]);

  useEffect(() => {
    const seen = new Set<string>();
    for (const member of members) {
      const agent = agents.find((entry) => entry.id === member.agentId);
      if (!agent || agent.auth.state === "required") continue;
      const model = cache[agentOptionsCacheKey(member.agentId, cwd)]?.options.find((option) => option.category === "model");
      const value = model ? member.options[model.id] : undefined;
      if (!model || !value || value === model.currentValue) continue;
      const selected = { optionId: model.id, value };
      const key = agentOptionsCacheKey(member.agentId, cwd, selected);
      if (seen.has(key)) continue;
      seen.add(key);
      const rev = revisions[member.agentId] ?? 0;
      const entry = cache[key];
      if (entry?.loading || (entry?.loaded && entry.revision === rev)) continue;
      void loadAgentOptions(member.agentId, cwd, { selected, revision: rev, agentName: agent.name }).then((loaded) => {
        if (loaded.error) toast.error(loaded.error);
      });
    }
  }, [members, agents, cwd, revisions, cache]);

  const change = (index: number, member: TeamMember) => onChange({ ...setup, members: members.map((entry, at) => (at === index ? member : entry)) });
  return (
    <div data-team-editor className="flex flex-col gap-2 text-left">
      <ul className="flex flex-col gap-2">
        {members.map((member, index) => (
          <MemberRow
            key={member.id}
            member={member}
            others={members.filter((_, at) => at !== index)}
            taken={setupProblem(members)?.index === index}
            agents={agents}
            cwd={cwd}
            locked={lockedAgent === index}
            onChange={(next) => change(index, next)}
            onRemove={members.length > MIN_MEMBERS && lockedAgent !== index ? () => onChange({ ...setup, members: members.filter((_, at) => at !== index) }) : undefined}
          />
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <Button
          size="xs"
          variant="ghost"
          disabled={members.length >= MAX_MEMBERS || agents.length === 0}
          onClick={() => {
            const used = new Set(members.map((member) => member.agentId));
            const agent = agents.find((entry) => !used.has(entry.id) && entry.auth.state !== "required") ?? agents[0];
            if (agent) onChange({ ...setup, members: [...members, nextMember(members, agent.id, t)] });
          }}
        >
          <PlusIcon />
          {t("team.addMember")}
        </Button>
        <PresetMenu setup={setup} onChange={onChange} lockedAgent={lockedAgent} />
        <Button size="xs" variant="ghost" aria-expanded={showRules} onClick={() => setShowRules(!showRules)}>
          {t("team.rulesTitle")}
        </Button>
        <label className="ms-auto flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          {t("team.autoHandoff")}
          <Switch checked={!setup.askEach} onCheckedChange={(auto) => onChange({ ...setup, askEach: !auto })} />
        </label>
      </div>
      {showRules ? (
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">{t("team.rulesHint")}</p>
          <Textarea aria-label={t("team.rulesTitle")} rows={4} value={setup.rules} onChange={(event) => onChange({ ...setup, rules: event.target.value })} />
        </div>
      ) : null}
    </div>
  );
}

function MemberRow({
  member,
  others,
  taken,
  agents,
  cwd,
  locked,
  onChange,
  onRemove,
}: {
  member: TeamMember;
  others: TeamMember[];
  taken: boolean;
  agents: AgentInfo[];
  cwd: string | null;
  locked: boolean;
  onChange: (member: TeamMember) => void;
  onRemove?: () => void;
}) {
  const t = useT();
  const cache = useAllCachedAgentOptions();
  const revisions = useStore((s) => s.optionsRevision);
  const known = cache[agentOptionsCacheKey(member.agentId, cwd)]?.options;
  const baseModel = known?.find((option) => option.category === "model");
  const selectedModel = baseModel ? member.options[baseModel.id] : undefined;
  const selected = baseModel && selectedModel && selectedModel !== baseModel.currentValue ? { optionId: baseModel.id, value: selectedModel } : null;
  const selectedEntry = selected ? cache[agentOptionsCacheKey(member.agentId, cwd, selected)] : undefined;
  const modelState = selectedModelOptions(selected, selectedEntry);
  const modelOptions = modelState.options;
  const modelLoading = modelState.loading;
  const effective = useMemo(() => withReadOnly(member, known ?? []), [member, known]);
  const options = useMemo(() => {
    const shown = modelOptions ?? known ?? [];
    return shown.map((option) => {
      const value = effective.options[option.id];
      return value && option.choices.some((choice) => choice.value === value) ? { ...option, currentValue: value } : option;
    });
  }, [modelOptions, known, effective]);
  const model = options.find((option) => option.category === "model");
  const agent = agents.find((entry) => entry.id === member.agentId);
  const retryModelOptions = () => {
    if (!selected) return;
    void loadAgentOptions(member.agentId, cwd, {
      selected,
      revision: revisions[member.agentId] ?? 0,
      agentName: agent?.name,
    }).then((loaded) => {
      if (loaded.error) toast.error(loaded.error);
    });
  };
  const signIn = agent?.auth.state === "required";
  const enforced = readOnlyChoice(options);
  return (
    <li className="rounded-xl border border-border/70 bg-card/70 p-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="text-sm text-muted-foreground" aria-hidden>
          @
        </span>
        <Menu>
          <MenuTrigger
            aria-label={`${t("team.role")}: ${member.role}`}
            className={cn(composerControlClass, "border-border/70", taken && "border-destructive/60")}
          >
            {member.role}
            <ChevronDownIcon className="size-3 text-muted-foreground" />
          </MenuTrigger>
          <MenuPopup>
            <MenuRadioGroup value={member.role} onValueChange={() => undefined}>
              {ROLES.map((role) => {
                const name = freeRoleName(t(`team.role.${role}`), others);
                return (
                  <MenuRadioItem key={role} value={name} onClick={() => name !== member.role && onChange(withReadOnly(withRole(effective, role, others, t), known ?? []))}>
                    {name}
                  </MenuRadioItem>
                );
              })}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
        {locked ? (
          <span className="flex min-w-0 items-center gap-1.5 px-2 text-sm text-foreground/80">
            <AgentIcon agentId={member.agentId} className="size-3.5" />
            <span className="truncate">{agent?.name ?? member.agentId}</span>
          </span>
        ) : (
          <AgentModelPicker
            agents={agents}
            activeAgentId={member.agentId}
            activeOptions={options}
            activeOptionsLoading={modelLoading}
            activeOptionsError={modelState.error}
            onRetryActiveOptions={retryModelOptions}
            activeModelOption={model}
            activeModelValue={effective.options[model?.id ?? ""] ?? undefined}
            cwd={cwd}
            onSelect={(selection) => {
              onChange({
                ...member,
                agentId: selection.agentId,
                options: mergeMemberOptions(member, selection, options),
              });
            }}
          />
        )}
        <Tip label={t(enforced ? "team.readOnlyEnforced" : "team.readOnlyAsked")}>
          <label className="ms-auto flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            {t("team.readOnly")}
            <Switch checked={member.readOnly} onCheckedChange={(readOnly) => onChange(withReadOnly({ ...effective, readOnly }, known ?? []))} />
          </label>
        </Tip>
        {onRemove ? (
          <Button size="icon-xs" variant="ghost-muted" aria-label={t("team.removeMember", { role: member.role })} onClick={onRemove}>
            <XIcon />
          </Button>
        ) : null}
      </div>
      <textarea
        aria-label={t("team.duty")}
        value={member.duty}
        rows={1}
        placeholder={t("team.dutyPlaceholder")}
        onChange={(event) => onChange({ ...member, duty: event.target.value })}
        className="field-sizing-content mt-1.5 block max-h-32 w-full resize-none bg-transparent px-1 text-xs leading-relaxed text-foreground/85 outline-none placeholder:text-placeholder"
      />
      {signIn || (!agent && !member.threadId) || !member.duty.trim() || (member.readOnly && known && !enforced) ? (
        <p className="mt-1 flex items-start gap-1 px-1 text-xs text-warning-foreground">
          <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
          {signIn
            ? t("team.problem.signIn", { role: member.role, agent: agent.name })
            : !agent && !member.threadId
              ? t("team.problem.agent", { role: member.role })
              : !member.duty.trim()
                ? t("team.dutyMissing")
                : t("team.readOnlyAsked")}
        </p>
      ) : null}
    </li>
  );
}

function PresetMenu({ setup, onChange, lockedAgent }: { setup: TeamSetup; onChange: (setup: TeamSetup) => void; lockedAgent?: number }) {
  const t = useT();
  const presets = usePrefs((s) => s.teamPresets);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const agentAt = (index: number) => setup.members[index]?.agentId ?? setup.members[0]!.agentId;
  const apply = (members: TeamMember[], askEach: boolean) => {
    const kept = lockedAgent === undefined ? undefined : setup.members[lockedAgent];
    onChange({
      ...setup,
      askEach,
      members: members.map((member, index) => (kept && index === lockedAgent ? { ...member, id: kept.id, agentId: kept.agentId, options: kept.options } : member)),
    });
    setOpen(false);
  };
  const row = "flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs outline-none hover:bg-accent focus-visible:bg-accent";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button size="xs" variant="ghost" />}>
        <BookmarkIcon />
        {t("team.presets")}
      </PopoverTrigger>
      <PopoverPopup align="start" className="w-72 flex-col p-2">
        {BUILT_IN_TEAMS.map((roles) => (
          <button key={roles.join()} type="button" className={row} onClick={() => apply(roles.map((role, index) => memberFor(role, agentAt(index), t)), setup.askEach)}>
            <UsersIcon className="size-3.5 shrink-0 text-muted-foreground" />
            {roles.map((role) => t(`team.role.${role}`)).join(" + ")}
          </button>
        ))}
        {presets.map((preset) => (
          <div key={preset.id} className="flex items-center gap-1">
            <button type="button" className={row} onClick={() => apply(preset.members.map((member) => ({ ...member, id: `new-${randomId()}` })), preset.askEach)}>
              <BookmarkIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate">{preset.name}</span>
              <span className="ms-auto flex shrink-0 gap-0.5">
                {preset.members.map((member, index) => (
                  <AgentIcon key={index} agentId={member.agentId} className="size-3" />
                ))}
              </span>
            </button>
            <Button size="icon-xs" variant="ghost-muted" aria-label={t("preset.delete")} onClick={() => removeTeamPreset(preset.id)}>
              <Trash2Icon />
            </Button>
          </div>
        ))}
        <form
          className="mt-1.5 flex items-center gap-1 border-t pt-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim() || setupProblem(setup.members)) return;
            saveTeamPreset({
              id: `team:${randomId()}`,
              name: name.trim(),
              members: setup.members.map(({ role, duty, agentId, options, readOnly }) => ({ role, duty, agentId, options, readOnly })),
              askEach: setup.askEach,
            });
            setName("");
          }}
        >
          <Input value={name} onChange={(event) => setName(event.target.value)} placeholder={t("preset.namePlaceholder")} className="h-7 px-2 text-xs sm:h-7 sm:text-xs" />
          <Button type="submit" size="xs" disabled={!name.trim() || !!setupProblem(setup.members)}>
            {t("preset.save")}
          </Button>
        </form>
      </PopoverPopup>
    </Popover>
  );
}

/** Shows who gets the message, and names another member with `@` when one is chosen. */
export function RecipientPicker({ members, recipient, onPick }: { members: TeamMember[]; recipient: TeamMember | undefined; onPick: (member: TeamMember) => void }) {
  const t = useT();
  if (!recipient) return null;
  return (
    <Menu>
      <MenuTrigger
        aria-label={t("team.sendTo", { role: recipient.role })}
        className="inline-flex h-7 min-w-0 cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-2 text-sm font-medium text-foreground/80 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-popup-open:bg-accent"
      >
        <AgentIcon agentId={recipient.agentId} className="size-3.5" />
        <span className="min-w-0 truncate">{t("team.sendTo", { role: recipient.role })}</span>
        <ChevronDownIcon className="size-3 shrink-0 text-muted-foreground" />
      </MenuTrigger>
      <MenuPopup side="top">
        {members.map((member) => (
          <MenuItem key={member.id} onClick={() => onPick(member)}>
            <AgentIcon agentId={member.agentId} className="size-3.5" />
            <span className="min-w-0 truncate">{member.role}</span>
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}
