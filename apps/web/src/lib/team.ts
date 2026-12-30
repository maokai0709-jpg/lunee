import type { ConfigOption, Team, TeamMember, TeamSetup } from "~/api/types";
import type { MessageKey } from "~/i18n/en";
import { randomId } from "./utils";

/** Threads of this agent show the threads of several members. */
export const TEAM_AGENT_ID = "team";
export const MIN_MEMBERS = 2;
export const MAX_MEMBERS = 8;
/** The core lets members hand work on this often before it asks. */
export const MAX_HANDOFFS = 6;
const MAX_ROLE_CHARS = 24;
const CONTEXT = "[Lunee team context]\n";

export function isTeamThread(threadId: string) {
  return threadId.startsWith(`${TEAM_AGENT_ID}:`);
}

/** The thread of the member an item of a team comes from. */
export function memberThreadId(itemId: string): string | null {
  const at = itemId.indexOf("#");
  return at > 0 ? itemId.slice(0, at) : null;
}

export function speakerOf(team: Team | undefined, itemId: string): { id: string | null; role: string; agentId: string } | null {
  const threadId = memberThreadId(itemId);
  if (!team || !threadId) return null;
  const member = team.members.find((entry) => entry.threadId === threadId);
  if (member) return { id: member.id, role: member.role, agentId: member.agentId };
  const former = team.former.find((entry) => entry.threadId === threadId);
  return former ? { id: null, role: former.role, agentId: former.agentId } : null;
}

export interface TeamText {
  text: string;
  /** What Lunee told the member after the message. */
  context: string | null;
  /** The member that handed the work over. */
  from: string | null;
}

/** Splits a message to a member into what was said and what Lunee added. */
export function splitTeamText(raw: string): TeamText {
  const at = raw.lastIndexOf(CONTEXT);
  if (at < 0) return { text: raw, context: null, from: null };
  const said = raw.slice(0, at).trimEnd();
  const handoff = /^Handoff from ([^\s:]+):\n\n([\s\S]*)$/.exec(said);
  return {
    text: handoff ? handoff[2]! : said,
    context: raw.slice(at + CONTEXT.length).trim(),
    from: handoff ? handoff[1]! : null,
  };
}

/** Whether a message to a member is a member handing work over. */
export function isHandoffText(raw: string): boolean {
  const at = raw.lastIndexOf(CONTEXT);
  const said = (at < 0 ? raw : raw.slice(0, at)).trimEnd();
  return /^Handoff from [^\s:]+:\n\n/.test(said);
}

function mentionAt(text: string, members: readonly Pick<TeamMember, "role">[]): number {
  let found = -1;
  members.forEach(({ role }, index) => {
    if (!role || text.slice(0, role.length).toLowerCase() !== role.toLowerCase()) return;
    const after = text.charAt(role.length);
    if (/[/\\]/.test(after) || (/[a-z0-9]$/i.test(role) && /[\w-]/.test(after))) return;
    if (found < 0 || role.length > members[found]!.role.length) found = index;
  });
  return found;
}

/** The members a message names with `@`, by the rule the core routes with. */
export function mentionedMembers(text: string, members: readonly Pick<TeamMember, "role">[]): number[] {
  const found: number[] = [];
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    if (at > 0 && /[A-Za-z0-9_./-]/.test(text.charAt(at - 1))) continue;
    const index = mentionAt(text.slice(at + 1), members);
    if (index >= 0 && !found.includes(index)) found.push(index);
  }
  return found;
}

/** The draft with `member` as the one it names. */
export function withRecipient(text: string, members: readonly TeamMember[], member: TeamMember): string {
  const lead = /^\s*@/.test(text) ? mentionedMembers(text.trimStart().split(/\s/)[0]!, members)[0] : undefined;
  const rest = lead === undefined ? text : text.trimStart().slice(members[lead]!.role.length + 1).trimStart();
  return `@${member.role} ${rest}`;
}

export const ROLES = ["design", "develop", "review", "test"] as const;
export type Role = (typeof ROLES)[number];
export const BUILT_IN_TEAMS: readonly (readonly Role[])[] = [
  ["design", "develop"],
  ["develop", "review"],
];
/** These are told to leave files alone unless the user changes it. */
const READ_ONLY_ROLES: readonly Role[] = ["design", "review"];

type Text = (key: MessageKey) => string;

