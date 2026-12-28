#!/usr/bin/env node
// Compares the settings that the installed Codex and Claude Code accept with the decisions recorded
// below, so a new native switch fails this check instead of silently missing from Lunee. It also
// compares every Codex app-server method and notification with scripts/native-surface.json, so a
// new native capability is noticed even where Lunee has no decision table yet.
// Run after the agent CLIs update and before a release: node scripts/check-native-options.mjs
// It starts each CLI only to read its own schema, help and model catalog; it sends no prompt.
//   [codex|claude]     check one agent only
//   --json <file>      also write { hasDrift, count, findings, markdown } and exit 0 (CI)
//   --no-claude-models skip Claude's model catalog, which needs a signed-in Claude Code
//   --update-surface   record the installed Codex methods, notifications and protocol contracts
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const SURFACE = join(dirname(fileURLToPath(import.meta.url)), "native-surface.json");
const args = process.argv.slice(2);
const option = (name) => args.includes(name);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const only = args.find((arg) => arg === "codex" || arg === "claude");
const findings = [];
function report(line) {
  findings.push(line);
  console.log(line);
}

// "option": a Lunee composer option. "lunee": Lunee fills or reads it itself.
// "never: …": breaks a product rule. "unused: …": deliberately left to the agent's own defaults.
const CODEX_REQUEST_FIELDS = {
  additionalContext: "never: zero injection",
  allowProviderModelFallback: "unused: the provider's own fallback setting applies",
  approvalPolicy: "option",
  approvalsReviewer: "unused: approvals stay with the user",
  baseInstructions: "never: zero injection",
  clientUserMessageId: "unused",
  collaborationMode: "option",
  config: "never: would override ~/.codex/config.toml",
  cwd: "lunee",
  cyberAccessProgram: "unused: Codex picks it automatically",
  daybreakEnabled: "unused: Daybreak program enrollment",
  daybreakProgramPropagationEnrolled: "unused: Daybreak program enrollment",
  developerInstructions: "never: zero injection",
  disabledPluginIds: "unused: plugins follow the Codex config",
  dynamicTools: "never: zero injection",
  effort: "option",
  environments: "unused: cloud environments",
  ephemeral: "unused: Lunee keeps native history",
  excludeTurns: "lunee",
  experimentalRawEvents: "unused: internal",
  history: "unused: unstable, Codex cloud only",
  historyMode: "unused",
  initialTurnsPage: "lunee",
  input: "lunee",
  isolatedDynamicTools: "never: zero injection",
  mockExperimentalField: "unused: test only",
  model: "option",
  modelProvider: "unused: the provider comes from the Codex config",
  multiAgentMode: "unused: deprecated and ignored",
  outputSchema: "never: constrains the agent's answer",
  parentTurnId: "unused",
  path: "unused: unstable",
  permissions: "option",
  personality: "unused: deprecated",
  projectId: "unused: Codex project grouping",
  responsesapiClientMetadata: "unused",
  responsesapiClientMetadataPatch: "unused",
  rootTurnId: "unused",
  runtimeWorkspaceRoots: "unused: the project folder is the workspace",
  sandbox: "option",
  sandboxPolicy: "option",
  selectedCapabilityRoots: "unused: hosting platform",
  serviceName: "unused",
  serviceTier: "option",
  serviceTierForTurn: "unused: Lunee sets the thread's tier",
  sessionStartSource: "unused",
  summary: "unused: reasoning summaries follow the Codex config",
  threadId: "lunee",
  threadSource: "unused: analytics",
  toolOutput: "unused",
  turnTrigger: "unused: analytics",
  useSearchMcp: "unused: follows the Codex config",
};

// The fields Lunee sends or reads in each request; losing one from that request is a break.
const CODEX_REQUIRED = {
  ThreadStartParams: ["approvalPolicy", "cwd", "model", "permissions", "sandbox", "serviceTier"],
  ThreadResumeParams: ["excludeTurns", "initialTurnsPage", "threadId"],
  TurnStartParams: ["collaborationMode", "effort", "input", "threadId"],
  ThreadSettingsUpdateParams: [
    "approvalPolicy",
    "collaborationMode",
    "effort",
    "model",
    "permissions",
    "sandboxPolicy",
    "serviceTier",
    "threadId",
  ],
};

