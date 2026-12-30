import { createContext, useContext } from "react";
import type { TabKey } from "~/state/splitLayout";

interface SplitPaneInfo {
  id: string;
  /** Tabs this pane lists; null lists every tab of the sidebar item. */
  tabs: ReadonlySet<TabKey> | null;
  focused: boolean;
  /** Whether the pane reaches the window's top corners, where the sidebar button and window controls sit. */
  topLeft: boolean;
  topRight: boolean;
  startDrag: (key: TabKey, event: React.PointerEvent<HTMLElement>) => void;
}

const SplitPaneContext = createContext<SplitPaneInfo | null>(null);
export const SplitPaneProvider = SplitPaneContext.Provider;

export function useSplitPane() {
  return useContext(SplitPaneContext);
}

/** Window-wide shortcuts and file drops go to one pane only. True outside split panes. */
export function usePaneFocused() {
  return useContext(SplitPaneContext)?.focused ?? true;
}
