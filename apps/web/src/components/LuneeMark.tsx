import { cn } from "~/lib/utils";

export function LuneeMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className={cn("shrink-0", className)}>
      <path d="M14.7 3.2A8.8 8.8 0 1 0 20.8 14.7a7.2 7.2 0 1 1-6.1-11.5Z" />
      <path d="M17.8 4.4l.75 2.05 2.05.75-2.05.75-.75 2.05-.75-2.05-2.05-.75 2.05-.75.75-2.05Z" />
    </svg>
  );
}
