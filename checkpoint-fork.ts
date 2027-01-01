import { createHash } from "node:crypto";
import { existsSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  atomicWriteFile,
  BoundedSet,
  isSafeProxyStateId,
  readBoundedRegularFile,
} from "./runtime-primitives.ts";

/*
 * What: owns mid-session checkpoint tracking and checkpoint-fork staging across the host bridge
 * and ACP proxy until BB's shared ACP bridge supports checkpoint forking natively.
 *
 * Why: `agy acp 1.5.28+` emits a step-keyed `messageId` on `agent_message_chunk` and
 * `agent_thought_chunk` updates and honors `_meta.jetbrains.air.fork: { messageId }` on native
 * `session/fork` to branch immediately after the turn containing that message. BB's shared ACP
 * bridge currently advertises `fork: "tip"`, omits `providerCheckpointId`, and rejects
 * `thread/fork` with `sourceProviderCheckpointId`. Centralizing checkpoint tracking, per-source
 * fork serialization, pending fork-point staging, and wire metadata in one module keeps `host.ts`
 * thin and makes the bridge layer easy to remove once BB core adds native ACP checkpoint hooks.
 */

/** Matches BB's `BRIDGE_JSON_RPC_ERRORS.FORK_CHECKPOINT_UNSUPPORTED`. */
export const FORK_CHECKPOINT_UNSUPPORTED_CODE = -32003;
const INVALID_PARAMS_ERROR_CODE = -32602;
/** `agy acp` per-turn `session/fork` (`_meta.jetbrains.air.fork`) first shipped in 1.5.28. */
export const MIN_AGY_CHECKPOINT_FORK_VERSION = [1, 5, 28] as const;

const PENDING_DIR_NAME = "pending";
const PENDING_FORK_PREFIX = "fork-";
const MAX_FORK_POINT_FILE_BYTES = 16 * 1024;
const MAX_PENDING_INITIALIZE_REQUESTS = 512;
const CHECKPOINT_UPDATE_KINDS = new Set(["agent_message_chunk", "agent_thought_chunk"]);
const CHECKPOINT_FORK_PROXY_UNAVAILABLE =
  "Checkpoint forking requires the Antigravity ACP proxy and a writable plugin state directory. Unset BB_AGY_ACP_PROXY=0 and retry.";
const CHECKPOINT_FORK_LIVE_UNPROXIED_SOURCE =
  "Cannot fork at a checkpoint while the source session is running without the ACP proxy wrapper. Stop the source thread (`bb thread stop`) with the ACP proxy enabled, then retry.";
const CHECKPOINT_FORK_UNCONSUMED =
  "Checkpoint fork was not applied by the Antigravity ACP proxy; refusing silent tip-fork result.";

const pendingForkPointSchema = z.object({
  version: z.literal(1),
  messageId: z.string().min(1),
});

export type PendingForkPointResult =
  | { readonly kind: "none" }
  | { readonly kind: "point"; readonly messageId: string }
  | { readonly kind: "corrupt" };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function forkCwdDigest(cwd: unknown): string {
  if (typeof cwd !== "string" || cwd.length === 0) return "default";
  return createHash("sha256").update(cwd).digest("hex").slice(0, 16);
}

function forkSlotKey(sourceSessionId: string, cwd: unknown): string {
  return `${sourceSessionId}\0${forkCwdDigest(cwd)}`;
}

function pendingForkPointFile(
  stateDir: string | undefined,
  sourceSessionId: unknown,
  cwd?: unknown,
): string | undefined {
  return stateDir && isSafeProxyStateId(sourceSessionId)
    ? join(stateDir, PENDING_DIR_NAME, `${PENDING_FORK_PREFIX}${sourceSessionId}-${forkCwdDigest(cwd)}.json`)
    : undefined;
}