const CODEX_MODEL_FIELDS = {
  additionalSpeedTiers: "lunee",
  availabilityNux: "unused",
  availableAccessPrograms: "unused",
  defaultReasoningEffort: "lunee",
  defaultServiceTier: "lunee",
  description: "lunee",
  displayName: "lunee",
  hidden: "unused: model/list leaves hidden models out",
  id: "lunee",
  inputModalities: "unused",
  isDefault: "lunee",
  model: "lunee",
  modelSpecialty: "unused",
  multiAgentVersion: "unused",
  serviceTiers: "lunee",
  supportedReasoningEfforts: "lunee",
  supportsPersonality: "unused: deprecated",
  upgrade: "unused",
  upgradeInfo: "unused",
};

const CLAUDE_FLAGS = {
  "--add-dir": "unused: the project folder is the workspace",
  "--agent": "unused: agents follow the Claude settings",
  "--agents": "never: zero injection",
  "--allow-account-switch": "unused: account boundaries stay with Claude",
  "--allow-dangerously-skip-permissions": "lunee",
  "--allowedTools": "unused: permissions follow the Claude settings",
  "--append-system-prompt": "never: zero injection",
  "--autocompact": "unused: follows the Claude settings",
  "--ax-screen-reader": "unused: terminal UI",
  "--bare": "unused: would skip the user's hooks and CLAUDE.md",
  "--betas": "unused: API key users only",
  "--bg": "unused: Lunee runs the session",
  "--brief": "unused: adds a tool",
  "--chrome": "unused: browser integration",
  "--cloud": "unused: cloud sessions",
  "--continue": "unused: Lunee resumes by session ID",
  "--dangerously-skip-permissions": "unused: the permission mode option covers it",
  "--debug": "unused",
  "--debug-file": "unused",
  "--desktop": "unused",
  "--disable-slash-commands": "unused",
  "--disallowedTools": "unused: permissions follow the Claude settings",
  "--effort": "option",
  "--environment": "unused: cloud sessions",
  "--exclude-dynamic-system-prompt-sections": "never: changes the prompt",
  "--fallback-model": "unused: follows the Claude settings",
  "--file": "unused",
  "--fork-session": "lunee",
  "--forward-subagent-text": "lunee",
  "--from-pr": "unused",
  "--help": "unused",
  "--ide": "unused",
  "--include-hook-events": "lunee",
  "--include-partial-messages": "lunee",
  "--input-format": "lunee",
  "--json-schema": "never: constrains the agent's answer",
  "--max-budget-usd": "unused: API key users only",
  "--mcp-config": "never: zero injection",
  "--model": "option",
  "--name": "unused: Lunee keeps Claude's own title",
  "--no-chrome": "unused",
  "--no-session-persistence": "lunee",
  "--output-format": "lunee",
  "--permission-mode": "option",
  "--permission-prompts": "lunee",
  "--plugin-dir": "never: zero injection",
  "--plugin-url": "never: zero injection",
  "--print": "lunee",
  "--prompt-suggestions": "unused",
  "--remote-control": "unused",
  "--remote-control-session-name-prefix": "unused",
  "--replay-user-messages": "lunee",
  "--restricted": "unused: would drop the user's settings",
  "--resume": "lunee",
  "--safe-mode": "unused: would drop the user's customizations",
  "--session-id": "lunee",
  "--setting-sources": "unused: would drop settings sources",
  "--settings": "never: would add settings the user did not write; fast mode uses apply_flag_settings",
  "--strict-mcp-config": "unused",
  "--system-prompt": "never: zero injection",
  "--system-prompt-snapshot": "unused",
  "--teleport": "unused",
  "--tmux": "unused: terminal",
  "--tools": "unused: tools follow the Claude settings",
  "--verbose": "lunee",
  "--version": "lunee",
  "--worktree": "unused: Lunee does not create worktrees",
};

const CLAUDE_MODEL_FIELDS = {
  description: "lunee",
  displayName: "lunee",
  resolvedModel: "lunee",
  supportedEffortLevels: "lunee",
  supportsAdaptiveThinking: "unused",
  supportsAutoMode: "unused: the permission mode option lists auto",
  supportsEffort: "unused: supportedEffortLevels decides",
  supportsFastMode: "lunee",
  supportsThinkingOff: "unused",
  value: "lunee",
};

function compare(label, native, known) {
  const missing = [...native].filter((name) => !(name in known)).sort();
  const stale = Object.keys(known).filter((name) => !native.has(name)).sort();
  for (const name of missing) report(`NEW   ${label} ${name}: decide how Lunee handles it, then record it here`);
  for (const name of stale) report(`GONE  ${label} ${name}: no longer offered; remove it here and check the adapter`);
  if (!missing.length && !stale.length) console.log(`ok    ${label}: ${native.size} fields`);
  return missing.length + stale.length;
}

