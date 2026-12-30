import { translate } from "~/i18n";
import { resolvedLanguage, usePrefs } from "~/state/prefs";
import { toast } from "~/state/toast";
import { getDesktopChrome, isLocalDesktopShell } from "./desktopChrome";

function sanitizeFilename(filename: string) {
  const cleaned = filename.trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, "-").replace(/[. ]+$/, "");
  const dot = cleaned.lastIndexOf(".");
  if (dot <= 0) {
    const ext = dot === 0 ? cleaned.slice(1) : "";
    return ext ? `download.${ext}` : cleaned || "download";
  }
  const stem = cleaned.slice(0, dot).replace(/^[.\s-]+|[.\s-]+$/g, "");
  const ext = cleaned.slice(dot + 1);
  const safeStem = stem || "download";
  const prefix = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(safeStem) ? "_" : "";
  return `${prefix}${safeStem.slice(0, 140)}.${ext}`;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : "");
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(blob);
  });
}

export async function saveBlob(filename: string, blob: Blob) {
  const name = sanitizeFilename(filename);
  const invoke = window.__TAURI_INTERNALS__?.invoke;
  if (invoke && getDesktopChrome().platform !== "web") {
    const saved = isLocalDesktopShell()
      ? await invoke("save_download", await new Blob([name, "\0", blob]).arrayBuffer())
      : await invoke("save_download", { name, dataBase64: await blobToBase64(blob) });
    if (saved) {
      toast.success(translate(resolvedLanguage(usePrefs.getState().language), "settings.saved"));
    }
    return;
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
