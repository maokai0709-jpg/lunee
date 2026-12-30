import { ChevronDownIcon, CircleCheckIcon, ExternalLinkIcon, SmartphoneIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { client } from "~/api/client";
import type { Pairing } from "~/api/types";
import type { LanInterface } from "~/api/bindings/LanInterface";
import type { RemoteSetParams } from "~/api/bindings/RemoteSetParams";
import type { TailscaleStatus } from "~/api/bindings/TailscaleStatus";
import { useT } from "~/i18n";
import { canOpenRemoteHost, switchToRemoteHost, syncDesktopHosts } from "~/lib/desktopChrome";
import { relativeTime } from "~/lib/format";
import { copyText } from "~/lib/utils";
import { addRecentHost, removeRecentHost, usePrefs } from "~/state/prefs";
import { useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";
import { QrCodeSvg } from "../QrCode";
import { useNow } from "../hooks";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/overlay";
import { Badge, Input, Label, Spinner, Switch } from "../ui/primitives";
import { SectionTitle, Group, Row, useSettings } from "./settingsParts";

function countdown(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function RemoteResumeSetting({ onSaved }: { onSaved: () => void }) {
  const t = useT();
  const { settings, update } = useSettings();
  const [saving, setSaving] = useState(false);
  const label = t("settings.remoteResume");
  return (
    <Row
      label={label}
      hint={t("settings.remoteResumeHint")}
    >
      <Switch
        aria-label={label}
        checked={settings?.remoteResume ?? false}
        disabled={!settings || saving}
        onCheckedChange={(remoteResume) => {
          setSaving(true);
          void update({ remoteResume }).then(onSaved).finally(() => setSaving(false));
        }}
      />
    </Row>
  );
}

const LEGACY_HOST_KEY = "lunee:host-origins";

function HostConnection() {
  const t = useT();
  const recentHosts = usePrefs((s) => s.recentHosts);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(LEGACY_HOST_KEY);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed.reverse()) {
          if (typeof entry === "string") addRecentHost(entry);
        }
      }
      localStorage.removeItem(LEGACY_HOST_KEY);
    } catch {
      // Ignore unavailable or malformed legacy storage.
    }
  }, []);

  const connect = async (rawAddress = draft) => {
    if (busy) return;
    setBusy(true);
    try {
      const trimmed = rawAddress.trim();
      let url: URL;
      try {
        url = new URL(trimmed);
      } catch {
        throw new Error(t("settings.hostInvalid"));
      }
      if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.href !== `${url.origin}/`) {
        throw new Error(t("settings.hostInvalid"));
      }
      addRecentHost(url.origin);
      void syncDesktopHosts([url.origin, ...recentHosts.filter((item) => item !== url.origin)]);
      await switchToRemoteHost(url.origin);
      setDraft(url.origin);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <SectionTitle title={t("settings.otherHost")} />
      <Group>
        <form
          className="grid gap-3 px-4 py-3"
          onSubmit={(event) => {
            event.preventDefault();
            void connect();
          }}
        >
          <p className="text-xs text-muted-foreground">{t("settings.hostHint")}</p>
          <div className="flex items-center gap-2">
            <Input
              className="min-w-0 flex-1"
              aria-label={t("settings.remoteProxyUrl")}
              type="url"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              placeholder="https://host.example"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={!draft.trim() || busy}>
              {t("settings.connectHost")}
            </Button>
          </div>
        </form>
        {recentHosts.map((host) => (
          <Row
            key={host}
            label={<span className="break-all font-mono text-xs">{host}</span>}
          >
            <Button size="xs" variant="outline" disabled={busy} onClick={() => void connect(host)}>
              {t("settings.connectHost")}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("composer.removeAttachment")}
              disabled={busy}
              onClick={() => {
                const next = recentHosts.filter((item) => item !== host);
                removeRecentHost(host);
                void syncDesktopHosts(next);
              }}
            >
              <XIcon className="size-3.5" />
            </Button>
          </Row>
        ))}
      </Group>
    </div>
  );
}

