<p align="center">
  <img src="../../apps/desktop/icon.png" width="88" height="88" alt="Lunee 图标">
</p>

<h1 align="center">Lunee</h1>

<p align="center">
  用一个轻量原生窗口，统一管理本机所有编码 Agent、终端与 Git 工作流。
</p>

<p align="center">
  <a href="#功能亮点">功能亮点</a> ·
  <a href="#支持的-agent">Agent</a> ·
  <a href="#远程访问">远程访问</a> ·
  <a href="#从源码构建">构建</a> ·
  <a href="../ARCHITECTURE.md">架构</a>
</p>

<p align="center">
  <a href="../../README.md">English</a> ·
  <strong>简体中文</strong>
</p>

<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-0.1.9-7c5cdb">
  <img alt="Rust" src="https://img.shields.io/badge/core-Rust-000000?logo=rust">
  <img alt="Tauri 2" src="https://img.shields.io/badge/desktop-Tauri%202-24C8DB?logo=tauri&logoColor=white">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue">
</p>

**Lunee** 是一个轻量、快速的桌面端与无头 Web 客户端，内置 **26 个编码 Agent**——包括 **Claude Code**、**Codex**、**Antigravity**、**omp**、**Cursor**、**Gemini CLI**、**DeepSeek Harness**、**GitHub Copilot**、**OpenCode**、**Cline**、**Kiro**、**Devin**、**Qoder CN** 等——并支持任意自定义 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）命令。

它直接启动本机已安装的官方 Agent 二进制文件，在同一侧边栏以只读方式索引和搜索历史会话，并内置包含 **文件**、**Git**（含错落提交图、分支与 PR）和持久化 **`herdr-core` 终端** 的多标签工作区。

## 功能亮点

