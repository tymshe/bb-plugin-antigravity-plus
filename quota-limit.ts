import type { ProviderErrorInfo, ProviderRateLimitState } from "@get-bb/plugin-sdk/provider-bridge";
import { BoundedSet } from "./runtime-primitives.ts";

/*
 * What: turns agy's inline quota-reached and transient 5xx server notices into failed turns.
 *
 * Why: when an Antigravity quota runs out or Google's servers return a transient 5xx error
 * mid-turn, agy does not fail the ACP prompt. It streams one ⚠ assistant message and ends
 * the prompt with `end_turn`, so bb records a completed turn and nothing retries it. The
 * shared ACP bridge has no error classification hook, so this module rewrites the bridge's
 * own `thread/delta` output on the host:
 * - Quota notices ("⚠ … quota reached … Resets in 2h53m16s.") rewrite `turn.boundary` into:
 *   1. `provider.rateLimits`, a blocked subscription-window snapshot whose reset is the time
 *      agy reported, so BB's Provider Retry knows when to retry;
 *   2. `provider.error` with `errorInfo.category: "rate-limit"` (HTTP 429);
 *   3. the original boundary with `status: "failed"`, which puts the thread in `error`.
 * - Transient 500/502/503/504 server notices (such as "⚠ Our servers are experiencing high
 *   traffic right now … (UNAVAILABLE (code 503): …)") rewrite `turn.boundary` into:
 *   1. `provider.error` with `errorInfo.category: "internal"` and the reported HTTP status
 *      code, so BB's Provider Retry schedules its doubling "Provider unavailable" backoff
 *      starting at 1-2 minutes (up to 4 retries) without touching `provider.rateLimits`;
 *   2. the original boundary with `status: "failed"`.
 *
 * Gotchas:
 * - Only the turn's LAST assistant message counts, and only when it starts with agy's ⚠
 *   marker and matches a quota or transient 5xx notice on its first line. Agent prose, 4xx
 *   notices (such as 400 INVALID_ARGUMENT or 404 NOT_FOUND), or a notice followed by more
 *   work (any other item opening or closing, including a tool call that arrives already
 *   closed) leaves the turn untouched.
 * - Per-turn state exists only while an assistant message is the latest thing in the turn;
 *   the boundary and session end drop it, so idle threads hold no memory. Only a thread whose
 *   last turn was quota-blocked stays remembered, until its next normal turn or `forgetThread`.
 * - A transient 5xx notice does not touch `provider.rateLimits` or clear an existing quota
 *   block entry; the next normal turn still publishes an allowed snapshot.
 * - A quota notice without a parsable "Resets in" still fails the turn as a rate limit, with
 *   an unknown reset; Provider Retry then records "not-resettable" instead of guessing.
 */

export const ANTIGRAVITY_RATE_LIMIT_PROVIDER_ID = "antigravity-plus";
export const QUOTA_REACHED_PROVIDER_CODE = "quota_reached";

export type UnavailableHttpStatusCode = 500 | 502 | 503 | 504;
export type UnavailableProviderCode =
  | "server_error"
  | "bad_gateway"
  | "service_unavailable"
  | "deadline_exceeded";

const QUOTA_WINDOW_KEY = "antigravity-quota";
const QUOTA_WINDOW_LABEL = "Antigravity quota";
/** agy's notices are one or two lines; anything longer is the agent talking. */
const MAX_NOTICE_LENGTH = 600;
const LEADING_WARNING_PATTERN = /^⚠️?\s*/;
const NOTICE_PATTERN = /^⚠️?\s*[^\n]*\bquota\b/i;
const QUOTA_EXHAUSTION_PATTERN = /\b(?:reached|exceeded|exhausted|limit|depleted|out\s+of\s+quota|ran\s+out)\b/i;
const RESETS_IN_PATTERN = /\bresets?\s+in\s+((?:\d+\s*(?:d|h|m|s)(?![a-z])(?:\s+(?=\d))?)+)(?!\s*\d)/i;
const DURATION_PART_PATTERN = /(\d+)\s*(d|h|m|s)(?![a-z])/gi;
const GRPC_UNAVAILABLE_PATTERN =
  /\b(?:UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|SERVICE_UNAVAILABLE|BAD_GATEWAY|GATEWAY_TIMEOUT|UNKNOWN)\s*\(\s*code\s*:?\s*(500|502|503|504)\s*\)/;
const SERVER_UNAVAILABLE_CUE_PATTERN =
  /\b(?:our\s+servers\b|high\s+traffic|no\s+capacity|service\s+(?:is\s+)?(?:currently\s+|temporarily\s+)?unavailable|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout)\b/i;