export function RemoteSection() {
  const t = useT();
  const remote = useStore((s) => s.remote);
  const remoteClient = useStore((s) => s.app?.remoteClient ?? false);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [externalUrl, setExternalUrl] = useState("");
  const [selectedLanAddress, setSelectedLanAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestedPairing = useRef(false);
  const statusSeq = useRef(0);
  const busyCount = useRef(0);
  const focusRefreshInFlight = useRef(false);
  const lastFocusRefreshAt = useRef(0);
  const now = useNow(1000);

  const beginAction = () => {
    busyCount.current += 1;
    setBusy(true);
  };
  const endAction = () => {
    busyCount.current = Math.max(0, busyCount.current - 1);
    if (busyCount.current === 0) setBusy(false);
  };

  const refresh = () => {
    const seq = ++statusSeq.current;
    setError(null);
    beginAction();
    client()
      .request("remote.status", {})
      .then((status) => {
        if (seq === statusSeq.current) useStore.setState({ remote: status });
      })
      .catch((failure) => {
        if (seq === statusSeq.current) setError(errorMessage(failure));
      })
      .finally(endAction);
  };
  useEffect(refresh, []);

  const set = (params: RemoteSetParams) => {
    const seq = ++statusSeq.current;
    setError(null);
    beginAction();
    client()
      .request("remote.set", params)
      .then((status) => {
        if (seq !== statusSeq.current) return;
        useStore.setState({ remote: status });
        if (!status.enabled) setPairing(null);
      })
      .catch((failure) => {
        if (seq === statusSeq.current) setError(errorMessage(failure));
      })
      .finally(endAction);
  };

  const createPairing = () => {
    setError(null);
    beginAction();
    client()
      .request("remote.createPairing", {})
      .then((result) => {
        useStore.setState((state) => ({
          remote: state.remote && { ...state.remote, pairingExpiresAt: result.expiresAt },
        }));
        setPairing(result);
      })
      .catch((failure) => setError(errorMessage(failure)))
      .finally(endAction);
  };

  const address = remote?.externalUrl ?? remote?.tailscale.serveUrl ?? remote?.lanUrl;
  const lanInterfaces = remote?.lanInterfaces ?? [];
  const selectedLan = lanInterfaces.find((iface) => iface.address === selectedLanAddress) ?? lanInterfaces[0] ?? null;
  const tailscaleSetup = !!remote && !remoteClient && !address && !tailscaleReady(remote.tailscale);
  const autoRefreshOnFocus = !!remote && !remoteClient && !address;
  useEffect(() => {
    if (!autoRefreshOnFocus) return;
    const recheck = () => {
      const nowMs = Date.now();
      if (busyCount.current > 0 || focusRefreshInFlight.current || nowMs - lastFocusRefreshAt.current < 3000) return;
      focusRefreshInFlight.current = true;
      lastFocusRefreshAt.current = nowMs;
      const seq = ++statusSeq.current;
      void client()
        .request("remote.status", {})
        .then((status) => {
          if (seq === statusSeq.current) useStore.setState({ remote: status });
        })
        .catch(() => undefined)
        .finally(() => {
          focusRefreshInFlight.current = false;
        });
    };
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, [autoRefreshOnFocus]);
  useEffect(() => {
    if (address && !remoteClient && !requestedPairing.current && new URLSearchParams(location.search).get("pairing") === "1") {
      requestedPairing.current = true;
      createPairing();
    }
  }, [address, remoteClient]);

  if (!remote) return error ? (
    <div className="flex items-center justify-between gap-3">
      <p role="alert" className="text-sm text-destructive-foreground">{error}</p>
      <Button size="sm" variant="outline" onClick={refresh}>{t("common.retry")}</Button>
    </div>
  ) : <Spinner className="mx-auto my-10 block text-muted-foreground" />;
  const tailscale = remote.tailscale;
  const visiblePairing = pairing && pairing.expiresAt === remote.pairingExpiresAt ? pairing : null;
  return (
    <section className="flex flex-col gap-6">
      <div>
        <SectionTitle title={t("settings.remote")} />
        {error ? <p role="alert" className="mb-3 rounded-lg border border-destructive/30 bg-error-surface px-3 py-2 text-sm text-destructive-foreground">{error}</p> : null}
        <Group>
          {remote.enabled ? <Row
            label={t("settings.remoteActive")}
            hint={address ? <>
              <span className="break-all font-mono">{address}</span>
              {remote.lanUrl ? <span className="mt-0.5 block text-warning-foreground">{t("settings.lanActiveHint")}</span> : null}
            </> : t("settings.tailscaleStopped")}
          >
            <Button size="sm" variant="outline" disabled={busy} onClick={() => set({ enabled: false, tailscaleServe: false, lan: false })}>
              {t("settings.remoteStop")}
            </Button>
          </Row> : null}
          {remote.restoring ? <Row
            label={t("settings.remoteRestoring")}
            hint={<>
              {t("settings.remoteRestoringHint")}
              {remote.resumeError ? <span role="status" className="mt-0.5 block text-warning-foreground">{t("settings.remoteRestoringError", { error: remote.resumeError })}</span> : null}
            </>}
          >
            <Button size="sm" variant="outline" disabled={busy} onClick={() => set({ enabled: false, tailscaleServe: false, lan: false })}>
              {t("settings.remoteStop")}
            </Button>
          </Row> : null}
          {!address ? <Row
            label={t("settings.tailscale")}
            hint={t("settings.remoteEnableHint")}
          >
            <Badge variant={!tailscale.installed ? "error" : tailscale.running ? "success" : "warning"}>
              {!tailscale.installed ? t("settings.tailscaleMissing") : tailscale.running ? t("settings.tailscaleRunning") : t("settings.tailscaleStopped")}
            </Badge>
            {tailscale.running ? <Button size="sm" variant="outline" disabled={busy} onClick={() => set({ enabled: true, tailscaleServe: true, lan: false })}>
              {t("settings.tailscaleServe")}
            </Button> : <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>
              {t("settings.remoteRefresh")}
            </Button>}
          </Row> : null}
          {tailscaleSetup ? <TailscaleSetup tailscale={tailscale} /> : null}
          {!address ? <Row label={t("settings.lan")} hint={t("settings.lanHint")}>
            <div className="flex max-w-full flex-wrap items-center justify-end gap-2">
              {lanInterfaces.length > 1 && selectedLan ? (
                <LanInterfaceSelect
                  interfaces={lanInterfaces}
                  selected={selectedLan}
                  disabled={busy}
                  onChange={setSelectedLanAddress}
                />
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  set({
                    enabled: true,
                    tailscaleServe: false,
                    lan: true,
                    ...(selectedLan ? { lanAddress: selectedLan.address } : {}),
                  })
                }
              >
                {t("settings.remoteStart")}
              </Button>
            </div>
          </Row> : null}
          {!address ? <form className="grid gap-3 px-4 py-3" onSubmit={(event) => {
            event.preventDefault();
            if (!busy && externalUrl.trim()) set({ enabled: true, tailscaleServe: false, lan: false, externalUrl: externalUrl.trim() });
          }}>
            <div>
              <Label htmlFor="remote-proxy-url">{t("settings.remoteProxy")}</Label>
              <p id="remote-proxy-target" className="mt-0.5 text-xs text-muted-foreground">
                {t("settings.remoteProxyTarget", { target: `http://127.0.0.1:${remote.port}` })}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Input
                id="remote-proxy-url"
                type="url"
                aria-label={t("settings.remoteProxyUrl")}
                aria-describedby="remote-proxy-target"
                placeholder="https://lunee.example.com"
                autoCapitalize="none"
                spellCheck={false}
                disabled={busy}
                value={externalUrl}
                onChange={(event) => setExternalUrl(event.target.value)}
              />
              <Button size="sm" variant="outline" type="submit" disabled={busy || !externalUrl.trim()}>
                {t("settings.remoteStart")}
              </Button>
            </div>
          </form> : null}
        </Group>
        <Group className="mt-4">
          <RemoteResumeSetting onSaved={refresh} />
        </Group>
      </div>

      {address ? <div>
        <SectionTitle
          title={t("settings.pairDevice")}
          action={
            <Button size="sm" variant="outline" disabled={busy} onClick={() => createPairing()}>
              <SmartphoneIcon />
              {visiblePairing ? t("settings.newCode") : t("settings.pairDevice")}
            </Button>
          }
        />
        <p className="mb-3 text-xs text-warning-foreground">
          {t("settings.pairScope")}
          {address.startsWith("https://") ? null : ` ${t("settings.pairScopeLan")}`}
        </p>
        {visiblePairing ? (
          <Group>
            <div className="flex flex-col items-center gap-5 px-4 py-5 sm:flex-row sm:items-start">
              {visiblePairing.expiresAt > now ? <>
                {visiblePairing.url ? <QrCodeSvg value={visiblePairing.url} size={148} margin={4} /> : null}
                <div className="flex min-w-0 flex-col items-center gap-2 sm:items-start">
                  <div className="break-all font-mono text-3xl font-semibold tracking-[0.2em] tabular-nums">
                    {visiblePairing.code}
                  </div>
                  <p className="text-center text-xs text-muted-foreground sm:text-left">
                    {t("settings.pairHint", { time: countdown(visiblePairing.expiresAt - now) })}
                  </p>
                  {visiblePairing.url ? <Button size="sm" variant="outline" onClick={() => {
                    void copyText(visiblePairing.url!).then((ok) => ok && toast.success(t("common.copied")));
                  }}>{t("settings.remoteCopyLink")}</Button> : null}
                </div>
              </> : <p className="text-sm text-muted-foreground">{t("settings.pairExpired")}</p>}
            </div>
            {address.startsWith("https://") ? (
              <div className="px-4 py-2.5 text-xs text-muted-foreground">{t("settings.mobileHint")}</div>
            ) : null}
          </Group>
        ) : address.startsWith("https://") ? (
          <p className="text-xs text-muted-foreground">{t("settings.mobileHint")}</p>
        ) : null}
      </div> : null}

      <div>
        <SectionTitle title={t("settings.devices")} />
        <Group>
          {remote.devices.length === 0 ? <Row label={<span className="text-muted-foreground">{t("settings.noDevices")}</span>} /> : null}
          {remote.devices.map((device) => (
            <Row
              key={device.id}
              label={
                <span className="flex items-center gap-2">
                  <SmartphoneIcon className="size-4 text-muted-foreground" />
                  {device.name}
                  {device.current ? <Badge variant="info">{t("settings.thisDevice")}</Badge> : null}
                </span>
              }
              hint={device.lastSeenAt ? t("settings.lastSeen", { time: relativeTime(device.lastSeenAt, t) }) : t("settings.neverSeen")}
            >
              <Button
                size="xs"
                variant="destructive-outline"
                onClick={() =>
                  void client()
                    .request("remote.revokeDevice", { deviceId: device.id })
                    .then((status) => useStore.setState({ remote: status }))
                    .catch((error) => toast.error(errorMessage(error)))
                }
              >
                {t("settings.revoke")}
              </Button>
            </Row>
          ))}
        </Group>
      </div>
      {!remoteClient && canOpenRemoteHost() ? <HostConnection /> : null}
    </section>
  );
}

function LanInterfaceSelect({
  interfaces,
  selected,
  disabled,
  onChange,
}: {
  interfaces: LanInterface[];
  selected: LanInterface;
  disabled: boolean;
  onChange: (address: string) => void;
}) {
  const t = useT();
  return (
    <Menu>
      <MenuTrigger
        disabled={disabled}
        aria-label={t("settings.lanInterface")}
        render={<Button size="sm" variant="outline" className="max-w-[13rem] justify-between" />}
      >
        <span className="truncate font-mono text-xs">
          {selected.name} · {selected.address}
        </span>
        <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-64">
        <MenuRadioGroup value={selected.address} onValueChange={onChange}>
          {interfaces.map((iface) => (
            <MenuRadioItem key={iface.address} value={iface.address}>
              <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                <span className="truncate">{iface.name}</span>
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{iface.address}</span>
              </span>
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

function tailscaleReady(tailscale: TailscaleStatus) {
  return tailscale.installed && tailscale.running && tailscale.httpsReady;
}

/** First-run checklist; Lunee can see whether the first two steps are done. */
function TailscaleSetup({ tailscale }: { tailscale: TailscaleStatus }) {
  const t = useT();
  const steps = [
    {
      done: tailscale.installed && tailscale.running,
      text: t("settings.tailscaleStepInstall"),
      link: { href: "https://tailscale.com/download", label: t("settings.tailscaleDownload") },
    },
    {
      done: tailscale.httpsReady,
      text: t("settings.tailscaleStepHttps"),
      link: { href: "https://login.tailscale.com/admin/dns", label: t("settings.tailscaleDnsSettings") },
    },
    {
      done: false,
      text: t("settings.tailscaleStepServe", { serve: t("settings.tailscaleServe"), pair: t("settings.pairDevice") }),
    },
  ];
  return (
    <div className="grid gap-2 px-4 py-3 text-xs text-muted-foreground">
      <ol className="grid gap-2">
        {steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2">
            {step.done ? (
              <CircleCheckIcon role="img" aria-label={t("settings.tailscaleStepDone")} className="mt-px size-3.5 shrink-0 text-success" />
            ) : (
              <span aria-hidden className="mt-px flex size-3.5 shrink-0 items-center justify-center rounded-full border border-border text-[0.5625rem] font-medium tabular-nums">
                {index + 1}
              </span>
            )}
            <span className="min-w-0 text-pretty">
              {step.text}
              {step.link ? <>
                {" "}
                <a
                  href={step.link.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1 whitespace-nowrap text-foreground underline-offset-2 hover:underline"
                >
                  {step.link.label}
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </a>
              </> : null}
            </span>
          </li>
        ))}
      </ol>
      {tailscale.running && !tailscale.httpsReady ? (
        <p className="text-pretty text-muted-foreground/90">{t("settings.tailscaleIpHint")}</p>
      ) : null}
    </div>
  );
}