/** Stages a per-turn fork point (`messageId`) for a `session/fork` call targeting `(sourceSessionId, cwd)`. */
export function writePendingForkPoint(
  stateDir: string | undefined,
  sourceSessionId: string,
  messageId: string,
  cwd?: string,
): boolean {
  const file = pendingForkPointFile(stateDir, sourceSessionId, cwd);
  const trimmed = messageId.trim();
  if (!file || !stateDir || trimmed.length === 0) return false;
  const serialized = `${JSON.stringify({ version: 1, messageId: trimmed })}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_FORK_POINT_FILE_BYTES) return false;
  try {
    atomicWriteFile(file, serialized);
    return true;
  } catch {
    return false;
  }
}

export function clearPendingForkPoint(
  stateDir: string | undefined,
  sourceSessionId: unknown,
  cwd?: unknown,
): void {
  const file = pendingForkPointFile(stateDir, sourceSessionId, cwd);
  if (!file) return;
  try { rmSync(file, { force: true }); } catch { /* Best effort. */ }
}

/** Reads and unlinks a staged checkpoint fork point for `(sourceSessionId, cwd)`, failing closed on corruption. */
export function consumePendingForkPoint(
  stateDir: string | undefined,
  sourceSessionId: unknown,
  cwdOrLog?: string | ((message: string) => void),
  maybeLog?: (message: string) => void,
): PendingForkPointResult {
  const cwd = typeof cwdOrLog === "string" ? cwdOrLog : undefined;
  const log = typeof cwdOrLog === "function" ? cwdOrLog : (maybeLog ?? (() => {}));
  const file = pendingForkPointFile(stateDir, sourceSessionId, cwd);
  if (!file) return { kind: "none" };
  const read = readBoundedRegularFile(file, MAX_FORK_POINT_FILE_BYTES);
  if (!read.ok) {
    if (read.reason === "missing") return { kind: "none" };
    log("could not read pending fork point; refusing tip-fork fallback");
    try { unlinkSync(file); } catch { /* Best effort. */ }
    return { kind: "corrupt" };
  }
  try {
    const parsed = pendingForkPointSchema.parse(JSON.parse(read.content));
    const trimmed = parsed.messageId.trim();
    return trimmed.length > 0 ? { kind: "point", messageId: trimmed } : { kind: "corrupt" };
  } catch {
    log("could not parse pending fork point; refusing tip-fork fallback");
    return { kind: "corrupt" };
  } finally {
    try { unlinkSync(file); } catch { /* Best effort. */ }
  }
}

/** Adds `agy`'s per-turn fork point (`_meta.jetbrains.air.fork.messageId`), preserving other `_meta` keys. */
export function withForkPoint(meta: unknown, messageId: string): Record<string, unknown> {
  const base = isPlainRecord(meta) ? meta : {};
  const jetbrains = isPlainRecord(base.jetbrains) ? base.jetbrains : {};
  const air = isPlainRecord(jetbrains.air) ? jetbrains.air : {};
  const fork = isPlainRecord(air.fork) ? air.fork : {};
  return {
    ...base,
    jetbrains: {
      ...jetbrains,
      air: {
        ...air,
        fork: { ...fork, messageId },
      },
    },
  };
}

/** Extracts `agy`'s step-keyed `messageId` from a raw ACP chunk embedded on a bridge delta. */
export function extractTurnCheckpointMessageId(delta: unknown): string | undefined {
  if (!isPlainRecord(delta)) return undefined;
  const noTurnFallback = isPlainRecord(delta.noTurnFallback) ? delta.noTurnFallback : undefined;
  const fallbackRaw = noTurnFallback && isPlainRecord(noTurnFallback.raw) ? noTurnFallback.raw : undefined;
  const unhandledRaw = delta.kind === "unhandled" && isPlainRecord(delta.raw) ? delta.raw : undefined;
  const raw = fallbackRaw ?? unhandledRaw;
  const params = raw && isPlainRecord(raw.params) ? raw.params : undefined;
  const rawUpdate = params && isPlainRecord(params.update) ? params.update : undefined;
  if (!rawUpdate) return undefined;
  if (typeof rawUpdate.sessionUpdate !== "string" || !CHECKPOINT_UPDATE_KINDS.has(rawUpdate.sessionUpdate)) {
    return undefined;
  }
  if (typeof rawUpdate.messageId !== "string") return undefined;
  const trimmed = rawUpdate.messageId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isManualCompactionOpenDelta(delta: Record<string, unknown>): boolean {
  if (delta.kind !== "item.open") return false;
  const item = isPlainRecord(delta.item) ? delta.item : undefined;
  const key = isPlainRecord(delta.key) ? delta.key : undefined;
  return item?.type === "compaction" || key?.channel === "compaction";
}

function readRequestId(message: unknown): string | number | undefined {
  if (!isPlainRecord(message)) return undefined;
  const id = message.id;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

function readSourceProviderThreadId(parsed: unknown): string | undefined {
  if (!isPlainRecord(parsed)) return undefined;
  const params = isPlainRecord(parsed.params) ? parsed.params : undefined;
  return typeof params?.sourceProviderThreadId === "string" && params.sourceProviderThreadId.length > 0
    ? params.sourceProviderThreadId
    : undefined;
}

function readForkCwd(parsed: unknown): string | undefined {
  if (!isPlainRecord(parsed)) return undefined;
  const params = isPlainRecord(parsed.params) ? parsed.params : undefined;
  return typeof params?.cwd === "string" && params.cwd.length > 0 ? params.cwd : undefined;
}

interface ActiveForkSlot {
  readonly requestId: string | number;
  readonly slotKey: string;
  readonly sourceProviderThreadId: string;
  readonly cwd: string | undefined;
  readonly stateDir: string | undefined;
  checkpointStaged: boolean;
}

export type ForkSlotClaimResult =
  | { readonly kind: "proceed"; readonly slotClaimed: boolean }
  | { readonly kind: "queued" };

export type PrepareForkRequestResult =
  | { readonly kind: "proceed"; readonly enriched: unknown }
  | { readonly kind: "error"; readonly id: string | number | undefined; readonly code: number; readonly message: string };

export interface CheckpointForkControllerOptions {
  getStateDir: () => string | undefined;
  isThreadProxied: (threadId: string) => boolean | undefined;
  isProxyActiveForRequest: (request: unknown) => boolean;
  replayQueuedLine: (line: string) => void;
  isGlobalProxyDisabled?: () => boolean;
}

/**
 * Coordinates checkpoint tracking (`providerCheckpointId` on non-compaction turns and interrupted
 * `thread/stop` replies), `initialize` `fork: "checkpoint"` advertisement, per-source `thread/fork`
 * serialization, and fail-closed pending fork-point staging on the host bridge.
 */
export function createCheckpointForkController(options: CheckpointForkControllerOptions) {
  const isGlobalProxyDisabled = options.isGlobalProxyDisabled ?? (() => false);
  const pendingInitializeRequestIds = new BoundedSet<string | number>(MAX_PENDING_INITIALIZE_REQUESTS);
  const turnCheckpointByThread = new Map<string, string>();
  const manualCompactionThreads = new Set<string>();
  const liveProviderThreadByThreadId = new Map<string, string>();
  const activeForkByKey = new Map<string, ActiveForkSlot>();
  const activeForkKeyByRequestId = new Map<string | number, string>();
  const queuedForkLinesByKey = new Map<string, string[]>();

  function isLiveSourceSessionUnproxied(sourceProviderThreadId: string): boolean {
    for (const [ownerThreadId, providerThreadId] of liveProviderThreadByThreadId) {
      if (providerThreadId === sourceProviderThreadId && options.isThreadProxied(ownerThreadId) === false) {
        return true;
      }
    }
    return false;
  }

  function clearThread(threadId: string): void {
    turnCheckpointByThread.delete(threadId);
    manualCompactionThreads.delete(threadId);
    liveProviderThreadByThreadId.delete(threadId);
  }

  function releaseForkSlot(requestId: string | number): void {
    const slotKey = activeForkKeyByRequestId.get(requestId);
    if (slotKey === undefined) return;
    activeForkKeyByRequestId.delete(requestId);
    const active = activeForkByKey.get(slotKey);
    if (active?.requestId === requestId) {
      activeForkByKey.delete(slotKey);
      clearPendingForkPoint(active.stateDir, active.sourceProviderThreadId, active.cwd);
    }
    const queued = queuedForkLinesByKey.get(slotKey);
    if (!queued || queued.length === 0) return;
    const nextLine = queued.shift()!;
    if (queued.length === 0) queuedForkLinesByKey.delete(slotKey);
    queueMicrotask(() => options.replayQueuedLine(nextLine));
  }

  return {
    claimOrQueueFork(line: string, parsed: unknown): ForkSlotClaimResult {
      if (!isPlainRecord(parsed) || parsed.method !== "thread/fork") {
        return { kind: "proceed", slotClaimed: false };
      }
      const id = readRequestId(parsed);
      const sourceProviderThreadId = readSourceProviderThreadId(parsed);
      if (id === undefined || sourceProviderThreadId === undefined) {
        return { kind: "proceed", slotClaimed: false };
      }
      const cwd = readForkCwd(parsed);
      const slotKey = forkSlotKey(sourceProviderThreadId, cwd);
      if (activeForkByKey.has(slotKey)) {
        let queued = queuedForkLinesByKey.get(slotKey);
        if (!queued) {
          queued = [];
          queuedForkLinesByKey.set(slotKey, queued);
        }
        queued.push(line);
        return { kind: "queued" };
      }
      activeForkByKey.set(slotKey, {
        requestId: id,
        slotKey,
        sourceProviderThreadId,
        cwd,
        stateDir: options.getStateDir(),
        checkpointStaged: false,
      });
      activeForkKeyByRequestId.set(id, slotKey);
      return { kind: "proceed", slotClaimed: true };
    },

    releaseForkSlot,

    /**
     * Settles an outbound reply for an in-flight `thread/fork`, failing closed with `-32003` if a
     * staged checkpoint fork file was never consumed by the ACP proxy before a non-error reply,
     * and releases the fork slot to drain any queued forks for the same `(sourceSessionId, cwd)`.
     */
    settleForkReply(message: unknown): boolean {
      if (!isPlainRecord(message) || message.method !== undefined) return false;
      const id = readRequestId(message);
      if (id === undefined || (!("result" in message) && !("error" in message))) return false;
      const slotKey = activeForkKeyByRequestId.get(id);
      if (slotKey === undefined) return false;
      const active = activeForkByKey.get(slotKey);
      let rewritten = false;
      if (active?.requestId === id && active.checkpointStaged && message.error === undefined) {
        const stagedFile = pendingForkPointFile(active.stateDir, active.sourceProviderThreadId, active.cwd);
        if (stagedFile !== undefined && existsSync(stagedFile)) {
          delete message.result;
          message.error = { code: FORK_CHECKPOINT_UNSUPPORTED_CODE, message: CHECKPOINT_FORK_UNCONSUMED };
          rewritten = true;
        }
      }
      releaseForkSlot(id);
      return rewritten;
    },

    prepareForkRequest(enriched: unknown): PrepareForkRequestResult {
      if (!isPlainRecord(enriched) || enriched.method !== "thread/fork") {
        return { kind: "proceed", enriched };
      }
      const forkParams = isPlainRecord(enriched.params) ? enriched.params : null;
      if (!forkParams) return { kind: "proceed", enriched };
      const id = readRequestId(enriched);
      const sourceProviderThreadId = readSourceProviderThreadId(enriched);
      const cwd = readForkCwd(enriched);
      const stateDir = options.getStateDir();
      const rawCheckpointId = forkParams.sourceProviderCheckpointId;

      if (rawCheckpointId === undefined) {
        if (sourceProviderThreadId !== undefined) clearPendingForkPoint(stateDir, sourceProviderThreadId, cwd);
        return { kind: "proceed", enriched };
      }
      if (typeof rawCheckpointId !== "string" || rawCheckpointId.trim().length === 0) {
        if (sourceProviderThreadId !== undefined) clearPendingForkPoint(stateDir, sourceProviderThreadId, cwd);
        return {
          kind: "error",
          id,
          code: INVALID_PARAMS_ERROR_CODE,
          message: 'Invalid params for "thread/fork": sourceProviderCheckpointId must be a non-empty string',
        };
      }
      const checkpointId = rawCheckpointId.trim();
      if (sourceProviderThreadId !== undefined && isLiveSourceSessionUnproxied(sourceProviderThreadId)) {
        return {
          kind: "error",
          id,
          code: FORK_CHECKPOINT_UNSUPPORTED_CODE,
          message: CHECKPOINT_FORK_LIVE_UNPROXIED_SOURCE,
        };
      }
      if (
        !options.isProxyActiveForRequest(enriched) ||
        !stateDir ||
        sourceProviderThreadId === undefined ||
        !isSafeProxyStateId(sourceProviderThreadId) ||
        !writePendingForkPoint(stateDir, sourceProviderThreadId, checkpointId, cwd)
      ) {
        return {
          kind: "error",
          id,
          code: FORK_CHECKPOINT_UNSUPPORTED_CODE,
          message: CHECKPOINT_FORK_PROXY_UNAVAILABLE,
        };
      }
      if (id !== undefined) {
        const slotKey = activeForkKeyByRequestId.get(id);
        const active = slotKey !== undefined ? activeForkByKey.get(slotKey) : undefined;
        if (active?.requestId === id) active.checkpointStaged = true;
      }
      const { sourceProviderCheckpointId: _stripped, ...restParams } = forkParams;
      return { kind: "proceed", enriched: { ...enriched, params: restParams } };
    },

    trackInitializeRequest(id: string | number): void {
      pendingInitializeRequestIds.add(id);
    },

    untrackInitializeRequest(id: string | number): void {
      pendingInitializeRequestIds.delete(id);
    },

    noteIdentity(threadId: string, providerThreadId: string): void {
      if (providerThreadId.length > 0) {
        liveProviderThreadByThreadId.set(threadId, providerThreadId);
      }
    },

    rewriteInitializeResponse(message: unknown): boolean {
      if (!isPlainRecord(message) || message.method !== undefined || message.error !== undefined) return false;
      const id = readRequestId(message);
      if (id === undefined || !pendingInitializeRequestIds.delete(id)) return false;
      if (isGlobalProxyDisabled()) return false;
      const result = isPlainRecord(message.result) ? message.result : undefined;
      const capabilities = result && isPlainRecord(result.capabilities) ? result.capabilities : undefined;
      if (!capabilities || capabilities.fork !== "tip") return false;
      capabilities.fork = "checkpoint";
      return true;
    },

    attachStopCheckpoint(threadId: string, stopRequest: unknown, result: unknown): boolean {
      if (!isPlainRecord(result) || result.providerCheckpointId !== undefined) return false;
      const params = isPlainRecord(stopRequest) && isPlainRecord(stopRequest.params) ? stopRequest.params : undefined;
      if (params?.intent !== "interrupt") return false;
      if (manualCompactionThreads.has(threadId)) return false;
      const pendingCheckpoint = turnCheckpointByThread.get(threadId);
      if (pendingCheckpoint === undefined) return false;
      result.providerCheckpointId = pendingCheckpoint;
      return true;
    },

    /**
     * Tracks per-turn `messageId` checkpoints and attaches `providerCheckpointId` onto non-failed,
     * non-compaction `turn.boundary` deltas. Must run after `quotaLimits` (so rewritten quota/API
     * failures are already `status: "failed"`) and before `autoCompactionTracker` (so synthetic
     * mid-turn auto-compaction items never mask a real turn's checkpoint).
     */
    processThreadDeltas(threadId: string, deltas: readonly unknown[]): boolean {
      let modified = false;
      for (const delta of deltas) {
        if (!isPlainRecord(delta)) continue;
        const kind = delta.kind;
        if (kind === "turn.open" || kind === "session.reset" || kind === "session.ended") {
          turnCheckpointByThread.delete(threadId);
          manualCompactionThreads.delete(threadId);
          continue;
        }
        if (kind === "provider.error" && delta.settlesTurn === true) {
          turnCheckpointByThread.delete(threadId);
          manualCompactionThreads.delete(threadId);
          continue;
        }
        if (kind === "thread.identity" && typeof delta.providerThreadId === "string" && delta.providerThreadId.length > 0) {
          liveProviderThreadByThreadId.set(threadId, delta.providerThreadId);
          continue;
        }
        if (isManualCompactionOpenDelta(delta)) {
          manualCompactionThreads.add(threadId);
          turnCheckpointByThread.delete(threadId);
          continue;
        }
        const messageId = extractTurnCheckpointMessageId(delta);
        if (messageId !== undefined && !manualCompactionThreads.has(threadId)) {
          turnCheckpointByThread.set(threadId, messageId);
          continue;
        }
        if (kind === "turn.boundary") {
          const wasManualCompaction = manualCompactionThreads.delete(threadId);
          const checkpointId = turnCheckpointByThread.get(threadId);
          turnCheckpointByThread.delete(threadId);
          if (
            !wasManualCompaction &&
            delta.status !== "failed" &&
            checkpointId !== undefined &&
            delta.providerCheckpointId === undefined
          ) {
            delta.providerCheckpointId = checkpointId;
            modified = true;
          }
        }
      }
      return modified;
    },

    onThreadStop: clearThread,
    onThreadDiscard: clearThread,
    onSessionEnded: clearThread,
    dispose(): void {
      pendingInitializeRequestIds.clear();
      turnCheckpointByThread.clear();
      manualCompactionThreads.clear();
      liveProviderThreadByThreadId.clear();
      for (const active of activeForkByKey.values()) {
        clearPendingForkPoint(active.stateDir, active.sourceProviderThreadId, active.cwd);
      }
      activeForkByKey.clear();
      activeForkKeyByRequestId.clear();
      queuedForkLinesByKey.clear();
    },
  };
}
