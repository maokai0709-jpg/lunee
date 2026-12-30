# Lunee: instructions for coding agents

Lunee is a lightweight, clean, unified workspace client for native coding agents already installed on the user's machine (Claude Code, Codex, built-in ACP presets such as Antigravity, Devin, and Kiro, plus custom ACP commands). It starts the official, unmodified agent binaries, shows their sessions in one interface modelled on T3 Code, and adds a focused workspace dock for files, Git/PR, and persistent terminals plus multi-tab conversations. It is never an agent harness and not a full IDE.

Read `docs/ARCHITECTURE.md` before changing the core, `docs/API.md` before touching the UI protocol, and `docs/DESIGN.md` before adding features or changing the UI.

## Product rules (never break these)

1. **No hidden injection.** What the user typed is what the agent receives. Never add hidden system prompts, developer instructions, skills, MCP servers, tools, wrapper text, or replayed history. The one prompt Lunee adds is the optional global system prompt the user configures in Settings → Agents and that an agent's own native switch supports; it is passed only through that native flag and never prepended to the user's message. Model, mode, and thinking-level choices are passed only through the agent's own switches, and only when the user changed them. (Client-side input helpers like voice transcription, draft restore, or Git conflict handoff fill the composer visibly before sending.) The only side requests Lunee writes itself are (a) the automatic title the user can turn on in Settings → Threads (off by default) and (b) the user-triggered Git commit message generator in the Changes panel (reads bounded diff, never enters the conversation, only fills the commit input box, never auto-commits). Each runs through the agent's own isolated interface, with its cost or scope clear. The result of a task the user delegated from a thread goes back to that thread once, as a visible message that names its source; the page says so before the task is sent.
2. **Native data sovereignty.** Each agent owns its own data. Lunee writes its own state only under `~/.lunee` (`LUNEE_HOME` overrides it) and in the folders the user picks in Settings → Storage for quick chats and voice models. Lunee itself never creates, modifies, or deletes anything under `~/.claude`, `~/.codex`, `~/.gemini`, `~/.agents`, Devin's config directories, or other tools' stores; it opens their SQLite files read-only and never checkpoints their WAL. A session-management action the user explicitly starts (such as rename or delete) goes through the agent's own official interface when available, and states its scope before it runs. When an agent offers no official delete interface, Lunee lets the user remove the conversation from Lunee by marking it deleted under `~/.lunee` (without modifying the agent's own store). When an agent exposes no passive options API, Lunee may open a native session to read its options and reuse that prepared session for the user's first message (closing or deleting it when unused if the agent supports `close`/`delete`). Never silently write hidden files or config into a project workspace — only explicit, user-triggered workspace actions (creating, editing, renaming or deleting files, and Git operations) may touch the workspace, leaving no Lunee residue. (The agents themselves keep writing their own sessions and logs; that is native behaviour.)
3. **Native runtimes only.** Launch the official agent binaries found on the machine. Never download an agent binary. Never read, copy, forward, or store credentials, except for read-only account quota queries when an agent offers no read-only CLI quota command (for example CodeBuddy): Lunee may read its local sign-in file strictly in memory for a single read-only request to that agent's own official billing/quota endpoint, and must never persist, log, or forward the credential anywhere. Sign-in always happens inside the agent's own flow. **Paired devices are fully trusted:** a remote client has the same host access as the local desktop, including the whole file system, terminals, host management, and unmasked agent `env` values. Those values go only to authenticated paired clients and are never logged or sent anywhere else. Pairing is the security boundary, so the UI must state this scope, and that a plain-HTTP address carries it unencrypted, before a device is paired. (Optional client-side extras such as offline voice models live under `~/.lunee` or the folder the user picks for them, stay zero-download by default, and are installed or removed only when requested by the user.)
4. **No orphans.** Every managed child process dies when Lunee exits (Windows Job Object; Unix process group and descendant watchdog). While running, warn and ask for confirmation before releasing a session or quitting if active background work is detected rather than silently killing it.
5. **Light — in runtime and scope.** One Rust process, system WebView; no Node, Electron, or bundled browser at runtime. Idle agent processes are released and resumed on demand. Stay light in product scope too: Lunee is a focused workspace client for conversation, approvals, history, diff inspection, private remote access, and a bounded workspace dock (files, Git/PR, persistent terminals). Do not turn it into a full IDE, a general-purpose code editor, a workflow or schedule orchestrator, or a second terminal app; hand deep editing and complex terminal work off to external tools. Agents may hand work to each other through the `lunee` command when the user tells them to, and the user can delegate a task from a thread; Lunee never assigns work itself. Free split panes show the tabs of one sidebar item side by side. Keep the dock purposeful: file browsing/preview and small edits, Git/PR workflows, and persistent terminal tabs.
6. **Capability-driven, not privileged.** The UI skeleton, slot order, and interaction rules treat every agent equally — no agent gets artificial restrictions or proprietary favoritism. When an agent's native protocol exposes a useful capability (rate limits, mid-turn steering, fork, multi-dimensional permissions), surface it through unified capability slots rather than hiding native value or building bespoke one-off UIs.
7. **Progressive disclosure.** The primary interface surfaces only user intent, items needing human action, and final answers. Intermediate reasoning, tool logs, code diffs, linked child sessions, internal or automated sessions, and raw protocol traffic stay collapsed or inside on-demand drawers by default — nothing is hidden from inspection, and nothing competes with the conversation.
8. **Bounded, visible data.** Everything Lunee stores has a reason, an upper bound or a cleanup trigger, and shows up in Settings → Storage. Diagnostics never grow without limit, Lunee's own records of a native session go away when that session does, and neither cleanup nor uninstalling ever removes the user's work files.
9. **No silent failure.** When a native capability cannot be read, the history index cannot open, a draft cannot be kept, or input will not do what it looks like (an unrecognised `/command` that would go out as text), the user sees it. A failed read is never presented as the agent not supporting something.

