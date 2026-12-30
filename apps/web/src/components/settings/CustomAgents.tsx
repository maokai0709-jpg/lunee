import { BotIcon, PlusIcon, UploadIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";
import type { CustomAcpAgent, Settings } from "~/api/types";
import { useT } from "~/i18n";
import { toast } from "~/state/toast";
import { Button } from "../ui/button";
import { Input, Label, Textarea } from "../ui/primitives";
import { parseEnv } from "./agentDraft";

const EMPTY: CustomAcpAgent = { id: "", name: "", command: "", args: [], env: {}, icon: null };
const MAX_ICON_BYTES = 64 * 1024;
const ICON_TYPES = ["image/png", "image/jpeg", "image/webp", "image/svg+xml"];

function slug(name: string) {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function readIconDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result);
      else reject(new Error("Invalid icon data"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read icon"));
    reader.readAsDataURL(file);
  });
}

export function AgentIconField({
  value,
  onChange,
  disabled,
}: {
  value: string | null | undefined;
  onChange: (next: string | null) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (!ICON_TYPES.includes(file.type)) {
      toast.error(t("custom.iconType"));
      return;
    }
    if (file.size > MAX_ICON_BYTES) {
      toast.error(t("custom.iconTooLarge"));
      return;
    }
    const dataUrl = await readIconDataUrl(file).catch(() => null);
    if (!dataUrl || !ICON_TYPES.some((mime) => dataUrl.startsWith(`data:${mime};base64,`))) {
      toast.error(t("custom.iconType"));
      return;
    }
    onChange(dataUrl);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <Label>{t("custom.icon")}</Label>
      <div className="flex items-center gap-2.5">
        <div className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted/50">
          {value && value.startsWith("data:image/") ? (
            <img src={value} alt="" className="size-6 object-contain" />
          ) : (
            <BotIcon aria-hidden className="size-5 text-foreground/65" />
          )}
        </div>
        <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => inputRef.current?.click()}>
          <UploadIcon />
          {t("custom.iconPick")}
        </Button>
        {value ? (
          <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => onChange(null)}>
            <XIcon />
            {t("custom.iconRemove")}
          </Button>
        ) : null}
        <input
          ref={inputRef}
          type="file"
          accept={ICON_TYPES.join(",")}
          hidden
          onChange={(event) => {
            void pick(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </div>
    </div>
  );
}

/** Add form for user-defined ACP agents. Existing custom agents are listed and edited in the main Agents list above. */
export function CustomAgents({
  settings,
  onSave,
  reservedIds,
}: {
  settings: Settings | null;
  onSave: (patch: unknown) => Promise<Settings | null>;
  reservedIds: string[];
}) {
  const t = useT();
  const [editing, setEditing] = useState<{ draft: CustomAcpAgent; args: string; env: string } | null>(null);
  const list = settings?.customAcpAgents ?? [];

  const save = async () => {
    if (!editing) return;
    const id = editing.draft.id || slug(editing.draft.name);
    const entry: CustomAcpAgent = {
      id,
      name: editing.draft.name.trim(),
      command: editing.draft.command.trim(),
      args: editing.args.split("\n").map((arg) => arg.trim()).filter(Boolean),
      env: parseEnv(editing.env),
      icon: editing.draft.icon ?? null,
    };
    if (await onSave({ customAcpAgents: [...list, entry] })) setEditing(null);
  };

  const id = editing ? editing.draft.id || slug(editing.draft.name) : "";
  const clash = !!editing && (reservedIds.includes(id) || list.some((agent) => agent.id === id));
  const valid = !!editing && !!editing.draft.name.trim() && !!editing.draft.command.trim() && !!id && !clash;

  return (
    <div className="mt-6">
      <div className="mb-3 flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold">{t("custom.title")}</h3>
          <p className="text-xs text-muted-foreground">{t("custom.hint")}</p>
        </div>
        {editing ? null : (
          <Button size="sm" variant="outline" onClick={() => setEditing({ draft: { ...EMPTY }, args: "acp", env: "" })}>
            <PlusIcon />
            {t("custom.add")}
          </Button>
        )}
      </div>
      {editing ? (
        <div className="overflow-hidden rounded-xl border bg-card/70 dark:bg-white/[0.015]">
          <form
            className="flex flex-col gap-3 px-4 py-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (valid) void save();
            }}
          >
            <AgentIconField
              value={editing.draft.icon}
              onChange={(icon) => setEditing({ ...editing, draft: { ...editing.draft, icon } })}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="custom-name">{t("custom.name")}</Label>
                <Input
                  id="custom-name"
                  autoFocus
                  value={editing.draft.name}
                  onChange={(event) => setEditing({ ...editing, draft: { ...editing.draft, name: event.target.value } })}
                />
                <span className="font-mono text-[11px] text-muted-foreground">
                  id: {id || "—"}
                  {clash ? ` · ${t("custom.idTaken")}` : ""}
                </span>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="custom-command">{t("custom.command")}</Label>
                <Input
                  id="custom-command"
                  value={editing.draft.command}
                  placeholder="my-agent"
                  onChange={(event) => setEditing({ ...editing, draft: { ...editing.draft, command: event.target.value } })}
                  className="font-mono text-xs sm:text-xs"
                />
              </div>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="custom-args">{t("settings.extraArgs")}</Label>
                <Textarea id="custom-args" rows={3} value={editing.args} onChange={(event) => setEditing({ ...editing, args: event.target.value })} />
                <span className="text-xs text-muted-foreground">{t("settings.extraArgsHint")}</span>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="custom-env">{t("settings.env")}</Label>
                <Textarea id="custom-env" rows={3} value={editing.env} onChange={(event) => setEditing({ ...editing, env: event.target.value })} />
                <span className="text-xs text-muted-foreground">{t("settings.envHint")}</span>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setEditing(null)}>
                {t("common.cancel")}
              </Button>
              <Button type="submit" disabled={!valid}>
                {t("common.save")}
              </Button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  );
}