const HTTP_UNAVAILABLE_CODE_PATTERN =
  /(?<!\bexit(?:ed\s+with)?\s+)\b(?:status\s+code|code|http(?:\/[\d.]+)?|status)\s*[:=]?\s*(500|502|503|504)\b/i;
const UNAVAILABLE_STATUS_MAP = new Map<string, {
  readonly httpStatusCode: UnavailableHttpStatusCode;
  readonly providerCode: UnavailableProviderCode;
}>([
  ["500", { httpStatusCode: 500, providerCode: "server_error" }],
  ["502", { httpStatusCode: 502, providerCode: "bad_gateway" }],
  ["503", { httpStatusCode: 503, providerCode: "service_unavailable" }],
  ["504", { httpStatusCode: 504, providerCode: "deadline_exceeded" }],
]);
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const MAX_RESET_DURATION_MS = 365 * 86_400_000;
const MAX_BLOCKED_THREADS = 512;

export interface QuotaNotice {
  message: string;
  resetsAtMs: number | null;
}

export interface UnavailableNotice {
  message: string;
  httpStatusCode: UnavailableHttpStatusCode;
  providerCode: UnavailableProviderCode;
}

export type TerminalNotice =
  | ({ kind: "quota" } & QuotaNotice)
  | ({ kind: "unavailable" } & UnavailableNotice);

/** agy's quota notice in an assistant message, or null when the message is anything else. */
export function parseQuotaNotice(text: string, nowMs: number): QuotaNotice | null {
  const message = text.trim();
  if (
    message.length === 0 ||
    message.length > MAX_NOTICE_LENGTH ||
    !NOTICE_PATTERN.test(message) ||
    !QUOTA_EXHAUSTION_PATTERN.test(message)
  ) {
    return null;
  }
  const resetsIn = RESETS_IN_PATTERN.exec(message)?.[1];
  let resetsAtMs: number | null = null;
  if (resetsIn !== undefined) {
    let durationMs = 0;
    for (const [, amount, unit] of resetsIn.matchAll(DURATION_PART_PATTERN)) {
      durationMs += Number(amount) * UNIT_MS[unit!.toLowerCase()]!;
      if (!Number.isFinite(durationMs) || durationMs > MAX_RESET_DURATION_MS) {
        durationMs = Number.NaN;
        break;
      }
    }
    if (Number.isFinite(durationMs) && Number.isFinite(nowMs)) {
      const candidate = Math.max(0, Math.round(nowMs + durationMs));
      if (Number.isSafeInteger(candidate)) resetsAtMs = candidate;
    }
  }
  return { message, resetsAtMs };
}

/** agy's transient 500/502/503/504 server notice in an assistant message, or null otherwise. */
export function parseUnavailableNotice(text: string): UnavailableNotice | null {
  const message = text.trim();
  if (
    message.length === 0 ||
    message.length > MAX_NOTICE_LENGTH ||
    !LEADING_WARNING_PATTERN.test(message)
  ) {
    return null;
  }
  const firstLineEnd = message.indexOf("\n");
  const firstLine = firstLineEnd === -1 ? message : message.slice(0, firstLineEnd);
  const codeText = GRPC_UNAVAILABLE_PATTERN.exec(firstLine)?.[1] ?? (
    SERVER_UNAVAILABLE_CUE_PATTERN.test(firstLine)
      ? HTTP_UNAVAILABLE_CODE_PATTERN.exec(firstLine)?.[1]
      : undefined
  );
  if (codeText === undefined) return null;
  const status = UNAVAILABLE_STATUS_MAP.get(codeText);
  if (status === undefined) return null;
  return {
    message,
    httpStatusCode: status.httpStatusCode,
    providerCode: status.providerCode,
  };
}

/** Classifies an assistant message as an agy quota or transient 5xx notice, or null. */
export function parseTerminalNotice(text: string, nowMs: number): TerminalNotice | null {
  const quota = parseQuotaNotice(text, nowMs);
  if (quota !== null && quota.resetsAtMs !== null) return { kind: "quota", ...quota };
  const unavailable = parseUnavailableNotice(text);
  if (unavailable !== null) return { kind: "unavailable", ...unavailable };
  if (quota !== null) return { kind: "quota", ...quota };
  return null;
}

function providerErrorInfo(notice: TerminalNotice): ProviderErrorInfo {
  switch (notice.kind) {
    case "quota":
      return {
        category: "rate-limit",
        providerCode: QUOTA_REACHED_PROVIDER_CODE,
        httpStatusCode: 429,
      };
    case "unavailable":
      return {
        category: "internal",
        providerCode: notice.providerCode,
        httpStatusCode: notice.httpStatusCode,
      };
    default: {
      const _exhaustive: never = notice;
      return _exhaustive;
    }
  }
}

