import { PanelRightIcon } from "lucide-react";
import { Suspense, lazy, useEffect } from "react";
import { client } from "~/api/client";
import { useT } from "~/i18n";
import { cn } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
const TerminalPanel = lazy(() => import("./drawer/TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
import { RightDrawer } from "./RightDrawer";
import { MobileSidebarButton } from "./Shell";
import { ThreadTabs } from "./ThreadTabs";
import { Button } from "./ui/button";
import { Tip } from "./ui/overlay";
import { Spinner } from "./ui/primitives";
import { useHeaderChromeClass, useWindowDragProps } from "./WindowChrome";

const SHELL_NAMES = new Set(["bash", "zsh", "sh", "fish", "dash", "ksh", "csh", "tcsh", "nu", "pwsh", "powershell", "cmd", "shell"]);

const AGENT_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  omp: "OMP",
  gemini: "Gemini",
  qoder: "Qoder",
  devin: "Devin",
  kiro: "Kiro",
  agy: "Antigravity",
  antigravity: "Antigravity",
  codebuddy: "CodeBuddy",
};

function formatAgentTitle(raw: string): string | null {
  const name = raw.trim();
  if (!name) return null;
  const base = name.split(/[\\/]/).pop()?.replace(/\.exe$/i, "") ?? name;
  const lower = base.toLowerCase();
  if (SHELL_NAMES.has(lower)) return null;
  return AGENT_DISPLAY_NAMES[lower] ?? base;
}

export function TerminalTabView({
  tabRoot,
  terminalId,
  cwd,
}: {
  tabRoot: string;
  terminalId: string;
  cwd: string;
}) {
  const drag = useWindowDragProps();
  const t = useT();
  const chromeClass = useHeaderChromeClass("main");
  const projects = useStore((s) => s.projects);
  const tab = useStore((s) => s.terminalTabs[tabRoot]?.find((t) => t.id === terminalId));
  const rootPath = cwd || projects[0]?.path || null;

  useEffect(() => {
    if (!terminalId || terminalId.startsWith("pending-") || tab?.backend !== "herdr") return;
    let cancelled = false;
    const poll = () => {
      client()
        .request("terminal.list", {})
        .then((res) => {
          if (cancelled) return;
          const entry = res.terminals.find((t) => t.id === terminalId);
          if (!entry) return;
          const label = formatAgentTitle(entry.agent);
          if (label) actions.renameTerminalTab(tabRoot, terminalId, label);
        })
        .catch(() => undefined);
    };
    poll();
    const timer = window.setInterval(poll, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tabRoot, terminalId, tab?.backend]);

  const hasDrawer = useStore((s) => !!s.rightDrawer);
  return (
    <div className={cn("flex min-h-0 flex-1", hasDrawer && "md:gap-2")}>
      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", hasDrawer && "lunee-split-pane")}>
        <header {...drag} className={cn("flex h-(--workspace-topbar-height) shrink-0 items-center gap-2 border-b px-(--workspace-gutter)", chromeClass)}>
          <MobileSidebarButton />
          <ThreadTabs activeId={null} tabRoot={tabRoot} activeTerminalId={terminalId} projectPath={rootPath} />
          <div aria-hidden className="min-w-0 flex-1 self-stretch" />
          <Tip label={t("editor.rightPanelTip")}>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("editor.rightPanel")}
              onClick={() => {
                const cur = useStore.getState().rightDrawer;
                if (cur && ["changes", "files", "terminal", "preview"].includes(cur.kind)) actions.closeDrawer();
                else actions.reopenWorkspaceDrawer();
              }}
            >
              <PanelRightIcon />
            </Button>
          </Tip>
        </header>
        <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Spinner className="size-4 text-muted-foreground" /></div>}>
          <TerminalPanel
            key={terminalId}
            cwd={cwd}
            attachId={terminalId}
            initialShell={tab?.shell}
            initialCommand={tab?.initialCommand}
            persistentTab
            onCreated={(res) => {
              if (terminalId.startsWith("pending-")) {
                actions.resolveTerminalTab(tabRoot, terminalId, res);
              }
            }}
            onTitleChange={(title) => {
              const targetId = useStore.getState().route.view === "terminal" ? (useStore.getState().route as { terminalId: string }).terminalId : terminalId;
              actions.renameTerminalTab(tabRoot, targetId, title);
            }}
          />
        </Suspense>
      </div>
      <RightDrawer threadId={tabRoot} />
    </div>
  );
}
