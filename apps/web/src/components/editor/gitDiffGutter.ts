import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { GutterMarker, gutter } from "@codemirror/view";

export type GitLineChangeKind = "add" | "modify" | "del";

export interface GitLineChange {
  line: number;
  kind: GitLineChangeKind;
}

export function parseUnifiedDiffLines(diff: string): GitLineChange[] {
  const lines = diff.split(/\r?\n/);
  const result = new Map<number, GitLineChangeKind>();
  let newLine = 0;
  let inHunk = false;
  let pendingDel = 0;
  let pendingAddLines: number[] = [];

  const flushPending = () => {
    if (pendingDel > 0 && pendingAddLines.length > 0) {
      const modCount = Math.min(pendingDel, pendingAddLines.length);
      for (let i = 0; i < modCount; i++) {
        result.set(pendingAddLines[i]!, "modify");
      }
      for (let i = modCount; i < pendingAddLines.length; i++) {
        result.set(pendingAddLines[i]!, "add");
      }
    } else if (pendingAddLines.length > 0) {
      for (const ln of pendingAddLines) result.set(ln, "add");
    } else if (pendingDel > 0) {
      const anchor = Math.max(1, newLine);
      if (!result.has(anchor)) result.set(anchor, "del");
    }
    pendingDel = 0;
    pendingAddLines = [];
  };

  for (const raw of lines) {
    if (raw.startsWith("@@ ")) {
      if (inHunk) flushPending();
      const match = /\+(\d+)(?:,\d+)?/.exec(raw);
      newLine = match ? Number(match[1]) : 1;
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (raw.startsWith("diff --git ") || raw.startsWith("--- ") || raw.startsWith("+++ ")) {
      flushPending();
      inHunk = false;
      continue;
    }
    if (raw.startsWith("\\")) continue;
    if (raw.startsWith("-")) {
      pendingDel += 1;
    } else if (raw.startsWith("+")) {
      pendingAddLines.push(newLine);
      newLine += 1;
    } else {
      flushPending();
      newLine += 1;
    }
  }
  if (inHunk) flushPending();
  return [...result.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([line, kind]) => ({ line, kind }));
}

export const setGitLineChanges = StateEffect.define<GitLineChange[]>();

const gitDiffField = StateField.define<Map<number, GitLineChangeKind>>({
  create: () => new Map(),
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGitLineChanges)) {
        const next = new Map<number, GitLineChangeKind>();
        for (const item of effect.value) next.set(item.line, item.kind);
        return next;
      }
    }
    return value;
  },
});

class GitBarMarker extends GutterMarker {
  constructor(readonly kind: GitLineChangeKind) {
    super();
  }
  eq(other: GitBarMarker): boolean {
    return this.kind === other.kind;
  }
  toDOM(): HTMLElement {
    const el = document.createElement("span");
    el.className = `cm-git-bar cm-git-bar-${this.kind}`;
    return el;
  }
}

const MARKERS: Record<GitLineChangeKind, GitBarMarker> = {
  add: new GitBarMarker("add"),
  modify: new GitBarMarker("modify"),
  del: new GitBarMarker("del"),
};

const gitDiffGutter = gutter({
  class: "cm-git-diff-gutter",
  lineMarker(view, line) {
    const map = view.state.field(gitDiffField, false);
    if (!map || map.size === 0) return null;
    const lineNo = view.state.doc.lineAt(line.from).number;
    const kind = map.get(lineNo);
    return kind ? MARKERS[kind] : null;
  },
  lineMarkerChange(update) {
    return update.transactions.some((tr) => tr.effects.some((e) => e.is(setGitLineChanges)));
  },
});

export function gitDiffGutterExtension(): Extension {
  return [gitDiffField, gitDiffGutter];
}