function run(command, args, options = {}) {
  const settings = { encoding: "utf8", windowsHide: true, ...options };
  // npm installs .cmd shims on Windows. Pass only fixed switches here and paths through cwd.
  const result = process.platform === "win32" && command !== "where"
    ? spawnSync("cmd.exe", ["/d", "/c", command, ...args], settings)
    : spawnSync(command, args, settings);
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.error?.message ?? result.stderr}`);
  }
  return result.stdout;
}

function codex() {
  const dir = mkdtempSync(join(tmpdir(), "lunee-codex-schema-"));
  try {
    run("codex", ["app-server", "generate-json-schema", "--experimental", "--out", "."], { cwd: dir });
    const schema = JSON.parse(readFileSync(join(dir, "codex_app_server_protocol.v2.schemas.json"), "utf8"));
    const fields = (name) => Object.keys(schema.definitions?.[name]?.properties ?? {});
    const request = new Set(Object.keys(CODEX_REQUIRED).flatMap(fields));
    const version = run("codex", ["--version"]).trim();
    console.log(version);
    let problems = 0;
    for (const [name, required] of Object.entries(CODEX_REQUIRED)) {
      const present = new Set(fields(name));
      for (const field of required.filter((field) => !present.has(field))) {
        report(`GONE  Codex ${name}.${field}: Lunee uses it there; update the adapter`);
        problems += 1;
      }
    }
    return (
      problems +
      compare("Codex request", request, CODEX_REQUEST_FIELDS) +
      compare("Codex model", new Set(fields("Model")), CODEX_MODEL_FIELDS) +
      surface(dir, version, schema.definitions)
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Every `method` a schema file in `dir` names, by file: requests the client may send and
 * notifications the server may send. */
function methods(dir, file) {
  const found = new Set();
  const walk = (value) => {
    if (!value || typeof value !== "object") return;
    for (const name of value.properties?.method?.enum ?? []) found.add(name);
    for (const child of Object.values(value)) walk(child);
  };
  walk(JSON.parse(readFileSync(join(dir, file), "utf8")));
  return found;
}

/** Track required inputs, fields Lunee reads or sends, and enum variants for native Codex operations. */
function contracts(definitions) {
  const operations = {
    ThreadArchiveParams: [],
    ThreadArchiveResponse: [],
    ThreadUnarchiveParams: [],
    ThreadUnarchiveResponse: ["thread"],
    ThreadDeleteParams: [],
    ThreadDeleteResponse: [],
    ThreadSetNameParams: [],
    ThreadSetNameResponse: [],
    ThreadSampleParams: ["allowInProgressTurn"],
    ThreadSampleResponse: ["text"],
    ThreadReadParams: ["includeTurns"],
    ThreadReadResponse: ["thread"],
    ThreadTurnsListParams: ["itemsView", "sortDirection", "limit"],
    ThreadTurnsListResponse: ["data"],
    ThreadCompactStartParams: [],
    ThreadCompactStartResponse: [],
    ReviewStartParams: ["delivery"],
    ReviewStartResponse: ["reviewThreadId", "turn"],
  };
  const entries = [];
  const shape = (type) => type?.$ref?.split("/").pop() ?? type?.type ?? type?.anyOf?.map(shape).sort().join("|") ?? "?";
  for (const [name, used] of [...Object.entries(CODEX_REQUIRED), ...Object.entries(operations)]) {
    const type = definitions[name];
    if (!type) continue;
    entries.push(name);
    const wanted = new Set([...used, ...(type.required ?? [])]);
    for (const [field, spec] of Object.entries(type.properties ?? {})) {
      if (!wanted.has(field)) continue;
      entries.push(name + "." + field + (type.required?.includes(field) ? "!" : "?") + "=" + shape(spec));
    }
  }
  for (const name of ["ReviewDelivery", "ReviewTarget", "SandboxMode", "AskForApproval"]) {
    const type = definitions[name];
    if (!type) continue;
    for (const variant of type.oneOf ?? [type]) {
      const values = variant.enum ?? variant.properties?.type?.enum ?? Object.keys(variant.properties ?? {});
      entries.push(...values.map((value) => name + "=" + value));
    }
  }
  entries.push("Thread.name=" + shape(definitions.Thread?.properties?.name));
  return entries.sort();
}

function surface(dir, version, definitions) {
  const names = ["ClientRequest.json", "ServerNotification.json", "ServerRequest.json"].filter((file) =>
    readdirSync(dir).includes(file),
  );
  const now = Object.fromEntries(names.map((file) => [file.replace(".json", ""), [...methods(dir, file)].sort()]));
  now.contracts = contracts(definitions);
  if (option("--update-surface")) {
    writeFileSync(SURFACE, `${JSON.stringify({ codex: { version, ...now } }, null, 2)}\n`);
    console.log(`ok    Codex surface recorded for ${version}`);
    return 0;
  }
  const known = JSON.parse(readFileSync(SURFACE, "utf8")).codex;
  let problems = 0;
  for (const kind of new Set([...Object.keys(now), ...Object.keys(known).filter((key) => key !== "version")])) {
    const list = now[kind] ?? [];
    const before = new Set(known[kind] ?? []);
    const added = list.filter((name) => !before.has(name));
    const removed = [...before].filter((name) => !list.includes(name));
    for (const name of added) report(`NEW   Codex ${kind} ${name}: see whether Lunee should use it, then --update-surface`);
    for (const name of removed) report(`GONE  Codex ${kind} ${name}: check whether Lunee used it, then --update-surface`);
    if (!added.length && !removed.length) console.log(`ok    Codex ${kind}: ${list.length} entries (recorded for ${known.version})`);
    problems += added.length + removed.length;
  }
  return problems;
}

/** The program itself rather than a shell, so stopping it cannot leave Claude Code running. */
function executable(name) {
  if (process.platform !== "win32") return name;
  const found = run("where", [name]).split(/\r?\n/).map((line) => line.trim());
  return found.find((path) => path.toLowerCase().endsWith(".exe")) ?? found[0];
}

async function claudeModels(cwd) {
  const program = executable("claude");
  if (process.platform === "win32" && !/\.exe$/i.test(program)) {
    throw new Error(`Run the check with the native claude.exe; ${program} is a wrapper that could outlive the check`);
  }
  const child = spawn(program, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], {
    cwd,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(child, "exit");
  const timers = [];
  const after = (ms, value) => new Promise((resolve) => timers.push(setTimeout(() => resolve(value), ms)));
  try {
    const reply = new Promise((resolve) => {
      createInterface({ input: child.stdout }).on("line", (line) => {
        try {
          const message = JSON.parse(line);
          if (message.type === "control_response" && message.response?.request_id === "lunee-check") resolve(message.response.response);
        } catch {}
      });
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "lunee-check", request: { subtype: "initialize" } })}\n`);
    const initialize = await Promise.race([reply, after(60_000, null)]);
    if (!initialize) throw new Error("Claude Code did not answer initialize");
    return new Set((initialize.models ?? []).flatMap((model) => Object.keys(model)));
  } finally {
    child.stdin.end();
    const stopped = await Promise.race([exited.then(() => true), after(15_000, false)]);
    if (!stopped) {
      child.kill();
      await exited;
    }
    for (const timer of timers) clearTimeout(timer);
  }
}

