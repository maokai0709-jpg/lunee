import { ChevronDownIcon, KeyRoundIcon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { client } from "~/api/client";
import type { AgentInfo, AgentSettings, CustomAcpAgent, Settings } from "~/api/types";
import { useT } from "~/i18n";
import { shortVersion } from "~/lib/format";
import { cn } from "~/lib/utils";
import { usePrefs } from "~/state/prefs";
import { actions, useCanManageHost, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { envText, parseEnv, useAgentDraft } from "./agentDraft";
import { AgentIconField, CustomAgents } from "./CustomAgents";
import { SignInMethods } from "../SignIn";
import { limitBarTone, limitTone, rateLimitSource, resetLabel, shortLimitLabel, shownPercent, snapshotAge } from "../chat/RateLimits";
import { useNow } from "../hooks";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from "../ui/overlay";
import { Badge, Input, Label, Spinner, Switch, Textarea } from "../ui/primitives";
import { SectionTitle, Group, displayPath, useSettings } from "./settingsParts";

export function AgentsSection() {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const { settings, update } = useSettings();
  const [refreshing, setRefreshing] = useState(false);
  const [showMoreAgents, setShowMoreAgents] = useState<boolean | null>(null);
  const builtinIds = useStore((s) => s.app?.builtinAgentIds) ?? [];
  const customList = settings?.customAcpAgents ?? [];
  const isCustom = (id: string) => !builtinIds.includes(id) && customList.some((c) => c.id === id);
  const saveAndRefresh = async (patch: unknown) => {
    const next = await update(patch);
    if (next) {
      const refreshed = await client().request("agents.refresh", {}).catch(() => null);
      if (refreshed) useStore.setState({ agents: refreshed.agents });
    }
    return next;
  };
  const listed = agents.filter((agent, index) => agents.findIndex((other) => other.id === agent.id) === index);
  const isPrimaryAgent = (agent: AgentInfo) =>
    agent.installed || isCustom(agent.id) || Boolean(settings?.agents[agent.id]?.binaryPath);
  const byEnabled = (a: AgentInfo, b: AgentInfo) =>
    Number(Boolean(settings?.agents[b.id]?.enabled)) - Number(Boolean(settings?.agents[a.id]?.enabled));
  const installedAgents = listed.filter(isPrimaryAgent).sort(byEnabled);
  const uninstalledAgents = listed.filter((agent) => !isPrimaryAgent(agent)).sort(byEnabled);
  const expandedMore = showMoreAgents ?? installedAgents.length === 0;
  return (
    <section>
      <SectionTitle
        title={t("settings.agents")}
        action={
          <Button
            size="sm"
            variant="outline"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              actions
                .refreshAgents()
                .catch((error) => toast.error(errorMessage(error)))
                .finally(() => setRefreshing(false));
            }}
          >
            {refreshing ? <Spinner className="size-3.5" /> : <RefreshCwIcon />}
            {t("settings.refreshAgents")}
          </Button>
        }
      />
      <SystemPromptCard settings={settings} onSave={update} />
      <div className="flex flex-col gap-3">
        {installedAgents.map((agent) => (
          <AgentCard
            key={agent.id}
            agent={agent}
            settings={settings?.agents[agent.id]}
            custom={isCustom(agent.id)}
            customEntry={customList.find((c) => c.id === agent.id)}
            customList={customList}
            onSave={update}
            onSaveCustom={saveAndRefresh}
          />
        ))}
      </div>
      {uninstalledAgents.length > 0 ? (
        <div className="mt-4">
          <button
            type="button"
            aria-expanded={expandedMore}
            onClick={() => setShowMoreAgents(!expandedMore)}
            className="flex cursor-pointer items-center gap-2 rounded-md py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronDownIcon className={cn("size-3.5 transition-transform", !expandedMore && "-rotate-90")} />
            {t("settings.moreAgents", { n: uninstalledAgents.length })}
          </button>
          {expandedMore ? (
            <div className="mt-2 flex flex-col gap-3">
              {uninstalledAgents.map((agent) => (
                <AgentCard
                  key={agent.id}
                  agent={agent}
                  settings={settings?.agents[agent.id]}
                  custom={isCustom(agent.id)}
                  customEntry={customList.find((c) => c.id === agent.id)}
                  customList={customList}
                  onSave={update}
                  onSaveCustom={saveAndRefresh}
                />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <CustomAgents
        settings={settings}
        reservedIds={[...new Set([...builtinIds, ...listed.filter((agent) => !isCustom(agent.id)).map((agent) => agent.id)])]}
        onSave={saveAndRefresh}
      />
    </section>
  );
}

function SystemPromptCard({
  settings,
  onSave,
}: {
  settings: Settings | null;
  onSave: (patch: unknown) => Promise<Settings | null>;
}) {
  const t = useT();
  const canManage = useCanManageHost();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const saved = settings?.systemPrompt?.trim() ?? "";

  const openEditor = () => {
    setDraft(settings?.systemPrompt ?? "");
    setOpen(true);
  };

  const save = async () => {
    setSaving(true);
    try {
      const next = await onSave({ systemPrompt: draft.trim() || null });
      if (next) setOpen(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Group className="mb-4">
      <div className="flex items-center justify-between gap-4 px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium">{t("settings.systemPrompt")}</div>
          <div className="mt-0.5 text-xs text-muted-foreground">
            {t("settings.systemPromptHint")}
          </div>
          {saved ? (
            <div className="mt-1 truncate font-mono text-[11px] text-muted-foreground/80" title={saved}>
              {saved}
            </div>
          ) : null}
        </div>
        <Button size="sm" variant="outline" disabled={!settings || !canManage} onClick={openEditor}>
          {t("settings.systemPromptEdit")}
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="max-w-lg p-5">
          <DialogTitle>{t("settings.systemPrompt")}</DialogTitle>
          <DialogDescription className="mt-1">{t("settings.systemPromptHint")}</DialogDescription>
          <div className="mt-4 grid gap-3">
            <Textarea
              autoFocus
              rows={8}
              disabled={saving}
              placeholder={t("settings.systemPromptPlaceholder")}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => setOpen(false)}>
                {t("common.cancel")}
              </Button>
              <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
                {t("common.save")}
              </Button>
            </div>
          </div>
        </DialogPopup>
      </Dialog>
    </Group>
  );
}

function AgentCard({
  agent,
  settings,
  custom,
  customEntry,
  customList,
  onSave,
  onSaveCustom,
}: {
  agent: AgentInfo;
  settings: AgentSettings | undefined;
  custom: boolean;
  customEntry?: CustomAcpAgent;
  customList?: CustomAcpAgent[];
  onSave: (patch: unknown) => Promise<Settings | null>;
  onSaveCustom: (patch: unknown) => Promise<Settings | null>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const canManage = useCanManageHost();
  const current: AgentSettings = settings ?? { enabled: false, binaryPath: null, extraArgs: [], env: {} };
  const { binary, setBinary, args, setArgs, env, setEnv } = useAgentDraft(current);
  const [customName, setCustomName] = useState(customEntry?.name ?? agent.name);
  const [customCommand, setCustomCommand] = useState(customEntry?.command ?? "");
  const [customArgs, setCustomArgs] = useState((customEntry?.args ?? []).join("\n"));
  const [customEnv, setCustomEnv] = useState(envText(customEntry?.env ?? {}));
  const [customIcon, setCustomIcon] = useState<string | null>(customEntry?.icon ?? null);
  useEffect(() => {
    if (!customEntry) return;
    setCustomName(customEntry.name);
    setCustomCommand(customEntry.command);
    setCustomArgs(customEntry.args.join("\n"));
    setCustomEnv(envText(customEntry.env));
    setCustomIcon(customEntry.icon ?? null);
  }, [customEntry]);

  const provider = agent.auth.provider;
  const authBadge = provider && agent.auth.state !== "required" ? (
    <Badge variant="info">{t("settings.via", { provider })}</Badge>
  ) : agent.auth.state === "ok" ? (
    <Badge variant="success">{agent.auth.account ?? t("settings.authOk")}</Badge>
  ) : agent.auth.state === "required" ? (
      <Badge variant="warning">
        <KeyRoundIcon />
        {t("settings.authRequired")}
      </Badge>
    ) : null;

  const save = () => {
    if (customEntry && customList) {
      const name = customName.trim();
      const command = customCommand.trim();
      if (!name || !command) return;
      const updated: CustomAcpAgent = {
        ...customEntry,
        name,
        command,
        args: customArgs.split("\n").map((a: string) => a.trim()).filter(Boolean),
        env: parseEnv(customEnv),
        icon: customIcon,
      };
      void onSaveCustom({
        customAcpAgents: customList.map((item) => (item.id === customEntry.id ? updated : item)),
      });
      return;
    }
    void onSave({
      agents: {
        [agent.id]: {
          enabled: current.enabled,
          binaryPath: binary.trim() || null,
          extraArgs: args.split("\n").map((a) => a.trim()).filter(Boolean),
          env: parseEnv(env),
        },
      },
    });
  };

  return (
    <Group>
      <div className="flex items-center gap-3 px-4 py-3">
        <AgentIcon agentId={agent.id} className="size-6" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{agent.name}</span>
            {agent.version ? <span className="text-xs tabular-nums text-muted-foreground" title={agent.version}>{shortVersion(agent.version)}</span> : null}
            {custom ? <Badge variant="outline">{t("settings.customAgent")}</Badge> : null}
            {!current.enabled ? <Badge variant="secondary">{t("settings.disabled")}</Badge> : null}
            {agent.installed ? authBadge : <Badge variant="error">{t("settings.notInstalled")}</Badge>}
          </div>
          {provider ? (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {t("settings.routing", { provider })}
              {agent.auth.endpoint ? <span className="font-mono text-[11px]"> · {agent.auth.endpoint}</span> : null}
              {agent.auth.account ? <span className="text-muted-foreground/70"> · {t("settings.localSignIn", { account: agent.auth.account })}</span> : null}
            </div>
          ) : null}
          <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={agent.path ?? undefined}>
            {displayPath(agent.path) || "—"}
          </div>
          {agent.error ? <div className="mt-0.5 text-xs text-destructive-foreground">{agent.error}</div> : null}
        </div>
        <Switch checked={current.enabled} disabled={!canManage} aria-label={t("settings.enabled")} onCheckedChange={(enabled) => void onSave({ agents: { [agent.id]: { enabled } } })} />
      </div>
      {agent.installed && agent.rateLimits && agent.rateLimits.length > 0 ? <AgentRateLimits agent={agent} /> : null}
      {agent.installed && (agent.auth.state === "required" || (agent.auth.state !== "ok" && agent.auth.methods.length > 0)) ? (
        <div className={cn("flex flex-col gap-2 px-4 py-2.5", agent.auth.state === "required" && "bg-warning-surface/50")}>
          <span className="text-xs text-muted-foreground">{t(agent.auth.state === "required" ? "composer.signInHint" : "settings.signInOptional", { agent: agent.name })}</span>
          <SignInMethods agent={agent} size="xs" />
        </div>
      ) : null}
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 px-4 py-2 text-left text-xs font-medium text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      >
        <ChevronDownIcon className={cn("size-3.5 transition-transform", !open && "-rotate-90")} />
        {customEntry
          ? `${t("custom.icon")} · ${t("custom.name")} · ${t("custom.command")}`
          : `${t("settings.binaryOverride")} · ${t("settings.extraArgs")} · ${t("settings.env")}`}
      </button>
      {open ? (
        <div className="flex flex-col gap-3 px-4 py-3">
          {customEntry && customList ? (
            <>
              <AgentIconField value={customIcon} onChange={setCustomIcon} />
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>{t("custom.name")}</Label>
                  <Input value={customName} onChange={(e) => setCustomName(e.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>{t("custom.command")}</Label>
                  <Input value={customCommand} onChange={(e) => setCustomCommand(e.target.value)} className="font-mono text-xs sm:text-xs" />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.extraArgs")}</Label>
                  <Textarea rows={3} value={customArgs} onChange={(e) => setCustomArgs(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.extraArgsHint")}</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.env")}</Label>
                  <Textarea rows={3} value={customEnv} onChange={(e) => setCustomEnv(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.envHint")}</span>
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  className="text-destructive-foreground hover:bg-error-surface hover:text-destructive-foreground"
                  onClick={() => void onSaveCustom({ customAcpAgents: customList.filter((item) => item.id !== customEntry.id) })}
                >
                  {t("custom.remove")}
                </Button>
                <Button size="sm" disabled={!customName.trim() || !customCommand.trim()} onClick={save}>
                  {t("common.save")}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1.5">
                <Label>{t("settings.binaryOverride")}</Label>
                <Input value={binary} placeholder={agent.path ?? ""} onChange={(e) => setBinary(e.target.value)} className="font-mono text-xs sm:text-xs" />
                <span className="text-xs text-muted-foreground">{t("settings.binaryOverrideHint")}</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.extraArgs")}</Label>
                  <Textarea rows={3} value={args} onChange={(e) => setArgs(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.extraArgsHint")}</span>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label>{t("settings.env")}</Label>
                  <Textarea rows={3} value={env} onChange={(e) => setEnv(e.target.value)} />
                  <span className="text-xs text-muted-foreground">{t("settings.envHint")}</span>
                </div>
              </div>
              <div className="flex justify-end">
                <Button size="sm" onClick={save}>
                  {t("common.save")}
                </Button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </Group>
  );
}

function AgentRateLimits({ agent }: { agent: AgentInfo }) {
  const t = useT();
  const display = usePrefs((s) => s.usageDisplay);
  const now = useNow(30_000);
  const { limits, updatedAt, provider, source } = rateLimitSource(null, agent);
  const labels = limits.map((limit) => limit.label);
  const age = snapshotAge(updatedAt, now, t);
  return (
    <div className="flex flex-col gap-1.5 px-4 py-2.5">
      {limits.map((limit) => {
        const percent = shownPercent(limit, display);
        const reset = resetLabel(limit, now, t);
        return (
          <div key={limit.label} className="flex flex-col gap-0.5">
            <div className="flex items-center gap-3 text-xs tabular-nums">
              <span className="w-24 min-w-0 truncate text-muted-foreground" title={limit.label}>
                {shortLimitLabel(limit.label, labels)}
              </span>
              <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                <div className={cn("h-full rounded-full", limitBarTone(limit))} style={{ width: `${percent}%` }} />
              </div>
              <span className={cn("w-20 shrink-0 text-right", limitTone(limit))}>
                {t(display === "used" ? "usage.used" : "usage.remaining", { n: percent })}
              </span>
              <span className="w-28 min-w-0 truncate text-right text-muted-foreground/80">{reset ?? ""}</span>
            </div>
            {limit.detail ? <div className="text-[11px] text-muted-foreground/75">{limit.detail}</div> : null}
          </div>
        );
      })}
      {age || source || provider ? (
        <div className="text-[11px] text-muted-foreground/80">
          {[source, age, provider ? t("usage.viaLocal", { provider }) : null].filter(Boolean).join(" · ")}
        </div>
      ) : null}
    </div>
  );
}
