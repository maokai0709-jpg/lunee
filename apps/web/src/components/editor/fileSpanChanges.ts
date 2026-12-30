import { client } from "~/api/client";
import type { EditorView } from "@codemirror/view";

export interface SpanTextChange {
  fileName: string;
  start: number;
  length: number;
  newText: string;
}

export { applySpansToText } from "./lspTextEdits";
import { applySpansToText } from "./lspTextEdits";

export async function applySpanChangesInFiles(options: {
  cwd: string;
  changes: SpanTextChange[];
  getViewByFsPath: (fsPath: string) => EditorView | null;
  userEvent?: string;
}): Promise<boolean> {
  const byFile = new Map<string, SpanTextChange[]>();
  for (const c of options.changes) {
    const key = c.fileName.replace(/\\/g, "/");
    byFile.set(key, [...(byFile.get(key) ?? []), c]);
  }

  let allOk = true;
  for (const [fileName, list] of byFile) {
    const view = options.getViewByFsPath(fileName);
    if (view) {
      const docLen = view.state.doc.length;
      const changes = list
        .map((c) => {
          const from = Math.max(0, Math.min(Math.trunc(c.start), docLen));
          const to = Math.max(from, Math.min(from + Math.max(0, Math.trunc(c.length)), docLen));
          return { from, to, insert: c.newText };
        })
        .sort((a, b) => b.from - a.from || b.to - a.to);
      if (changes.length) {
        view.dispatch({ changes, userEvent: options.userEvent ?? "input.lsp" });
      }
      continue;
    }

    try {
      const res = await client().request("workspace.readFile", {
        cwd: options.cwd,
        path: fileName,
        workspaceOnly: false,
      });
      if (res.content.kind !== "text" || res.content.truncated) {
        allOk = false;
        continue;
      }
      const nextText = applySpansToText(res.content.text, list);
      if (nextText === res.content.text) continue;
      const wrote = await client().request("workspace.writeFile", {
        cwd: options.cwd,
        path: fileName,
        content: nextText,
        expectedModifiedMs: res.modifiedMs ?? null,
      });
      if (wrote.conflict) allOk = false;
    } catch {
      allOk = false;
    }
  }
  return allOk;
}