async function claude() {
  const help = run("claude", ["--help"]);
  const flags = new Set([...help.matchAll(/^ {2}(?:-\w, )?(--[a-zA-Z0-9-]+)/gm)].map((match) => match[1]));
  console.log(`claude ${run("claude", ["--version"]).trim()}`);
  const cwd = mkdtempSync(join(tmpdir(), "lunee-claude-check-"));
  try {
    const flagProblems = compare("Claude flag", flags, CLAUDE_FLAGS);
    if (option("--no-claude-models")) return flagProblems;
    return flagProblems + compare("Claude model", await claudeModels(cwd), CLAUDE_MODEL_FIELDS);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

let problems = 0;
if (!only || only === "codex") problems += codex();
if (!only || only === "claude") problems += await claude();
if (jsonOut) {
  const markdown = problems
    ? [
        "## Native settings to decide",
        "",
        `\`scripts/check-native-options.mjs\` found **${problems}** change(s) in the latest Codex and Claude Code:`,
        "",
        ...findings.map((line) => `- \`${line.replace(/\s+/g, " ")}\``),
        "",
        "Decide how Lunee handles each one (see `docs/agents/codex-notes.md` and `claude-notes.md`), then record it in the script or with `--update-surface`.",
      ].join("\n")
    : "Codex and Claude Code offer nothing Lunee has not decided on.";
  writeFileSync(jsonOut, JSON.stringify({ hasDrift: problems > 0, count: problems, findings, markdown: `${markdown}\n` }, null, 2));
} else if (problems) {
  console.log(`\n${problems} native setting(s) need a decision. See docs/agents/codex-notes.md and claude-notes.md.`);
  process.exit(1);
}
