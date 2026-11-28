# Security and privacy

This is a full-trust BB provider plugin. Install only from a source you trust.

The plugin registers one provider (`antigravity-plus`), runs a local ACP proxy inside its host module, and exposes a read-only host RPC (`readSwarmBoard`) for its Swarm panel tab. It launches `agy` through BB's shared ACP bridge with fixed arguments and no shell command construction, credential parser, custom network listener, or plugin database. Bare `agy` resolves strictly from the agent host's own `PATH` (or default `agy` install path), ignoring thread workspace directories and session `PATH` overrides; do not place an untrusted `agy` binary earlier on the host `PATH`.

The plugin stores 5 settings in BB settings (`autoOpenSwarmBoard`, `commandDescriptionsEnabled`, `subagentsDisabled`, `acceptEditsApproval`, `sandbox`). Existing credentials remain managed by Antigravity CLI. The plugin does not copy or bundle credentials. Prompts, workspace context, and tool results are processed by Antigravity and its service under Google's policies; BB and the CLI retain their normal local conversation records and diagnostics. Passing `--disable-telemetry` does not disable service processing or those local records.

In Accept edits mode, `acceptEditsApproval` defaults to `"ask"`. Set it to `"auto-in-sandbox"` to auto-approve routine requests and keep prompts for commands outside the CLI sandbox. Setting `"auto-all"` or selecting Full access allows automatic approval outside the sandbox. BB's `/plan` action guides agent behavior. It does not enforce read-only access. Only open trusted workspaces.

In every mode, the plugin's ACP proxy approves permission requests for tools on BB's own `bb-bridge` MCP server. It applies only when BB opened the session with that server. Tools from any other MCP server still ask. BB's Claude Code provider allows the same tools without a prompt.

Auto requires `agy 1.5.4+`, account rollout, and the OS terminal sandbox. Antigravity reviews its own tool calls and sends escalations to you in BB. The plugin ignores `acceptEditsApproval` in Auto. When the session lacks native Auto, BB warns once per thread and falls back to Accept edits with user review.

With `agy 1.5.18+`, BB sends your `ask_question` card answers to Antigravity as ACP form responses.

The ACP proxy removes `ELECTRON_RUN_AS_NODE` from the environment for both `agy acp` and its fallback `agy --version` probe.

The Swarm tab validates the conversation ID as a strict UUID. It reads `members.json`, `board.jsonl`, `swarm.json`, and `plan.json` under `<appData>/brain/<conversationId>/.system_generated/swarm/`. The host uses the session's recorded app data directory when available and otherwise uses its current profile. All Swarm file access is read-only.

When BB checks for provider CLI updates (`provider/installation/status` with `checkUpdates: true`), the plugin makes a read-only HTTPS GET request to Google's official Antigravity CLI installer (`https://antigravity.google/cli/install.sh`) and the platform release manifest URL declared inside it (`<DOWNLOAD_BASE_URL>/manifests/<platform>.json`) to compare your installed `agy` version against the latest published version. No local data, credentials, or identifiers are sent, and network failures degrade silently to an unknown latest version.

Do not post credentials or raw private session logs in public issues. Report a suspected security issue privately through GitHub's private security reporting on [tymshe/bb-plugin-antigravity-plus](https://github.com/tymshe/bb-plugin-antigravity-plus).

## Local runtime state

- Background task tracking saves task/thread identifiers, descriptions, and transcript paths in `~/.bb/plugin-data/bb-plugin-antigravity-plus/background-tasks.json` (or the directory set by `BB_ANTIGRAVITY_TASK_STATE_DIR`). Records expire after three days when state is processed.
- Profile bindings record thread and session IDs, the resolved app data directory, and a SHA-256 hash of the resolved profile directories. The file lives at `~/.bb/plugin-data/bb-plugin-antigravity-plus/profile-bindings.json` or under `BB_ANTIGRAVITY_TASK_STATE_DIR`. The hash detects profile changes when a thread resumes, even across restarts. Discarding a thread removes its binding.
- The ACP proxy stores session instructions and their app data directory in `acp-proxy/instructions/` under the plugin's host data directory. On `thread/resume` and `thread/fork`, the host stages fresh BB instructions in `acp-proxy/instructions/pending/` (`0700` directory, `0600` file), which the spawned proxy unlinks immediately on read and prunes after one hour if orphaned. Per-session files are pruned only when they are at least one day old, their recorded app data directory matches the current profile, and the conversation database is gone. Legacy files without an app data directory stay eligible for resume.

Treat these files and CLI transcripts as private runtime data, and do not attach them to public issues without redacting them.

## Public contribution and release checks

Before committing, review `git diff --cached` and `git diff --cached --name-only`. Check for credentials, personal emails, local home paths, logs, account identifiers, and conversation data. Use synthetic fixtures and a clean workspace for screenshots.

Use a GitHub `noreply` commit email if you want email privacy, and verify it with `git var GIT_AUTHOR_IDENT` before committing.

Before releasing, run the checks in the release guide and visually inspect every screenshot. CI uses an isolated home and fails if tests create `.bb`. The release check validates the provider declaration and settings with the SDK and checks the package contents. The opt-in usage smoke check prints quota window labels in display order. [Release guide](docs/RELEASE.md)

If a credential is exposed, revoke or rotate it immediately, then remove it and assess Git history cleanup.