export function memberFor(role: Role, agentId: string, t: Text): TeamMember {
  return {
    id: `new-${randomId()}`,
    role: t(`team.role.${role}`),
    duty: t(`team.duty.${role}`),
    agentId,
    options: {},
    readOnly: READ_ONLY_ROLES.includes(role),
  };
}

/** The name of a role among `others`: numbered when they already use it. */
export function freeRoleName(name: string, others: readonly Pick<TeamMember, "role">[]): string {
  for (let number = 1; ; number += 1) {
    const candidate = number === 1 ? name : `${name}${number}`;
    if (!others.some((other) => sameRole(other.role, candidate))) return candidate;
  }
}

/** Gives a member another role. A duty the user wrote stays. */
export function withRole(member: TeamMember, role: Role, others: readonly TeamMember[], t: Text): TeamMember {
  const standard = !member.duty.trim() || ROLES.some((entry) => t(`team.duty.${entry}`) === member.duty);
  const { duty, readOnly } = memberFor(role, member.agentId, t);
  return { ...member, role: freeRoleName(t(`team.role.${role}`), others), duty: standard ? duty : member.duty, readOnly };
}

/** The next member takes the first role nobody has, else builds too. */
export function nextMember(members: readonly TeamMember[], agentId: string, t: Text): TeamMember {
  const role = ROLES.find((entry) => !members.some((member) => sameRole(member.role, t(`team.role.${entry}`))));
  const member = memberFor(role ?? "develop", agentId, t);
  return { ...member, role: freeRoleName(member.role, members) };
}

function sameRole(left: string, right: string) {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

export type SetupProblem = "members" | "role" | "roleTaken";

/** Why the core would refuse this team, with the member at fault. */
export function setupProblem(members: readonly TeamMember[]): { kind: SetupProblem; index: number } | null {
  if (members.length < MIN_MEMBERS || members.length > MAX_MEMBERS) return { kind: "members", index: -1 };
  for (const [index, { role }] of members.entries()) {
    if (!role || [...role].length > MAX_ROLE_CHARS || /[\s@/\\#]/.test(role)) return { kind: "role", index };
    if (members.slice(0, index).some((other) => sameRole(other.role, role))) return { kind: "roleTaken", index };
  }
  return null;
}

/** The agent's own setting that keeps it from changing files. A plan mode does not count: some ask
 * for approval to leave it. */
export function readOnlyChoice(options: readonly ConfigOption[]): { optionId: string; value: string } | null {
  for (const option of options) {
    if (option.category !== "mode") continue;
    const choice = option.choices.find(({ value }) => /^:?read[-_ ]?only$/i.test(value));
    if (choice) return { optionId: option.id, value: choice.value };
  }
  return null;
}

/** Uses the agent's own read-only setting for members that are not to change files. */
export function withReadOnly(member: TeamMember, options: readonly ConfigOption[]): TeamMember {
  const choice = readOnlyChoice(options);
  if (!choice) return member;
  const chosen = member.options[choice.optionId];
  if (member.readOnly) {
    return chosen === undefined ? { ...member, options: { ...member.options, [choice.optionId]: choice.value } } : member;
  }
  if (chosen !== choice.value) return member;
  const usual = options.find((option) => option.id === choice.optionId)!.currentValue;
  return { ...member, options: { ...member.options, [choice.optionId]: usual } };
}

export interface ModelChoice {
  agentId: string;
  modelOptionId?: string;
  modelValue?: string;
  optionChanges?: Record<string, string>;
}

/** The member's options after a choice in the model picker: another agent starts clean, another
 * model drops the old model's thinking level, and the picker's changes are applied last. */
export function mergeMemberOptions(
  member: Pick<TeamMember, "agentId" | "options">,
  choice: ModelChoice,
  options: readonly ConfigOption[],
): Record<string, string> {
  const sameAgent = choice.agentId === member.agentId;
  const model = options.find((option) => option.category === "model");
  const modelChanged =
    sameAgent &&
    !!choice.modelOptionId &&
    !!choice.modelValue &&
    choice.modelValue !== model?.currentValue;
  const next: Record<string, string> = sameAgent ? { ...member.options } : {};
  if (modelChanged) {
    for (const option of options) {
      if (option.category === "thought_level") delete next[option.id];
    }
  }
  if (choice.modelOptionId && choice.modelValue && (!sameAgent || modelChanged)) {
    next[choice.modelOptionId] = choice.modelValue;
  }
  return Object.assign(next, choice.optionChanges);
}

export function setupOf(team: Team): TeamSetup {
  return { members: team.members, rules: team.rules, askEach: team.askEach };
}

