import { dirname, isAbsolute, relative, resolve } from "node:path";
import { BoundedMap, BoundedSet } from "./runtime-primitives.ts";

const MAX_THREADS = 512;
const MAX_GRANTS_PER_THREAD = 256;
const MAX_PENDING_REQUESTS = 1024;

const GENERIC_COMMAND_PLACEHOLDERS = new Set([
  "run_command",
  "run command",
  "execute",
  "command",
  "shell",
  "bash",
  "sh",
  "zsh",
]);

const GENERIC_TOOL_PLACEHOLDERS = new Set([
  "tool",
  "other",
  "unknown",
  "execute",
  "edit",
  "read",
  "write",
  "acp permission request",
]);

const SAFE_ENV_EXAMPLE = /^\.env\.(example|sample|template|dist)$/i;
const SENSITIVE_BASENAME =
  /^(\.env(\..+)?|.*\.env|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.jks|.*\.keystore|id_(rsa|dsa|ecdsa|ed25519).*|authorized_keys|known_hosts|\.netrc|\.npmrc|\.pypirc|\.pgpass|\.htpasswd|shadow|master\.passwd|secrets?\.(json|ya?ml|toml|ini|txt|env)|credentials?\.(json|ya?ml|toml|ini|txt)|\.bashrc|\.zshrc|\.profile|\.bash_profile|\.zprofile|\.gitconfig|\.gitmodules|settings\.json|mcp\.json|AGENTS\.md|CLAUDE\.md|GEMINI\.md)$/i;
const SENSITIVE_SEGMENT =
  /^(\.ssh|\.aws|\.gnupg|\.kube|\.config|\.gemini|\.claude|\.codex|\.bb|\.bb-machines|\.local|\.docker|\.git|\.husky|node_modules|__pycache__)$/i;
const SENSITIVE_SUFFIX = /(\.docker\/config\.json|\.config\/gh\/hosts\.yml|\/\.github\/workflows(\/|$))$/i;
const SYSTEM_PREFIX = /^\/(etc|usr|bin|sbin|lib|lib64|var|boot|sys|proc|dev|opt|System|Library)(\/|$)/;
const BINARY_EXT =
  /\.(png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|woff2?|ttf|otf|mp3|mp4|mov|wav|pyc|pyo|so|dylib|dll|exe|wasm|db|sqlite3?|db-wal|db-shm)$/i;

const PROJECT_INTERIOR_SEGMENTS = new Set([
  "src",
  "tests",
  "test",
  "spec",
  "docs",
  "lib",
  "app",
  "apps",
  "packages",
  "components",
  "scripts",
  "skills",
  "web",
  "server",
  "client",
  "frontend",
  "backend",
  "public",
  "assets",
  "i18n",
  "locales",
]);

function asRecord(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
}

function toPosixPath(value: string): string {
  return value.replace(/\\/g, "/");
}

function pathSegments(absolutePath: string): string[] {
  return toPosixPath(absolutePath).split("/").filter(Boolean);
}

function isSensitiveWritePath(filePath: string): boolean {
  const posix = toPosixPath(filePath);
  if (!posix || posix.includes("\0")) return true;
  if (SYSTEM_PREFIX.test(posix)) return true;
  if (SENSITIVE_SUFFIX.test(posix) || /\/\.github\/workflows(\/|$)/i.test(posix)) return true;
  if (BINARY_EXT.test(posix)) return true;
  const segments = posix.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (segments.some(segment => SENSITIVE_SEGMENT.test(segment))) return true;
  const base = segments[segments.length - 1]!;
  if (SAFE_ENV_EXAMPLE.test(base)) return false;
  if (SENSITIVE_BASENAME.test(base)) return true;
  if (
    /(^|[._-])(secret|secrets|token|tokens|private[_-]?key|api[_-]?key|password)([._-]|$)/i.test(base) &&
    /\.(json|ya?ml|toml|ini|txt|cfg|conf)$/i.test(base)
  ) {
    return true;
  }
  return false;
}

