<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="Antigravity Provider + icon">
</p>

<h1 align="center">Antigravity Provider +</h1>

<p align="center">
  Use Google Antigravity CLI in BB with built-in 5h and 7d quota tracking, reload-safe instructions, native Auto and <code>/plan</code>, question cards, thread forking, manual <code>/compact</code>, per-model reasoning, and a live <code>/swarm</code> board.
</p>

<p align="center">
  <a href="https://github.com/tymshe/bb-plugin-antigravity-plus/actions/workflows/checks.yml"><img src="https://github.com/tymshe/bb-plugin-antigravity-plus/actions/workflows/checks.yml/badge.svg" alt="CI checks"></a>
  <a href="https://github.com/tymshe/bb-plugin-antigravity-plus/releases/latest"><img src="https://img.shields.io/github/v/release/tymshe/bb-plugin-antigravity-plus" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#quick-install">Quick install</a> &middot;
  <a href="#screenshots">Screenshots</a> &middot;
  <a href="#why-use-this-instead-of-bbs-built-in-acp">Comparison</a> &middot;
  <a href="#what-you-get">What you get</a> &middot;
  <a href="#modes-permissions-and-settings">Settings</a> &middot;
  <a href="docs/FEATURES.md">Capabilities</a> &middot;
  <a href="SECURITY.md">Security</a>
</p>

---

**Antigravity Provider +** (`antigravity-plus`) runs on your existing [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli) (`agy`) subscription and login, adding native BB workflow controls and built-in quota tracking beyond a manual ACP setup. No extra API keys or custom ACP JSON required.

Verified on macOS (`agy 1.5.20`, BB Desktop), Linux (`agy 1.5.14`), and Windows (`agy 1.5.1+`). Installs side by side under `antigravity-plus` without touching existing Antigravity threads.

## Quick install

```sh
bb plugin install antigravity-plus
```

