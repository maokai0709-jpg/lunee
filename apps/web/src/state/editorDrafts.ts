export interface EditorDraft {
  text: string;
  savedText: string;
  modifiedMs: number | null;
}

/** Unsaved edits by editor tab and file. They outlive the editor view, which unmounts whenever another view is shown. */
const drafts = new Map<string, Map<string, EditorDraft>>();

const warnBeforeUnload = (event: Event) => event.preventDefault();

function syncUnloadWarning() {
  if (drafts.size > 0) window.addEventListener("beforeunload", warnBeforeUnload);
  else window.removeEventListener("beforeunload", warnBeforeUnload);
}

export function getEditorDraft(editorId: string, path: string) {
  return drafts.get(editorId)?.get(path);
}

/** What to show for a file just read: the unsaved draft if there is one, in conflict when the file changed since. */
export function withEditorDraft(draft: EditorDraft | undefined, diskText: string, diskMs: number | null) {
  if (!draft) return { text: diskText, savedText: diskText, modifiedMs: diskMs, conflict: false };
  return { ...draft, conflict: draft.modifiedMs !== diskMs };
}

export function setEditorDraft(editorId: string, path: string, draft: EditorDraft | null) {
  const files = drafts.get(editorId) ?? new Map<string, EditorDraft>();
  if (draft) files.set(path, draft);
  else files.delete(path);
  if (files.size > 0) drafts.set(editorId, files);
  else drafts.delete(editorId);
  syncUnloadWarning();
}

export function hasEditorDrafts(editorId: string) {
  return drafts.has(editorId);
}

export function clearEditorDrafts(editorId: string) {
  drafts.delete(editorId);
  syncUnloadWarning();
}
