import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAgyAppDataDir, resolveAntigravityProfileArgs } from "./agy-fork.ts";
import { BoundedMap } from "./runtime-primitives.ts";
import {
  SWARM_SCREENSHOT_ID_PATTERN,
  emptySwarmBoardSnapshot,
  type SwarmBoardSnapshot,
  type SwarmMember,
  type SwarmMessage,
  type SwarmPlan,
  type SwarmScreenshot,
  type SwarmScreenshotData,
  type SwarmWorkstream,
} from "./swarm-contract.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOCAL_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;
const WAKE_NOTICE_ABORT_RE = /stopped due to (?:server restart|user force cancellation)/i;
const WAKE_SYSTEM_MSG_RE = /\[swarm\]|\[board\]|\[bb message|\[bb system\]|Child thread updates|<USER_REQUEST>/i;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;

const MAX_MESSAGES = 200;
const MAX_SCREENSHOTS = 40;
const MAX_MESSAGE_TEXT_CHARS = 8_000;
const MAX_ERROR_TEXT_CHARS = 240;
const MAX_JSON_FILE_BYTES = 2 * 1024 * 1024;
const MAX_VIEW_JSON_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_TAIL_BYTES = 128 * 1024;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const MAX_TRANSCRIPT_CACHE = 256;
const MAX_STEP_INDEX = 10_000_000;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const BOARD_ACTIVITY_LABELS: Readonly<Record<string, string>> = {
  swarm_wait: "Waiting for posts",
  read_board: "Reading the board",
  post_message: "Posting to the board",
};

export interface ReadSwarmBoardOptions {
  appDataDir?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  maxFileBytes?: number;
}

interface MemberLiveInfo {
  activity: string | null;
  activityKind: "tool" | "thinking" | null;
  steps: number | null;
  turnEnded: boolean | null;
  lastError: string | null;
  lastActiveAtMs: number | null;
}

interface ParsedMemberEntry {
  member: SwarmMember;
  conversationId: string | null;
}

interface ExtractedScreenshot {
  publicItem: SwarmScreenshot;
  rawPath: string;
}

interface CachedTranscriptEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  info: MemberLiveInfo;
}

const EMPTY_LIVE_INFO: MemberLiveInfo = {
  activity: null,
  activityKind: null,
  steps: null,
  turnEnded: null,
  lastError: null,
  lastActiveAtMs: null,
};

const transcriptInfoCache = new BoundedMap<string, CachedTranscriptEntry>(MAX_TRANSCRIPT_CACHE);

interface CachedWorkerIdsEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  workerIds: ReadonlySet<string>;
}

interface CachedBoardMessagesEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  latestSeq: number;
  messages: readonly SwarmMessage[];
}

const EMPTY_WORKER_IDS: ReadonlySet<string> = new Set<string>();
const workerIdsCache = new BoundedMap<string, CachedWorkerIdsEntry>(MAX_TRANSCRIPT_CACHE);
const boardMessagesCache = new BoundedMap<string, CachedBoardMessagesEntry>(MAX_TRANSCRIPT_CACHE);

export function resolveSwarmAppDataDir(options?: ReadSwarmBoardOptions): string {
  if (options?.appDataDir) return options.appDataDir;
  const env = options?.env ?? process.env;
  return resolveAgyAppDataDir(resolveAntigravityProfileArgs(env), options?.home ?? homedir());
}

function readExactBytes(fd: number, size: number, position: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const bytesRead = readSync(fd, buf, offset, size - offset, position + offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
  }
  return offset === size ? buf : buf.subarray(0, offset);
}

/**
 * Opens a regular file read-only without blocking on POSIX FIFOs/named pipes.
 * Closes the descriptor immediately and returns null for directories, sockets, or pipes.
 */