Requires BB `0.50+`, Node.js `22+`, and Antigravity CLI `1.5.0+` (`1.5.4+` for Auto, `1.5.14+` for `/compact`, `1.5.18+` for `ask_question` cards) signed in on the target host (`agy acp --login`). See [Getting started](#getting-started) for full setup and remote hosts.

## Screenshots

<p align="center">
  <img src="assets/screenshots/thread-workflow.png" width="520" alt="Antigravity Provider + thread workflow, compaction, and live model picker in BB">
  <br>
  <sub>Active Antigravity thread with native <code>/compact</code> status, a live model and reasoning picker, and <strong>Approve for me</strong> (Auto) permissions.</sub>
</p>

<table>
  <tr>
    <td align="center" width="33%">
      <a href="assets/screenshots/usage.png"><img src="assets/screenshots/usage.png" alt="Built-in 5-hour and 7-day quota tracking in BB"></a>
      <br><sub><strong>5h and 7d quota tracking</strong></sub>
    </td>
    <td align="center" width="33%">
      <a href="assets/screenshots/swarm-board.png"><img src="assets/screenshots/swarm-board.png" alt="Live Swarm board tab and composer pill in BB"></a>
      <br><sub><strong>Live <code>/swarm</code> board and pill</strong></sub>
    </td>
    <td align="center" width="33%">
      <a href="assets/screenshots/settings.png"><img src="assets/screenshots/settings.png" alt="Plain-English Antigravity Provider + settings in BB"></a>
      <br><sub><strong>Safety and sandbox settings</strong></sub>
    </td>
  </tr>
</table>

<p align="center"><sub>Click any screenshot to inspect full size.</sub></p>

## Why use this instead of BB's built-in ACP

| Capability | Built-in ACP | Antigravity Provider + |
| :--- | :--- | :--- |
| **Instructions across reloads** | ❌ Lost on reload | ✅ Reapplied on every load and resume |
| **5h and 7d quota tracking** | ❌ Not shown | ✅ Built into BB's Usage dashboard |
| **Thread forking** | ❌ Unavailable | ✅ Fork at latest message (native pass-through when CLI adds it) |
| **Manual and auto `/compact`** | ❌ Unavailable | ✅ Native `/compact` plus **Compacted context** timeline cards |
| **Per-model reasoning** | ⚠️ Coarse subset | ✅ Full model ladder (including `xhigh` and `max` where supported) |
| **Work modes and BB tools** | ⚠️ Raw ACP modes, prompts on every BB tool | ✅ BB's `/plan` action, native Auto, and prompt-free `bb-bridge` tools |
| **Account switching** | ❌ Loaded workers keep old login | ✅ Automatic worker and quota reload on `agy acp --login` without losing history |
| **Command cards and safety** | ⚠️ Raw shell strings, no escape guard | ✅ Plain-English summaries, **Outside of sandbox** badges, sandbox-only auto-approve |
| **Live `/swarm` board** | ❌ Terminal-only `alt+s` hint | ✅ Native **Swarm** panel tab, composer pill, and readable swarm cards |
| **Background tasks and skills** | ❌ Silent until done | ✅ Live background banners across restarts, BB subagent option, user and workspace skills |
| **CLI install and updates** | ❌ Manual CLI management | ✅ Zero-token sign-in check, **Settings -> Updates**, and one-click Install / Update |
| **Session isolation** | ⚠️ Shared CLI worker | ✅ One worker per thread, custom profiles, plugin-reload survival, macOS BB Desktop fix |

## What you get

### Reload-safe instructions and built-in quota tracking

- **Instructions that survive reloads and stay current.** Moves BB's `<system_instructions>` block into Antigravity's native system prompt channel (`_meta.antigravity.systemPrompt.append`) and refreshes current BB instructions and skills on every `thread/resume` and `thread/fork` (including older pre-proxy threads).
- **Built-in 5-hour and 7-day quota tracking.** Reports `Gemini` and `Claude/GPT` usage windows and reset times directly in BB's Usage dashboard through `provider/usage` and `provider-usage.v1`.
- **Switch Google accounts without losing thread history.** After running `/logout` in `agy` and `agy acp --login` with another Google account in the same profile, the host automatically detects the `<appDataDir>/cache/acp-auth-state.json` metadata change (via `stat` only, without reading contents or credentials), invalidates the usage cache, and rebuilds already-loaded `agy acp` workers on their next turn while restoring existing conversations and pinning in-flight turns and steers. Restore failures refuse empty-session fallback. For non-ACP sign-ins or manual reloads, run `bb antigravity-plus reload-auth` (optionally `--host <id-or-name>`, inspect with `bb antigravity-plus status`).
- **Automatic retry when a quota runs out.** When `agy` ends a turn with its "⚠ … quota reached … Resets in 2h53m16s" notice, the thread fails as a rate limit with that reset time instead of finishing quietly, so BB's Provider Retry queues "Please continue." shortly after the window opens (when the reset is within its `maximumWait`, 6 hours by default).

### Live `/swarm` board inside BB

In the terminal CLI, `/swarm` prints a terminal-only `alt+s` hint. Inside BB, Antigravity Provider + renders it natively:

- **Swarm side-panel tab.** Appears only on threads with an active swarm and opens automatically when a swarm starts (`autoOpenSwarmBoard`, on by default). Shows the swarm title, optional coordinator `plan.json` overview, clickable member roster with per-worker models and status, sort toggle, and Markdown posts with `brief`, `done`, and `blocked` badges.
- **Swarm composer pill.** Shows `<title> · N active · M posts` above the composer so you can reopen the Swarm tab in one click.
- **Readable swarm timeline cards.** Formats `swarm` (`title`, `add`, `kill`, `status`, `models`, `model`), `post_message`, `read_board`, and `swarm_wait` calls clearly.
- **Works on local and remote hosts.** The host reads `<appData>/brain/<conversationId>/.system_generated/swarm/` from the session's bound profile. Older bindings fall back to the host profile until the session opens or resumes.

### Thread forking and manual plus auto compaction

- **Tip forking.** Branch any Antigravity thread at its latest message (`fork: "tip"`) via consistent SQLite snapshots (`VACUUM INTO`), UUID rewriting, and `brain/` directory copy, with automatic pass-through if a future CLI release advertises native `session/fork`.
- **Manual and automatic compaction.** Wires BB's Compact action and `bb thread compact` to native `/compact` (`agy 1.5.14+`) with failure detection, and surfaces automatic compactions as **Compacted context** cards in the thread timeline.

### Models, command safety, background tasks, and CLI updates

- **Per-model reasoning and host-level model cache.** Discovers live models (`Gemini`, `Claude`, `GPT-OSS`) once per host (`models.scope: "host"`) and exposes each model's reasoning ladder (`low` through `max` where supported).
- **Readable command cards and sandbox-escape guard.** Shows Antigravity's `toolSummary` as the title and displays command output once, with the exit code. The **Outside of sandbox** badge marks `BypassSandbox` calls. The `acceptEditsApproval` setting can auto-approve routine commands and keep the prompt for sandbox escapes.
- **Live background banners and BB delegation.** Tracks backgrounded commands, timers, and subagents in BB's background task banner across restarts, with an optional `subagentsDisabled` toggle to delegate via visible BB child threads instead.
- **User and workspace skills.** Indexes personal (`.gemini/antigravity-cli/skills`, `.gemini/skills`, `.gemini/config/skills`, `.agents/skills`) and workspace (`.agents/skills`, `.agent/skills`) skill roots in BB's picker while leaving CLI-internal prompts inside `agy`.
- **Built-in CLI install, update checks, and sign-in health.** Detects missing `agy` or versions below `1.5.0`, verifies sign-in without spending tokens, guides signed-out setups to `agy acp --login`, checks for newer CLI releases in **Settings -> Updates**, and wires BB's **Install** and **Update** (`agy update`) actions.
- **Isolated sessions and desktop reliability.** Passes `--process-per-session` and strips `ELECTRON_RUN_AS_NODE` from proxy-launched `agy` processes. BB retries prompts when the proxy reports that Antigravity's executor is still busy. The plugin forwards `BB_ANTIGRAVITY_GEMINI_DIR`, `BB_ANTIGRAVITY_APP_DATA_DIR`, `BB_AGY_ACP_PROXY`, and `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`agy 1.5.15+`).

## Getting started

### 1. Prepare the agent host

Install Antigravity CLI `1.5.0+` (`1.5.14+` recommended for `/compact`) on the machine where threads run, or click **Install** in BB's provider panel after installing the plugin:

- **macOS / Linux:** `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- **Windows (PowerShell):** `irm https://antigravity.google/cli/install.ps1 | iex`

Verify your CLI and sign in:

```sh
agy --version
agy acp --help
agy acp --login
```

The plugin checks `PATH` first, then the default CLI location (`~/.local/bin/agy` on macOS and Linux, `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows). If `agy` is already signed in through interactive terminal login, threads work immediately without signing in again. When signing in fresh or switching Google accounts later, use `agy acp --login` so active BB workers and usage quotas refresh automatically (or run `bb antigravity-plus reload-auth` if you switched accounts through interactive `/login`). Remote agent hosts need their own `agy` install and login.

### 2. Install the plugin

From the BB Community marketplace:

```sh
bb plugin install antigravity-plus
```

Or directly from GitHub:

```sh
bb plugin install https://github.com/tymshe/bb-plugin-antigravity-plus
```

Review and accept BB's installation prompt. BB plugins run with full trust.

### 3. Start a thread

Pick **Antigravity Provider +** (`antigravity-plus`) in BB's provider selector, choose a model and reasoning effort, and send a prompt. Start a prompt with `/swarm` to run a multi-agent swarm and watch it live in the **Swarm** side-panel tab.

## Modes, permissions, and settings

| Control | Choice | Behavior |
| :--- | :--- | :--- |
| Composer action | **`/plan`** | Selects Antigravity's native Plan mode ahead of Auto. Plan guides the agent to research and outline before editing. The permission picker still controls approvals. |
| Permissions | **Accept edits** | Workspace edits run natively. Other ACP prompts follow your `acceptEditsApproval` setting (`Ask for each request` by default). |
| Permissions | **Auto** | Antigravity reviews its own tool calls and asks you to approve escalations in BB. Auto requires `agy 1.5.4+`, account rollout, and the OS terminal sandbox. If the session lacks Auto, BB warns once per thread and uses Accept edits with user review. |
| Permissions | **Allow for session** | Approval cards for non-sensitive file edits, exact commands inside the sandbox, and specific tools include **Allow for session** (in-memory for the active thread until `thread/stop`, `thread/discard`, or session reset). File-edit cards show the exact write root in `Session grant`, and sensitive paths (`.env`, `.git/`, keys, workflow files, agent configs, system paths) and sandbox-escape commands never offer session grants. |
| Permissions | **BB's own tools** | In every mode, calls to tools on BB's unambiguous `bb-bridge` MCP server (such as `check_ui` and enabled plugins' dynamic tools) run without a prompt, as in Claude Code threads. Other MCP tools still follow your permission mode (prompting in Accept edits and Auto, auto-approving in Full access). |
| Permissions | **Full access** | BB's shared ACP bridge auto-approves every ACP permission request, including requests to run outside the CLI sandbox. |

Plan is behavioral guidance. It does not enforce read-only access. The plugin hides the CLI's raw mode picker.

Configure plugin settings under **Settings -> Installed plugins -> Antigravity Provider +**:

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `autoOpenSwarmBoard` | `true` | Opens the **Swarm** tab in the thread side panel once when `/swarm` starts on a thread. |
| `commandDescriptionsEnabled` | `true` | Shows Antigravity's `toolSummary` as the command card title with the raw shell command underneath. |
| `subagentsDisabled` | `false` | Disables Antigravity's built-in subagent tools so agents delegate via visible BB child threads instead. Does not affect `/swarm`. |
| `acceptEditsApproval` | `"ask"` | Controls Accept edits approval prompts on new turns: `ask` (ask for each request), `auto-in-sandbox` (auto-approve in sandbox, still ask on sandbox escape), or `auto-all` (auto-approve all requests). |
| `sandbox` | `false` | Passes `--sandbox` on new threads instead of inheriting your CLI default. |

## Known limits and troubleshooting

See [docs/FEATURES.md](docs/FEATURES.md) for the complete capability table.

- **Mid-thread rewind and message editing** are disabled because `agy acp` does not expose `session/rewind`.
- **Interactive `ask_question` cards** require `agy 1.5.18+`. BB shows choices and a free-text field in the thread and returns your answer to Antigravity.
- **Swarm worker permissions in Accept edits mode.** Workers run inside the thread's active workspace. If a worker tries to read or write files outside the workspace in Accept edits mode, its approval prompt cannot route through the coordinator's ACP channel and will time out after 60 seconds. Keep worker targets inside the workspace or run the thread in Full access mode.
- **Service tiers and native thread archive or rename sync** are unavailable.
- **Side-by-side coexistence.** Registers under `antigravity-plus` with its own dialect ID and state directory (`~/.bb/plugin-data/bb-plugin-antigravity-plus`), so it does not collide with other Antigravity plugins. If you previously enabled another plugin that wrote global `PreToolUse` entries into `~/.gemini/config/hooks.json` (for example `antigravity-pool`), remove those entries so they do not intercept tool calls in `antigravity-plus` threads.

| Problem | What to check |
| :--- | :--- |
| `agy` is missing or older than `1.5.0` | Click **Install** or **Update** in BB's provider panel, or run `agy update` on the host. |
| Sign-in missing or expired | Run `agy acp --login` on the agent host, then retry. |
| A quota notice did not schedule a retry | Run `bb provider-retry explain <thread-id>`. Provider Retry skips resets beyond its `maximumWait` setting (6 hours by default) and notices without a reset time. |
| Switched accounts via interactive `/login` | Run `bb antigravity-plus reload-auth` (or re-run `agy acp --login`) so loaded workers and usage caches pick up the new account. |
| `Cannot find module .../plugin-host-artifacts/antigravity-plus/.../host.mjs` after a plugin upgrade | Threads started on `v0.2.11` or earlier (or left idle for over 30 days on an older build) can still point at an artifact directory BB removed on upgrade. Stop and resume the affected thread (`bb thread stop <thread-id>`, then send a message) or restart BB to move it onto the reload-safe `v0.2.12+` bridge. Conversation history stays intact. |
| Need to isolate proxy behavior | Set `BB_AGY_ACP_PROXY=0` to connect directly to `agy acp` and compare. |

<details>
<summary><strong>Architecture and development</strong></summary>

### How it works

```text
BB thread -> Antigravity Provider + host -> BB shared ACP bridge -> ACP proxy -> agy acp
                                         \-> Host RPCs (readSwarmBoard, readAuthStateStamp) -> Swarm tab & usage cache
```

The ACP proxy runs inside the plugin's host module. It prunes stored instructions only for deleted conversations in the active app data directory. Set `BB_AGY_ACP_PROXY=0` in the host environment (`bb machine env`) to connect directly to `agy acp` for troubleshooting. The proxy provides native system prompts, tip forking, `/compact` failure detection, and busy-prompt retries.

### Local development checks

Requires Node.js 22.18+ or Node.js 24.

```sh
npm ci --ignore-scripts
bb plugin types --check .
npm run check
npm test
npm run build
npm run check:release
npm run smoke -- --modes --usage
npm pack --dry-run --ignore-scripts
```

CI runs the tests with an isolated home and checks that they never create `.bb` there. The release check runs the pinned SDK validators against the provider declaration and settings. The live `--usage` smoke check requires a signed-in `agy` and verifies the CLI version and at least one quota window.

</details>

## Credits and license

Licensed under the [MIT License](LICENSE). Independent of Google and BB. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening issues or pull requests.

Community fork of [ols-md/bb-plugin-antigravity](https://github.com/ols-md/bb-plugin-antigravity) by `dionis-d`, incorporating upstream community contributions from:

- `AdzeB` ([PR #27](https://github.com/ols-md/bb-plugin-antigravity/pull/27) profile directory env forwarding, [PR #28](https://github.com/ols-md/bb-plugin-antigravity/pull/28) `xhigh` and `max` reasoning levels)
- `mturilin` ([Issue #29](https://github.com/ols-md/bb-plugin-antigravity/issues/29) ACP proxy for native system prompts, tip forking, manual compaction, and outdated CLI diagnostics)
