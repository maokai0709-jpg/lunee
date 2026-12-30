import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { useT } from "~/i18n";
import { useDesktopChrome } from "~/lib/desktopChrome";
import { cn } from "~/lib/utils";
import { usePrefs } from "~/state/prefs";
import { dropZone, listPanes, measure, type Rect, type SplitEdge, type SplitSide, type TabKey } from "~/state/splitLayout";
import { actions, type Route, routeForTab, splitLayoutOf, useStore } from "~/state/store";
import { NewThread } from "./chat/NewThread";
import { ThreadView } from "./chat/ThreadView";
import { useMediaQuery } from "./hooks";
import { RightDrawer } from "./RightDrawer";
import { SplitPaneProvider } from "./splitPaneContext";
import { TerminalTabView } from "./TerminalTabView";
import { Spinner } from "./ui/primitives";

const EditorTabView = lazy(() => import("./EditorTabView").then((m) => ({ default: m.EditorTabView })));

const DRAG_START_PX = 6;
const GAP_PX = 8;

interface Drop {
  paneId: string;
  zone: SplitSide | "center";
}

const percent = (share: number) => `${share * 100}%`;

function PaneContent({ route }: { route: Route }) {
  if (route.view === "thread") return <ThreadView key={route.threadId} threadId={route.threadId} />;
  if (route.view === "terminal") return <TerminalTabView tabRoot={route.tabRoot} terminalId={route.terminalId} cwd={route.cwd} />;
  if (route.view === "editor") {
    return (
      <Suspense fallback={<div className="flex flex-1 items-center justify-center"><Spinner className="size-5 text-muted-foreground" /></div>}>
        <EditorTabView key={route.editorId} tabRoot={route.tabRoot} editorId={route.editorId} cwd={route.cwd} />
      </Suspense>
    );
  }
  if (route.view === "new") return <NewThread projectPath={route.projectPath} agentId={route.agentId} tabRoot={route.tabRoot ?? null} />;
  return null;
}

function dropRect(zone: Drop["zone"]): Rect {
  const full = { left: 0, top: 0, width: 1, height: 1 };
  if (zone === "left") return { ...full, width: 0.5 };
  if (zone === "right") return { ...full, left: 0.5, width: 0.5 };
  if (zone === "up") return { ...full, height: 0.5 };
  if (zone === "down") return { ...full, top: 0.5, height: 0.5 };
  return full;
}