function resolveWritePath(rawPath: string, workspaceCwd?: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("~")) return null;
  if (isAbsolute(trimmed)) return resolve(trimmed);
  if (workspaceCwd && isAbsolute(workspaceCwd)) return resolve(workspaceCwd, trimmed);
  return null;
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const rel = relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function inferSessionWriteRoot(resolvedFile: string, workspaceCwd?: string): { root: string; isDirectory: boolean } {
  if (workspaceCwd && isAbsolute(workspaceCwd)) {
    const ws = resolve(workspaceCwd);
    if (
      pathSegments(ws).length >= 3 &&
      !isSensitiveWritePath(`${ws}/probe.ts`) &&
      isPathInsideRoot(resolvedFile, ws)
    ) {
      return { root: ws, isDirectory: true };
    }
  }

  const posix = toPosixPath(resolvedFile);
  const segments = posix.split("/").filter(Boolean);
  const leadingSlash = posix.startsWith("/") ? "/" : "";

  // Pin to explicit worktree root: <repo>/.worktrees/<name> or <repo>/worktrees/<name>.
  for (let i = 2; i < segments.length - 2; i += 1) {
    const seg = segments[i]!;
    if (seg === ".worktrees" || seg === "worktrees") {
      return { root: resolve(`${leadingSlash}${segments.slice(0, i + 2).join("/")}`), isDirectory: true };
    }
  }

  // Pin to project root right before a standard interior directory (src, tests, docs, ...).
  for (let i = 3; i < segments.length - 1; i += 1) {
    if (PROJECT_INTERIOR_SEGMENTS.has(segments[i]!.toLowerCase())) {
      return { root: resolve(`${leadingSlash}${segments.slice(0, i).join("/")}`), isDirectory: true };
    }
  }

  // Narrow fallback: immediate parent directory when deep enough, otherwise exact file only.
  const parent = dirname(resolvedFile);
  if (parent !== resolvedFile && pathSegments(parent).length >= 4 && !isSensitiveWritePath(`${parent}/probe.ts`)) {
    return { root: parent, isDirectory: true };
  }
  return { root: resolvedFile, isDirectory: false };
}

type GrantCandidate =
  | {
      kind: "file_change";
      exactFile: string;
      writeRoot: string;
      isDirectoryRoot: boolean;
      sessionGrant: {
        network: null;
        fileSystem: { read: string[]; write: string[] };
      };
    }
  | { kind: "command"; key: string }
  | { kind: "tool_use"; key: string };

interface ThreadGrantState {
  fileRoots: BoundedSet<string>;
  exactFiles: BoundedSet<string>;
  keys: BoundedSet<string>;
}

interface PendingGrantRequest {
  threadId: string;
  candidate: GrantCandidate;
}

export interface SessionGrantControllerOptions {
  replyToBridge: (line: string) => void;
  getThreadCwd: (threadId: string) => string | undefined;
  isCommandOrToolSandboxEscape: (payload: unknown, threadId: string) => boolean;
  isBlockedApproval?: (message: unknown) => boolean;
}

