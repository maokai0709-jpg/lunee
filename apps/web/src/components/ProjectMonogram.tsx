import { FolderIcon } from "lucide-react";
import { cn } from "~/lib/utils";

const PROJECT_ICON_COLORS = [
  "text-red-600 dark:text-red-400",
  "text-orange-600 dark:text-orange-400",
  "text-amber-700 dark:text-amber-400",
  "text-lime-700 dark:text-lime-400",
  "text-green-700 dark:text-green-400",
  "text-emerald-700 dark:text-emerald-400",
  "text-teal-700 dark:text-teal-400",
  "text-cyan-700 dark:text-cyan-400",
  "text-sky-700 dark:text-sky-400",
  "text-blue-600 dark:text-blue-400",
  "text-indigo-600 dark:text-indigo-400",
  "text-violet-600 dark:text-violet-400",
  "text-purple-600 dark:text-purple-400",
  "text-fuchsia-600 dark:text-fuchsia-400",
  "text-pink-600 dark:text-pink-400",
  "text-rose-600 dark:text-rose-400",
] as const;

const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

function graphemesOf(text: string): string[] {
  return graphemeSegmenter ? Array.from(graphemeSegmenter.segment(text), (part) => part.segment) : Array.from(text);
}

export function projectMonogram(name: string): string {
  const firstWord = name.normalize("NFKC").trim().match(/[\p{L}\p{M}\p{N}]+/u)?.[0];
  return (firstWord ? graphemesOf(firstWord)[0] : undefined)?.toLocaleUpperCase() ?? "P";
}

export function projectColorClass(name: string): string {
  const seed = name.normalize("NFKC").trim().toLocaleLowerCase("en-US") || "project";
  let index = 0;
  for (const glyph of seed) {
    index = (index * 31 + (glyph.codePointAt(0) ?? 0)) % PROJECT_ICON_COLORS.length;
  }
  return PROJECT_ICON_COLORS[index] ?? PROJECT_ICON_COLORS[0];
}

export function ProjectMonogram({ name: _name, className }: { name: string; className?: string }) {
  return (
    <span aria-hidden="true" data-slot="project-monogram" className={cn("inline-flex size-4 shrink-0 items-center justify-center text-info", className)}>
      <FolderIcon className="size-full fill-current/14" strokeWidth={1.85} />
    </span>
  );
}
