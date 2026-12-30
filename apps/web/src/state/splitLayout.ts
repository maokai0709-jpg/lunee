/** A tab inside a sidebar item: `thread:<id>`, `terminal:<id>`, `editor:<id>`, or the one unsent `draft`. */
export type TabKey = string;
export const DRAFT_TAB: TabKey = "draft";

export type SplitSide = "left" | "right" | "up" | "down";

export interface SplitPane {
  type: "pane";
  id: string;
  tabs: TabKey[];
  active: TabKey;
}

interface SplitBranch {
  type: "split";
  id: string;
  dir: "row" | "column";
  children: SplitNode[];
  /** Share of each child, adding up to 1. */
  sizes: number[];
}

export type SplitNode = SplitPane | SplitBranch;

export interface SplitLayout {
  root: SplitNode;
  focused: string;
  /** Folder and agent of the draft tab, kept while another pane has the focus. */
  draft?: { projectPath: string | null; agentId: string | null };
}

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const MIN_SHARE = 0.1;
const MAX_SAVED_LAYOUTS = 50;
const STORAGE_KEY = "lunee:split-layouts";
const MAIN_PANE = "main";

const newId = () => Math.random().toString(36).slice(2, 10);

export function listPanes(node: SplitNode): SplitPane[] {
  return node.type === "pane" ? [node] : node.children.flatMap(listPanes);
}

export function findPane(layout: SplitLayout, key: TabKey): SplitPane | undefined {
  return listPanes(layout.root).find((pane) => pane.tabs.includes(key));
}

function mapPanes(node: SplitNode, change: (pane: SplitPane) => SplitPane): SplitNode {
  return node.type === "pane" ? change(node) : { ...node, children: node.children.map((child) => mapPanes(child, change)) };
}

/** Drops panes without tabs and gives their space to the panes beside them. */
function prune(node: SplitNode): SplitNode | null {
  if (node.type === "pane") return node.tabs.length > 0 ? node : null;
  const children: SplitNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, index) => {
    const kept = prune(child);
    if (!kept) return;
    const size = node.sizes[index]!;
    if (kept.type === "split" && kept.dir === node.dir) {
      children.push(...kept.children);
      sizes.push(...kept.sizes.map((share) => share * size));
    } else {
      children.push(kept);
      sizes.push(size);
    }
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0]!;
  const total = sizes.reduce((sum, size) => sum + size, 0);
  return { ...node, children, sizes: sizes.map((size) => size / total) };
}

function without(tabs: TabKey[], active: TabKey, key: TabKey): Pick<SplitPane, "tabs" | "active"> {
  const index = tabs.indexOf(key);
  if (index < 0) return { tabs, active };
  const rest = tabs.filter((tab) => tab !== key);
  return { tabs: rest, active: active === key ? (rest[Math.min(index, rest.length - 1)] ?? "") : active };
}

function settle(layout: SplitLayout, root: SplitNode, focused: string): SplitLayout {
  const kept = prune(root) ?? { type: "pane", id: MAIN_PANE, tabs: [], active: "" };
  const panes = listPanes(kept);
  return { ...layout, root: kept, focused: panes.some((pane) => pane.id === focused) ? focused : panes[0]!.id };
}

/** Fits a saved layout to the tabs that exist and shows `active` in the focused pane. Without a layout every tab shares one pane. */
export function reconcile(saved: SplitLayout | undefined, keys: TabKey[], active: TabKey): SplitLayout {
  const base: SplitLayout = saved ?? { root: { type: "pane", id: MAIN_PANE, tabs: keys, active }, focused: MAIN_PANE };
  const valid = new Set([...keys, active]);
  const owner = findPane(base, active)?.id;
  const focused = owner ?? (listPanes(base.root).some((pane) => pane.id === base.focused) ? base.focused : listPanes(base.root)[0]!.id);
  const placed = new Set(listPanes(base.root).flatMap((pane) => pane.tabs));
  const added = [...valid].filter((key) => !placed.has(key));
  const root = mapPanes(base.root, (pane) => {
    let next: Pick<SplitPane, "tabs" | "active"> = { tabs: pane.tabs, active: pane.active };
    for (const key of pane.tabs) if (key !== DRAFT_TAB && !valid.has(key)) next = without(next.tabs, next.active, key);
    if (pane.id === focused) next = { tabs: [...next.tabs, ...added], active };
    if (next.active !== DRAFT_TAB) next = without(next.tabs, next.active, DRAFT_TAB);
    return { ...pane, ...next };
  });
  return settle(base, root, focused);
}