export function createSessionGrantController(options: SessionGrantControllerOptions) {
  const grantsByThread = new BoundedMap<string, ThreadGrantState>(MAX_THREADS);
  const pendingById = new BoundedMap<string | number, PendingGrantRequest>(MAX_PENDING_REQUESTS);

  function getOrCreateGrants(threadId: string): ThreadGrantState {
    let state = grantsByThread.get(threadId);
    if (!state) {
      state = {
        fileRoots: new BoundedSet<string>(MAX_GRANTS_PER_THREAD),
        exactFiles: new BoundedSet<string>(MAX_GRANTS_PER_THREAD),
        keys: new BoundedSet<string>(MAX_GRANTS_PER_THREAD),
      };
      grantsByThread.set(threadId, state);
    } else {
      grantsByThread.touch(threadId);
    }
    return state;
  }

  function describeCandidate(payload: Record<string, any>, threadId: string): GrantCandidate | null {
    const subject = asRecord(payload.subject);
    if (!subject) return null;

    if (subject.kind === "file_change") {
      if (typeof subject.writeScope !== "string" || subject.writeScope.trim().length === 0) return null;
      if (subject.sessionGrant !== null && subject.sessionGrant !== undefined) return null;
      const exactFile = resolveWritePath(subject.writeScope, options.getThreadCwd(threadId));
      if (!exactFile || isSensitiveWritePath(exactFile)) return null;
      const inferred = inferSessionWriteRoot(exactFile, options.getThreadCwd(threadId));
      return {
        kind: "file_change",
        exactFile,
        writeRoot: inferred.root,
        isDirectoryRoot: inferred.isDirectory,
        sessionGrant: {
          network: null,
          fileSystem: { read: [], write: [inferred.root] },
        },
      };
    }

    if (subject.kind === "command") {
      if (typeof subject.command !== "string") return null;
      const command = subject.command.trim();
      if (command.length === 0 || GENERIC_COMMAND_PLACEHOLDERS.has(command.toLowerCase())) return null;
      if (subject.sessionGrant !== null && subject.sessionGrant !== undefined) return null;
      if (options.isCommandOrToolSandboxEscape(payload, threadId)) return null;
      const cwd = typeof subject.cwd === "string" ? subject.cwd : null;
      return {
        kind: "command",
        key: JSON.stringify({ kind: "command", command, cwd }),
      };
    }

    if (subject.kind === "tool_use") {
      if (typeof subject.tool !== "string") return null;
      const tool = subject.tool.trim();
      const title = typeof subject.presentation?.title === "string" ? subject.presentation.title.trim() : "";
      const identity = !GENERIC_TOOL_PLACEHOLDERS.has(tool.toLowerCase())
        ? tool
        : title && !GENERIC_TOOL_PLACEHOLDERS.has(title.toLowerCase())
          ? title
          : "";
      if (identity.length === 0) return null;
      if (options.isCommandOrToolSandboxEscape(payload, threadId)) return null;
      return {
        kind: "tool_use",
        key: JSON.stringify({ kind: "tool_use", tool: identity }),
      };
    }

    return null;
  }

  function isGranted(threadId: string, candidate: GrantCandidate): boolean {
    const state = grantsByThread.get(threadId);
    if (!state) return false;
    if (candidate.kind === "file_change") {
      if (isSensitiveWritePath(candidate.exactFile)) return false;
      if (state.exactFiles.has(candidate.exactFile)) return true;
      for (const root of state.fileRoots) {
        if (isPathInsideRoot(candidate.exactFile, root)) return true;
      }
      return false;
    }
    return state.keys.has(candidate.key);
  }

  function recordGrant(threadId: string, candidate: GrantCandidate): void {
    const state = getOrCreateGrants(threadId);
    if (candidate.kind === "file_change") {
      if (candidate.isDirectoryRoot) state.fileRoots.add(candidate.writeRoot);
      else state.exactFiles.add(candidate.exactFile);
      return;
    }
    state.keys.add(candidate.key);
  }

  function revokeGrant(threadId: string, candidate: GrantCandidate): void {
    const state = grantsByThread.get(threadId);
    if (!state) return;
    if (candidate.kind === "file_change") {
      state.exactFiles.delete(candidate.exactFile);
      for (const root of [...state.fileRoots]) {
        if (isPathInsideRoot(candidate.exactFile, root)) state.fileRoots.delete(root);
      }
      return;
    }
    state.keys.delete(candidate.key);
  }

  /**
   * Inspects an outbound `interaction/request` from the ACP bridge:
   * - `"intercepted"`: already covered by a session grant; auto-replied `allow_once`.
   * - `"modified"`: enriched with `"allow_for_session"` (and `sessionGrant` for `file_change`).
   * - `"unchanged"`: left untouched (e.g. non-approval, blocked, sensitive, or already native).
   */
  function processOutboundMessage(message: unknown): "intercepted" | "modified" | "unchanged" {
    const msg = asRecord(message);
    if (msg?.jsonrpc !== "2.0" || msg.method !== "interaction/request") return "unchanged";
    const id = msg.id;
    if (typeof id !== "string" && typeof id !== "number") return "unchanged";
    const params = asRecord(msg.params);
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!threadId) return "unchanged";
    if (options.isBlockedApproval?.(msg)) return "unchanged";

    const payload = asRecord(params?.payload);
    if (payload?.kind !== "approval" || !Array.isArray(payload.availableDecisions)) return "unchanged";
    const decisions = payload.availableDecisions as unknown[];
    if (!decisions.includes("allow_once")) return "unchanged";

    const candidate = describeCandidate(payload, threadId);
    if (!candidate) return "unchanged";

    if (isGranted(threadId, candidate)) {
      options.replyToBridge(JSON.stringify({ jsonrpc: "2.0", id, result: { decision: "allow_once", grantedPermissions: null } }));
      return "intercepted";
    }

    // If the underlying provider already offered native allow_for_session, let BB's ACP bridge handle it.
    if (decisions.includes("allow_for_session")) return "unchanged";

    const allowOnceIdx = decisions.indexOf("allow_once");
    decisions.splice(allowOnceIdx + 1, 0, "allow_for_session");
    if (candidate.kind === "file_change") {
      const subject = asRecord(payload.subject);
      if (subject) subject.sessionGrant = candidate.sessionGrant;
    }
    pendingById.set(id, { threadId, candidate });
    return "modified";
  }

  /**
   * Inspects an inbound JSON-RPC response from BB to an earlier `interaction/request`.
   * Returns a rewritten JSON line (`allow_for_session` -> `allow_once`) when intercepted,
   * or `null` when the original line should be forwarded unchanged.
   */
  function handleInboundResponse(parsed: unknown): string | null {
    const msg = asRecord(parsed);
    if (!msg || typeof msg.method === "string") return null;
    const id = msg.id;
    if (typeof id !== "string" && typeof id !== "number") return null;
    const pending = pendingById.get(id);
    if (!pending) return null;
    pendingById.delete(id);

    const result = asRecord(msg.result);
    if (!result) return null;
    if (result.decision === "allow_for_session") {
      recordGrant(pending.threadId, pending.candidate);
      return JSON.stringify({
        ...msg,
        result: { decision: "allow_once", grantedPermissions: null },
      });
    }
    if (result.decision === "deny") {
      revokeGrant(pending.threadId, pending.candidate);
    }
    return null;
  }

  function clearThread(threadId: string): void {
    grantsByThread.delete(threadId);
    for (const [id, pending] of pendingById) {
      if (pending.threadId === threadId) pendingById.delete(id);
    }
  }

  function dispose(): void {
    grantsByThread.clear();
    pendingById.clear();
  }

  return {
    processOutboundMessage,
    handleInboundResponse,
    onThreadStop: clearThread,
    onThreadDiscard: clearThread,
    onSessionEnded: clearThread,
    dispose,
  };
}
