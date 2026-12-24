import type { NotificationMode, NotificationSettings, NotificationSound, Settings, ThreadSummary } from "~/api/types";
import { threadAttention } from "~/state/threadState";

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  mode: "notifications",
  sound: "glass",
  onComplete: true,
  onInput: true,
  onError: true,
  backgroundOnly: true,
  badgeEnabled: true,
  badgeScope: "attention",
  badgeClear: "on_thread_open",
};

export function resolvedNotificationSettings(settings: Settings | null | undefined): NotificationSettings {
  const base = settings?.notifications;
  const mode: NotificationMode = settings?.notificationsEnabled === false && !base ? "off" : (base?.mode ?? "notifications");
  return { ...DEFAULT_NOTIFICATION_SETTINGS, ...base, mode };
}

export function hasPopup(mode: NotificationMode): boolean {
  return mode === "notifications" || mode === "notifications_and_sound";
}

export function hasSound(mode: NotificationMode): boolean {
  return mode === "sound" || mode === "notifications_and_sound";
}

export type NotificationKind = "complete" | "input" | "error";

interface Chime {
  taps: Record<NotificationKind, readonly number[]>;
  /** Seconds between taps. */
  gap: number;
  /** Seconds for a tap to reach full level. */
  attack: number;
  /** What rings in one tap, as [frequency ratio, level, seconds to fade by 80 dB]. */
  modes: readonly (readonly [number, number, number])[];
}

/** In each one, done rises and failure falls to lower notes. Levels are set so that all three sound about as loud. */
const CHIMES: Record<NotificationSound, Chime> = {
  glass: {
    taps: { complete: [830.61, 1108.73], input: [1108.73, 1108.73], error: [554.37, 415.3] },
    gap: 0.11,
    attack: 0.003,
    modes: [[1, 0.24, 1.1], [2.32, 0.05, 0.5], [4.25, 0.018, 0.2]],
  },
  classic: {
    taps: { complete: [523.25, 659.25], input: [587.33, 783.99], error: [392, 311.13] },
    gap: 0.095,
    attack: 0.008,
    modes: [[1, 0.3, 0.265]],
  },
  marimba: {
    taps: { complete: [440, 587.33, 739.99], input: [739.99, 739.99], error: [369.99, 293.66] },
    gap: 0.1,
    attack: 0.002,
    modes: [[1, 0.38, 0.5], [3.93, 0.06, 0.14], [9.24, 0.016, 0.05]],
  },
};

export const NOTIFICATION_SOUNDS = Object.keys(CHIMES) as NotificationSound[];

const CHIME_LIFETIME_MS = 1000;
/** Time for a fresh start of each audio context tried. */
const START_BUDGETS_MS = [500, 400];
/** How long a sleeping output device, such as a Bluetooth headset, may hold a chime back. */
const DEVICE_WAKE_MS = 3000;
const lastRequestedAt: Partial<Record<NotificationKind, number>> = {};
let audioCtx: AudioContext | undefined;
let preparing: Promise<AudioContext | undefined> | undefined;
let warned = false;

function warnAudio(error: unknown) {
  if (!warned) console.warn("Lunee notification audio", audioCtx?.state, error);
  warned = true;
}

async function discardAudio(ctx: AudioContext) {
  if (ctx === audioCtx) audioCtx = undefined;
  if (ctx.state !== "closed") await ctx.close();
}

function getAudioContext() {
  if (typeof window === "undefined" || !window.AudioContext) throw new Error("Web Audio unavailable");
  if (!audioCtx || audioCtx.state === "closed") audioCtx = new window.AudioContext();
  return audioCtx;
}

export function unlockNotificationAudio(): void {
  try {
    const ctx = getAudioContext();
    if (ctx.state !== "running") void ctx.resume().catch(warnAudio);
  } catch (error) {
    warnAudio(error);
  }
}