export function isSplit(layout: SplitLayout) {
  return layout.root.type === "split";
}

/** Moves a tab into an existing pane and shows it there. */
export function moveTab(layout: SplitLayout, key: TabKey, paneId: string): SplitLayout {
  if (!listPanes(layout.root).some((pane) => pane.id === paneId)) return layout;
  const root = mapPanes(layout.root, (pane) => {
    if (pane.id === paneId) return { ...pane, tabs: pane.tabs.includes(key) ? pane.tabs : [...pane.tabs, key], active: key };
    return { ...pane, ...without(pane.tabs, pane.active, key) };
  });
  return settle(layout, root, paneId);
}

/** Opens a new pane beside `paneId` holding `key`. A pane cannot be split off from its only tab. */
export function splitPane(layout: SplitLayout, paneId: string, side: SplitSide, key: TabKey): SplitLayout {
  const target = listPanes(layout.root).find((pane) => pane.id === paneId);
  if (!target || (target.tabs.length === 1 && target.tabs[0] === key)) return layout;
  const created: SplitPane = { type: "pane", id: newId(), tabs: [key], active: key };
  const dir = side === "left" || side === "right" ? "row" : "column";
  const before = side === "left" || side === "up";
  const place = (node: SplitNode): SplitNode => {
    if (node.type === "split") return { ...node, children: node.children.map(place) };
    const kept = { ...node, ...without(node.tabs, node.active, key) };
    if (node.id !== paneId) return kept;
    return { type: "split", id: newId(), dir, children: before ? [created, kept] : [kept, created], sizes: [0.5, 0.5] };
  };
  return settle(layout, place(layout.root), created.id);
}

export function replaceTab(layout: SplitLayout, from: TabKey, to: TabKey): SplitLayout {
  const swap = (key: TabKey) => (key === from ? to : key);
  return { ...layout, root: mapPanes(layout.root, (pane) => ({ ...pane, tabs: pane.tabs.map(swap), active: swap(pane.active) })) };
}

export function removeTab(layout: SplitLayout, key: TabKey): SplitLayout {
  return settle(layout, mapPanes(layout.root, (pane) => ({ ...pane, ...without(pane.tabs, pane.active, key) })), layout.focused);
}

/** The tab to show once `key` closes: its neighbour in the same pane, otherwise what another pane shows. */
export function tabAfterClose(layout: SplitLayout, key: TabKey): TabKey | null {
  const panes = listPanes(layout.root);
  const index = panes.findIndex((pane) => pane.tabs.includes(key));
  if (index < 0) return null;
  const rest = without(panes[index]!.tabs, key, key).active;
  return rest || (panes[index + 1] ?? panes[index - 1])?.active || null;
}

/** Moves the edge after child `index` of a split by `delta`, a share of that split. */
export function resizeSplit(layout: SplitLayout, splitId: string, index: number, delta: number): SplitLayout {
  const resize = (node: SplitNode): SplitNode => {
    if (node.type === "pane") return node;
    if (node.id !== splitId) return { ...node, children: node.children.map(resize) };
    const pair = node.sizes[index]! + node.sizes[index + 1]!;
    const least = Math.min(MIN_SHARE, pair / 2);
    const first = Math.min(pair - least, Math.max(least, node.sizes[index]! + delta));
    return { ...node, sizes: node.sizes.map((size, i) => (i === index ? first : i === index + 1 ? pair - first : size)) };
  };
  return { ...layout, root: resize(layout.root) };
}