function rateLimitState(status: "blocked" | "allowed", notice: QuotaNotice | null): ProviderRateLimitState {
  return {
    providerId: ANTIGRAVITY_RATE_LIMIT_PROVIDER_ID,
    status,
    kind: "subscription-window",
    windows: [{
      providerKey: QUOTA_WINDOW_KEY,
      label: QUOTA_WINDOW_LABEL,
      status,
      resetsAtMs: notice?.resetsAtMs ?? null,
    }],
    reachedReason: notice?.message ?? null,
    overageStatus: null,
    overageReason: null,
  };
}

interface ThreadState {
  /** Text of the turn's most recent assistant message, while nothing else has followed it. */
  lastMessage: string;
  streamOpen: boolean;
}

type Delta = { kind?: unknown; channel?: unknown; text?: unknown; status?: unknown; [key: string]: unknown };

export function createQuotaLimitTracker(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const threads = new Map<string, ThreadState>();
  const blockedThreads = new BoundedSet<string>(MAX_BLOCKED_THREADS);

  function stateFor(threadId: string): ThreadState {
    let state = threads.get(threadId);
    if (!state) {
      state = { lastMessage: "", streamOpen: false };
      threads.set(threadId, state);
    }
    return state;
  }

  /** Returns rewritten deltas, or the same array when nothing changed. */
  function processDeltas<T extends Delta>(threadId: string, deltas: readonly T[]): readonly (T | Delta)[] {
    let rewritten: (T | Delta)[] | undefined;
    for (const [index, delta] of deltas.entries()) {
      const replacement = processDelta(threadId, delta);
      if (replacement !== undefined) {
        rewritten ??= deltas.slice(0, index);
        rewritten.push(...replacement);
      } else {
        rewritten?.push(delta);
      }
    }
    return rewritten ?? deltas;
  }

  function processDelta(threadId: string, delta: Delta): Delta[] | undefined {
    switch (delta?.kind) {
      case "item.textDelta":
        if (delta.channel === "agentMessage" && typeof delta.text === "string") {
          const state = stateFor(threadId);
          if (!state.streamOpen) state.lastMessage = "";
          state.streamOpen = true;
          if (state.lastMessage.length <= MAX_NOTICE_LENGTH) state.lastMessage += delta.text;
        } else {
          threads.delete(threadId);
        }
        return undefined;
      case "item.textClose":
        if (delta.channel === "agentMessage") {
          const existing = threads.get(threadId);
          if (typeof delta.text === "string" && (delta.text.length > 0 || !existing?.streamOpen)) {
            const state = stateFor(threadId);
            state.lastMessage = delta.text.slice(0, MAX_NOTICE_LENGTH + 1);
            state.streamOpen = false;
          } else if (existing) {
            existing.streamOpen = false;
          }
        }
        return undefined;
      case "item.open":
      case "item.close":
      case "turn.open":
      case "input.accepted":
      case "input.provider":
      case "session.reset":
      case "session.ended":
        threads.delete(threadId);
        return undefined;
      case "turn.boundary": {
        const lastMessage = threads.get(threadId)?.lastMessage ?? "";
        threads.delete(threadId);
        if (delta.status !== "completed") return undefined;
        const notice = parseTerminalNotice(lastMessage, now());
        if (notice === null) {
          if (!blockedThreads.delete(threadId)) return undefined;
          return [{ kind: "provider.rateLimits", rateLimits: rateLimitState("allowed", null) }, delta];
        }
        const providerTurnId = typeof delta.providerTurnId === "string" ? { providerTurnId: delta.providerTurnId } : {};
        const errorDelta: Delta = {
          kind: "provider.error",
          message: notice.message,
          errorInfo: providerErrorInfo(notice),
          ...providerTurnId,
        };
        const failedBoundary: Delta = { ...delta, status: "failed", error: { message: notice.message } };
        switch (notice.kind) {
          case "quota":
            blockedThreads.add(threadId);
            return [
              { kind: "provider.rateLimits", rateLimits: rateLimitState("blocked", notice) },
              errorDelta,
              failedBoundary,
            ];
          case "unavailable":
            return [errorDelta, failedBoundary];
          default: {
            const _exhaustive: never = notice;
            return _exhaustive;
          }
        }
      }
      default:
        return undefined;
    }
  }

  return {
    processDeltas,
    onThreadStop(threadId: string) { threads.delete(threadId); },
    /** Drops everything remembered for a discarded thread. */
    forgetThread(threadId: string) {
      threads.delete(threadId);
      blockedThreads.delete(threadId);
    },
    /** Number of threads holding any state; for diagnostics and tests. */
    trackedThreadCount() {
      return new Set([...threads.keys(), ...blockedThreads]).size;
    },
    dispose() {
      threads.clear();
      blockedThreads.clear();
    },
  };
}
