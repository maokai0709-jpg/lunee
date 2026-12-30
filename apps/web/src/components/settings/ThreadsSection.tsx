import { ChevronDownIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useT } from "~/i18n";
import {
  type BypassMemoryScope,
  type SidebarOrder,
  setBypassMemoryScope,
  setHideDisabledAgentHistory,
  setSidebarActivityDays,
  setSidebarOrder,
  usePrefs,
} from "~/state/prefs";
import { useIsLocalDesktop, useStore } from "~/state/store";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/overlay";
import { Input, Switch } from "../ui/primitives";
import { Segmented } from "../ui/segmented";
import { SectionTitle, Group, Row, useSettings, SubTitle } from "./settingsParts";

function CommitMessageAgentSetting() {
  const t = useT();
  const { settings, update } = useSettings();
  const agents = useStore((s) => s.agents);
  const [saving, setSaving] = useState(false);
  const capable = agents.filter(
    (agent) => agent.installed && settings?.agents[agent.id]?.enabled === true && agent.capabilities.commitMessage,
  );
  const selected = settings?.commitMessageAgent ?? null;
  const selectedAgent = selected ? agents.find((agent) => agent.id === selected) : undefined;
  const selectedLabel = selected
    ? selectedAgent?.name ?? selected
    : t("settings.commitMessageAgentFollow");
  return (
    <Row
      label={t("settings.commitMessageAgent")}
      hint={capable.length ? t("settings.commitMessageAgentHint") : t("settings.commitMessageAgentNone")}
    >
      <Menu>
        <MenuTrigger
          disabled={!settings || saving}
          render={<Button size="sm" variant="outline" className="min-w-40 justify-between" />}
        >
          <span className="truncate">{selectedLabel}</span>
          <ChevronDownIcon className="size-3.5 opacity-70" />
        </MenuTrigger>
        <MenuPopup align="end" className="w-56">
          <MenuRadioGroup
            value={selected ?? "__follow__"}
            onValueChange={(next: string) => {
              setSaving(true);
              void update({ commitMessageAgent: next === "__follow__" ? null : next }).finally(() => setSaving(false));
            }}
          >
            <MenuRadioItem value="__follow__">{t("settings.commitMessageAgentFollow")}</MenuRadioItem>
            {capable.map((agent) => (
              <MenuRadioItem key={agent.id} value={agent.id}>
                {agent.name}
              </MenuRadioItem>
            ))}
            {selected && !capable.some((agent) => agent.id === selected) ? (
              <MenuRadioItem value={selected} disabled>
                {selectedLabel}
              </MenuRadioItem>
            ) : null}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    </Row>
  );
}

/** Off by default: each title is a model request on the user's account that the user did not type. */
function AutoTitleSetting() {
  const t = useT();
  const { settings, update } = useSettings();
  const local = useIsLocalDesktop();
  const agents = useStore((s) => s.agents);
  const [saving, setSaving] = useState(false);
  const capable = agents
    .filter((agent) => agent.installed && agent.capabilities.sessionManagement.autoTitle)
    .map((agent) => agent.name);
  const label = capable.length ? t("settings.autoTitleFor", { agents: capable.join(", ") }) : t("settings.autoTitle");
  return (
    <Row
      label={label}
      hint={capable.length ? t("settings.autoTitleHint", { agents: capable.join(", ") }) : t("settings.autoTitleNone")}
    >
      <Switch
        aria-label={label}
        checked={settings?.autoTitle ?? false}
        disabled={!settings || saving || !local || (!capable.length && !settings.autoTitle)}
        onCheckedChange={(autoTitle) => {
          setSaving(true);
          void update({ autoTitle }).finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

const PRESET_DAYS = [7, 14, 30, 0];

function ActivityWindow() {
  const t = useT();
  const days = usePrefs((s) => s.sidebarActivityDays);
  const [custom, setCustom] = useState(!PRESET_DAYS.includes(days));
  const [draft, setDraft] = useState(String(days));
  useEffect(() => setDraft(String(days)), [days]);
  const commit = () => {
    const value = Math.round(Number(draft));
    if (Number.isFinite(value) && value > 0 && value !== days) setSidebarActivityDays(Math.min(value, 3650));
    else setDraft(String(days));
  };
  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      {custom ? (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <Input
            type="number"
            min={1}
            max={3650}
            value={draft}
            aria-label={t("settings.activityCustomDays")}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onKeyDown={(event) => event.key === "Enter" && commit()}
            className="h-7 w-16 text-right tabular-nums sm:h-7"
          />
          {t("settings.activityDaysUnit")}
        </span>
      ) : null}
      <Segmented<string>
        value={custom ? "custom" : String(days)}
        onChange={(value) => {
          if (value === "custom") {
            setCustom(true);
            return;
          }
          setCustom(false);
          setSidebarActivityDays(Number(value));
        }}
        options={[
          { value: "7", label: t("settings.activityDays", { n: 7 }) },
          { value: "14", label: t("settings.activityDays", { n: 14 }) },
          { value: "30", label: t("settings.activityDays", { n: 30 }) },
          { value: "0", label: t("settings.activityAll") },
          { value: "custom", label: t("settings.activityCustom") },
        ]}
      />
    </div>
  );
}

export function ThreadsSection() {
  const t = useT();
  const sidebarOrder = usePrefs((s) => s.sidebarOrder);
  const hideDisabled = usePrefs((s) => s.hideDisabledAgentHistory);
  const bypassMemoryScope = usePrefs((s) => s.bypassMemoryScope);
  return (
    <section>
      <SectionTitle title={t("settings.threads")} />
      <SubTitle first>{t("settings.sidebarHistory")}</SubTitle>
      <Group>
        <Row label={t("settings.sidebarOrder")}>
          <Segmented<SidebarOrder>
            value={sidebarOrder}
            onChange={setSidebarOrder}
            options={[
              { value: "projects", label: t("settings.sidebarOrder.projects") },
              { value: "quickChats", label: t("settings.sidebarOrder.quickChats") },
            ]}
          />
        </Row>
        <Row label={t("settings.activityWindow")} hint={t("settings.activityWindowHint")}>
          <ActivityWindow />
        </Row>
        <Row label={t("settings.hideDisabledHistory")} hint={t("settings.hideDisabledHistoryHint")}>
          <Switch checked={hideDisabled} aria-label={t("settings.hideDisabledHistory")} onCheckedChange={setHideDisabledAgentHistory} />
        </Row>
      </Group>
      <SubTitle>{t("settings.aiHelpers")}</SubTitle>
      <Group>
        <AutoTitleSetting />
        <CommitMessageAgentSetting />
      </Group>
      <SubTitle>{t("settings.permissions")}</SubTitle>
      <Group>
        <Row label={t("settings.bypassMemory")} hint={t("settings.bypassMemoryHint")}>
          <Segmented<BypassMemoryScope>
            value={bypassMemoryScope}
            onChange={setBypassMemoryScope}
            options={[
              { value: "project", label: t("settings.bypassMemory.project") },
              { value: "global", label: t("settings.bypassMemory.global") },
            ]}
          />
        </Row>
      </Group>
    </section>
  );
}
