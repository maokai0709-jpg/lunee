import { describe, expect, it } from "vitest";
import type { ConfigOption, Team, TeamMember } from "~/api/types";
import { en, type MessageKey } from "~/i18n/en";
import { isHandoffText, memberFor, mentionedMembers, mergeMemberOptions, nextMember, setupProblem, speakerOf, splitTeamText, withReadOnly, withRecipient, withRole } from "./team";

const t = (key: MessageKey) => en[key];
const named = (...roles: string[]) => roles.map((role) => ({ ...memberFor("test", "codex", t), role }));

describe("team", () => {
  it("names members and leaves files and addresses alone", () => {
    const team = named("设计", "开发", "dev", "dev-ops");
    expect(mentionedMembers("@开发把按钮做了", team)).toEqual([1]);
    expect(mentionedMembers("先 @设计 再 @开发", team)).toEqual([0, 1]);
    expect(mentionedMembers("@Dev-Ops go", team)).toEqual([3]);
    expect(mentionedMembers("@dev, go", team)).toEqual([2]);
    for (const text of ["@dev/src/a.ts", "@开发/a.md", "me@dev", "@developer", "@"]) {
      expect(mentionedMembers(text, team), text).toEqual([]);
    }
  });

  it("separates what was said from what Lunee added", () => {
    expect(splitTeamText("hello")).toEqual({ text: "hello", context: null, from: null });
    expect(splitTeamText("@B go\n\n[Lunee team context]\nYou are B")).toEqual({ text: "@B go", context: "You are B", from: null });
    expect(splitTeamText("Handoff from A:\n\n@B build it\n\n1. x\n\n[Lunee team context]\nYou are B")).toEqual({
      text: "@B build it\n\n1. x",
      context: "You are B",
      from: "A",
    });
  });

  it("changes the recipient of a draft", () => {
    const team = named("设计", "开发");
    expect(withRecipient("", team, team[1]!)).toBe("@开发 ");
    expect(withRecipient("做按钮", team, team[1]!)).toBe("@开发 做按钮");
    expect(withRecipient("@设计 做按钮", team, team[1]!)).toBe("@开发 做按钮");
    expect(withRecipient("@src/a.ts 看看", team, team[0]!)).toBe("@设计 @src/a.ts 看看");
  });

  it("finds problems the core would refuse", () => {
    expect(setupProblem(named("A"))).toEqual({ kind: "members", index: -1 });
    expect(setupProblem(named("A", ""))).toEqual({ kind: "role", index: 1 });
    expect(setupProblem(named("A", "B c"))).toEqual({ kind: "role", index: 1 });
    expect(setupProblem(named("A", "a"))).toEqual({ kind: "roleTaken", index: 1 });
    expect(setupProblem(named("设计", "开发"))).toBeNull();
  });

  it("gives a new member a role nobody has", () => {
    const team = [memberFor("design", "codex", t), memberFor("develop", "claude", t)];
    expect(nextMember(team, "codex", t)).toMatchObject({ role: en["team.role.review"], readOnly: true });
    const all = [...team, memberFor("review", "codex", t), memberFor("test", "codex", t)];
    expect(nextMember(all, "codex", t)).toMatchObject({ role: `${en["team.role.develop"]}2`, readOnly: false });
  });

  it("changes a role with its duty, unless the user wrote one", () => {
    const [design, develop] = [memberFor("design", "codex", t), memberFor("develop", "claude", t)];
    expect(withRole(design, "review", [develop], t)).toMatchObject({ id: design.id, role: en["team.role.review"], duty: en["team.duty.review"], readOnly: true });
    expect(withRole(design, "develop", [develop], t)).toMatchObject({ role: `${en["team.role.develop"]}2`, duty: en["team.duty.develop"], readOnly: false });
    expect(withRole({ ...design, duty: "Mine" }, "test", [develop], t)).toMatchObject({ role: en["team.role.test"], duty: "Mine" });
  });

  it("uses the agent's own read-only setting but not a plan mode", () => {
    const option = (values: string[]) =>
      ({ id: "sandbox", name: "Sandbox", category: "mode", currentValue: "workspace-write", choices: values.map((value) => ({ value, name: value })) }) as unknown as ConfigOption;
    const design: TeamMember = memberFor("design", "codex", t);
    const sandbox = [option(["read-only", "workspace-write"])];
    const limited = withReadOnly(design, sandbox);
    expect(limited.options).toEqual({ sandbox: "read-only" });
    expect(withReadOnly({ ...limited, readOnly: false }, sandbox).options).toEqual({ sandbox: "workspace-write" });
    expect(withReadOnly({ ...design, options: { sandbox: "workspace-write" } }, sandbox).options).toEqual({ sandbox: "workspace-write" });
    expect(withReadOnly(design, [option(["plan", "default"])]).options).toEqual({});
  });

  it("knows who wrote an item, also after a member was replaced", () => {
    const team = {
      members: [{ ...memberFor("design", "codex", t), id: "m1", role: "A", threadId: "codex:1" }],
      former: [{ threadId: "omp:2", role: "B", agentId: "omp" }],
    } as unknown as Team;
    expect(speakerOf(team, "codex:1#i:9")).toEqual({ id: "m1", role: "A", agentId: "codex" });
    expect(speakerOf(team, "omp:2#x")).toEqual({ id: null, role: "B", agentId: "omp" });
    expect(speakerOf(team, "team-notice:1")).toBeNull();
  });

  it("recognizes a member's handoff message", () => {
    expect(isHandoffText("Handoff from A:\n\n@B build it\n\n[Lunee team context]\nYou are B")).toBe(true);
    expect(isHandoffText("Handoff from A:\n\n@B build it")).toBe(true);
    expect(isHandoffText("@B build it\n\n[Lunee team context]\nYou are B")).toBe(false);
    expect(isHandoffText("hello")).toBe(false);
  });

  it("merges a member's model picker choice", () => {
    const option = (id: string, category: ConfigOption["category"], currentValue: string, values: string[]) =>
      ({ id, name: id, category, currentValue, choices: values.map((value) => ({ value, name: value })) }) as unknown as ConfigOption;
    const options = [option("model", "model", "auto", ["auto", "pro"]), option("effort", "thought_level", "low", ["low", "high"])];
    const member = { agentId: "codex", options: { model: "auto", effort: "low", sandbox: "read-only" } };
    expect(mergeMemberOptions(member, { agentId: "codex", modelOptionId: "model", modelValue: "pro" }, options)).toEqual({
      model: "pro",
      sandbox: "read-only",
    });
    expect(
      mergeMemberOptions(member, { agentId: "codex", modelOptionId: "model", modelValue: "pro", optionChanges: { effort: "high" } }, options),
    ).toEqual({ model: "pro", effort: "high", sandbox: "read-only" });
    expect(
      mergeMemberOptions(member, { agentId: "codex", modelOptionId: "model", modelValue: "auto", optionChanges: { effort: "high" } }, options),
    ).toEqual({ model: "auto", effort: "high", sandbox: "read-only" });
    expect(mergeMemberOptions(member, { agentId: "claude", modelOptionId: "model", modelValue: "pro" }, options)).toEqual({ model: "pro" });
    expect(mergeMemberOptions(member, { agentId: "claude", optionChanges: { mode: "plan" } }, options)).toEqual({ mode: "plan" });
  });
});
