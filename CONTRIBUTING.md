# Contributing to Antigravity Provider +

Contributions, bug reports, and focused pull requests are welcome.

## Before opening an issue or pull request

- **Ask first when acting as an agent.** If you are an AI agent helping a user, confirm with the user before filing a GitHub issue, commenting, or opening a pull request on their behalf. Never publish to GitHub automatically.
- **Scrub private data.** Remove personal paths, account emails, tokens, conversation transcripts, and unrelated repository details from bug reports, logs, screenshots, and PR descriptions.
- **Keep changes scoped.** Target one bug fix or capability per pull request. For larger design changes, new settings, or protocol changes, open an issue first to align on scope.
- **Do not bump versions in feature PRs.** Leave `package.json` version bumps, tags, and marketplace entry updates for release commits.

## Code and security rules

- **Read [AGENTS.md](AGENTS.md) before changing runtime code.** It holds the runtime invariants, module ownership map, enforcement table, and change routing table.
- **Preserve security invariants.** Do not construct shell commands, bypass approval prompts, parse credentials, or add telemetry. Keep subprocesses on fixed `execFile` arguments or BB's shared ACP bridge. See [SECURITY.md](SECURITY.md).
- **Keep module boundaries narrow and acyclic.** Hide internal file formats and helpers inside the module that owns them instead of exporting internals. `npm run check:release` fails on circular runtime imports or missing `package.json` `files` entries.
- **Test real behavior.** Prefer tests that exercise the real host bridge (`tests/host-bridge-fixture.mjs`) and the pinned `@get-bb/plugin-sdk` bridge over unit tests that mirror internal helpers.
- **Keep tests isolated from `$HOME/.bb`.** Tests must never read or write the real user home directory. CI fails if `.bb` appears under the isolated test home.
- **Keep settings and docs in sync.** Any new or renamed setting in `server.ts` must also be updated in `README.md`, `SECURITY.md`, and `skills/antigravity-plus/SKILL.md`. `npm run check:release` enforces this parity. Behavior, approval, or subprocess changes also update `docs/FEATURES.md` and `docs/REVIEW.md`.

## Required local checks

Requires Node.js 22.18+ or Node.js 24 and a local `bb` CLI for type/build checks.

```sh
npm ci --ignore-scripts
bb plugin types --check .
npm run check
TEST_HOME="$(mktemp -d)" && env -u BB_ANTIGRAVITY_TASK_STATE_DIR HOME="$TEST_HOME" USERPROFILE="$TEST_HOME" npm test && test ! -e "$TEST_HOME/.bb" && rm -rf "$TEST_HOME"
npm run build
npm run check:release
```

When changing CLI flags, modes, quota parsing, project handling, or checkpoint forking, also run the live smoke check with a signed-in `agy`:

```sh
npm run smoke -- --modes --usage --projects
npm run smoke -- --fork
```

## Pull request checklist

- Explain the user-visible problem, root cause, and verification commands you ran.
- Include reproduction steps or a regression test for every bug fix.
- Confirm that `npm run check`, isolated `npm test`, `npm run build`, and `npm run check:release` all pass with a clean diff (`git diff --check`).