async function checkRendering(ctx: AudioContext, budget: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Audio start timed out")), budget);
  });
  try {
    if (ctx.state !== "running") await Promise.race([ctx.resume(), timeout]);
    if (ctx.state !== "running") throw new Error("Audio did not resume");
    // A running context can stall. Wait for one silent sample before queuing audible nodes.
    const source = ctx.createBufferSource();
    source.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    source.connect(ctx.destination);
    try {
      const rendered = new Promise<void>((resolve) => { source.onended = () => resolve(); });
      source.start();
      await Promise.race([rendered, timeout]);
    } finally {
      source.onended = null;
      source.disconnect();
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Drops a chime its device has not begun to play, so that it cannot sound much later. */
function dropUnlessPlaying(ctx: AudioContext) {
  const stoppedAt = ctx.currentTime;
  setTimeout(() => {
    if (ctx.currentTime === stoppedAt) void discardAudio(ctx).catch(warnAudio);
  }, DEVICE_WAKE_MS);
}

async function prepareAudio(requestedAt: number) {
  for (const [attempt, budget] of START_BUDGETS_MS.entries()) {
    const remaining = requestedAt + CHIME_LIFETIME_MS - Date.now();
    if (remaining <= 0) break;
    const ctx = getAudioContext();
    try {
      await checkRendering(ctx, Math.min(remaining, budget));
      if (ctx.state !== "running") throw new Error("Audio interrupted during startup");
      return ctx;
    } catch (error) {
      warnAudio(error);
      if (attempt === START_BUDGETS_MS.length - 1 && ctx.state === "running") {
        dropUnlessPlaying(ctx);
        return ctx;
      }
      void discardAudio(ctx).catch(warnAudio);
    }
  }
}

export async function playNotificationChime(
  kind: NotificationKind,
  sound: NotificationSound = DEFAULT_NOTIFICATION_SETTINGS.sound,
): Promise<"scheduled" | "skipped" | "failed"> {
  const nowMs = Date.now();
  if (nowMs - (lastRequestedAt[kind] ?? -Infinity) < 400) return "skipped";
  lastRequestedAt[kind] = nowMs;
  let ctx: AudioContext | undefined;
  try {
    preparing ??= prepareAudio(nowMs).finally(() => { preparing = undefined; });
    ctx = await preparing;
    if (lastRequestedAt[kind] !== nowMs) return "skipped";
    if (!ctx) return "failed";
    if (Date.now() - nowMs > CHIME_LIFETIME_MS) return "skipped";
    if (ctx !== audioCtx || ctx.state !== "running") throw new Error("Audio unavailable before scheduling");
    const start = ctx.currentTime + 0.01;
    const { taps, gap, attack, modes } = CHIMES[sound];
    for (const [index, freq] of taps[kind].entries()) {
      const t0 = start + index * gap;
      for (const [ratio, level, fade] of modes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq * ratio;
        gain.gain.setValueAtTime(0, t0);
        gain.gain.linearRampToValueAtTime(level, t0 + attack);
        gain.gain.exponentialRampToValueAtTime(level / 10_000, t0 + fade);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + fade);
      }
    }
    warned = false;
    return "scheduled";
  } catch (error) {
    warnAudio(error);
    if (ctx && ctx === audioCtx) void discardAudio(ctx).catch(warnAudio);
    return "failed";
  }
}

export function computeBadgeState(
  threads: Record<string, ThreadSummary>,
  unreadCompleted: Record<string, boolean>,
  settings: NotificationSettings,
): { count: number; tone: "attention" | "input" } {
  if (!settings.badgeEnabled) return { count: 0, tone: "attention" };
  const counted = new Set<string>();
  let hasInput = false;
  for (const thread of Object.values(threads)) {
    if (thread.parent) continue;
    if (threadAttention(thread) === "input") {
      counted.add(thread.id);
      hasInput = true;
    } else if (settings.badgeScope === "attention" && !thread.archived && unreadCompleted[thread.id]) {
      counted.add(thread.id);
    }
  }
  return { count: counted.size, tone: hasInput ? "input" : "attention" };
}

export function computeBadgeCount(
  threads: Record<string, ThreadSummary>,
  unreadCompleted: Record<string, boolean>,
  settings: NotificationSettings,
): number {
  return computeBadgeState(threads, unreadCompleted, settings).count;
}

let originalFavicon: HTMLLinkElement | undefined;
let badgeFavicon: HTMLLinkElement | undefined;

export function setBrowserBadge(count: number, _tone: "attention" | "input" = "attention"): void {
  if (typeof document === "undefined") return;
  if (count <= 0) {
    if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      if (originalFavicon) document.head.append(originalFavicon);
      originalFavicon = undefined;
    }
    return;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 64;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#e5484d";
    ctx.beginPath();
    ctx.arc(32, 32, 28, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = `600 ${count > 9 ? 30 : 40}px "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(count > 9 ? "9+" : String(count), 32, 34);
    if (!badgeFavicon) {
      originalFavicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]') ?? undefined;
      badgeFavicon = document.createElement("link");
      badgeFavicon.rel = "icon";
      badgeFavicon.type = "image/png";
      badgeFavicon.sizes.value = "64x64";
      originalFavicon?.remove();
      document.head.append(badgeFavicon);
    }
    badgeFavicon.href = canvas.toDataURL("image/png");
  } catch {
    // Ignore headless/restricted canvas environments.
  }
}
