export interface TabGroup {
  /** Ordered thread IDs belonging to this sidebar item. tabs[0] is the root thread ID (the sidebar row). */
  tabs: string[];
  /** Last active thread ID inside this group, restored when clicking the sidebar item. */
  activeId?: string;
}

export type TabGroupsMap = Record<string, TabGroup>;

/** Normalize persisted tabGroups so every group has rootId at tabs[0], no duplicates, and at least 2 tabs. */
export function sanitizeTabGroups(raw: unknown): TabGroupsMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: TabGroupsMap = {};
  const claimed = new Set<string>();
  for (const [rootId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!rootId || typeof rootId !== "string" || claimed.has(rootId)) continue;
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const rawTabs = (value as { tabs?: unknown }).tabs;
    if (!Array.isArray(rawTabs)) continue;
    const tabs: string[] = [rootId];
    claimed.add(rootId);
    for (const id of rawTabs) {
      if (typeof id === "string" && id && id !== rootId && !claimed.has(id)) {
        tabs.push(id);
        claimed.add(id);
      }
    }
    if (tabs.length <= 1) continue;
    const rawActive = (value as { activeId?: unknown }).activeId;
    const activeId = typeof rawActive === "string" && tabs.includes(rawActive) ? rawActive : undefined;
    out[rootId] = activeId ? { tabs, activeId } : { tabs };
  }
  return out;
}

/** Return the sidebar item root thread ID that owns threadId (or threadId itself if standalone). */
export function findGroupRoot(groups: TabGroupsMap, threadId: string): string {
  if (groups[threadId]) return threadId;
  for (const [rootId, group] of Object.entries(groups)) {
    if (group.tabs.includes(threadId)) return rootId;
  }
  return threadId;
}

/** Return the ordered tab IDs owned by rootId (always at least [rootId]). */
export function getGroupTabs(groups: TabGroupsMap, rootId: string): string[] {
  const actualRoot = findGroupRoot(groups, rootId);
  const group = groups[actualRoot];
  return group && group.tabs.length > 0 ? group.tabs : [actualRoot];
}

/** All child tab thread IDs that must be hidden from the left sidebar. */
export function getChildTabIds(groups: TabGroupsMap): Set<string> {
  const out = new Set<string>();
  for (const [rootId, group] of Object.entries(groups)) {
    for (const id of group.tabs) {
      if (id !== rootId) out.add(id);
    }
  }
  return out;
}

/** Return the thread ID to open when the user clicks sidebar item rootId. */
export function getGroupActiveTab(
  groups: TabGroupsMap,
  rootId: string,
  existingThreads?: Record<string, unknown>,
): string {
  const group = groups[rootId];
  if (group?.activeId && (!existingThreads || existingThreads[group.activeId])) {
    return group.activeId;
  }
  return rootId;
}

/** Tabs of rootId's sidebar item with an unread answer. Tabs whose thread is gone cannot be opened, so they do not count. */
export function getGroupUnreadTabs(
  groups: TabGroupsMap,
  rootId: string,
  unread: Record<string, boolean>,
  existingThreads: Record<string, unknown>,
): string[] {
  return getGroupTabs(groups, rootId).filter((id) => unread[id] && existingThreads[id]);
}

/** Update a group's last-active tab; returns null if nothing changed. */
export function setGroupActiveTab(groups: TabGroupsMap, threadId: string): TabGroupsMap | null {
  const rootId = findGroupRoot(groups, threadId);
  const group = groups[rootId];
  if (!group) return null;
  if (group.activeId === threadId) return null;
  return { ...groups, [rootId]: { ...group, activeId: threadId } };
}

/** Add newThreadId as a child tab inside rootId's sidebar item group. */
export function addTabToGroupMap(
  groups: TabGroupsMap,
  rootId: string,
  newThreadId: string,
  afterThreadId?: string,
): TabGroupsMap {
  const actualRoot = findGroupRoot(groups, rootId);
  if (!newThreadId || newThreadId === actualRoot) return groups;

  // Ensure newThreadId is not listed under another group.
  const next: TabGroupsMap = {};
  for (const [key, group] of Object.entries(groups)) {
    if (key === actualRoot) continue;
    if (key === newThreadId) continue;
    const filtered = group.tabs.filter((id) => id !== newThreadId);
    if (filtered.length > 1) {
      next[key] = {
        tabs: filtered,
        ...(group.activeId && group.activeId !== newThreadId ? { activeId: group.activeId } : {}),
      };
    }
  }

  const prevTabs = groups[actualRoot]?.tabs ?? [actualRoot];
  let tabs: string[];
  if (prevTabs.includes(newThreadId)) {
    tabs = prevTabs;
  } else if (afterThreadId) {
    const idx = prevTabs.indexOf(afterThreadId);
    if (idx >= 0) {
      tabs = [...prevTabs.slice(0, idx + 1), newThreadId, ...prevTabs.slice(idx + 1)];
    } else {
      tabs = [...prevTabs, newThreadId];
    }
  } else {
    tabs = [...prevTabs, newThreadId];
  }
  next[actualRoot] = { tabs, activeId: newThreadId };
  return next;
}

