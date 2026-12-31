import type { ThreadSummary } from "~/api/types";
import { normalizePathKey } from "./format";

/** Every whitespace-separated word of the query appears in `text`, case-insensitively. */
export function matchesWords(query: string, text: string): boolean {
  const hay = text.toLowerCase();
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((word) => hay.includes(word));
}

/** Root archived threads, newest first, matching every query word against title, agent and project. */
export function filterArchivedThreads(
  threads: Iterable<ThreadSummary>,
  options: {
    query: string;
    showHidden: boolean;
    showInternal: boolean;
    hiddenProjectKeys: ReadonlySet<string>;
    exclude?: (thread: ThreadSummary) => boolean;
    detailText?: (thread: ThreadSummary) => string;
  },
): ThreadSummary[] {
  const { query, showHidden, showInternal, hiddenProjectKeys, exclude, detailText } = options;
  return Array.from(threads)
    .filter(
      (thread) =>
        thread.archived &&
        !thread.parent &&
        !exclude?.(thread) &&
        (showInternal || !thread.internal) &&
        (showHidden || !hiddenProjectKeys.has(normalizePathKey(thread.cwd))),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((thread) => matchesWords(query, [thread.title, detailText?.(thread)].filter(Boolean).join(" ")));
}
