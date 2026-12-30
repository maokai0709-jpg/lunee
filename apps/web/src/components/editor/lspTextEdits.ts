export interface TextEdit {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  newText: string;
}

export function offsetAtLspPosition(text: string, line: number, character: number): number {
  if (line <= 0) return Math.max(0, Math.min(text.length, Math.max(0, character)));
  let pos = 0;
  let curLine = 0;
  while (curLine < line) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) return text.length;
    pos = nl + 1;
    curLine += 1;
  }
  let lineEnd = text.indexOf("\n", pos);
  if (lineEnd < 0) lineEnd = text.length;
  const lineLen = lineEnd - pos - (lineEnd > pos && text[lineEnd - 1] === "\r" ? 1 : 0);
  return pos + Math.max(0, Math.min(character, lineLen));
}

export function applyTextEditsToString(text: string, edits: TextEdit[]): string {
  const ranges = edits
    .map((e) => ({
      from: offsetAtLspPosition(text, e.range.start.line, e.range.start.character),
      to: offsetAtLspPosition(text, e.range.end.line, e.range.end.character),
      insert: e.newText,
    }))
    .sort((a, b) => b.from - a.from || b.to - a.to);
  let out = text;
  for (const r of ranges) {
    const from = Math.max(0, Math.min(r.from, out.length));
    const to = Math.max(from, Math.min(r.to, out.length));
    out = out.slice(0, from) + r.insert + out.slice(to);
  }
  return out;
}

export function editsToChanges(text: string, edits: TextEdit[]) {
  return edits
    .map((e) => {
      const from = Math.max(0, Math.min(offsetAtLspPosition(text, e.range.start.line, e.range.start.character), text.length));
      const to = Math.max(from, Math.min(offsetAtLspPosition(text, e.range.end.line, e.range.end.character), text.length));
      return { from, to, insert: e.newText };
    })
    .sort((a, b) => b.from - a.from || b.to - a.to);
}

export function applySpansToText(text: string, spans: { start: number; length: number; newText: string }[]): string {
  const sorted = [...spans].sort((a, b) => b.start - a.start || b.length - a.length);
  let out = text;
  for (const s of sorted) {
    const from = Math.max(0, Math.min(Math.trunc(s.start), out.length));
    const to = Math.max(from, Math.min(from + Math.max(0, Math.trunc(s.length)), out.length));
    out = out.slice(0, from) + s.newText + out.slice(to);
  }
  return out;
}