/** Replace oldThreadId with newThreadId in-place (used for cross-agent handoff); returns null if no group changed. */
export function replaceTabInGroupsMap(groups: TabGroupsMap, oldThreadId: string, newThreadId: string): TabGroupsMap | null {
  if (!oldThreadId || !newThreadId || oldThreadId === newThreadId) return null;

  // Case 1: oldThreadId is a group root.
  const rootGroup = groups[oldThreadId];
  if (rootGroup) {
    const next: TabGroupsMap = { ...groups };
    delete next[oldThreadId];
    const deduped: string[] = [];
    for (const id of rootGroup.tabs) {
      const mapped = id === oldThreadId ? newThreadId : id;
      if (!deduped.includes(mapped)) deduped.push(mapped);
    }
    if (deduped.length > 1) {
      const activeId = rootGroup.activeId === oldThreadId ? newThreadId : rootGroup.activeId;
      next[newThreadId] = activeId && deduped.includes(activeId) ? { tabs: deduped, activeId } : { tabs: deduped };
    }
    return next;
  }

  // Case 2: oldThreadId is a child tab inside some group.
  for (const [rootId, group] of Object.entries(groups)) {
    if (!group.tabs.includes(oldThreadId)) continue;
    const deduped: string[] = [];
    for (const id of group.tabs) {
      const mapped = id === oldThreadId ? newThreadId : id;
      if (!deduped.includes(mapped)) deduped.push(mapped);
    }
    const next: TabGroupsMap = { ...groups };
    if (deduped.length <= 1) {
      delete next[rootId];
    } else {
      const activeId = group.activeId === oldThreadId ? newThreadId : group.activeId;
      next[rootId] = activeId && deduped.includes(activeId) ? { tabs: deduped, activeId } : { tabs: deduped };
    }
    return next;
  }

  return null;
}

/**
 * Close a tab inside a multi-tab group.
 * - Closing a child tab removes it from the group and marks it for archiving so it never pops up as an orphan in the sidebar.
 * - Closing the root tab when siblings exist promotes the next sibling to root and marks the old root for archiving.
 */
export function closeTabInGroupsMap(
  groups: TabGroupsMap,
  threadId: string,
): { next: TabGroupsMap; navigateTo: string | null; archivedId: string | null } {
  const rootId = findGroupRoot(groups, threadId);
  const group = groups[rootId];
  if (!group || group.tabs.length <= 1 || !group.tabs.includes(threadId)) {
    return { next: groups, navigateTo: null, archivedId: null };
  }

  const index = group.tabs.indexOf(threadId);
  const remaining = group.tabs.filter((id) => id !== threadId);
  const neighbor = group.tabs[index + 1] ?? group.tabs[index - 1] ?? remaining[0] ?? null;
  const next: TabGroupsMap = { ...groups };

  if (threadId !== rootId) {
    if (remaining.length <= 1) {
      delete next[rootId];
    } else {
      const activeId = group.activeId === threadId ? (neighbor ?? rootId) : group.activeId;
      next[rootId] = activeId && remaining.includes(activeId) ? { tabs: remaining, activeId } : { tabs: remaining };
    }
    return { next, navigateTo: neighbor, archivedId: threadId };
  }

  // Closing the root tab while siblings exist: promote remaining[0] to represent the sidebar item.
  const newRoot = remaining[0]!;
  delete next[rootId];
  if (remaining.length > 1) {
    const activeId = group.activeId === threadId ? newRoot : group.activeId;
    next[newRoot] = activeId && remaining.includes(activeId) ? { tabs: remaining, activeId } : { tabs: remaining };
  }
  return { next, navigateTo: newRoot, archivedId: rootId };
}

/** Remove a deleted thread from any group (promoting a sibling if it was a root). Returns null if unchanged. */
export function removeThreadFromGroupsMap(groups: TabGroupsMap, threadId: string): TabGroupsMap | null {
  const rootId = findGroupRoot(groups, threadId);
  const group = groups[rootId];
  if (!group || !group.tabs.includes(threadId)) return null;
  return closeTabInGroupsMap(groups, threadId).next;
}

/** Hand the editor or terminal tabs kept under a deleted thread to the group's next root, or drop them with the thread. */
export function moveTabs<T>(tabs: Record<string, T[]>, threadId: string, nextRoot?: string): Record<string, T[]> {
  const { [threadId]: owned, ...rest } = tabs;
  if (!owned) return tabs;
  return nextRoot ? { ...rest, [nextRoot]: [...(rest[nextRoot] ?? []), ...owned] } : rest;
}

/** Tabs that go when these threads are deleted: those of a sidebar item with no other thread left to take them. */
export function tabsLostWith<T>(groups: TabGroupsMap, tabs: Record<string, T[]>, threadIds: string[]): { tabRoot: string; tab: T }[] {
  return threadIds
    .filter((id) => getGroupTabs(groups, id).every((tab) => threadIds.includes(tab)))
    .flatMap((tabRoot) => (tabs[tabRoot] ?? []).map((tab) => ({ tabRoot, tab })));
}

/** Transient guard so a closed child tab never flickers into the sidebar while threads.update(archived: true) is in flight. */
const pendingArchive = new Set<string>();
const pendingListeners = new Set<() => void>();
let pendingVersion = 0;

export function markPendingArchive(threadId: string) {
  if (pendingArchive.has(threadId)) return;
  pendingArchive.add(threadId);
  pendingVersion++;
  for (const l of pendingListeners) l();
}

export function clearPendingArchive(threadId: string) {
  if (!pendingArchive.delete(threadId)) return;
  pendingVersion++;
  for (const l of pendingListeners) l();
}

export function isPendingArchive(threadId: string) {
  return pendingArchive.has(threadId);
}

export function subscribePendingArchive(listener: () => void) {
  pendingListeners.add(listener);
  return () => {
    pendingListeners.delete(listener);
  };
}

export function getPendingArchiveVersion() {
  return pendingVersion;
}
