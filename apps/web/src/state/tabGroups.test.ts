import { describe, expect, it } from "vitest";
import {
  addTabToGroupMap,
  closeTabInGroupsMap,
  findGroupRoot,
  getChildTabIds,
  getGroupActiveTab,
  getGroupTabs,
  removeThreadFromGroupsMap,
  replaceTabInGroupsMap,
  sanitizeTabGroups,
  setGroupActiveTab,
} from "./tabGroups";

describe("tabGroups", () => {
  it("sanitizes persisted tab groups, deduplicates, and prunes single-tab groups", () => {
    const clean = sanitizeTabGroups({
      t1: { tabs: ["t1", "t2", "t2", "t3"], activeId: "t2" },
      t_single: { tabs: ["t_single"] },
      t_dup: { tabs: ["t_dup", "t2", "t4"], activeId: "t999" },
      bad: "nope",
    });
    expect(clean).toEqual({
      t1: { tabs: ["t1", "t2", "t3"], activeId: "t2" },
      t_dup: { tabs: ["t_dup", "t4"] },
    });
  });

  it("keeps each sidebar item isolated and hides child tabs from sidebar", () => {
    let groups = {};
    groups = addTabToGroupMap(groups, "proj1", "proj1_tab2");
    groups = addTabToGroupMap(groups, "proj1_tab2", "proj1_tab3");

    expect(findGroupRoot(groups, "proj1")).toBe("proj1");
    expect(findGroupRoot(groups, "proj1_tab2")).toBe("proj1");
    expect(findGroupRoot(groups, "proj1_tab3")).toBe("proj1");
    expect(findGroupRoot(groups, "quick1")).toBe("quick1");

    expect(getGroupTabs(groups, "proj1")).toEqual(["proj1", "proj1_tab2", "proj1_tab3"]);
    expect(getGroupTabs(groups, "quick1")).toEqual(["quick1"]);

    const hidden = getChildTabIds(groups);
    expect(hidden.has("proj1")).toBe(false);
    expect(hidden.has("proj1_tab2")).toBe(true);
    expect(hidden.has("proj1_tab3")).toBe(true);
    expect(hidden.has("quick1")).toBe(false);

    expect(getGroupActiveTab(groups, "proj1")).toBe("proj1_tab3");
    const updated = setGroupActiveTab(groups, "proj1_tab2");
    expect(updated).not.toBeNull();
    expect(getGroupActiveTab(updated!, "proj1")).toBe("proj1_tab2");
  });

  it("handles closing child tabs and promoting next sibling when closing root tab", () => {
    let groups = addTabToGroupMap({}, "r1", "c1");
    groups = addTabToGroupMap(groups, "r1", "c2");

    // Closing child c1 removes it and marks it for archiving.
    const res1 = closeTabInGroupsMap(groups, "c1");
    expect(res1.archivedId).toBe("c1");
    expect(res1.navigateTo).toBe("c2");
    expect(res1.next).toEqual({ r1: { tabs: ["r1", "c2"], activeId: "c2" } });

    // Closing root r1 promotes c2 and archives r1.
    const res2 = closeTabInGroupsMap(res1.next, "r1");
    expect(res2.archivedId).toBe("r1");
    expect(res2.navigateTo).toBe("c2");
    expect(res2.next).toEqual({});
  });

  it("replaces threads in-place on handoff for both root and child tabs", () => {
    let groups = addTabToGroupMap({}, "r1", "c1");
    groups = addTabToGroupMap(groups, "r1", "c2");

    // Handoff on child tab c1 -> c1_new
    const afterChild = replaceTabInGroupsMap(groups, "c1", "c1_new");
    expect(afterChild).toEqual({ r1: { tabs: ["r1", "c1_new", "c2"], activeId: "c2" } });
    expect(getChildTabIds(afterChild!).has("c1_new")).toBe(true);

    // Handoff on root tab r1 -> r1_new
    const afterRoot = replaceTabInGroupsMap(afterChild!, "r1", "r1_new");
    expect(afterRoot).toEqual({ r1_new: { tabs: ["r1_new", "c1_new", "c2"], activeId: "c2" } });
    expect(findGroupRoot(afterRoot!, "c1_new")).toBe("r1_new");

    // Handoff on standalone thread is a no-op
    expect(replaceTabInGroupsMap(afterRoot!, "standalone", "standalone_new")).toBeNull();
  });

  it("cleans up groups when a thread is deleted", () => {
    const groups = addTabToGroupMap(addTabToGroupMap({}, "r1", "c1"), "r1", "c2");
    expect(removeThreadFromGroupsMap(groups, "r1")).toEqual({
      c1: { tabs: ["c1", "c2"], activeId: "c2" },
    });
  });

  it("inserts forked tab immediately to the right of the source tab", () => {
    let groups = addTabToGroupMap({}, "root", "t1");
    groups = addTabToGroupMap(groups, "root", "t2");
    groups = addTabToGroupMap(groups, "t1", "t1-fork", "t1");
    expect(groups.root?.tabs).toEqual(["root", "t1", "t1-fork", "t2"]);
    expect(groups.root?.activeId).toBe("t1-fork");
  });
});
