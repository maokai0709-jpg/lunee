import { describe, expect, it } from "vitest";
import { DRAFT_TAB, dropZone, isSplit, listPanes, measure, moveTab, parseLayouts, reconcile, replaceTab, resizeSplit, type SplitLayout, splitPane, tabAfterClose } from "./splitLayout";

const A = "thread:a";
const B = "thread:b";
const T = "terminal:t";
const shape = (layout: SplitLayout) => listPanes(layout.root).map((pane) => ({ tabs: pane.tabs, active: pane.active, focused: pane.id === layout.focused }));
const single = () => reconcile(undefined, [A, B, T], A);
const twoPanes = () => splitPane(single(), "main", "right", B);

describe("reconcile", () => {
  it("puts every tab in one pane when nothing is split", () => {
    expect(isSplit(single())).toBe(false);
    expect(shape(single())).toEqual([{ tabs: [A, B, T], active: A, focused: true }]);
  });

  it("focuses the pane that already holds the opened tab and leaves the other one alone", () => {
    const layout = reconcile(twoPanes(), [A, B, T], A);
    expect(shape(layout)).toEqual([
      { tabs: [A, T], active: A, focused: true },
      { tabs: [B], active: B, focused: false },
    ]);
  });

  it("adds new tabs to the focused pane and merges a pane whose last tab is gone", () => {
    expect(shape(reconcile(twoPanes(), [A, B, T, "editor:e"], "editor:e"))[1]).toEqual({ tabs: [B, "editor:e"], active: "editor:e", focused: true });
    const merged = reconcile(twoPanes(), [A, T], A);
    expect(isSplit(merged)).toBe(false);
    expect(shape(merged)).toEqual([{ tabs: [A, T], active: A, focused: true }]);
  });

  it("keeps a draft only while its pane shows it", () => {
    const draft = splitPane(single(), "main", "right", DRAFT_TAB);
    const elsewhere = reconcile(draft, [A, B, T], A);
    expect(shape(elsewhere)[1]).toEqual({ tabs: [DRAFT_TAB], active: DRAFT_TAB, focused: false });
    const pane = listPanes(elsewhere.root)[1]!.id;
    expect(shape(moveTab(elsewhere, B, pane))[1]!.tabs).toEqual([DRAFT_TAB, B]);
    expect(shape(reconcile(moveTab(elsewhere, B, pane), [A, B, T], B))[1]).toEqual({ tabs: [B], active: B, focused: true });
  });
});

describe("splitting and moving", () => {
  it("does not split a pane off from its only tab", () => {
    const only = reconcile(undefined, [A], A);
    expect(splitPane(only, "main", "right", A)).toBe(only);
  });

  it("nests both directions and flattens a split in the same direction", () => {
    const right = twoPanes();
    const paneB = right.focused;
    const nested = splitPane(right, paneB, "down", T);
    expect(measure(nested.root).panes.map(({ rect }) => rect)).toEqual([
      { left: 0, top: 0, width: 0.5, height: 1 },
      { left: 0.5, top: 0, width: 0.5, height: 0.5 },
      { left: 0.5, top: 0.5, width: 0.5, height: 0.5 },
    ]);
    const row = splitPane(right, paneB, "left", T);
    expect(row.root).toMatchObject({ dir: "row", sizes: [0.5, 0.25, 0.25] });
    expect(shape(row).map((pane) => pane.active)).toEqual([A, T, B]);
  });

  it("merges the source pane when its last tab moves away", () => {
    const layout = twoPanes();
    expect(shape(moveTab(layout, B, "main"))).toEqual([{ tabs: [A, T, B], active: B, focused: true }]);
  });

  it("keeps a tab's place when its id changes", () => {
    expect(shape(replaceTab(twoPanes(), B, "thread:c"))[1]).toEqual({ tabs: ["thread:c"], active: "thread:c", focused: true });
  });

  it("goes to a neighbour in the same pane before another pane on close", () => {
    expect(tabAfterClose(twoPanes(), A)).toBe(T);
    expect(tabAfterClose(twoPanes(), B)).toBe(A);
    expect(tabAfterClose(reconcile(undefined, [A], A), A)).toBeNull();
  });
});

describe("sizes", () => {
  it("moves one edge, keeps the total and stops at the smallest share", () => {
    const layout = twoPanes();
    const id = (layout.root as { id: string }).id;
    const near = (...sizes: number[]) => ({ sizes: sizes.map((size) => expect.closeTo(size)) });
    expect(resizeSplit(layout, id, 0, 0.2).root).toMatchObject(near(0.7, 0.3));
    expect(resizeSplit(layout, id, 0, 5).root).toMatchObject(near(0.9, 0.1));
    expect(measure(layout.root).edges).toEqual([{ splitId: id, index: 0, dir: "row", area: { left: 0, top: 0, width: 1, height: 1 }, at: 0.5 }]);
  });
});

it("splits at the edges and adds to the pane in the middle and on the tab bar", () => {
  const zone = (x: number, y: number) => dropZone(x, y, 400, 440, 40);
  expect([zone(10, 240), zone(390, 240), zone(200, 50), zone(200, 430), zone(200, 240), zone(10, 20)]).toEqual(["left", "right", "up", "down", "center", "center"]);
});

it("restores saved layouts and drops broken ones", () => {
  const layout = twoPanes();
  expect(parseLayouts(JSON.stringify({ a: layout, bad: { root: { type: "split", id: "x", dir: "row", children: [], sizes: [] } }, none: null }))).toEqual({ a: layout });
  expect(parseLayouts("not json")).toEqual({});
  expect(parseLayouts(null)).toEqual({});
});
