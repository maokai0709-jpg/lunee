import { type ReactNode, useEffect } from "react";
import { client } from "~/api/client";
import { cn } from "~/lib/utils";
import { actions, useStore } from "~/state/store";
import { errorMessage, toast } from "~/state/toast";

export function SectionTitle({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="mb-3.5 flex items-center justify-between gap-3">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      {action}
    </div>
  );
}

export function Group({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        "divide-y divide-foreground/[0.06] overflow-hidden rounded-2xl border border-white/60 bg-popover/78 shadow-[inset_0_1px_0_rgb(255_255_255/70%),0_6px_18px_-8px_rgb(22_30_58/12%)] backdrop-blur-md dark:divide-white/[0.07] dark:border-white/[0.1] dark:bg-card/72 dark:shadow-[inset_0_1px_0_rgb(255_255_255/8%),0_8px_22px_-10px_rgb(0_0_0/52%)]",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function Row({ label, hint, labelId, children }: { label: ReactNode; hint?: ReactNode; labelId?: string; children?: ReactNode }) {
  return (
    <div className="@container">
      <div className="flex flex-col gap-3 px-4 py-3 @min-[32rem]:grid @min-[32rem]:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]:items-center @min-[32rem]:gap-8">
        <div className="min-w-0">
          <div id={labelId} className="text-sm font-medium text-foreground">{label}</div>
          {hint ? <div className="mt-0.5 max-w-2xl text-pretty text-xs text-muted-foreground">{hint}</div> : null}
        </div>
        {children ? <div className="flex shrink-0 items-center gap-2 @max-[32rem]:self-end">{children}</div> : null}
      </div>
    </div>
  );
}

export function displayPath(path: string | null) {
  return path?.startsWith("\\\\?\\") ? path.slice(4) : (path ?? "");
}

export function useSettings() {
  const settings = useStore((s) => s.settings);
  useEffect(() => {
    client()
      .request("settings.get", {})
      .then(actions.setSettings)
      .catch((error) => toast.error(errorMessage(error)));
  }, []);
  const update = async (patch: unknown) => {
    try {
      const next = await client().request("settings.update", { patch: patch as never });
      actions.setSettings(next);
      return next;
    } catch (error) {
      toast.error(errorMessage(error));
      return null;
    }
  };
  return { settings, update };
}

export function SubTitle({ children, first }: { children: ReactNode; first?: boolean }) {
  return <h3 className={cn("mb-2 ps-1 text-xs font-medium uppercase tracking-wider text-muted-foreground/85", !first && "mt-7")}>{children}</h3>;
}