## Design & anti-bloat discipline

Every feature or UI change must protect the whole product from incremental bloat and drift. See `docs/DESIGN.md` for details.

- **Decision hierarchy:** (1) the product rules above, then (2) T3 Code and Paseo as concrete UI/UX references when a checkout is available, then (3) the specific feature request.
- **Check the references before designing UI:** For layout, button placement, controls, interaction hierarchy, and settings grouping, inspect the available T3 Code and Paseo reference checkouts first and follow their structure by default. Never copy anything that breaks Lunee's product rules (prompt/MCP injection, heavy Electron/Node runtime, agent-specific privilege, bloated harness-only tabs) and never copy their names, trademarks, or logos.
- **No dumping into existing buckets:** Never lazily append controls into the composer bar or the "General" settings section. Prefer sensible defaults over new toggles; split a dedicated settings section once a sub-domain has more than ~2 related settings or a section feels crowded.
- **Guard the whole, not just the diff:** Before implementing, check whether the change makes the surrounding surface awkward or inconsistent across agents, and tidy the affected structure instead of stacking patches. If a user request risks bloating or drifting Lunee away from its philosophy, speak up plainly and propose a cleaner alternative before coding.
- **Single state authority, no whack-a-mole flags:** Keep shared state rules (such as live/idle/offline, archived, unread, or notification eligibility) in one canonical helper rather than scattering ad-hoc boolean checks across components, and put per-agent differences into capability or preset metadata rather than branching on specific agent IDs in shared UI or core logic. Cover the full state matrix in tests when changing state transitions.
- **Prefer subtraction and reuse over new layers:** Review and fix passes should remove or consolidate duplicate state, locks, menus, and notices rather than stacking new protocol events, flags, or banners. Never add a new event, lock, setting, or inline composer notice when an existing mechanism covers the boundary.
- **Test defaults and neighbors on UI changes:** Beyond testing the new input or state, verify default values (including decimals like `15.5px`), empty states, narrow widths, and adjacent controls in real rendered views so one fix does not clip or break another.

