import type { LucideIcon } from "lucide-react";
import { useRef } from "react";
import { cn } from "~/lib/utils";

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
  className,
  label,
}: {
  value: T;
  options: { value: T; label: string; icon?: LucideIcon }[];
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
  label?: string;
}) {
  const buttonsRef = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (index: number, delta: number) => {
    if (disabled || options.length === 0) return;
    const next = (index + delta + options.length) % options.length;
    onChange(options[next]!.value);
    buttonsRef.current[next]?.focus();
  };

  const hasSelected = options.some((option) => option.value === value);

  return (
    <div className={cn("flex rounded-xl border border-foreground/[0.06] bg-foreground/[0.045] p-0.5 dark:border-white/[0.07] dark:bg-white/[0.05]", disabled && "opacity-60", className)} role="radiogroup" aria-label={label}>
      {options.map((option, index) => {
        const selected = value === option.value;
        const focusable = selected || (!hasSelected && index === 0);
        return (
          <button
            key={option.value}
            ref={(el) => {
              buttonsRef.current[index] = el;
            }}
            type="button"
            role="radio"
            disabled={disabled}
            tabIndex={disabled ? -1 : focusable ? 0 : -1}
            aria-checked={selected}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowDown") {
                event.preventDefault();
                move(index, 1);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
                event.preventDefault();
                move(index, -1);
              } else if (event.key === "Home") {
                event.preventDefault();
                move(0, 0);
              } else if (event.key === "End") {
                event.preventDefault();
                move(options.length - 1, 0);
              }
            }}
            className={cn(
              "flex h-7 items-center justify-center gap-1.5 rounded-[9px] px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground outline-none transition-[background-color,color,box-shadow] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none",
              selected && "bg-popover text-foreground shadow-[0_1px_2px_rgb(35_25_15/8%),0_0_0_0.5px_rgb(35_25_15/6%)] dark:bg-white/[0.12] dark:shadow-[inset_0_1px_0_rgb(255_255_255/10%),0_1px_2px_rgb(0_0_0/30%)]",
            )}
          >
            {option.icon ? <option.icon className="size-3.5" /> : null}
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
