<p align="center">
  <img src="apps/desktop/icon.png" width="88" height="88" alt="Lunee icon">
</p>

<h1 align="center">Lunee</h1>

<p align="center">
  One lightweight native window for every coding agent, terminal and Git workflow on your machine.
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#supported-agents">Agents</a> ·
  <a href="#remote-access">Remote access</a> ·
  <a href="#build-from-source">Build</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

<p align="center">
  <strong>English</strong> ·
  <a href="docs/readme/README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-0.1.9-7c5cdb">
  <img alt="Rust" src="https://img.shields.io/badge/core-Rust-000000?logo=rust">
  <img alt="Tauri 2" src="https://img.shields.io/badge/desktop-Tauri%202-24C8DB?logo=tauri&logoColor=white">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
</p>

**Lunee** is a thin, fast desktop and headless web client for **26 built-in coding agents** — including **Claude Code**, **Codex**, **Antigravity**, **omp**, **Cursor**, **Gemini CLI**, **DeepSeek Harness**, **GitHub Copilot**, **OpenCode**, **Cline**, **Kiro**, **Devin**, **Qoder CN**, and more — plus any custom [Agent Client Protocol](https://agentclientprotocol.com) (ACP) command.

It launches the official agent binaries already installed on your machine, keeps all agent history read-only and searchable in one sidebar, and adds a clean workspace dock with **Files**, **Git** (including a staggered commit graph, branches, and PRs), and persistent **herdr-core** terminals.

## Features

- **Multi-agent sessions.** Optional per-thread mode where each member has a role and duty, and members hand off to each other by name with `@`. Handoffs ask for your confirmation by default (auto-handoff can be enabled), and automatic chains pause after 6 consecutive handoffs.
- **Delegated tasks.** Hand an independent task from a thread to another agent, optionally in a separate Git worktree; the result comes back to the thread once as a visible message naming its source.
- **Free split panes.** Show the tabs of one sidebar item side by side in split panes without creating extra copies of the conversation.
- **Archived.** A sidebar footer **Archived** button opens an archived-only list with filtering and one-click restore. Archived threads are read-only until restored, and archived threads are no longer listed in the normal sidebar.
- **Models and effort levels persist across restarts.** Each turn's model and thinking/effort level are remembered locally and restored on replay, including across thread ID changes and temporary listing gaps.
- **Unified agent client, zero clutter.** Runs native binaries directly with your existing sign-in, hooks, skills, custom providers, and MCP servers. All agents are **disabled by default** — enable only the ones you use in **Settings → Agents** (your existing local session history remains browsable either way).
- **Optional native system prompt.** Configure a global system prompt in settings when desired; Lunee passes it through each agent's own native flag where supported instead of prepending wrapper text to your messages.
- **Mixed agent & terminal tabs.** Open agent conversations and persistent terminal tabs side by side in the main tab bar. The new-workspace view lets you choose **Conversation** or **Terminal** (with an optional startup command). Terminal tabs automatically update their titles when an agent starts running inside them.
- **Persistent terminals powered by `herdr-core`.** Desktop release bundles include [`herdr-core`](https://herdr.dev) (`hc`, Apache-2.0) with a `portable-pty` fallback, so terminal sessions survive tab switches and reconnects and are cleaned up when you explicitly close the tab.
- **Multi-tab workspace dock (`Files | Git | Terminal`):**
  - **Files:** directory explorer, inline file viewer & editor with atomic writes and modification-time conflict checks, create/rename/duplicate/delete, and sandboxed HTML preview.
  - **Git → Changes:** switch between `uncommitted`, `all`, and `committed`; stage/unstage, commit/amend, pull/push/sync, stash, discard, unified/split diff, whitespace ignore, line wrap, inline review comments sent straight to the composer, **commit message generation** (user-triggered, fills the commit box without auto-committing; choose **Follow current thread** or a specific capable agent in **Settings → Threads**), and **conflict detection** with one-click visible handoff to the composer (`Use AI to resolve conflicts`).
  - **Git → Commit Graph:** compact single-line staggered SVG graph (up to 10 parallel colored lanes), merge rings, local/remote/tag pills with `+N` overflow, search filter, and a `⋯` action menu (detached checkout, create branch/tag, cherry-pick, revert, soft/mixed/hard reset, interactive rebase in terminal, merge, rebase, compare with `HEAD`, copy SHA/subject).
  - **Git → Branches:** create, search, switch (with optional auto-stash when dirty), merge, and delete (safely removing clean linked worktrees first).
  - **Git → PR:** native `gh` / `glab` status, PR/MR creation, and merge controls inside the Git panel.
- **Pinned projects & cross-tool history.** Pin workspace folders in the sidebar even before they have threads, search full transcripts across tools (including CJK), inspect linked child sessions, and open the raw protocol log drawer for any thread.
- **Light native runtime & clean data boundaries.** One Rust core + OS WebView (no Electron or bundled Node/Chromium). Lunee writes its own state under `~/.lunee` (`LUNEE_HOME` overrides), reads vendor stores read-only, never modifies your project files silently, and cleans up managed child processes on exit.
- **Usage limits & per-turn credits.** Click-to-open rate-limit popover in the composer and a bottom-left usage overview across agents — both with manual refresh. Reads account quota via native commands or read-only billing endpoints (including **Antigravity**, **Qoder CN**, and **CodeBuddy**), and shows native per-turn billed credits from **Qoder CN** and **CodeBuddy** transcripts.
- **Floating glass UI & Settings 2.0.** Three-pane frosted glass layout with rounded panels and gap resize handles, grouped Settings sidebar with search and 3-step glass strength, 4 paper + 4 vivid + 3 wallpaper glass themes, theme-synced commit graph & inline code accents, official recolored agent SVG icons, 8 UI languages, live host system metrics footer, optional offline voice input, and in-window remote host switching.
- **Direct ACP options, persistent images & session delete.** Automatically prepares options when opening a new thread with ACP agents, discards stale prepared sessions on manual refresh (updating model lists and available credit multipliers), persists user-sent images under `~/.lunee/attachments/sent/` across restarts (plus local-image hydration), and allows removing conversations from Lunee even when an agent offers no single-session delete command.
- **Cross-platform file drag-and-drop, pills & remote downloads.** Drag or pick any file (up to 50 MB) or image across macOS, Windows, and Linux in both browsers and remote desktop windows — including native drops from apps like Telegram, Mail, and Photos — with compact file pills in the composer and sent messages, cross-agent `ContentBlock::File` forwarding (Claude, Codex, and ACP), and right-click local downloads via `/api/workspace/download` using the native OS save dialog (including `.zip` and extensionless files).
- **Cross-device tab sync & reliability polish.** Syncs `tabGroups` across paired devices without clobbering existing groups, refreshes CodeBuddy quota at turn end, ships the lightened pale-gold Lunee icon, tightens 8-locale i18n, light-mode contrast and reduced-motion support, gzip-compresses embedded web assets, lazy-loads the terminal panel, and enforces `react-hooks/rules-of-hooks`.

## Supported agents

<p align="center">
  <img src="apps/web/src/assets/agents/claude.svg" width="28" height="28" alt="Claude Code">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/codex.svg" width="28" height="28" alt="Codex">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/antigravity.svg" width="28" height="28" alt="Antigravity">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/codebuddy.svg" width="28" height="28" alt="CodeBuddy">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/qoder.svg" width="28" height="28" alt="Qoder CN">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/gemini.svg" width="28" height="28" alt="Gemini CLI">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/cursor.svg" width="28" height="28" alt="Cursor">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/devin.svg" width="28" height="28" alt="Devin">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/kiro.svg" width="28" height="28" alt="Kiro">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/qwen-code.svg" width="28" height="28" alt="Qwen Code">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/deepseek.svg" width="28" height="28" alt="DeepSeek Harness">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/copilot.svg" width="28" height="28" alt="GitHub Copilot">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/cline.svg" width="28" height="28" alt="Cline">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/goose.svg" width="28" height="28" alt="Goose">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/grok.svg" width="28" height="28" alt="Grok">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/kilo.svg" width="28" height="28" alt="Kilo">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/amp.svg" width="28" height="28" alt="Amp">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/vibe.svg" width="28" height="28" alt="Mistral Vibe">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/trae.svg" width="28" height="28" alt="TRAE CLI">&nbsp;&nbsp;
  <img src="apps/web/src/assets/agents/rovo.svg" width="28" height="28" alt="Rovo CLI">
</p>

| Category | Agents | Integration |
|---|---|---|
| **Native** (2) | **Claude Code**, **Codex** | `claude -p` (`stream-json`), `codex app-server` |
| **Built-in ACP** (24) | **Antigravity**, **Devin**, **Kiro**, **Gemini CLI**, **OpenCode**, **Cursor**, **GitHub Copilot**, **Goose**, **Cline**, **Kimi Code**, **Qwen Code**, **Factory Droid**, **Amp**, **Auggie**, **Mistral Vibe**, **Kilo**, **Grok**, **DeepSeek Harness**, **CodeBuddy (WorkBuddy)**, **Pi**, **TRAE CLI**, **Rovo CLI**, **omp**, **Qoder CN** | Official ACP modes and community stdio ACP adapters |
| **Custom ACP** | Any stdio ACP command | Added in **Settings → Agents** |

Make sure any agent you want to launch is installed and signed in on the host machine.

## Remote access

Lunee and your agents run on the host computer or server — **no separate mobile app is required**. Open **Settings → Remote access** on the host and connect via QR code or pairing code:

| Mode | Best for | Highlights |
|---|---|---|
| **Local network** | Same trusted Wi-Fi | Instant QR pairing in any mobile or desktop browser |
| **Tailscale Serve** | Away from home / mobile data | Private HTTPS over your tailnet, home-screen install, push notifications, voice input |
| **HTTPS reverse proxy** | Custom domain / Linux server | Proxy to `127.0.0.1:47600` (`lunee serve --remote-url https://your-domain`) |

From another desktop running Lunee, you can also switch directly between local and remote hosts inside the same window via the host switcher in the sidebar footer.

See the full setup checklist in **[docs/remote.md](docs/remote.md)**.

## Headless server & CLI

Run the same core without a desktop window and open the UI in any browser:

```sh
lunee serve --open
```

Other CLI subcommands:

- `lunee agents` — list detected agents and binary paths
- `lunee threads` — list indexed sessions
- `lunee show <thread-id>` — inspect a session
- `lunee probe` — inspect agent capabilities

These work through the Lunee that is already running, so you or an agent can use them from any shell on the same computer:

- `lunee run <agent> "<prompt>"` — start an agent in the current folder (`--cwd` for another) and print its answer; `--no-wait` prints the thread ID instead
- `lunee send <thread-id> "<prompt>"` — send a follow-up and print the answer
- `lunee attach <thread-id>` — print a thread's current turn as it is written

To let one agent hand work to another, tell it about `lunee run`. The new session appears under the one that started it, and its approvals still come to you.

## Build from source

Requires stable Rust ([rust-toolchain.toml](rust-toolchain.toml), MSRV `1.88`), Node.js 24, and pnpm 10. See [docs/desktop.md](docs/desktop.md) for platform system packages.

```sh
# 1. Build the web UI (embedded into the Rust core)
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build

# 2. Build the headless CLI
cargo build --release -p lunee-cli --features claude,codex,acp,antigravity-store
./target/release/lunee serve --open

# Or build the desktop app with Tauri 2
cd apps/desktop
pnpm dlx @tauri-apps/cli build
```

### macOS DMG workflow

GitHub Actions includes a manual `macOS DMG` workflow ([`.github/workflows/macos-dmg.yml`](.github/workflows/macos-dmg.yml)) with an `arch` input (`arm64`, `x64`, or `both`). It builds the web UI, runs `system_metrics::tests`, fetches and SHA-256-verifies `herdr-core` as a sidecar binary, packages the `.app` / `.dmg`, verifies architecture and code signature, and uploads the artifact.

Because desktop releases are not yet signed with a commercial OS code-signing certificate:

- **macOS Gatekeeper:** if blocked as unverified, run `xattr -cr /Applications/Lunee.app`.
- **Windows SmartScreen:** click **More info** → **Run anyway**.

### Checks

```sh
pnpm --dir apps/web check:i18n
pnpm --dir apps/web typecheck
pnpm --dir apps/web test
pnpm --dir apps/web build
cargo test -p lunee-proto
cargo test --workspace
```

## Documentation

- [Remote access](docs/remote.md) — local Wi-Fi, Tailscale Serve, HTTPS reverse proxy, pairing boundaries
- [Architecture](docs/ARCHITECTURE.md) — core design, storage layout, data boundaries
- [WebSocket / RPC API](docs/API.md) — wire protocol contract
- [Desktop shell](docs/desktop.md) — Tauri 2 build, packaging, and icons
- [Security policy](SECURITY.md) — data boundaries, redaction rules, vulnerability reporting
- [Contributing](CONTRIBUTING.md) — development workflow and guidelines
- [Third-party notices](THIRD_PARTY_NOTICES.md) — bundled `herdr-core` license information

## Built-in wallpaper glass themes

<table>
  <tr>
    <td align="center"><img src="apps/web/src/assets/wallpapers/sunset.webp" width="260" alt="Sunset Glass"><br><sub>Sunset Glass</sub></td>
    <td align="center"><img src="apps/web/src/assets/wallpapers/fjord.webp" width="260" alt="Fjord Mist"><br><sub>Fjord Mist</sub></td>
    <td align="center"><img src="apps/web/src/assets/wallpapers/aurora.webp" width="260" alt="Aurora Glass"><br><sub>Aurora Glass</sub></td>
  </tr>
</table>

## Acknowledgements

- [Agent Client Protocol](https://agentclientprotocol.com) — unified stdio protocol across coding agents.
- [herdr-core](https://herdr.dev) — persistent terminal sidecar bundled with desktop releases (Apache-2.0; includes `libghostty-vt` under MIT and `simdutf` under MIT / Apache-2.0).
- [`@lobehub/icons-static-svg`](https://github.com/lobehub/lobe-icons) (MIT) and [Simple Icons](https://simpleicons.org) (CC0) — source vector marks used to identify each agent.
- MIT-licensed base UI/utility modules adapted from [T3 Code](https://github.com/pingdotgg/t3code) (T3 themes were removed in 0.1.5; remaining MIT notices are kept in [apps/web/THIRD_PARTY_NOTICES.md](apps/web/THIRD_PARTY_NOTICES.md)).

## License

[MIT](LICENSE)