/** The panes of the open sidebar item, with one workspace drawer that follows the focused pane. Phones show only the focused pane. */
export function SplitView() {
  const t = useT();
  const route = useStore((s) => s.route);
  const splitLayouts = useStore((s) => s.splitLayouts);
  const terminalTabs = useStore((s) => s.terminalTabs);
  const editorTabs = useStore((s) => s.editorTabs);
  const threads = useStore((s) => s.threads);
  const tabGroups = usePrefs((s) => s.tabGroups);
  const drawerOpen = useStore((s) => !!s.rightDrawer);
  const desktop = useMediaQuery("(min-width: 48rem)");
  const joined = useDesktopChrome().chrome === "custom";
  const areaRef = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const [resizing, setResizing] = useState<string | null>(null);

  const current = useMemo(
    () => splitLayoutOf({ route, splitLayouts, terminalTabs, editorTabs, threads }, tabGroups),
    [route, splitLayouts, terminalTabs, editorTabs, threads, tabGroups],
  );
  if (!current) return null;
  const { tabRoot, layout } = current;
  const split = desktop && layout.root.type === "split";
  const { panes, edges } = split
    ? measure(layout.root)
    : { panes: [{ pane: listPanes(layout.root).find((pane) => pane.id === layout.focused)!, rect: { left: 0, top: 0, width: 1, height: 1 } }], edges: [] };
  const hasDrawer = split || route.view !== "new";
  const showDrawer = drawerOpen && hasDrawer;
  // Changing panes keeps the drawer and its terminals; changing tabs in a single pane starts a fresh one.
  const drawerKey = split || route.view === "terminal" ? tabRoot : route.view === "thread" ? route.threadId : route.view === "editor" ? route.editorId : tabRoot;
  const gap = joined ? 0 : GAP_PX;

  const dropAt = (x: number, y: number): Drop | null => {
    for (const element of areaRef.current?.querySelectorAll<HTMLElement>("[data-split-pane]") ?? []) {
      const box = element.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
      const bar = element.querySelector("header")?.getBoundingClientRect().height ?? 0;
      return { paneId: element.dataset.splitPane!, zone: dropZone(x - box.left, y - box.top, box.width, box.height, bar) };
    }
    return null;
  };

  const startDrag = (key: TabKey, event: React.PointerEvent<HTMLElement>) => {
    if (!desktop || event.button !== 0 || event.pointerType === "touch") return;
    const tab = event.currentTarget;
    const { pointerId, clientX, clientY } = event;
    let dragging = false;
    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (!dragging) {
        if (Math.hypot(next.clientX - clientX, next.clientY - clientY) < DRAG_START_PX) return;
        dragging = true;
        // Capture keeps the moves coming over terminals, editors and embedded previews.
        tab.setPointerCapture(pointerId);
      }
      setDrop(dropAt(next.clientX, next.clientY));
    };
    const finish = (next: PointerEvent | KeyboardEvent) => {
      if (next instanceof KeyboardEvent ? next.key !== "Escape" : next.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("keydown", finish, true);
      if (!dragging) return;
      setDrop(null);
      if (next instanceof KeyboardEvent) {
        next.preventDefault();
        next.stopPropagation();
        tab.releasePointerCapture(pointerId);
        return;
      }
      const swallow = (click: MouseEvent) => {
        click.preventDefault();
        click.stopPropagation();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, true));
      const target = next.type === "pointerup" ? dropAt(next.clientX, next.clientY) : null;
      if (!target) return;
      if (target.zone === "center") actions.moveTabToPane(key, target.paneId);
      else actions.splitTab(target.paneId, target.zone, key);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("keydown", finish, true);
  };

  const startResize = (edge: SplitEdge, event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const box = areaRef.current!.getBoundingClientRect();
    const length = edge.dir === "row" ? edge.area.width * box.width : edge.area.height * box.height;
    let last = edge.dir === "row" ? event.clientX : event.clientY;
    handle.setPointerCapture(event.pointerId);
    setResizing(`${edge.splitId}:${edge.index}`);
    const move = (next: PointerEvent) => {
      const at = edge.dir === "row" ? next.clientX : next.clientY;
      actions.resizeSplit(edge.splitId, edge.index, (at - last) / length);
      last = at;
    };
    const finish = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("lostpointercapture", finish);
      setResizing(null);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("lostpointercapture", finish);
  };

  return (
    <div className={cn("flex min-h-0 min-w-0 flex-1", showDrawer && "md:gap-2")}>
      <div ref={areaRef} className={cn("relative min-h-0 min-w-0 flex-1", resizing && "select-none")}>
        {panes.map(({ pane, rect }) => {
          const focused = pane.id === layout.focused;
          const atRight = rect.left + rect.width > 0.999;
          const atTop = rect.top < 0.001;
          const focus = () => {
            if (!focused) actions.focusPane(pane.id);
          };
          return (
            <SplitPaneProvider
              key={pane.id}
              value={{
                id: pane.id,
                tabs: split ? new Set(pane.tabs) : null,
                focused,
                topLeft: atTop && rect.left < 0.001,
                topRight: atTop && atRight && !(showDrawer && desktop),
                startDrag,
              }}
            >
              <section
                data-split-pane={pane.id}
                data-focused={focused || undefined}
                onPointerDownCapture={focus}
                onKeyDownCapture={focus}
                style={{
                  left: `calc(${percent(rect.left)} + ${rect.left > 0.001 ? gap / 2 : 0}px)`,
                  top: `calc(${percent(rect.top)} + ${atTop ? 0 : gap / 2}px)`,
                  width: `calc(${percent(rect.width)} - ${(rect.left > 0.001 ? gap / 2 : 0) + (atRight ? 0 : gap / 2)}px)`,
                  height: `calc(${percent(rect.height)} - ${(atTop ? 0 : gap / 2) + (rect.top + rect.height > 0.999 ? 0 : gap / 2)}px)`,
                }}
                className={cn(
                  "absolute flex min-h-0 min-w-0 flex-col overflow-hidden",
                  (split || showDrawer) && "lunee-split-pane",
                  split && joined && "border-s border-t border-border/60",
                  split && focused && "outline-1 -outline-offset-1 outline-ring/45",
                )}
              >
                <PaneContent route={routeForTab({ terminalTabs, editorTabs, threads, route }, tabRoot, layout, pane.active)} />
                {drop?.paneId === pane.id ? (
                  <div
                    aria-hidden
                    data-split-drop={drop.zone}
                    className="pointer-events-none absolute z-30 rounded-[inherit] bg-ring/20 ring-2 ring-ring/50 ring-inset"
                    style={{
                      left: percent(dropRect(drop.zone).left),
                      top: percent(dropRect(drop.zone).top),
                      width: percent(dropRect(drop.zone).width),
                      height: percent(dropRect(drop.zone).height),
                    }}
                  />
                ) : null}
              </section>
            </SplitPaneProvider>
          );
        })}
        {edges.map((edge) => {
          const row = edge.dir === "row";
          const id = `${edge.splitId}:${edge.index}`;
          return (
            <div
              key={id}
              role="separator"
              aria-orientation={row ? "vertical" : "horizontal"}
              aria-label={t("split.resize")}
              onPointerDown={(event) => startResize(edge, event)}
              style={
                row
                  ? { left: `calc(${percent(edge.at)} - 4px)`, top: percent(edge.area.top), height: percent(edge.area.height) }
                  : { top: `calc(${percent(edge.at)} - 4px)`, left: percent(edge.area.left), width: percent(edge.area.width) }
              }
              className={cn("group/resize absolute z-20 flex touch-none items-center justify-center", row ? "w-2 cursor-col-resize" : "h-2 cursor-row-resize")}
            >
              <span
                aria-hidden
                className={cn(
                  "rounded-full transition-colors group-hover/resize:bg-ring/55",
                  row ? "h-[calc(100%-3rem)] w-[3px]" : "h-[3px] w-[calc(100%-3rem)]",
                  resizing === id && "bg-ring/70",
                )}
              />
            </div>
          );
        })}
      </div>
      {hasDrawer ? <RightDrawer key={drawerKey} threadId={route.view === "thread" ? route.threadId : tabRoot} /> : null}
    </div>
  );
}