- **多 Agent 会话。** 可选的单会话多成员模式：每个成员有角色与职责，成员之间通过 `@` 交接。默认每次交接先经你确认（可开启自动交接），连续自动交接满 6 次后暂停。
- **委派任务。** 从当前会话把独立任务委派给另一个 Agent，可选用独立的 Git worktree；结果会作为一条标明来源的消息自动发回原会话。
- **自由分屏。** 同一侧栏项目下的多个标签页可以并排分屏显示，无需复制会话。
- **已归档。** 侧栏底部的 **已归档** 按钮打开仅含归档会话的列表，支持筛选和一键恢复。归档会话只读、恢复后才能继续，且不再出现在正常会话列表中。
- **重启后保留。** 每轮使用的模型与思考强度会本地记忆并在重开时恢复，换编号或列表暂时漏报也不会丢失。
- **统一入口，默认克制。** 直接使用你本机已有的登录态、hooks、skills、自定义网关与 MCP 服务启动原生 Agent。所有 Agent **默认关闭**，按需在 **设置 → Agent** 中手动开启（不影响浏览已有历史会话）。
- **可选原生系统提示词。** 支持在设置中配置全局系统提示词，并通过各 Agent 的原生参数传入（而非把包装文案拼接到用户消息里）。
- **对话与终端混排标签页。** 主标签栏支持并排多开 Agent 对话与持久化终端 Tab；新建工作区时可选择 **对话** 或 **终端**（支持填写初始启动命令）。终端内运行 Agent 时，标签标题会自动更新。
- **`herdr-core` 持久化终端。** 桌面端发布包内置 [`herdr-core`](https://herdr.dev)（`hc`，Apache-2.0），并以 `portable-pty` 作为回退；终端会话在切换标签页和重连后继续保持，显式关闭标签页时清理进程。
- **右侧多标签工作区（`文件 | Git | 终端`）：**
  - **文件：** 目录树浏览、内联查看与编辑（原子写入与修改时间冲突检测）、新建/重命名/复制/删除，以及沙盒 HTML 预览。
  - **Git → 更改：** 支持 `未提交` / `全部` / `已提交` 切换，暂存/取消暂存、提交/追加提交、拉取/推送/同步、Stash、放弃更改、Unified/Split Diff、忽略空白、自动换行、可直接发回输入框的行内 Review 评论，**一键生成 Commit 信息**（仅用户点击触发、只回填输入框不自动提交，可在 **设置 → 对话** 中选择 **跟随当前对话** 或指定支持该能力的 Agent），以及**冲突检测与一键「用 AI 解决冲突」**（将冲突文件可见填入输入框）。
  - **Git → 提交图：** 紧凑单行错落 SVG 提交图（最多 10 条彩色并行泳道）、合并双环节点、本地/远端/标签彩色胶囊与 `+N` 折叠、关键词筛选，以及右侧 `⋯` 菜单（分离头指针检出、创建分支/标签、拣选、还原、软/混合/硬重置、在终端发起交互式变基、合并、变基、与 `HEAD` 比较、复制哈希/标题）。
  - **Git → 分支：** 新建、搜索、切换（工作区有改动时可一键自动 Stash 后切换）、合并、删除（会先安全移除干净的关联 worktree）。
  - **Git → PR：** 集成原生 `gh` / `glab`，查看 PR/MR 状态、创建与合并。
- **固定项目与跨工具历史。** 添加并固定项目目录，即使暂无会话也不会消失；支持跨工具全文检索（含中文）、查看关联子会话以及任意会话的原始通信日志。
- **轻量原生与清晰数据边界。** 单一 Rust 核心 + 系统 WebView（无 Electron、无内置 Node/Chromium）。Lunee 自身数据仅写入 `~/.lunee`（可用 `LUNEE_HOME` 覆盖），其他工具的数据只读访问，不污染项目目录，退出时清理受管子进程。
- **用量限额与每轮积分。** 输入框限额弹窗与左下角多 Agent 用量总览均支持点击打开和手动刷新；支持 **Antigravity**、**Qoder CN**、**CodeBuddy** 账号额度读取，并从 **Qoder CN** / **CodeBuddy** 原生会话记录提取每轮实际扣费积分。
- **悬浮玻璃 UI 与设置 2.0。** 三栏圆角毛玻璃悬浮布局与间隙拖动条、左侧分组搜索设置导航与 3 档玻璃通透度切换、4 套素纸 + 4 套鲜活 + 3 套壁纸玻璃主题、提交图与行内代码跟随主题色、官方矢量重构彩色 Agent 图标、8 种界面语言、底部主机系统资源监控、可选离线语音输入与窗口内远程主机切换。
- **ACP 选项直出、图片持久化与通用删除。** 新建 ACP 会话自动准备选项（取消「首条消息后才能查看」限制），手动刷新丢弃旧准备会话并同步更新模型与可用积分倍率；用户发送图片统一持久化至 `~/.lunee/attachments/sent/`（跨重启保留，并支持本地图片魔数校验内联）；无单条删除接口的 Agent 也支持在 Lunee 内永久移除并说明范围。
- **跨平台文件拖放、文件胶囊与远程下载。** 支持 macOS / Windows / Linux 任意端在浏览器与远程桌面窗口直接拖入或选择图片与任意文件（单文件上限 50 MB，放行 WebView 原生拖放以兼容 Telegram / Mail / 照片等应用，含文件夹拦截与防导航保护）；输入框与已发送消息均以紧凑文件胶囊展示（悬停查看完整路径，支持纯文件发送），并统一向 Claude、Codex 与 ACP 转发 `ContentBlock::File`；远程文件引用支持右键「下载到本地」（流式 `/api/workspace/download`，桌面端本地与远程窗口均弹系统保存对话框，支持 `.zip` 及通用/无后缀文件）。
- **跨设备标签同步与可靠性打磨。** 配对设备间共享 `tabGroups` 且不相互覆盖；CodeBuddy 回合结束后自动刷新积分；更新浅金色 Lunee 应用图标；补齐 8 种语言 i18n（含硬编码 CJK 检查）、浅色模式 WCAG AA 对比度与减少动态效果支持、内嵌静态资源 gzip 预压缩、终端面板懒加载以及 ESLint `react-hooks/rules-of-hooks` 检查。

## 支持的 Agent

<p align="center">
  <img src="../../apps/web/src/assets/agents/claude.svg" width="28" height="28" alt="Claude Code">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/codex.svg" width="28" height="28" alt="Codex">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/antigravity.svg" width="28" height="28" alt="Antigravity">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/codebuddy.svg" width="28" height="28" alt="CodeBuddy">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/qoder.svg" width="28" height="28" alt="Qoder CN">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/gemini.svg" width="28" height="28" alt="Gemini CLI">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/cursor.svg" width="28" height="28" alt="Cursor">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/devin.svg" width="28" height="28" alt="Devin">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/kiro.svg" width="28" height="28" alt="Kiro">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/qwen-code.svg" width="28" height="28" alt="Qwen Code">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/deepseek.svg" width="28" height="28" alt="DeepSeek Harness">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/copilot.svg" width="28" height="28" alt="GitHub Copilot">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/cline.svg" width="28" height="28" alt="Cline">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/goose.svg" width="28" height="28" alt="Goose">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/grok.svg" width="28" height="28" alt="Grok">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/kilo.svg" width="28" height="28" alt="Kilo">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/amp.svg" width="28" height="28" alt="Amp">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/vibe.svg" width="28" height="28" alt="Mistral Vibe">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/trae.svg" width="28" height="28" alt="TRAE CLI">&nbsp;&nbsp;
  <img src="../../apps/web/src/assets/agents/rovo.svg" width="28" height="28" alt="Rovo CLI">
</p>

| 分类 | Agent | 接入方式 |
|---|---|---|
| **原生**（2） | **Claude Code**、**Codex** | `claude -p`（`stream-json`）、`codex app-server` |
| **内置 ACP**（24） | **Antigravity**、**Devin**、**Kiro**、**Gemini CLI**、**OpenCode**、**Cursor**、**GitHub Copilot**、**Goose**、**Cline**、**Kimi Code**、**Qwen Code**、**Factory Droid**、**Amp**、**Auggie**、**Mistral Vibe**、**Kilo**、**Grok**、**DeepSeek Harness**、**CodeBuddy (WorkBuddy)**、**Pi**、**TRAE CLI**、**Rovo CLI**、**omp**、**Qoder CN** | 官方 ACP 模式与社区 stdio ACP 适配器 |
| **自定义 ACP** | 任意 stdio ACP 命令 | 在 **设置 → Agent** 中添加 |

使用前请确保对应 Agent 已在宿主机安装并完成登录。

## 远程访问

Lunee 和编码 Agent 运行在宿主机或服务器上，**手机端无需单独下载原生 App**。在宿主机打开 **设置 → 远程访问**，通过二维码或配对码连接：

| 模式 | 适用场景 | 特点 |
|---|---|---|
| **局域网** | 同一可信 Wi-Fi | 扫码即可在手机或电脑浏览器中配对使用 |
| **Tailscale Serve** | 外出 / 移动网络 | 私有 tailnet HTTPS，支持添加到主屏幕、推送通知与语音输入 |
| **HTTPS 反向代理** | 自有域名 / Linux 服务器 | 反向代理至 `127.0.0.1:47600`（`lunee serve --remote-url https://your-domain`） |

在另一台安装 Lunee 桌面端的电脑上，也可通过侧边栏底部的主机切换器在同一窗口内切换本机与远程主机。

完整配置说明见 **[docs/remote.md](../remote.md)**。

## 无头服务与 CLI

不打开桌面窗口，直接启动核心并在浏览器中访问：

```sh
lunee serve --open
```

常用子命令：

- `lunee agents` — 查看检测到的 Agent 及二进制路径
- `lunee threads` — 列出已索引的会话
- `lunee show <thread-id>` — 查看指定会话详情
- `lunee probe` — 探测 Agent 能力

这些命令通过本机正在运行的 Lunee 执行，你和 Agent 都可以在同一台电脑的任何终端里使用：

- `lunee run <agent> "<prompt>"` — 在当前文件夹启动一个 Agent 并打印回答（可用 `--cwd` 指定其他目录）；加 `--no-wait` 则直接打印会话 ID 而不等待
- `lunee send <thread-id> "<prompt>"` — 向指定会话发送后续消息并打印回答
- `lunee attach <thread-id>` — 实时查看指定会话当前正在输出的回复

要让一个 Agent 把活交给另一个 Agent，告诉它用 `lunee run`。新会话会列在发起它的会话下面，审批仍然由你处理。

## 从源码构建

需要稳定版 Rust（[rust-toolchain.toml](../../rust-toolchain.toml)，MSRV `1.88`）、Node.js 24 和 pnpm 10。Linux 系统依赖见 [docs/desktop.md](../desktop.md)。

```sh
# 1. 构建前端（构建时内嵌到 Rust 核心中）
pnpm --dir apps/web install --frozen-lockfile
pnpm --dir apps/web build

# 2. 构建无头 CLI
cargo build --release -p lunee-cli --features claude,codex,acp,antigravity-store
./target/release/lunee serve --open

# 或使用 Tauri 2 构建桌面应用
cd apps/desktop
pnpm dlx @tauri-apps/cli build
```

### macOS DMG 打包工作流

仓库内置手动触发的 `macOS DMG` 工作流（[`.github/workflows/macos-dmg.yml`](../../.github/workflows/macos-dmg.yml)），支持选择 `arch`（`arm64` / `x64` / `both`）。流程包括构建前端、运行 `system_metrics::tests`、下载并 SHA-256 校验 `herdr-core` 侧车、打包 `.app` / `.dmg`、校验架构与签名并上传产物。

由于桌面包暂未使用商业系统代码签名证书：

- **macOS Gatekeeper：** 如提示未验证，可执行 `xattr -cr /Applications/Lunee.app`。
- **Windows SmartScreen：** 点击 **更多信息** → **仍要运行**。

### 常用检查

```sh
pnpm --dir apps/web check:i18n
pnpm --dir apps/web typecheck
pnpm --dir apps/web test
pnpm --dir apps/web build
cargo test -p lunee-proto
cargo test --workspace
```

## 文档

- [远程访问](../remote.md) — 局域网、Tailscale Serve、HTTPS 反向代理与配对边界
- [架构说明](../ARCHITECTURE.md) — 核心设计、存储布局与数据边界
- [WebSocket / RPC API](../API.md) — 前后端通信协议
- [桌面端说明](../desktop.md) — Tauri 2 构建、打包与图标
- [安全策略](../../SECURITY.md) — 数据边界、脱敏规则与漏洞反馈
- [贡献指南](../../CONTRIBUTING.md) — 开发流程与约定
- [第三方许可说明](../../THIRD_PARTY_NOTICES.md) — 内置 `herdr-core` 许可信息

## 内置壁纸玻璃主题

<table>
  <tr>
    <td align="center"><img src="../../apps/web/src/assets/wallpapers/sunset.webp" width="260" alt="日落玻璃"><br><sub>日落玻璃 / Sunset Glass</sub></td>
    <td align="center"><img src="../../apps/web/src/assets/wallpapers/fjord.webp" width="260" alt="峡湾薄雾"><br><sub>峡湾薄雾 / Fjord Mist</sub></td>
    <td align="center"><img src="../../apps/web/src/assets/wallpapers/aurora.webp" width="260" alt="极光玻璃"><br><sub>极光玻璃 / Aurora Glass</sub></td>
  </tr>
</table>

## 致谢

- [Agent Client Protocol](https://agentclientprotocol.com) — 跨编码 Agent 的统一 stdio 协议。
- [herdr-core](https://herdr.dev) — 桌面端内置的持久化终端侧车（Apache-2.0，包含 MIT 的 `libghostty-vt` 与 MIT / Apache-2.0 的 `simdutf`）。
- [`@lobehub/icons-static-svg`](https://github.com/lobehub/lobe-icons)（MIT）与 [Simple Icons](https://simpleicons.org)（CC0）— 用于标识各 Agent 的矢量图标来源。
- 少量 MIT 许可的基础 UI / 工具代码来源于 [T3 Code](https://github.com/pingdotgg/t3code)（T3 主题已在 0.1.5 全部移除；对应 MIT 许可声明仍依法保留于 [apps/web/THIRD_PARTY_NOTICES.md](../../apps/web/THIRD_PARTY_NOTICES.md)）。

## 许可证

[MIT](../../LICENSE)
