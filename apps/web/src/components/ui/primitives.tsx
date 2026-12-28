// Badge, Kbd, Spinner, Switch, Input and Textarea adapted from T3 Code's components/ui (MIT).
import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cva, type VariantProps } from "class-variance-authority";
import { LoaderCircleIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "~/lib/utils";

const badgeVariants = cva(
  "relative inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full border border-transparent font-medium [&_svg:not([class*='size-'])]:size-3 [&_svg]:shrink-0",
  {
    defaultVariants: { size: "default", variant: "secondary" },
    variants: {
      size: {
        default: "h-5 min-w-5 px-1.5 text-xs sm:h-4.5 sm:text-2xs",
        sm: "h-4 min-w-4 rounded-full px-1.5 text-3xs leading-none",
      },
      variant: {
        default: "bg-primary text-primary-foreground",
        error: "bg-destructive/8 text-destructive-foreground dark:bg-destructive/16",
        info: "bg-info/8 text-info-foreground dark:bg-info/16",
        outline: "border-border bg-transparent text-muted-foreground",
        secondary: "bg-foreground/[0.06] text-secondary-foreground dark:bg-foreground/[0.08]",
        success: "bg-success/8 text-success-foreground dark:bg-success/16",
        warning: "bg-warning/8 text-warning-foreground dark:bg-warning/16",
      },
    },
  },
);

export function Badge({
  className,
  variant,
  size,
  ...props
}: React.ComponentProps<"span"> & VariantProps<typeof badgeVariants>) {
  return <span className={cn(badgeVariants({ variant, size }), className)} data-slot="badge" {...props} />;
}

export function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      className={cn(
        "pointer-events-none inline-flex h-5 min-w-5 select-none items-center justify-center gap-1 rounded-md border border-foreground/[0.08] bg-popover/70 px-1.5 font-medium font-sans text-muted-foreground text-xs shadow-[0_1px_0_rgb(35_25_15/8%)]",
        className,
      )}
      {...props}
    />
  );
}

const SYNCED_LOADER_DURATION_MS = 950;
// Row-major 2x3 grid indices mapped to a clockwise perimeter snake (0 -> 1 -> 3 -> 5 -> 4 -> 2).
const SYNCED_LOADER_PHASES = [0, 1, 5, 2, 4, 3] as const;

export function Spinner({ className, ...props }: React.ComponentProps<typeof LoaderCircleIcon>) {
  return <LoaderCircleIcon role="status" className={cn("size-4 animate-spin", className)} {...props} />;
}

export function DotLoader({ size = 12, className }: { size?: number; className?: string }) {
  const gap = Math.max(1, Math.round(0.12 * size));
  const dot = Math.max(2, (size - 2 * gap) / 3);
  return (
    <span
      aria-hidden="true"
      className={cn("inline-grid shrink-0 grid-cols-2", className)}
      style={{
        gap,
        width: 2 * dot + gap,
        height: 3 * dot + 2 * gap,
      }}
    >
      {SYNCED_LOADER_PHASES.map((phase, index) => (
        <span
          key={index}
          className="rounded-full bg-current"
          style={{
            width: dot,
            height: dot,
            animation: `synced-dot ${SYNCED_LOADER_DURATION_MS}ms step-end infinite`,
            animationDelay: `${-(((6 - phase) % 6) * SYNCED_LOADER_DURATION_MS) / 6}ms`,
          }}
        />
      ))}
    </span>
  );
}

export function Switch({ className, ...props }: SwitchPrimitive.Root.Props) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "inline-flex h-[calc(var(--thumb-size)+2px)] w-[calc(var(--thumb-size)*2-2px)] shrink-0 cursor-pointer items-center rounded-full p-[2px] outline-none transition-[background-color,box-shadow] duration-200 [--thumb-size:--spacing(5)] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background data-checked:bg-primary data-unchecked:bg-input data-disabled:cursor-not-allowed data-disabled:opacity-64 sm:[--thumb-size:--spacing(4)]",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb className="pointer-events-none block size-[calc(var(--thumb-size)-2px)] shrink-0 rounded-(--thumb-size) bg-background shadow-sm/5 [transition:translate_.15s] data-checked:translate-x-[calc(var(--thumb-size)-4px)] dark:data-unchecked:bg-muted-foreground" />
    </SwitchPrimitive.Root>
  );
}

const fieldClass =
  "w-full min-w-0 rounded-[var(--control-radius)] border border-foreground/[0.11] bg-popover/75 backdrop-blur-sm not-dark:bg-clip-padding px-[calc(--spacing(3)-1px)] text-base text-foreground shadow-[inset_0_1px_2px_rgb(35_25_15/4%)] outline-none transition-[border-color,box-shadow,background-color] placeholder:text-placeholder focus-visible:border-ring focus-visible:bg-popover focus-visible:ring-3 focus-visible:ring-ring/20 disabled:opacity-64 dark:border-white/[0.11] dark:bg-white/[0.05] dark:focus-visible:bg-white/[0.08] sm:text-sm";

export function Input({ className, ...props }: React.ComponentProps<"input">) {
  return <input className={cn(fieldClass, "h-9 sm:h-8", className)} {...props} />;
}

export function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return <textarea className={cn(fieldClass, "min-h-16 py-1.5 font-mono text-xs sm:text-xs", className)} {...props} />;
}

export function Label({ className, ...props }: React.ComponentProps<"label">) {
  return <label className={cn("font-medium text-sm text-foreground", className)} {...props} />;
}