function openRegularFileReadOnly(
  path: string,
  options?: { noFollow?: boolean },
): { fd: number; size: number; mtimeMs: number; ctimeMs: number } | null {
  let flags = constants.O_RDONLY;
  if (process.platform !== "win32") {
    if (typeof constants.O_NONBLOCK === "number") flags |= constants.O_NONBLOCK;
    if (options?.noFollow && typeof constants.O_NOFOLLOW === "number") flags |= constants.O_NOFOLLOW;
  }
  let fd: number | null = null;
  try {
    fd = openSync(path, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) {
      closeSync(fd);
      return null;
    }
    return { fd, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
  } catch {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    return null;
  }
}

/** Reads a JSON file only if its size fits within maxBytes; never tail-slices a JSON object. */
function readBoundedJsonText(path: string, maxBytes: number): string | null {
  if (!existsSync(path)) return null;
  const opened = openRegularFileReadOnly(path);
  if (!opened) return null;
  try {
    if (opened.size === 0 || opened.size > maxBytes) return null;
    return readExactBytes(opened.fd, opened.size, 0).toString("utf8");
  } catch {
    return null;
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }
}

/** Reads at most the trailing maxBytes of an NDJSON file without loading larger files into memory. */
function readBoundedTailLines(
  path: string,
  maxBytes: number,
): { text: string; tailTruncated: boolean; size: number; mtimeMs: number; ctimeMs: number } | null {
  if (!existsSync(path)) return null;
  const opened = openRegularFileReadOnly(path);
  if (!opened) return null;
  try {
    if (opened.size === 0) {
      return { text: "", tailTruncated: false, size: 0, mtimeMs: opened.mtimeMs, ctimeMs: opened.ctimeMs };
    }
    const start = Math.max(0, opened.size - maxBytes);
    const toRead = opened.size - start;
    let text = readExactBytes(opened.fd, toRead, start).toString("utf8");
    const tailTruncated = start > 0;
    if (tailTruncated) {
      const firstNewline = text.indexOf("\n");
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
    }
    return { text, tailTruncated, size: opened.size, mtimeMs: opened.mtimeMs, ctimeMs: opened.ctimeMs };
  } catch {
    return null;
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }
}

function safeNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function safeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return null;
  return value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseTimestampMs(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const localMatch = LOCAL_TIMESTAMP_RE.exec(trimmed);
  if (localMatch) {
    const dt = new Date(
      Number(localMatch[1]),
      Number(localMatch[2]) - 1,
      Number(localMatch[3]),
      Number(localMatch[4]),
      Number(localMatch[5]),
      Number(localMatch[6]),
    );
    const ms = dt.getTime();
    return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
  }
  const parsed = Date.parse(trimmed);
  const floored = Math.floor(parsed);
  return Number.isSafeInteger(floored) && floored >= 0 ? floored : null;
}

function cleanActivityLine(value: string, maxLen = 88): string {
  const cleaned = value
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3).trimEnd()}...` : cleaned;
}

function unquoteArg(val: unknown): string {
  if (typeof val !== "string") return "";
  const trimmed = val.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const decoded: unknown = JSON.parse(trimmed);
      return typeof decoded === "string" ? decoded : String(decoded);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function describeToolCallStep(tc: Record<string, unknown>): string {
  const name = typeof tc.name === "string" ? tc.name : "";
  if (!name) return "";
  if (BOARD_ACTIVITY_LABELS[name]) return BOARD_ACTIVITY_LABELS[name];
  const args = isPlainRecord(tc.args) ? tc.args : {};
  const summary = unquoteArg(args.toolSummary) || unquoteArg(args.toolAction);
  if (summary) return cleanActivityLine(summary);
  if (name === "call_mcp_tool") {
    const toolName = unquoteArg(args.ToolName);
    if (toolName) return cleanActivityLine(`MCP ${toolName}`);
  }
  const pathArg = unquoteArg(args.Path || args.AbsolutePath || args.TargetFile);
  if (pathArg) {
    const verb =
      name === "read_file" ? "Read" : name === "write_file" ? "Write" : name === "edit_file" ? "Edit" : "";
    if (verb) return cleanActivityLine(`${verb} ${basename(pathArg)}`);
  }
  if ((name === "code_search" || name === "grep_search") && args.Query) {
    return cleanActivityLine(`Search ${unquoteArg(args.Query)}`);
  }
  if (name === "swarm" && args.action) {
    return cleanActivityLine(`swarm ${unquoteArg(args.action)} ${unquoteArg(args.name)}`);
  }
  return cleanActivityLine(name);
}

function extractThinkingHeading(thinking: unknown): string {
  if (typeof thinking !== "string") return "";
  const matches = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  const last = matches.length > 0 ? matches[matches.length - 1]?.[1] : undefined;
  return last ? cleanActivityLine(last) : "";
}

function isWakeSystemMessage(content: unknown): boolean {
  if (typeof content !== "string" || content.trim().length === 0) return false;
  if (WAKE_NOTICE_ABORT_RE.test(content)) return false;
  return WAKE_SYSTEM_MSG_RE.test(content);
}

function readMemberLiveInfo(appDataDir: string, conversationId: string | null): MemberLiveInfo {
  if (!conversationId || !UUID_PATTERN.test(conversationId)) return EMPTY_LIVE_INFO;
  const transcriptFile = join(appDataDir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
  let stSize = -1;
  let stMtimeMs = -1;
  let stCtimeMs = -1;
  try {
    const st = statSync(transcriptFile);
    if (!st.isFile()) return EMPTY_LIVE_INFO;
    stSize = st.size;
    stMtimeMs = st.mtimeMs;
    stCtimeMs = st.ctimeMs;
    const cached = transcriptInfoCache.get(transcriptFile);
    if (cached && cached.size === stSize && cached.mtimeMs === stMtimeMs && cached.ctimeMs === stCtimeMs) {
      transcriptInfoCache.touch(transcriptFile);
      return cached.info;
    }
  } catch {
    transcriptInfoCache.delete(transcriptFile);
    return EMPTY_LIVE_INFO;
  }

  const tail = readBoundedTailLines(transcriptFile, MAX_TRANSCRIPT_TAIL_BYTES);
  if (!tail) return EMPTY_LIVE_INFO;
  const lines = tail.text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return EMPTY_LIVE_INFO;

  let steps: number | null = lines.length;
  let activity: string | null = null;
  let activityKind: "tool" | "thinking" | null = null;
  let lastError: string | null = null;
  let lastActiveAtMs: number | null = null;
  let checkedLast = false;
  let resultsCount = 0;
  let hasRunningGeneric = false;
  let resolvedTurnEnded: boolean | null = null;

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let step: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(lines[i]!);
      if (!isPlainRecord(parsed)) continue;
      step = parsed;
    } catch {
      continue;
    }

    if (lastActiveAtMs === null) {
      const ts = parseTimestampMs(nonEmptyString(step.created_at));
      if (ts !== null) lastActiveAtMs = ts;
    }

    if (!checkedLast) {
      checkedLast = true;
      const stepIdx = safeNonNegInt(step.step_index);
      if (stepIdx !== null) {
        const clamped = Math.min(stepIdx, MAX_STEP_INDEX);
        steps = Math.max(lines.length, clamped + 1 + (lines.length - 1 - i));
      }
      if (step.type === "ERROR_MESSAGE" || step.status === "ERROR") {
        const rawErr = nonEmptyString(step.error) ?? nonEmptyString(step.content) ?? "Step error";
        lastError = cleanActivityLine(rawErr, MAX_ERROR_TEXT_CHARS);
      }
    }

    if (step.type === "GENERIC") {
      resultsCount += 1;
      if (resolvedTurnEnded === null && step.status === "RUNNING") {
        hasRunningGeneric = true;
      }
      continue;
    }
    if (step.type === "SYSTEM_MESSAGE") {
      if (resolvedTurnEnded === null && isWakeSystemMessage(step.content)) {
        resolvedTurnEnded = false;
        if (!activity) {
          activity = "Thinking...";
          activityKind = "thinking";
        }
        break;
      }
      continue;
    }
    if (step.type === "USER_INPUT") {
      if (resolvedTurnEnded === null) resolvedTurnEnded = false;
      if (!activity) {
        activity = "Thinking...";
        activityKind = "thinking";
      }
      break;
    }
    if (step.type !== "PLANNER_RESPONSE") continue;

    const calls = Array.isArray(step.tool_calls)
      ? step.tool_calls.filter((item): item is Record<string, unknown> => isPlainRecord(item))
      : [];
    if (resolvedTurnEnded === null) {
      if (step.status === "CANCELED") {
        resolvedTurnEnded = true;
      } else if (step.status === "RUNNING" || step.status === "IN_PROGRESS") {
        resolvedTurnEnded = false;
      } else if (calls.length === 0) {
        resolvedTurnEnded = resultsCount === 0;
      } else {
        const hasWait = calls.some((c) => c.name === "swarm_wait");
        resolvedTurnEnded = hasWait && resultsCount >= calls.length && !hasRunningGeneric;
      }
    }

    if (!activity) {
      if (calls.some((c) => c.name === "swarm_wait")) break;
      const labeled = [...calls].reverse().find((c) => describeToolCallStep(c));
      const toolLabel = labeled ? describeToolCallStep(labeled) : "";
      if (toolLabel) {
        activity = toolLabel;
        activityKind = "tool";
        break;
      }
      const heading = extractThinkingHeading(step.thinking);
      if (heading) {
        activity = heading;
        activityKind = "thinking";
        break;
      }
    } else {
      break;
    }
  }

  if (resolvedTurnEnded === true) {
    activity = null;
    activityKind = null;
  }

  const info: MemberLiveInfo = {
    activity,
    activityKind,
    steps,
    turnEnded: resolvedTurnEnded,
    lastError,
    lastActiveAtMs,
  };
  transcriptInfoCache.set(transcriptFile, {
    size: tail.size,
    mtimeMs: tail.mtimeMs,
    ctimeMs: tail.ctimeMs,
    info,
  });
  return info;
}

function parseMembers(raw: Record<string, unknown> | null): { title: string | null; entries: ParsedMemberEntry[] } {
  if (!raw) return { title: null, entries: [] };
  const title = nonEmptyString(raw.title);
  const membersMap = isPlainRecord(raw.members) ? raw.members : null;
  if (!membersMap) return { title, entries: [] };

  const entries: ParsedMemberEntry[] = [];
  for (const [name, entry] of Object.entries(membersMap)) {
    if (!isPlainRecord(entry)) continue;
    const role = nonEmptyString(entry.role) ?? (name === "coordinator" ? "coordinator" : "worker");
    const phase = nonEmptyString(entry.phase) ?? nonEmptyString(entry.desired_state) ?? "UNKNOWN";
    const wakeMode = nonEmptyString(entry.wake_mode);
    const model = nonEmptyString(entry.applied_model) ?? nonEmptyString(entry.model) ?? nonEmptyString(entry.desired_model);
    const workspaceMode = nonEmptyString(entry.workspace_mode);
    const killed = entry.killed === true;
    const lastReadSeq = safeInt(entry.last_read_seq);
    const conversationId = nonEmptyString(entry.conversation_id);

    entries.push({
      conversationId,
      member: {
        name,
        role,
        phase,
        wakeMode,
        model,
        workspaceMode,
        killed,
        lastReadSeq,
        ...EMPTY_LIVE_INFO,
      },
    });
  }

  entries.sort((a, b) => {
    if (a.member.role === "coordinator" && b.member.role !== "coordinator") return -1;
    if (b.member.role === "coordinator" && a.member.role !== "coordinator") return 1;
    if (a.member.killed !== b.member.killed) return a.member.killed ? 1 : -1;
    return a.member.name.localeCompare(b.member.name);
  });

  return { title, entries };
}

function parsePlan(raw: Record<string, unknown> | null): SwarmPlan | null {
  if (!raw) return null;
  const goalObj = isPlainRecord(raw.goal) ? raw.goal : null;
  const goalTitle = nonEmptyString(goalObj?.title);
  const goalLine = nonEmptyString(goalObj?.line);

  const tasks: Record<string, string> = {};
  if (isPlainRecord(raw.tasks)) {
    for (const [key, value] of Object.entries(raw.tasks)) {
      const text = nonEmptyString(value);
      if (text) tasks[key] = text;
    }
  }

  const threads: SwarmPlan["threads"] = [];
  if (Array.isArray(raw.threads)) {
    for (const item of raw.threads) {
      if (!isPlainRecord(item)) continue;
      const id = nonEmptyString(item.id);
      const title = nonEmptyString(item.title);
      if (!id || !title) continue;
      const taskList = Array.isArray(item.tasks)
        ? item.tasks.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [];
      threads.push({
        id,
        title,
        goal: nonEmptyString(item.goal),
        tasks: taskList,
      });
    }
  }

  if (!goalTitle && !goalLine && Object.keys(tasks).length === 0 && threads.length === 0) {
    return null;
  }
  return { goalTitle, goalLine, tasks, threads };
}

function parseViewJson(
  swarmDir: string,
  maxBytes: number,
): { headline: string | null; workstreams: SwarmWorkstream[] } {
  const raw = parseJsonObject(readBoundedJsonText(join(swarmDir, "view.json"), Math.min(maxBytes, MAX_VIEW_JSON_BYTES)));
  if (!raw) return { headline: null, workstreams: [] };
  const headline = nonEmptyString(raw.headline);
  const workstreams: SwarmWorkstream[] = [];
  if (Array.isArray(raw.workstreams)) {
    for (const ws of raw.workstreams.slice(0, 64)) {
      if (!isPlainRecord(ws)) continue;
      const id = nonEmptyString(ws.id) ?? nonEmptyString(ws.title);
      const title = nonEmptyString(ws.title);
      if (!id || !title) continue;
      const owners = Array.isArray(ws.owners)
        ? ws.owners.filter((owner): owner is string => typeof owner === "string" && owner.trim().length > 0)
        : [];
      workstreams.push({
        id,
        title,
        owners,
        state: nonEmptyString(ws.state) ?? "active",
        note: nonEmptyString(ws.note),
      });
    }
  }
  return { headline, workstreams };
}

function normalizeScreenshotPath(raw: string): string {
  const unwrapped = raw.trim().replace(/^`+|`+$/g, "").trim();
  if (!unwrapped || unwrapped.includes("\0") || UNC_OR_DEVICE_PATH_RE.test(unwrapped)) {
    return "";
  }
  if (/^file:\/\//i.test(unwrapped)) {
    try {
      const url = new URL(unwrapped);
      if (url.protocol !== "file:") return "";
      if (url.hostname && url.hostname.toLowerCase() !== "localhost") return "";
      const filePath = fileURLToPath(url);
      if (!filePath || filePath.includes("\0") || UNC_OR_DEVICE_PATH_RE.test(filePath)) return "";
      return filePath;
    } catch {
      return "";
    }
  }
  return unwrapped;
}

/** Linear-time parser for `Screenshot: <path> | <optional caption>` lines without backtracking. */
function parseScreenshotLine(rawLine: string): { rawPath: string; caption: string | null } | null {
  const trimmed = rawLine.trim();
  if (trimmed.length < 12 || !/^screenshot:/i.test(trimmed)) return null;
  const rest = trimmed.slice("Screenshot:".length);
  const pipeIdx = rest.indexOf("|");
  const rawPart = pipeIdx >= 0 ? rest.slice(0, pipeIdx) : rest;
  const captionPart = pipeIdx >= 0 ? rest.slice(pipeIdx + 1) : "";
  const rawPath = normalizeScreenshotPath(rawPart);
  if (!rawPath) return null;
  return { rawPath, caption: nonEmptyString(captionPart) };
}

function extractBoardScreenshots(messages: readonly SwarmMessage[]): ExtractedScreenshot[] {
  const extracted: ExtractedScreenshot[] = [];
  for (const msg of messages) {
    const lines = msg.text.split(/\r?\n/);
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const parsedLine = parseScreenshotLine(lines[lineIdx]!);
      if (!parsedLine) continue;
      const fileName = basename(parsedLine.rawPath) || "screenshot";
      extracted.push({
        rawPath: parsedLine.rawPath,
        publicItem: {
          id: `${msg.seq}:${lineIdx}`,
          seq: msg.seq,
          agent: msg.agent,
          caption: parsedLine.caption,
          fileName,
          time: msg.time,
        },
      });
    }
  }
  return extracted.length > MAX_SCREENSHOTS ? extracted.slice(-MAX_SCREENSHOTS) : extracted;
}

function parseBoardMessages(
  raw: { text: string; tailTruncated: boolean } | null,
): {
  messages: SwarmMessage[];
  screenshots: ExtractedScreenshot[];
  totalMessages: number;
  truncated: boolean;
} {
  if (!raw) return { messages: [], screenshots: [], totalMessages: 0, truncated: false };
  const parsed: SwarmMessage[] = [];
  let fallbackSeq = 0;

  for (const line of raw.text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      const candidate: unknown = JSON.parse(trimmed);
      if (!isPlainRecord(candidate)) continue;
      obj = candidate;
    } catch {
      // Ignore partial or malformed lines written concurrently by agy.
      continue;
    }
    fallbackSeq += 1;
    const seq = safeNonNegInt(obj.seq) ?? fallbackSeq;
    const agent = nonEmptyString(obj.agent) ?? "unknown";
    const rawText = typeof obj.text === "string" ? obj.text : "";
    const text =
      rawText.length > MAX_MESSAGE_TEXT_CHARS
        ? `${rawText.slice(0, MAX_MESSAGE_TEXT_CHARS - 3)}...`
        : rawText;
    const time = nonEmptyString(obj.time);
    parsed.push({
      seq,
      agent,
      text,
      time,
      timeMs: parseTimestampMs(time),
      kind: nonEmptyString(obj.kind),
      channel: nonEmptyString(obj.channel),
    });
  }

  const totalMessages = parsed.length;
  const truncated = raw.tailTruncated || totalMessages > MAX_MESSAGES;
  const messages = totalMessages > MAX_MESSAGES ? parsed.slice(-MAX_MESSAGES) : parsed;
  const screenshots = extractBoardScreenshots(messages);
  return { messages, screenshots, totalMessages, truncated };
}

function matchesImageMagic(buf: Buffer, mimeType: string): boolean {
  switch (mimeType) {
    case "image/png":
      return (
        buf.length >= 8 &&
        buf[0] === 0x89 &&
        buf[1] === 0x50 &&
        buf[2] === 0x4e &&
        buf[3] === 0x47 &&
        buf[4] === 0x0d &&
        buf[5] === 0x0a &&
        buf[6] === 0x1a &&
        buf[7] === 0x0a
      );
    case "image/jpeg":
      return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case "image/gif": {
      if (buf.length < 6) return false;
      const header = buf.subarray(0, 6).toString("ascii");
      return header === "GIF87a" || header === "GIF89a";
    }
    case "image/webp":
      return (
        buf.length >= 12 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP"
      );
    default:
      return false;
  }
}

export function readSwarmWorkerConversationIds(
  providerThreadId: string,
  options?: ReadSwarmBoardOptions,
): ReadonlySet<string> {
  const trimmedId = providerThreadId.trim();
  if (!UUID_PATTERN.test(trimmedId)) return EMPTY_WORKER_IDS;
  const appDataDir = resolveSwarmAppDataDir(options);
  const membersPath = join(appDataDir, "brain", trimmedId, ".system_generated", "swarm", "members.json");
  try {
    const st = statSync(membersPath);
    if (!st.isFile()) return EMPTY_WORKER_IDS;
    const cached = workerIdsCache.get(membersPath);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs) {
      workerIdsCache.touch(membersPath);
      return cached.workerIds;
    }
  } catch {
    workerIdsCache.delete(membersPath);
    return EMPTY_WORKER_IDS;
  }

  const opened = openRegularFileReadOnly(membersPath);
  if (!opened) return EMPTY_WORKER_IDS;
  let rawText: string | null = null;
  try {
    const maxBytes = options?.maxFileBytes ?? MAX_JSON_FILE_BYTES;
    if (opened.size > 0 && opened.size <= maxBytes) {
      rawText = readExactBytes(opened.fd, opened.size, 0).toString("utf8");
    }
  } catch {
    rawText = null;
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }

  const parsed = parseMembers(parseJsonObject(rawText));
  const coordLower = trimmedId.toLowerCase();
  const ids = new Set<string>();
  for (const { member, conversationId } of parsed.entries) {
    if (member.role === "coordinator" || member.name.toLowerCase() === "coordinator") continue;
    if (!conversationId || !UUID_PATTERN.test(conversationId)) continue;
    const lower = conversationId.toLowerCase();
    if (lower !== coordLower) ids.add(lower);
  }
  workerIdsCache.set(membersPath, {
    size: opened.size,
    mtimeMs: opened.mtimeMs,
    ctimeMs: opened.ctimeMs,
    workerIds: ids,
  });
  return ids;
}

export function readNewSwarmBoardMessages(
  providerThreadId: string,
  afterSeq: number,
  options?: ReadSwarmBoardOptions,
): { latestSeq: number; messages: SwarmMessage[] } {
  const trimmedId = providerThreadId.trim();
  if (!UUID_PATTERN.test(trimmedId)) return { latestSeq: afterSeq, messages: [] };
  const appDataDir = resolveSwarmAppDataDir(options);
  const boardPath = join(appDataDir, "brain", trimmedId, ".system_generated", "swarm", "board.jsonl");
  try {
    const st = statSync(boardPath);
    if (!st.isFile()) return { latestSeq: afterSeq, messages: [] };
    const cached = boardMessagesCache.get(boardPath);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs) {
      boardMessagesCache.touch(boardPath);
      if (cached.latestSeq <= afterSeq) return { latestSeq: cached.latestSeq, messages: [] };
      return {
        latestSeq: cached.latestSeq,
        messages: cached.messages.filter((m) => m.seq > afterSeq),
      };
    }
  } catch {
    boardMessagesCache.delete(boardPath);
    return { latestSeq: afterSeq, messages: [] };
  }

  const maxBytes = options?.maxFileBytes ?? MAX_JSON_FILE_BYTES;
  const boardRaw = readBoundedTailLines(boardPath, maxBytes);
  if (!boardRaw) return { latestSeq: afterSeq, messages: [] };
  const { messages } = parseBoardMessages(boardRaw);
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const latestSeq = sorted.reduce((max, m) => Math.max(max, m.seq), 0);
  boardMessagesCache.set(boardPath, {
    size: boardRaw.size,
    mtimeMs: boardRaw.mtimeMs,
    ctimeMs: boardRaw.ctimeMs,
    latestSeq,
    messages: sorted,
  });
  return {
    latestSeq: Math.max(afterSeq, latestSeq),
    messages: sorted.filter((m) => m.seq > afterSeq),
  };
}

export function readSwarmBoard(providerThreadId: string, options?: ReadSwarmBoardOptions): SwarmBoardSnapshot {
  const trimmedId = providerThreadId.trim();
  if (!UUID_PATTERN.test(trimmedId)) {
    return emptySwarmBoardSnapshot(null);
  }

  const maxBytes = options?.maxFileBytes ?? MAX_JSON_FILE_BYTES;
  const appDataDir = resolveSwarmAppDataDir(options);
  const swarmDir = join(appDataDir, "brain", trimmedId, ".system_generated", "swarm");
  if (!existsSync(swarmDir)) {
    return emptySwarmBoardSnapshot(trimmedId);
  }

  const membersRaw = parseJsonObject(readBoundedJsonText(join(swarmDir, "members.json"), maxBytes));
  const boardRaw = readBoundedTailLines(join(swarmDir, "board.jsonl"), maxBytes);
  const swarmRaw = parseJsonObject(readBoundedJsonText(join(swarmDir, "swarm.json"), maxBytes));
  const planRaw = parseJsonObject(readBoundedJsonText(join(swarmDir, "plan.json"), maxBytes));

  const hasSwarmFiles = membersRaw !== null || boardRaw !== null || swarmRaw !== null;
  if (!hasSwarmFiles) {
    return emptySwarmBoardSnapshot(trimmedId);
  }

  const { title, entries } = parseMembers(membersRaw);
  const members: SwarmMember[] = entries.map(({ member, conversationId }) => {
    if (member.killed || member.phase.toLowerCase() === "killed") return member;
    const liveConversationId = conversationId ?? (member.role === "coordinator" ? trimmedId : null);
    return {
      ...member,
      ...readMemberLiveInfo(appDataDir, liveConversationId),
    };
  });
  const { messages, screenshots, totalMessages, truncated } = parseBoardMessages(boardRaw);
  const plan = parsePlan(planRaw);
  const { headline, workstreams } = parseViewJson(swarmDir, maxBytes);

  return {
    exists: true,
    providerThreadId: trimmedId,
    title,
    swarmId: nonEmptyString(swarmRaw?.swarm_id) ?? trimmedId,
    createdAt: nonEmptyString(swarmRaw?.created_at),
    headline,
    plan,
    workstreams,
    members,
    messages,
    screenshots: screenshots.map((item) => item.publicItem),
    totalMessages,
    truncated,
  };
}

function isPathStrictlyInside(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const rel = relative(root, target);
    return rel.length > 0 && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
  });
}

export function readSwarmScreenshot(
  providerThreadId: string,
  screenshotId: string,
  options?: ReadSwarmBoardOptions,
): SwarmScreenshotData {
  const trimmedId = providerThreadId.trim();
  if (!UUID_PATTERN.test(trimmedId) || !SWARM_SCREENSHOT_ID_PATTERN.test(screenshotId)) {
    return { found: false, dataUrl: null, error: "Invalid swarm screenshot request" };
  }

  const maxBytes = options?.maxFileBytes ?? MAX_JSON_FILE_BYTES;
  const appDataDir = resolveSwarmAppDataDir(options);
  const swarmDir = join(appDataDir, "brain", trimmedId, ".system_generated", "swarm");
  if (!existsSync(swarmDir)) {
    return { found: false, dataUrl: null, error: "Swarm directory not found" };
  }

  const boardRaw = readBoundedTailLines(join(swarmDir, "board.jsonl"), maxBytes);
  const { screenshots } = parseBoardMessages(boardRaw);
  const matched = screenshots.find((item) => item.publicItem.id === screenshotId);
  if (!matched) {
    return { found: false, dataUrl: null, error: "Screenshot not found on swarm board" };
  }

  if (UNC_OR_DEVICE_PATH_RE.test(matched.rawPath) || !isAbsolute(matched.rawPath)) {
    return { found: false, dataUrl: null, error: "Screenshot path must be absolute" };
  }

  // Restrict readable image paths strictly to this swarm's coordinator and member conversation dirs.
  const allowedIds = new Set<string>([trimmedId]);
  const membersRaw = parseJsonObject(readBoundedJsonText(join(swarmDir, "members.json"), maxBytes));
  const { entries } = parseMembers(membersRaw);
  for (const { conversationId } of entries) {
    if (conversationId && UUID_PATTERN.test(conversationId)) {
      allowedIds.add(conversationId);
    }
  }

  const allowedRawRoots: string[] = [];
  const allowedRealRoots: string[] = [];
  for (const convId of allowedIds) {
    const candidateRoot = resolve(appDataDir, "brain", convId);
    allowedRawRoots.push(candidateRoot);
    if (!existsSync(candidateRoot)) continue;
    try {
      allowedRealRoots.push(realpathSync(candidateRoot));
    } catch {
      // Ignore unreadable member directories.
    }
  }
  if (allowedRealRoots.length === 0) {
    return { found: false, dataUrl: null, error: "Swarm conversation directory unavailable" };
  }

  // Lexical pre-containment runs before any filesystem probe so outside/UNC paths never touch disk or SMB.
  const lexicalTarget = resolve(matched.rawPath);
  if (!isPathStrictlyInside(lexicalTarget, allowedRawRoots) && !isPathStrictlyInside(lexicalTarget, allowedRealRoots)) {
    return {
      found: false,
      dataUrl: null,
      error: "Screenshot path is outside this swarm's conversation directories",
    };
  }

  let resolvedTarget: string;
  try {
    resolvedTarget = realpathSync(lexicalTarget);
  } catch {
    return { found: false, dataUrl: null, error: "Screenshot file not found" };
  }

  if (!isPathStrictlyInside(resolvedTarget, allowedRealRoots)) {
    return {
      found: false,
      dataUrl: null,
      error: "Screenshot path is outside this swarm's conversation directories",
    };
  }

  const ext = extname(resolvedTarget).toLowerCase();
  const mimeType = MIME_BY_EXT[ext];
  if (!mimeType) {
    return { found: false, dataUrl: null, error: "Unsupported image extension" };
  }

  const opened = openRegularFileReadOnly(resolvedTarget, { noFollow: true });
  if (!opened) {
    return { found: false, dataUrl: null, error: "Screenshot target is not a regular file" };
  }
  try {
    if (opened.size === 0 || opened.size > MAX_SCREENSHOT_BYTES) {
      return { found: false, dataUrl: null, error: "Screenshot exceeds size limit" };
    }
    const buf = readExactBytes(opened.fd, opened.size, 0);
    if (buf.byteLength !== opened.size || !matchesImageMagic(buf, mimeType)) {
      return { found: false, dataUrl: null, error: "File does not match expected image format" };
    }
    return {
      found: true,
      dataUrl: `data:${mimeType};base64,${buf.toString("base64")}`,
      error: null,
    };
  } catch {
    return { found: false, dataUrl: null, error: "Failed to read screenshot" };
  } finally {
    try { closeSync(opened.fd); } catch { /* ignore */ }
  }
}