## Layout

- `crates/lunee-proto`: wire contract (Rust types, TypeScript bindings generated by `cargo test -p lunee-proto`). Owned by the orchestrator: workers must not edit it silently, and must propose a contract change rather than hardcoding UI workarounds when a clean fix requires protocol support.
- `crates/lunee-core`: agent adapters, session manager, history readers, linking, index, HTTP/WebSocket server, workspace files and Git/PR, persistent terminals, system metrics.
- `crates/lunee-cli`: the `lunee` binary (`lunee serve`, `lunee probe`, ...).
- `apps/web`: React UI (Vite, Tailwind 4, Base UI). Built output is embedded in the core.
- `apps/desktop`: Tauri 2 shell, including remote-window host switching and native window badges.
- `docs/`: architecture, API, protocol notes per agent.

## Commands

- Rust: `cargo fmt --all`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace`.
- Web: `pnpm --dir apps/web install`, `pnpm --dir apps/web typecheck`, `pnpm --dir apps/web build`, `pnpm --dir apps/web dev`.
- Release CLI: `scripts/build-cli.sh` (always builds with `--features claude,codex,acp,antigravity-store`; the CLI features default off, so a bare `cargo build -p lunee-cli` produces a binary without built-in agents).
- Deploy CLI service: `scripts/deploy-lunee.sh` (web typecheck/build, feature-safe release build, backup, install, systemd user restart, health check, rollback on failure).
- Native settings: `node scripts/check-native-options.mjs` after Codex or Claude Code updates and before a release. It reads their schema, help and model list without sending a prompt, and fails on any setting or Codex method Lunee has not decided on (`--update-surface` records the Codex methods once decided). `.github/workflows/native-drift.yml` runs it weekly against the latest releases.
- If cargo is not on `PATH`, add `~/.cargo/bin`.

## Conventions

- English in code, comments, docs and commit messages. Non-English only in localized READMEs (`docs/readme/`) and UI translations (`apps/web/src/i18n/`).
- Promptly clean up unused build artifacts when doing so will not disrupt development. Keep active builds and binaries in use.
- No comments unless the code cannot show why.
- Handle errors at real boundaries; do not wrap every line.
- New dependencies: add with `cargo add` / `pnpm add`, prefer versions published more than 7 days ago, keep the tree small. The core must stay light.
- Commits: small, imperative subject line, no AI attribution. Push to `origin/main` only in the primary session when authorized by the owner; never create tags, publish GitHub Releases, or add remotes unless explicitly asked. Delegated workers never commit or push.
- Tests that need a live agent are `#[ignore]` and are run on purpose, never in the default test run. Default tests use the fake agents in `crates/lunee-core/tests/fixtures`.

## Live agents on the development machine

- Binaries are found the way the app finds them (`lunee agents` shows the paths). Override with `LUNEE_ACP_DEVIN` and the settings file when a test needs a specific binary.
- Live tests spend the owner's quota. Keep prompts tiny (for example: reply with one word), use the cheapest model, and do not loop.
- Subscriptions have small quotas: at most a handful of short live prompts per task.
- `devin acp` must be started with `--process-model in-process` in tests so no daemon is left behind. It needs the ACP `authenticate` call (`devin-browser`) in every new process; that opens a browser tab and completes by itself.
- Never run agents with permission-bypass flags against anything but a scratch directory under `.orchestra/`.

## When you are called non-interactively by the orchestrator

- Do not read, update, commit or push `~/ai-memory`; the orchestrator keeps the records.
- Do not call other agent CLIs as helpers. Starting them to test Lunee's adapters is the job; delegating your work to them is not.
- Stay inside the task. If a clean root-cause fix needs a `lunee-proto` or cross-layer change outside your scope, stop and propose it rather than shipping a local special-case workaround.
- Finish with a short report: what changed, what you ran and its result, what you could not verify, open questions.
