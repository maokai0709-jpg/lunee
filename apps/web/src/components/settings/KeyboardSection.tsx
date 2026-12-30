import { ChevronDownIcon, RotateCcwIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useT } from "~/i18n";
import { useDesktopChrome } from "~/lib/desktopChrome";
import {
  COMMANDS,
  type CommandId,
  bindingProblem,
  defaultBinding,
  formatShortcut,
  isBareShortcut,
  SEND_KEYS,
  type SendKey,
  shortcutFromEvent,
  useBinding,
} from "~/lib/keyboard";
import { cn, isMac } from "~/lib/utils";
import { setKeybinding, resetKeybindings, setSendKey, usePrefs } from "~/state/prefs";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger, Tip } from "../ui/overlay";
import { Kbd } from "../ui/primitives";
import { SectionTitle, Group, Row, SubTitle } from "./settingsParts";

export function KeyboardSection() {
  const t = useT();
  const sendKey = usePrefs((s) => s.sendKey);
  const changed = usePrefs((s) => Object.keys(s.keybindings).length > 0);
  const desktop = useDesktopChrome().chrome !== "web";
  const mod = isMac ? "⌘" : "Ctrl";
  const sendLabel = (key: SendKey) => t(`settings.sendKey.${key}`, { mod });
  return (
    <section>
      <SectionTitle
        title={t("settings.keyboard")}
        action={
          changed ? (
            <Button size="sm" variant="outline" onClick={resetKeybindings}>
              <RotateCcwIcon />
              {t("settings.shortcutsResetAll")}
            </Button>
          ) : undefined
        }
      />
      <Group>
        <Row label={t("settings.sendKey")} hint={t("settings.sendKeyHint")}>
          <Menu>
            <MenuTrigger render={<Button size="sm" variant="outline" className="max-w-64 min-w-40 justify-between" />}>
              <span className="truncate">{sendLabel(sendKey)}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
            </MenuTrigger>
            <MenuPopup align="end" className="w-72">
              <MenuRadioGroup value={sendKey} onValueChange={(next) => setSendKey(next as SendKey)}>
                {SEND_KEYS.map((key) => (
                  <MenuRadioItem key={key} value={key}>
                    {sendLabel(key)}
                  </MenuRadioItem>
                ))}
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </Row>
      </Group>
      <SubTitle>{t("settings.shortcuts")}</SubTitle>
      <p className="-mt-1 mb-2 text-xs text-muted-foreground">{t("settings.shortcutsHint")}</p>
      <Group>
        {COMMANDS.map((command) => (
          <ShortcutRow key={command.id} id={command.id} label={t(command.label)} />
        ))}
      </Group>
      <SubTitle>{t("settings.shortcutsFixed")}</SubTitle>
      <Group>
        <Row label={t("keys.answer")}>
          <Kbd>1–9</Kbd>
        </Row>
        <Row label={t("keys.jumpActive")}>
          <Kbd>{isMac ? "⌥1–9" : "Alt+1–9"}</Kbd>
        </Row>
        {desktop ? (
          <Row label={t("keys.zoom")}>
            <Kbd>{isMac ? "⌘=  ⌘−  ⌘0" : "Ctrl+=  Ctrl+−  Ctrl+0"}</Kbd>
          </Row>
        ) : null}
      </Group>
    </section>
  );
}

function ShortcutRow({ id, label }: { id: CommandId; label: string }) {
  const t = useT();
  const current = useBinding(id);
  const [recording, setRecording] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const apply = useCallback(
    (shortcut: string) => {
      const found = bindingProblem(id, shortcut);
      if (found) {
        setProblem(
          found.kind === "modifier"
            ? t("settings.shortcutNeedsModifier", { mod: isMac ? "⌘" : "Ctrl" })
            : t("settings.shortcutConflict", { command: t(found.by) }),
        );
        return false;
      }
      setKeybinding(id, shortcut === defaultBinding(id) ? null : shortcut);
      setProblem(null);
      return true;
    },
    [id, t],
  );
  useEffect(() => {
    if (!recording) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
      if (plain && event.key === "Escape" && id !== "stop") {
        setRecording(false);
        return;
      }
      if (plain && (event.key === "Backspace" || event.key === "Delete")) {
        setKeybinding(id, "");
        setRecording(false);
        setProblem(null);
        return;
      }
      const shortcut = shortcutFromEvent(event);
      if (!shortcut) return;
      if (apply(shortcut)) setRecording(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording, id, apply]);
  const isDefault = current === defaultBinding(id);
  const hint = problem ?? (id === "stop" && isBareShortcut(current) ? t("keys.stopHint") : undefined);
  return (
    <Row label={label} hint={hint ? <span className={problem ? "text-destructive-foreground" : undefined}>{hint}</span> : undefined}>
      <div className="flex items-center gap-1">
        {!isDefault ? (
          <Tip label={t("settings.shortcutReset")}>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={t("settings.shortcutReset")}
              onClick={() => apply(defaultBinding(id))}
            >
              <RotateCcwIcon />
            </Button>
          </Tip>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          aria-pressed={recording}
          aria-label={`${label}: ${current ? formatShortcut(current) : t("settings.shortcutOff")}`}
          className={cn("min-w-28 justify-center tabular-nums", recording && "border-primary text-primary", !current && "text-muted-foreground")}
          onClick={() => {
            setProblem(null);
            setRecording((value) => !value);
          }}
          onBlur={() => setRecording(false)}
        >
          {recording ? t("settings.shortcutRecord") : current ? formatShortcut(current) : t("settings.shortcutOff")}
        </Button>
      </div>
    </Row>
  );
}