export interface SplitEdge {
  splitId: string;
  index: number;
  dir: "row" | "column";
  /** The split the edge belongs to; dragging is measured against it. */
  area: Rect;
  at: number;
}

/** Where every pane and edge goes, in shares of the whole area. Panes stay in one flat list so changing the tree never remounts them. */
export function measure(root: SplitNode): { panes: { pane: SplitPane; rect: Rect }[]; edges: SplitEdge[] } {
  const panes: { pane: SplitPane; rect: Rect }[] = [];
  const edges: SplitEdge[] = [];
  const visit = (node: SplitNode, rect: Rect) => {
    if (node.type === "pane") {
      panes.push({ pane: node, rect });
      return;
    }
    let offset = 0;
    node.children.forEach((child, index) => {
      const size = node.sizes[index]!;
      visit(
        child,
        node.dir === "row"
          ? { ...rect, left: rect.left + offset * rect.width, width: size * rect.width }
          : { ...rect, top: rect.top + offset * rect.height, height: size * rect.height },
      );
      offset += size;
      if (index < node.children.length - 1) {
        const at = node.dir === "row" ? rect.left + offset * rect.width : rect.top + offset * rect.height;
        edges.push({ splitId: node.id, index, dir: node.dir, area: rect, at });
      }
    });
  };
  visit(root, { left: 0, top: 0, width: 1, height: 1 });
  return { panes, edges };
}

/** What dropping a tab at a point of a pane does: the outer quarters split it, the middle and the tab bar add the tab to it. */
export function dropZone(x: number, y: number, width: number, height: number, barHeight: number): SplitSide | "center" {
  if (y < barHeight) return "center";
  const fx = x / width;
  const fy = (y - barHeight) / (height - barHeight);
  const nearest = Math.min(fx, 1 - fx, fy, 1 - fy);
  if (nearest > 0.25) return "center";
  if (nearest === fx) return "left";
  if (nearest === 1 - fx) return "right";
  return nearest === fy ? "up" : "down";
}

function parseNode(raw: unknown): SplitNode | null {
  if (!raw || typeof raw !== "object") return null;
  const node = raw as Record<string, unknown>;
  if (typeof node.id !== "string") return null;
  if (node.type === "pane") {
    const { tabs, active } = node;
    if (!Array.isArray(tabs) || !tabs.every((tab) => typeof tab === "string") || typeof active !== "string" || !tabs.includes(active)) return null;
    return { type: "pane", id: node.id, tabs, active };
  }
  if (node.type !== "split" || (node.dir !== "row" && node.dir !== "column")) return null;
  const { children, sizes } = node;
  if (!Array.isArray(children) || children.length < 2 || !Array.isArray(sizes) || sizes.length !== children.length) return null;
  if (!sizes.every((size) => typeof size === "number" && size > 0)) return null;
  const parsed = children.map(parseNode);
  if (parsed.some((child) => !child)) return null;
  return { type: "split", id: node.id, dir: node.dir, children: parsed as SplitNode[], sizes };
}

export function parseLayouts(raw: string | null): Record<string, SplitLayout> {
  const out: Record<string, SplitLayout> = {};
  try {
    const parsed = JSON.parse(raw ?? "{}") as Record<string, { root?: unknown; focused?: unknown }>;
    for (const [tabRoot, entry] of Object.entries(parsed)) {
      const root = parseNode(entry?.root);
      if (root) out[tabRoot] = { root, focused: typeof entry.focused === "string" ? entry.focused : "" };
    }
  } catch {
    return {};
  }
  return out;
}

export function loadSplitLayouts(): Record<string, SplitLayout> {
  return parseLayouts(localStorage.getItem(STORAGE_KEY));
}

/** Keeps the newest layouts, so the ones of threads that are gone do not pile up. */
export function saveSplitLayouts(layouts: Record<string, SplitLayout>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(Object.entries(layouts).slice(-MAX_SAVED_LAYOUTS))));
  } catch {
    // ignore storage quota errors
  }
}
