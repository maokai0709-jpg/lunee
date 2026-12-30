import { RefreshCwIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { client } from "~/api/client";
import type { UsageStatsResult } from "~/api/types";
import { useT } from "~/i18n";
import { formatCredits } from "~/lib/format";
import { cn } from "~/lib/utils";
import { type UsageDisplay, setComposerShowContext, setComposerShowLimits, setUsageDisplay, usePrefs } from "~/state/prefs";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { AgentIcon } from "../AgentIcon";
import { limitBarTone, limitTone, rateLimitSource, resetLabel, shortLimitLabel, shownPercent, snapshotAge } from "../chat/RateLimits";
import { useNow } from "../hooks";
import { Button } from "../ui/button";
import { Spinner, Switch } from "../ui/primitives";
import { Segmented } from "../ui/segmented";
import { SectionTitle, Group, Row, SubTitle } from "./settingsParts";

export function UsageSection() {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const connection = useStore((s) => s.connection);
  const showLimits = usePrefs((s) => s.composerShowLimits);
  const usageDisplay = usePrefs((s) => s.usageDisplay);
  const showContext = usePrefs((s) => s.composerShowContext);
  const now = useNow(30_000);
  const [stats, setStats] = useState<UsageStatsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (connection !== "open") {
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    client()
      .request("usage.stats", {})
      .then((result) => {
        if (!alive) return;
        setStats(result);
        setError(null);
      })
      .catch((failure) => {
        if (alive) setError(errorMessage(failure));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [connection]);

  const handleRefreshQuotas = () => {
    if (refreshingQuotas) return;
    setRefreshingQuotas(true);
    void actions
      .refreshAgents()
      .catch((failure) => toast.error(errorMessage(failure)))
      .finally(() => setRefreshingQuotas(false));
  };

  const quotaEntries = agents.filter((agent) => agent.installed && agent.rateLimits && agent.rateLimits.length > 0);
  const limitsMode: "off" | UsageDisplay = showLimits ? usageDisplay : "off";
  const primaryKey = usageDisplay === "used" ? "usage.used" : "usage.remaining";
  const number = (value: number | null | undefined) => (value == null ? "—" : value.toLocaleString());
  const money = (value: number | null | undefined) => (value == null ? "—" : `$${value.toFixed(2)}`);
  const credits = (value: number | null | undefined) => (value != null && value > 0 ? formatCredits(value) : "—");
  const threadTotal = stats?.agents.reduce((sum, agent) => sum + agent.threads, 0) ?? 0;

  return (
    <section>
      <SectionTitle
        title={t("settings.usage")}
        action={
          <Button size="sm" variant="outline" disabled={refreshingQuotas} onClick={handleRefreshQuotas}>
            <RefreshCwIcon className={cn("size-3.5", refreshingQuotas && "animate-spin")} />
            {t("changes.refresh")}
          </Button>
        }
      />
      <SubTitle first>{t("usage.liveQuotas")}</SubTitle>
      {quotaEntries.length === 0 ? (
        <Group>
          <div className="px-4 py-3 text-xs text-muted-foreground">{t("usage.hint")}</div>
        </Group>
      ) : (
        <Group>
          {quotaEntries.map((agent) => {
            const { limits, updatedAt, provider, source } = rateLimitSource(null, agent);
            const age = snapshotAge(updatedAt, now, t);
            const meta = [source ?? (provider ? t("usage.viaLocal", { provider }) : null), age].filter(Boolean).join(" · ");
            return (
              <div key={agent.id} className="flex flex-col gap-2 px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
                    <AgentIcon agentId={agent.id} className="size-4 shrink-0" />
                    <span className="truncate">{agent.name}</span>
                  </span>
                  {meta ? <span className="min-w-0 truncate text-[11px] text-muted-foreground">{meta}</span> : null}
                </div>
                <div className="flex flex-col gap-1.5">
                  {limits.map((limit) => {
                    const percent = shownPercent(limit, usageDisplay);
                    const reset = resetLabel(limit, now, t);
                    const tone = limitTone(limit);
                    return (
                      <div key={limit.label} className="flex items-center gap-2.5 text-xs tabular-nums">
                        <span className="min-w-0 flex-1 truncate text-muted-foreground" title={limit.label}>
                          {shortLimitLabel(limit.label, limits.map((entry) => entry.label))}
                        </span>
                        <div className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-foreground/[0.08] dark:bg-white/[0.1]">
                          <div
                            className={cn("h-full rounded-full transition-[width]", limitBarTone(limit))}
                            style={{ width: `${Math.max(0, Math.min(100, percent))}%` }}
                          />
                        </div>
                        <span className={cn("w-16 shrink-0 text-right font-medium", tone)}>
                          {t(primaryKey, { n: percent })}
                        </span>
                        <span className="hidden w-20 shrink-0 truncate text-right text-[11px] text-muted-foreground sm:inline">
                          {reset ?? ""}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </Group>
      )}
      <SubTitle>{t("settings.usageLimits")}</SubTitle>
      <Group>
        <Row label={t("settings.composerShowLimits")} hint={t("settings.composerShowLimitsHint")}>
          <Segmented<"off" | UsageDisplay>
            label={t("settings.composerShowLimits")}
            value={limitsMode}
            onChange={(value) => {
              setComposerShowLimits(value !== "off");
              if (value !== "off") setUsageDisplay(value);
            }}
            options={[
              { value: "off", label: t("settings.usageDisplay.off") },
              { value: "remaining", label: t("settings.usageDisplay.remaining") },
              { value: "used", label: t("settings.usageDisplay.used") },
            ]}
          />
        </Row>
        <Row label={t("settings.composerShowContext")}>
          <Switch checked={showContext} aria-label={t("settings.composerShowContext")} onCheckedChange={setComposerShowContext} />
        </Row>
      </Group>
      <SubTitle>{t("usage.historyStats")}</SubTitle>
      {connection !== "open" ? (
        <Group>
          <p className="px-4 py-3 text-xs text-muted-foreground">{t(connection === "closed" ? "conn.lost" : "conn.connecting")}</p>
        </Group>
      ) : loading ? (
        <div className="flex justify-center py-8"><Spinner className="size-4 text-muted-foreground" /></div>
      ) : error ? (
        <Group>
          <p className="px-4 py-3 text-xs text-destructive-foreground">{error}</p>
        </Group>
      ) : !stats || threadTotal === 0 ? (
        <Group>
          <p className="px-4 py-3 text-sm text-muted-foreground">{t("usage.empty")}</p>
        </Group>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            {[
              { label: t("item.input"), value: number(stats.usage.input) },
              { label: t("item.output"), value: number(stats.usage.output) },
              { label: t("usage.cost"), value: money(stats.usage.costUsd) },
              { label: t("usage.credits"), value: credits(stats.usage.credits) },
              { label: t("usage.threads"), value: threadTotal.toLocaleString() },
            ].map((tile) => (
              <div
                key={tile.label}
                className="rounded-2xl border border-white/60 bg-popover/78 p-3 shadow-[inset_0_1px_0_rgb(255_255_255/70%),0_4px_14px_-8px_rgb(22_30_58/12%)] backdrop-blur-md dark:border-white/[0.1] dark:bg-card/72 dark:shadow-[inset_0_1px_0_rgb(255_255_255/8%),0_6px_18px_-10px_rgb(0_0_0/50%)]"
              >
                <div className="text-[11px] text-muted-foreground">{tile.label}</div>
                <div className="mt-1 truncate font-mono text-sm font-medium tabular-nums text-foreground">{tile.value}</div>
              </div>
            ))}
          </div>
          <div>
            <div className="mb-1.5 ps-1 text-xs font-medium text-muted-foreground">{t("usage.byAgent")}</div>
            <Group>
              {stats.agents.map((row) => {
                const agent = agents.find((entry) => entry.id === row.agentId);
                return (
                  <div key={row.agentId} className="flex items-center gap-2.5 px-4 py-2.5 text-xs">
                    <AgentIcon agentId={row.agentId} className="size-4.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground">{agent?.name ?? row.agentId}</span>
                    <span className="shrink-0 text-muted-foreground tabular-nums">{row.threads}</span>
                    <span className="shrink-0 font-mono tabular-nums text-foreground/85">{number((row.usage.input ?? 0) + (row.usage.output ?? 0))}</span>
                    {row.usage.credits != null && row.usage.credits > 0 ? (
                      <span className="w-16 shrink-0 text-right font-mono tabular-nums text-info-foreground">{formatCredits(row.usage.credits)}</span>
                    ) : (
                      <span className="w-16 shrink-0 text-right font-mono tabular-nums text-muted-foreground">{money(row.usage.costUsd)}</span>
                    )}
                  </div>
                );
              })}
            </Group>
          </div>
          <div>
            <div className="mb-1.5 ps-1 text-xs font-medium text-muted-foreground">{t("usage.recent")}</div>
            <Group>
              {stats.threads.map((row) => (
                <button
                  key={row.threadId}
                  type="button"
                  onClick={() => actions.navigate({ view: "thread", threadId: row.threadId })}
                  className="flex w-full cursor-pointer items-center gap-2.5 px-4 py-2.5 text-left text-xs transition-colors hover:bg-accent/55 dark:hover:bg-white/[0.04]"
                >
                  <span className="min-w-0 flex-1 truncate text-foreground">{row.title || row.threadId}</span>
                  <span className="hidden shrink-0 text-muted-foreground sm:inline">{row.agentId}</span>
                  <span className="w-20 shrink-0 text-right font-mono tabular-nums text-muted-foreground">
                    {number(row.usage.input)}{" / "}{number(row.usage.output)}
                  </span>
                  {row.usage.credits != null && row.usage.credits > 0 ? (
                    <span className="w-16 shrink-0 text-right font-mono tabular-nums text-info-foreground">{formatCredits(row.usage.credits)}</span>
                  ) : (
                    <span className="w-16 shrink-0 text-right font-mono tabular-nums text-muted-foreground">{money(row.usage.costUsd)}</span>
                  )}
                </button>
              ))}
            </Group>
          </div>
        </div>
      )}
    </section>
  );
}
