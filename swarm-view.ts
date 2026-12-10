import {
  swarmMentionPattern,
  type SwarmBoardSnapshot,
  type SwarmMember,
  type SwarmMessage,
  type SwarmPlan,
  type SwarmWorkstream,
} from "./swarm-contract.ts";

export type SwarmMemberState = "working" | "thinking" | "waiting" | "error" | "stopped";
export type SwarmMemberDisplayState = SwarmMemberState | "done";
export type SwarmMessageTagKind = "brief" | "done" | "stall" | "blocked";
export type SwarmTicketStatus = "active" | "done" | "standalone";

export interface SwarmBoardTicket {
  id: string;
  task: SwarmMessage | null;
  targetAgent: string | null;
  replies: SwarmMessage[];
  firstSeq: number;
  latestSeq: number;
}

const BROADCAST_MENTION_RE = /(?<![\p{L}\p{N}_@-])@(?:all|everyone|team|swarm)(?![\p{L}\p{N}_-])/iu;
const LEADING_MENTIONS_RE = /^(?:@[\p{L}\p{N}][\p{L}\p{N}._-]*[,:]?\s+)*/u;
const LEADING_SINGLE_MENTION_RE = /^@([\p{L}\p{N}][\p{L}\p{N}._-]*)(?![\p{L}\p{N}._-])/u;
const DONE_STATUS_RE = /^[*`_]*\[done\][*`_]*(?=$|[\s:.,;!?)-])/i;
const STALL_STATUS_RE = /^[*`_]*\[stall\][*`_]*(?=$|[\s:.,;!?)-])/i;
const BLOCKED_STATUS_RE = /^[*`_]*\[blocked\][*`_]*(?=$|[\s:.,;!?)-])/i;
const SHORT_ACK_RE =
  /^(?:thanks|thank you|ty|got it|noted|ack|acknowledged|lgtm|looks good|sounds good|great|awesome|perfect|cool|ok|okay|all set|nothing further|clean|nice)(?=$|[\s,!.:;-])/i;
const RECENT_LIVE_POST_WINDOW_MS = 30_000;

function stripLeadingMentions(text: string): string {
  return text.trimStart().replace(LEADING_MENTIONS_RE, "").trimStart();
}

function isShortAckMessage(text: string): boolean {
  const body = stripLeadingMentions(text);
  if (!body || body.length > 80 || body.includes("?")) return false;
  return SHORT_ACK_RE.test(body);
}

export function resolveSwarmMemberState(member: SwarmMember): SwarmMemberState {
  const phase = member.phase.toLowerCase();
  if (member.killed || phase === "killed" || phase === "stopped") return "stopped";
  if (member.lastError) return "error";
  if (member.turnEnded === false) {
    return member.activityKind === "thinking" ? "thinking" : "working";
  }
  if (phase === "running" && member.wakeMode === "working") {
    return member.activityKind === "thinking" ? "thinking" : "working";
  }
  if (member.turnEnded === true) return "waiting";
  if (phase === "waiting" || phase === "idle") return "waiting";
  if (member.wakeMode === "mentions" || member.wakeMode === "anything") return "waiting";
  if (phase === "running") return "working";
  return "waiting";
}

export function formatMemberStatusLabel(member: SwarmMember): string {
  const state = resolveSwarmMemberState(member);
  if (state === "stopped") return "stopped";
  if (state === "error") return "error";
  if (state === "working") return "working";
  if (state === "thinking") return "thinking";
  if (member.wakeMode === "mentions") return "waiting (@mention)";
  if (member.wakeMode === "anything") return "waiting (any post)";
  return "waiting";
}

export function isDoneStatusMessage(message: SwarmMessage): boolean {
  return DONE_STATUS_RE.test(stripLeadingMentions(message.text));
}

export function isStallStatusMessage(message: SwarmMessage): boolean {
  return STALL_STATUS_RE.test(stripLeadingMentions(message.text));
}

export function isBlockedStatusMessage(message: SwarmMessage): boolean {
  return BLOCKED_STATUS_RE.test(stripLeadingMentions(message.text));
}

/** Strips a leading `[done]` status prefix (with optional markdown emphasis) once a done badge is shown. */
export function stripLeadingDoneTag(text: string): string {
  const trimmed = text.trimStart();
  const stripped = trimmed.replace(/^[*`_]*\[done\][*`_]*[:,]?\s*/i, "");
  return stripped.length > 0 ? stripped : text;
}

export function classifyMessageTag(message: SwarmMessage): SwarmMessageTagKind | null {
  if (message.kind === "brief") return "brief";
  if (isDoneStatusMessage(message)) return "done";
  if (isStallStatusMessage(message)) return "stall";
  const body = stripLeadingMentions(message.text);
  if (BLOCKED_STATUS_RE.test(body) || /\bblocked\b/i.test(body)) return "blocked";
  return null;
}

export function isSwarmLive(snapshot: SwarmBoardSnapshot | null, nowMs = Date.now()): boolean {
  if (!snapshot?.exists) return false;
  let hasNonStoppedMember = false;
  for (const member of snapshot.members) {
    const state = resolveSwarmMemberState(member);
    if (state === "stopped") continue;
    hasNonStoppedMember = true;
    if (state === "working" || state === "thinking") return true;
  }
  if (!hasNonStoppedMember) return false;
  // Stay on the fast poll briefly right after a fresh board post before dropping to idle cadence.
  const latestMsg = snapshot.messages[snapshot.messages.length - 1];
  if (latestMsg?.timeMs !== null && latestMsg?.timeMs !== undefined) {
    const ageMs = nowMs - latestMsg.timeMs;
    if (ageMs >= -5_000 && ageMs <= RECENT_LIVE_POST_WINDOW_MS) return true;
  }
  return false;
}

export function buildBoardTickets(
  messages: readonly SwarmMessage[],
  members: readonly SwarmMember[],
): SwarmBoardTicket[] {
  if (messages.length === 0) return [];

  const knownByLower = new Map<string, string>();
  for (const member of members) {
    knownByLower.set(member.name.toLowerCase(), member.name);
  }
  for (const msg of messages) {
    const lower = msg.agent.toLowerCase();
    if (!knownByLower.has(lower)) {
      knownByLower.set(lower, msg.agent);
    }
  }
  const allNames = [...knownByLower.values()];
  const coordNames = new Set<string>(["coordinator"]);
  for (const member of members) {
    if (member.role === "coordinator" || member.name.toLowerCase() === "coordinator") {
      coordNames.add(member.name.toLowerCase());
    }
  }
  const coordNameList = [...coordNames].map((lower) => knownByLower.get(lower) ?? lower);

  const extractWorkerTargets = (text: string, author: string, allowWithBroadcast: boolean): string[] => {
    if (!allowWithBroadcast && BROADCAST_MENTION_RE.test(text)) return [];
    const found: string[] = [];
    const seen = new Set<string>();
    const authorLower = author.toLowerCase();
    for (const name of allNames) {
      const lower = name.toLowerCase();
      if (lower === authorLower || coordNames.has(lower) || seen.has(lower)) continue;
      if (swarmMentionPattern(name).test(text)) {
        seen.add(lower);
        found.push(name);
      }
    }
    return found;
  };

  const extractLeadingMentionLower = (text: string): string | null => {
    const match = LEADING_SINGLE_MENTION_RE.exec(text.trimStart());
    return match?.[1]?.toLowerCase() ?? null;
  };

  const ticketHasDoneReply = (ticket: SwarmBoardTicket): boolean =>
    ticket.replies.some((reply) => isDoneStatusMessage(reply));

  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const tickets: SwarmBoardTicket[] = [];
  const openByTarget = new Map<string, SwarmBoardTicket>();

  for (const msg of sorted) {
    const authorLower = msg.agent.toLowerCase();
    const isCoord = coordNames.has(authorLower);
    const isDoneOrStall = isDoneStatusMessage(msg) || isStallStatusMessage(msg);
    const isBrief = msg.kind === "brief";
    const workerTargets = extractWorkerTargets(msg.text, msg.agent, isBrief);
    const leadingMention = extractLeadingMentionLower(msg.text);
    const mentionsCoord =
      !isCoord && coordNameList.some((cName) => swarmMentionPattern(cName).test(msg.text));

    // Explicit brief targeting a single worker always opens a new ticket (even if it mentions @all).
    if (isBrief && workerTargets.length === 1) {
      const target = workerTargets[0]!;
      const ticket: SwarmBoardTicket = {
        id: `ticket-${msg.seq}-${target}`,
        task: msg,
        targetAgent: target,
        replies: [],
        firstSeq: msg.seq,
        latestSeq: msg.seq,
      };
      tickets.push(ticket);
      openByTarget.set(target.toLowerCase(), ticket);
      continue;
    }

    // Coordinator directed post to a single worker: short acks close/attach to the prior ticket
    // instead of opening a phantom active task; substantive follow-ups open a new ticket.
    if (isCoord && !isDoneOrStall && workerTargets.length === 1) {
      const target = workerTargets[0]!;
      const targetLower = target.toLowerCase();
      const existing = openByTarget.get(targetLower);
      if (existing && isShortAckMessage(msg.text)) {
        existing.replies.push(msg);
        existing.latestSeq = Math.max(existing.latestSeq, msg.seq);
        continue;
      }
      if (!existing || existing.replies.length > 0) {
        const ticket: SwarmBoardTicket = {
          id: `ticket-${msg.seq}-${target}`,
          task: msg,
          targetAgent: target,
          replies: [],
          firstSeq: msg.seq,
          latestSeq: msg.seq,
        };
        tickets.push(ticket);
        openByTarget.set(targetLower, ticket);
        continue;
      }
    }

    // Peer-to-peer single-target request: must start with @target and never hijack an active ticket.
    if (!isCoord && !isDoneOrStall && !mentionsCoord && workerTargets.length === 1) {
      const target = workerTargets[0]!;
      const targetLower = target.toLowerCase();
      const existing = openByTarget.get(targetLower);
      const targetHasActiveTicket = existing !== undefined && !ticketHasDoneReply(existing);
      if (leadingMention === targetLower && !targetHasActiveTicket) {
        const ticket: SwarmBoardTicket = {
          id: `ticket-${msg.seq}-${target}`,
          task: msg,
          targetAgent: target,
          replies: [],
          firstSeq: msg.seq,
          latestSeq: msg.seq,
        };
        tickets.push(ticket);
        openByTarget.set(targetLower, ticket);
        continue;
      }
    }

    // Attach worker replies to their current open ticket.
    const openForAuthor = !isCoord ? openByTarget.get(authorLower) : undefined;
    if (openForAuthor) {
      openForAuthor.replies.push(msg);
      openForAuthor.latestSeq = Math.max(openForAuthor.latestSeq, msg.seq);
      continue;
    }

    tickets.push({
      id: `standalone-${msg.seq}`,
      task: null,
      targetAgent: null,
      replies: [msg],
      firstSeq: msg.seq,
      latestSeq: msg.seq,
    });
  }

  return tickets;
}

export function classifyBoardTicketStatus(
  ticket: SwarmBoardTicket,
  membersByName: ReadonlyMap<string, SwarmMember>,
): SwarmTicketStatus {
  if (!ticket.task) return "standalone";
  if (ticket.replies.some((reply) => isDoneStatusMessage(reply))) return "done";
  const targetMember = ticket.targetAgent ? membersByName.get(ticket.targetAgent) : undefined;
  if (targetMember && resolveSwarmMemberState(targetMember) === "stopped") return "done";
  return "active";
}

export function computeSwarmProgress(
  tickets: readonly SwarmBoardTicket[],
  membersByName: ReadonlyMap<string, SwarmMember>,
): { done: number; total: number; percent: number } {
  let done = 0;
  let total = 0;
  for (const ticket of tickets) {
    const status = classifyBoardTicketStatus(ticket, membersByName);
    if (status === "standalone") continue;
    total += 1;
    if (status === "done") done += 1;
  }
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  return { done, total, percent };
}

export function swarmSnapshotSignature(snapshot: SwarmBoardSnapshot | null): string {
  if (!snapshot) return "null";
  const memberSig = snapshot.members
    .map(
      (m) =>
        `${m.name}:${m.phase}:${m.wakeMode ?? ""}:${m.model ?? ""}:${m.workspaceMode ?? ""}:${m.killed ? 1 : 0}:${m.turnEnded === false ? "W" : m.turnEnded === true ? "T" : "?"}:${m.activityKind ?? ""}:${m.activity ?? ""}:${m.steps ?? 0}:${m.lastActiveAtMs ?? 0}:${m.lastError ?? ""}`,
    )
    .join("|");
  const lastMsg = snapshot.messages[snapshot.messages.length - 1];
  const workstreamSig = snapshot.workstreams
    .map((ws) => `${ws.id}:${ws.title}:${ws.state}:${ws.owners.join(",")}:${ws.note ?? ""}`)
    .join(";");
  const planTasksSig = snapshot.plan
    ? Object.entries(snapshot.plan.tasks)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(";")
    : "";
  const planSig = (snapshot.plan?.threads ?? [])
    .map((thread) => `${thread.id}:${thread.title}:${thread.goal ?? ""}:${thread.tasks.join(",")}`)
    .join(";");
  const screenshotSig = snapshot.screenshots.map((shot) => `${shot.id}:${shot.caption ?? ""}`).join(",");
  return [
    snapshot.exists ? "1" : "0",
    snapshot.title ?? "",
    snapshot.headline ?? "",
    snapshot.truncated ? "1" : "0",
    String(snapshot.totalMessages),
    String(lastMsg?.seq ?? 0),
    String(lastMsg?.text.length ?? 0),
    snapshot.plan?.goalTitle ?? "",
    snapshot.plan?.goalLine ?? "",
    planTasksSig,
    planSig,
    workstreamSig,
    screenshotSig,
    memberSig,
  ].join("|");
}

function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function extractMessageDateKey(time: string | null): string | null {
  if (!time) return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T]|$)/.exec(time.trim());
  return match?.[1] ?? null;
}

export function formatDateDividerLabel(dateKey: string, now = new Date()): string {
  if (dateKey === localDateKey(now)) return `Today · ${dateKey}`;
  const yesterday = new Date(now.getTime() - 86_400_000);
  if (dateKey === localDateKey(yesterday)) return `Yesterday · ${dateKey}`;
  return dateKey;
}

export function formatBoardTime(time: string | null, now = new Date()): string | null {
  if (!time) return null;
  const fullMatch = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(time.trim());
  if (fullMatch) {
    const msgDate = `${fullMatch[1]}-${fullMatch[2]}-${fullMatch[3]}`;
    if (msgDate === localDateKey(now)) return fullMatch[4]!;
    return `${fullMatch[2]}-${fullMatch[3]} ${fullMatch[4]}`;
  }
  const shortMatch = /(\d{2}:\d{2}:\d{2})/.exec(time);
  return shortMatch ? shortMatch[1]! : time;
}

const MODEL_EFFORT_SUFFIX_RE = /-(xhigh|high|medium|low|max)$/i;

/** Shortens verbose model IDs while preserving the reasoning effort suffix for narrow worker cards. */
export function shortModelName(model: string | null): string | null {
  if (!model) return null;
  const trimmed = model.trim();
  if (!trimmed) return null;
  const effortMatch = MODEL_EFFORT_SUFFIX_RE.exec(trimmed);
  const effort = effortMatch?.[1]?.toLowerCase() ?? null;
  const base = effort ? trimmed.slice(0, -effort.length - 1) : trimmed;

  let shortBase = base;
  if (/^gemini-pro-orchestrator-/i.test(base)) {
    shortBase = `orch-${base.slice("gemini-pro-orchestrator-".length)}`;
  } else if (/^gemini-pro-orchestrator$/i.test(base)) {
    shortBase = "orch";
  } else if (/^gemini-\d+(?:\.\d+)?-/i.test(base)) {
    shortBase = base.replace(/^gemini-\d+(?:\.\d+)?-/i, "");
  } else if (/^claude-/i.test(base)) {
    shortBase = base.slice("claude-".length);
  }
  shortBase = shortBase.trim();
  if (!shortBase) return null;
  return effort ? `${shortBase} · ${effort}` : shortBase;
}

/** Formats step counts with comma grouping so large coordinator counts stay scannable. */
export function formatStepCount(steps: number | null): string | null {
  if (typeof steps !== "number" || !Number.isFinite(steps) || steps <= 0) return null;
  return Math.floor(steps).toLocaleString("en-US");
}

/** Strips a redundant leading `@target` handle from brief text when the card header already shows `-> @target`. */
export function stripLeadingTargetMention(text: string, targetAgent: string | null): string {
  if (!targetAgent) return text;
  const escaped = targetAgent.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  const leadingRe = new RegExp(String.raw`^\s*@${escaped}(?![\p{L}\p{N}_-])[:,]?\s+`, "iu");
  const stripped = text.replace(leadingRe, "");
  return stripped.length > 0 ? stripped : text;
}

/** Computes live done/total counts for one `plan.json` workstream group against current tickets and member states. */
export function computePlanThreadProgress(
  group: SwarmPlan["threads"][number],
  tickets: readonly SwarmBoardTicket[],
  membersByName: ReadonlyMap<string, SwarmMember>,
): { done: number; total: number } {
  const uniqueTasks: string[] = [];
  const seenTasks = new Set<string>();
  for (const agentName of group.tasks) {
    const lower = agentName.toLowerCase();
    if (seenTasks.has(lower)) continue;
    seenTasks.add(lower);
    uniqueTasks.push(agentName);
  }
  const total = uniqueTasks.length;
  if (total === 0) return { done: 0, total: 0 };

  const membersByLower = new Map<string, SwarmMember>();
  for (const [name, member] of membersByName) {
    membersByLower.set(name.toLowerCase(), member);
  }

  const latestTicketByAgent = new Map<string, SwarmBoardTicket>();
  for (const ticket of tickets) {
    if (ticket.targetAgent) {
      latestTicketByAgent.set(ticket.targetAgent.toLowerCase(), ticket);
    }
  }

  let done = 0;
  for (const agentName of uniqueTasks) {
    const lower = agentName.toLowerCase();
    const ticket = latestTicketByAgent.get(lower);
    if (ticket && classifyBoardTicketStatus(ticket, membersByName) === "done") {
      done += 1;
      continue;
    }
    const member = membersByLower.get(lower);
    if (member && resolveSwarmMemberState(member) === "stopped") {
      done += 1;
    }
  }
  return { done, total };
}

/**
 * Resolves a member's UI display state, promoting resting workers whose latest ticket has a
 * `[done]` reply from ambiguous `waiting` to `done`.
 */
export function resolveSwarmMemberDisplayState(
  member: SwarmMember,
  tickets: readonly SwarmBoardTicket[],
): SwarmMemberDisplayState {
  const base = resolveSwarmMemberState(member);
  if (base !== "waiting") return base;
  if (member.role === "coordinator" || member.name.toLowerCase() === "coordinator") return base;
  const targetLower = member.name.toLowerCase();
  let latest: SwarmBoardTicket | null = null;
  for (const ticket of tickets) {
    if (ticket.targetAgent?.toLowerCase() === targetLower) {
      latest = ticket;
    }
  }
  if (latest && latest.replies.some((reply) => isDoneStatusMessage(reply))) {
    return "done";
  }
  return base;
}

/** Strips leading mentions, status tags, and inline markdown to produce a concise 1-line summary. */
export function extractMessageSummaryLine(
  text: string,
  options?: { stripTarget?: string | null; maxLen?: number },
): string {
  const maxLen = options?.maxLen ?? 140;
  let working = options?.stripTarget ? stripLeadingTargetMention(text, options.stripTarget) : text;
  working = stripLeadingMentions(working);
  working = working
    .replace(DONE_STATUS_RE, "")
    .replace(STALL_STATUS_RE, "")
    .replace(BLOCKED_STATUS_RE, "")
    .trimStart();
  const firstNonEmpty =
    working
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  const cleaned = firstNonEmpty
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  // Slice by Unicode code points so truncation never splits a UTF-16 surrogate pair.
  const points = Array.from(cleaned);
  if (points.length <= maxLen) return cleaned;
  return `${points.slice(0, Math.max(1, maxLen - 3)).join("").trimEnd()}...`;
}

/** Returns the latest `[done]` summary headline for a worker, if they have posted one. */
export function getLatestDoneSummaryForAgent(
  agentName: string,
  tickets: readonly SwarmBoardTicket[],
  maxLen = 96,
): string | null {
  const lower = agentName.toLowerCase();
  let latestReply: SwarmMessage | null = null;
  for (const ticket of tickets) {
    if (ticket.targetAgent?.toLowerCase() !== lower) continue;
    for (const reply of ticket.replies) {
      if (isDoneStatusMessage(reply)) latestReply = reply;
    }
  }
  if (!latestReply) return null;
  const line = extractMessageSummaryLine(latestReply.text, { maxLen });
  return line || null;
}

/** Extracts ordered `@recipient` handles addressed at the start or body of a board post. */
export function extractMessageRecipients(
  text: string,
  author: string,
  knownNames: readonly string[],
): string[] {
  const authorLower = author.toLowerCase();
  const recipients: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    const lower = name.toLowerCase();
    if (lower === authorLower || seen.has(lower)) return;
    seen.add(lower);
    recipients.push(name);
  };

  const trimmed = text.trimStart();
  if (BROADCAST_MENTION_RE.test(trimmed)) {
    add("all");
  }

  // Prefer leading `@handle` tokens first so conversation routing order matches the message header.
  const leadingBlockMatch = LEADING_MENTIONS_RE.exec(trimmed);
  const leadingBlock = leadingBlockMatch?.[0] ?? "";
  const knownByLower = new Map<string, string>();
  for (const name of knownNames) knownByLower.set(name.toLowerCase(), name);
  knownByLower.set("coordinator", knownByLower.get("coordinator") ?? "coordinator");

  if (leadingBlock) {
    for (const m of leadingBlock.matchAll(/@([\p{L}\p{N}][\p{L}\p{N}._-]*)/gu)) {
      const handle = m[1];
      if (!handle) continue;
      const lower = handle.toLowerCase();
      if (lower === "all" || lower === "everyone" || lower === "team" || lower === "swarm") {
        add("all");
      } else {
        add(knownByLower.get(lower) ?? handle);
      }
    }
  }

  if (recipients.length === 0) {
    for (const name of knownByLower.values()) {
      if (name.toLowerCase() === authorLower) continue;
      if (swarmMentionPattern(name).test(trimmed)) {
        add(name);
      }
    }
  }
  return recipients;
}

/** Formats an elapsed duration in compact form (`42s`, `7m 14s`, `1h 3m`). */
export function formatDurationCompact(startMs: number | null, endMs: number | null): string | null {
  if (startMs === null || endMs === null || !Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return null;
  }
  if (endMs < startMs) return null;
  const diffSec = Math.round((endMs - startMs) / 1000);
  if (diffSec > 7 * 86_400) return null;
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

const WORKER_DISPLAY_PRIORITY: Record<SwarmMemberDisplayState, number> = {
  error: 0,
  working: 1,
  thinking: 2,
  waiting: 3,
  done: 4,
  stopped: 5,
};

/** Orders workers by live operational urgency (Errors -> Working -> Thinking -> Waiting -> Done -> Stopped). */
export function sortSwarmWorkersByPriority(
  workers: readonly SwarmMember[],
  tickets: readonly SwarmBoardTicket[],
): SwarmMember[] {
  return [...workers].sort((a, b) => {
    const rankA = WORKER_DISPLAY_PRIORITY[resolveSwarmMemberDisplayState(a, tickets)];
    const rankB = WORKER_DISPLAY_PRIORITY[resolveSwarmMemberDisplayState(b, tickets)];
    if (rankA !== rankB) return rankA - rankB;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Partitions priority-sorted workers into primary cards and an optional Archive group.
 * Stopped workers only fold into Archive when live or waiting/done workers are still present,
 * so a completed swarm keeps all finished workers directly visible.
 */
export function partitionSwarmWorkers(
  sortedWorkers: readonly SwarmMember[],
  tickets: readonly SwarmBoardTicket[],
): { primary: SwarmMember[]; archived: SwarmMember[] } {
  const activeOrDone: SwarmMember[] = [];
  const stopped: SwarmMember[] = [];
  for (const worker of sortedWorkers) {
    if (resolveSwarmMemberDisplayState(worker, tickets) === "stopped") {
      stopped.push(worker);
    } else {
      activeOrDone.push(worker);
    }
  }
  if (activeOrDone.length === 0 || stopped.length === 0) {
    return { primary: [...sortedWorkers], archived: [] };
  }
  return { primary: activeOrDone, archived: stopped };
}

/** Counts board posts authored by each agent (keyed by lowercase agent name). */
export function countPostsByAgent(messages: readonly SwarmMessage[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const msg of messages) {
    const lower = msg.agent.toLowerCase();
    counts.set(lower, (counts.get(lower) ?? 0) + 1);
  }
  return counts;
}

/** Returns true only when timestamps span more than one distinct calendar day. */
export function hasMultipleDates(times: readonly (string | null)[]): boolean {
  let firstDate: string | null = null;
  for (const time of times) {
    const dateKey = extractMessageDateKey(time);
    if (!dateKey) continue;
    if (firstDate === null) {
      firstDate = dateKey;
    } else if (dateKey !== firstDate) {
      return true;
    }
  }
  return false;
}

export interface SwarmFilterGroup {
  id: string;
  kind: "plan" | "workstream";
  title: string;
  goal: string | null;
  state: string | null;
  agents: string[];
  agentSetLower: ReadonlySet<string>;
}

/** Unifies plan.json thread groups and view.json workstreams into interactive filter targets. */
export function buildSwarmFilterGroups(
  plan: SwarmPlan | null,
  workstreams: readonly SwarmWorkstream[],
): SwarmFilterGroup[] {
  const groups: SwarmFilterGroup[] = [];
  for (const thread of plan?.threads ?? []) {
    const agents: string[] = [];
    const agentSetLower = new Set<string>();
    for (const agent of thread.tasks) {
      const lower = agent.toLowerCase();
      if (agentSetLower.has(lower)) continue;
      agentSetLower.add(lower);
      agents.push(agent);
    }
    groups.push({
      id: `plan:${thread.id}`,
      kind: "plan",
      title: thread.title,
      goal: thread.goal,
      state: null,
      agents,
      agentSetLower,
    });
  }
  for (const ws of workstreams) {
    const agents: string[] = [];
    const agentSetLower = new Set<string>();
    for (const owner of ws.owners) {
      const lower = owner.toLowerCase();
      if (agentSetLower.has(lower)) continue;
      agentSetLower.add(lower);
      agents.push(owner);
    }
    groups.push({
      id: `ws:${ws.id}`,
      kind: "workstream",
      title: ws.title,
      goal: ws.note,
      state: ws.state,
      agents,
      agentSetLower,
    });
  }
  return groups;
}

/** Formats plain-language Swarm status counts for the top header and context bar. */
export function formatSwarmHeaderSummary(input: {
  members: readonly SwarmMember[];
  tickets: readonly SwarmBoardTicket[];
  totalMessages: number;
  screenshotCount: number;
}): string {
  const { members, tickets, totalMessages, screenshotCount } = input;
  const membersByName = new Map(members.map((m) => [m.name, m]));
  const coordinator =
    members.find((m) => m.role === "coordinator" || m.name.toLowerCase() === "coordinator") ?? null;
  const workers = members.filter((m) => m !== coordinator);
  const progress = computeSwarmProgress(tickets, membersByName);

  const coordState = coordinator ? resolveSwarmMemberState(coordinator) : null;
  let errorCount = coordState === "error" ? 1 : 0;
  let workerWorking = 0;
  let workerWaiting = 0;
  let workerDone = 0;
  let activeMembers = coordState !== null && coordState !== "stopped" ? 1 : 0;

  for (const worker of workers) {
    const state = resolveSwarmMemberDisplayState(worker, tickets);
    if (state !== "stopped") activeMembers += 1;
    if (state === "error") errorCount += 1;
    else if (state === "working" || state === "thinking") workerWorking += 1;
    else if (state === "waiting") workerWaiting += 1;
    else if (state === "done") workerDone += 1;
  }

  const parts: string[] = [];
  if (errorCount > 0) {
    parts.push(`${errorCount} ${errorCount === 1 ? "error" : "errors"}`);
  }
  if (workerWorking > 0) {
    parts.push(`${workerWorking} working`);
    if (workerWaiting > 0 && progress.done === 0) {
      parts.push(`${workerWaiting} waiting`);
    }
  } else if (coordState === "working" || coordState === "thinking") {
    parts.push("Coordinator working");
  } else if (workerWaiting > 0 && progress.total === 0) {
    parts.push(`${workerWaiting} waiting`);
  }

  if (progress.total > 0) {
    if (progress.done > 0) {
      parts.push(`${progress.done}/${progress.total} done`);
    } else if (workerWorking === 0 && coordState !== "working" && coordState !== "thinking") {
      parts.push(`${progress.total} ${progress.total === 1 ? "task" : "tasks"}`);
    }
  } else if (parts.length === 0) {
    if (workerDone > 0) {
      parts.push(`${workerDone} done`);
    } else if (activeMembers > 0) {
      parts.push(`${activeMembers} active`);
    } else if (members.length > 0) {
      parts.push(`${members.length} stopped`);
    }
  }

  parts.push(`${totalMessages} ${totalMessages === 1 ? "post" : "posts"}`);
  if (screenshotCount > 0) {
    parts.push(`${screenshotCount} ${screenshotCount === 1 ? "shot" : "shots"}`);
  }
  return parts.join(" · ");
}

export interface SwarmWaterfallTick {
  seq: number;
  pct: number;
  label: string;
  timeLabel: string | null;
}

export interface SwarmWaterfallBar {
  ticketId: string;
  agent: string;
  state: "done" | "working" | "thinking" | "waiting" | "error";
  startMs: number;
  endMs: number;
  startPct: number;
  widthPct: number;
  durationLabel: string | null;
  ticks: SwarmWaterfallTick[];
  isLive: boolean;
}

export interface SwarmWaterfallModel {
  minMs: number;
  maxMs: number;
  startLabel: string | null;
  endLabel: string | null;
  totalDurationLabel: string | null;
  hasLiveBar: boolean;
  bars: SwarmWaterfallBar[];
}

function formatMsClock(ms: number, now = new Date()): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  if (localDateKey(date) === localDateKey(now)) {
    return `${hh}:${mm}:${ss}`;
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}:${ss}`;
}

/**
 * Computes normalized wave-timing bars for ticketized worker runs, including follow-up reply ticks.
 * Returns null when no tickets carry valid timestamps.
 */
export function computeSwarmWaterfall(
  tickets: readonly SwarmBoardTicket[],
  membersByName: ReadonlyMap<string, SwarmMember>,
  nowMs = Date.now(),
  nowDate = new Date(nowMs),
): SwarmWaterfallModel | null {
  const membersByLower = new Map<string, SwarmMember>();
  for (const [name, member] of membersByName) {
    membersByLower.set(name.toLowerCase(), member);
  }

  interface RawBar {
    ticketId: string;
    firstSeq: number;
    agent: string;
    state: SwarmWaterfallBar["state"];
    startMs: number;
    endMs: number;
    startTimeText: string | null;
    endTimeText: string | null;
    isLive: boolean;
    rawTicks: Array<{
      seq: number;
      timeMs: number;
      timeText: string | null;
      label: string;
      timeLabel: string | null;
    }>;
  }

  const rawBars: RawBar[] = [];
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  let earliestTimeText: string | null = null;
  let latestTimeText: string | null = null;
  let hasLiveBar = false;

  for (const ticket of tickets) {
    if (!ticket.task || !ticket.targetAgent) continue;
    const startMs = ticket.task.timeMs;
    if (startMs === null || !Number.isFinite(startMs)) continue;

    const status = classifyBoardTicketStatus(ticket, membersByName);
    const member = membersByLower.get(ticket.targetAgent.toLowerCase());
    const memberState = member ? resolveSwarmMemberState(member) : null;
    const doneReply = ticket.replies.find((reply) => isDoneStatusMessage(reply)) ?? null;

    let latestReply: SwarmMessage | null = null;
    for (const reply of ticket.replies) {
      if (reply.timeMs !== null && Number.isFinite(reply.timeMs)) {
        if (!latestReply || (latestReply.timeMs ?? -1) <= reply.timeMs) {
          latestReply = reply;
        }
      }
    }

    let endMs = startMs;
    let endTimeText: string | null = ticket.task.time;
    let isLive = false;
    let state: SwarmWaterfallBar["state"] = "waiting";

    if (doneReply && doneReply.timeMs !== null && Number.isFinite(doneReply.timeMs) && doneReply.timeMs >= startMs) {
      endMs = doneReply.timeMs;
      endTimeText = doneReply.time;
      state = "done";
    } else if (status === "done") {
      if (latestReply?.timeMs !== null && latestReply?.timeMs !== undefined && latestReply.timeMs >= startMs) {
        endMs = latestReply.timeMs;
        endTimeText = latestReply.time;
      } else if (member?.lastActiveAtMs !== null && member?.lastActiveAtMs !== undefined && member.lastActiveAtMs >= startMs) {
        endMs = member.lastActiveAtMs;
        endTimeText = null;
      }
      state = "done";
    } else {
      isLive = memberState === "working" || memberState === "thinking";
      state =
        memberState === "error"
          ? "error"
          : memberState === "working"
            ? "working"
            : memberState === "thinking"
              ? "thinking"
              : "waiting";
      if (latestReply?.timeMs !== null && latestReply?.timeMs !== undefined && latestReply.timeMs > endMs) {
        endMs = latestReply.timeMs;
        endTimeText = latestReply.time;
      }
      if (member?.lastActiveAtMs !== null && member?.lastActiveAtMs !== undefined && member.lastActiveAtMs > endMs) {
        endMs = member.lastActiveAtMs;
        endTimeText = null;
      }
      if (isLive && Number.isFinite(nowMs) && nowMs > endMs) {
        endMs = nowMs;
        endTimeText = null;
      }
    }

    const rawTicks: RawBar["rawTicks"] = [];
    for (const reply of ticket.replies) {
      if (reply === doneReply) continue;
      if (reply.timeMs === null || !Number.isFinite(reply.timeMs)) continue;
      const summary = extractMessageSummaryLine(reply.text, { maxLen: 80 });
      rawTicks.push({
        seq: reply.seq,
        timeMs: reply.timeMs,
        timeText: reply.time,
        label: summary || `Reply #${reply.seq}`,
        timeLabel: formatBoardTime(reply.time, nowDate),
      });
    }

    if (startMs < minMs) {
      minMs = startMs;
      earliestTimeText = ticket.task.time;
    }
    if (endMs > maxMs) {
      maxMs = endMs;
      latestTimeText = endTimeText;
    }
    for (const tick of rawTicks) {
      if (tick.timeMs < minMs) {
        minMs = tick.timeMs;
        earliestTimeText = tick.timeText;
      }
      if (tick.timeMs > maxMs) {
        maxMs = tick.timeMs;
        latestTimeText = tick.timeText;
      }
    }
    if (isLive) hasLiveBar = true;

    rawBars.push({
      ticketId: ticket.id,
      firstSeq: ticket.firstSeq,
      agent: ticket.targetAgent,
      state,
      startMs,
      endMs,
      startTimeText: ticket.task.time,
      endTimeText,
      isLive,
      rawTicks,
    });
  }

  if (rawBars.length === 0 || !Number.isFinite(minMs) || !Number.isFinite(maxMs)) {
    return null;
  }

  rawBars.sort((a, b) => (a.startMs !== b.startMs ? a.startMs - b.startMs : a.firstSeq - b.firstSeq));

  const spanMs = Math.max(1, maxMs - minMs);
  const bars: SwarmWaterfallBar[] = rawBars.map((raw) => {
    const startPct = Math.min(98, Math.max(0, ((raw.startMs - minMs) / spanMs) * 100));
    const rawWidthPct = ((raw.endMs - raw.startMs) / spanMs) * 100;
    const widthPct = Math.min(100 - startPct, Math.max(2, rawWidthPct));
    const ticks: SwarmWaterfallTick[] = raw.rawTicks.map((tick) => ({
      seq: tick.seq,
      pct: Math.min(100, Math.max(0, ((tick.timeMs - minMs) / spanMs) * 100)),
      label: tick.label,
      timeLabel: tick.timeLabel,
    }));
    return {
      ticketId: raw.ticketId,
      agent: raw.agent,
      state: raw.state,
      startMs: raw.startMs,
      endMs: raw.endMs,
      startPct: Number(startPct.toFixed(2)),
      widthPct: Number(widthPct.toFixed(2)),
      durationLabel: formatDurationCompact(raw.startMs, raw.endMs),
      ticks,
      isLive: raw.isLive,
    };
  });

  return {
    minMs,
    maxMs,
    startLabel: formatBoardTime(earliestTimeText, nowDate) ?? formatMsClock(minMs, nowDate),
    endLabel: hasLiveBar ? "Now" : (formatBoardTime(latestTimeText, nowDate) ?? formatMsClock(maxMs, nowDate)),
    totalDurationLabel: formatDurationCompact(minMs, maxMs),
    hasLiveBar,
    bars,
  };
}

/**
 * Formats a compact model + reasoning effort label (e.g. `neon · xhigh`, `opus · high`)
 * for single-line Swarm tree rows, omitting effort when none is present.
 */
export function shortModelWithEffort(model: string | null): string | null {
  const short = shortModelName(model);
  if (!short) return null;
  const parts = short.split(" · ");
  const rawBase = parts[0]?.trim() ?? "";
  const effort = parts[1]?.trim() ?? null;
  if (!rawBase) return null;

  const lower = rawBase.toLowerCase();
  let family: string;
  if (lower.startsWith("opus")) family = "opus";
  else if (lower.startsWith("sonnet")) family = "sonnet";
  else if (lower.startsWith("haiku")) family = "haiku";
  else if (lower.startsWith("gpt-oss")) family = "gpt-oss";
  else if (/^gpt-[\d.]+/i.test(rawBase)) family = /^gpt-[\d.]+/i.exec(rawBase)![0].toLowerCase();
  else if (lower.startsWith("orch-")) family = lower;
  else if (lower === "orch") family = "orch";
  else family = (rawBase.split("-")[0]?.trim() ?? rawBase).toLowerCase();

  return effort ? `${family} · ${effort}` : family;
}

/** Extracts a compact 1-word model family hint (e.g. `opus`, `neon`, `hydrogen`) for mixed-model swarms. */
export function shortModelFamilyHint(model: string | null): string | null {
  const withEffort = shortModelWithEffort(model);
  if (!withEffort) return null;
  return withEffort.split(" · ")[0]?.trim() || null;
}

export interface SwarmTreeWorkerNode {
  name: string;
  member: SwarmMember | null;
  displayState: SwarmMemberDisplayState;
  completedWithDone: boolean;
  postCount: number;
  modelHint: string | null;
  modelLabel: string | null;
  planTaskNote: string | null;
  doneSummary: string | null;
  bars: SwarmWaterfallBar[];
  durationLabel: string | null;
  children: SwarmTreeWorkerNode[];
}

export interface SwarmTreeBranch {
  id: string;
  kind: "plan" | "workstream" | "unassigned";
  title: string;
  goal: string | null;
  state: string | null;
  done: number;
  total: number;
  agentSetLower: ReadonlySet<string>;
  workers: SwarmTreeWorkerNode[];
}

export interface SwarmTreeModel {
  coordinator: SwarmMember | null;
  coordinatorModelLabel: string | null;
  branches: SwarmTreeBranch[];
  directWorkers: SwarmTreeWorkerNode[];
  archivedWorkers: SwarmTreeWorkerNode[];
  hasMixedModels: boolean;
  hasAnyBranchGoal: boolean;
  totalWorkerCount: number;
  waterfall: SwarmWaterfallModel | null;
}

function workerLiveUrgencyGroup(state: SwarmMemberDisplayState): number {
  if (state === "error") return 0;
  if (state === "working") return 1;
  if (state === "thinking") return 2;
  if (state === "waiting") return 3;
  return 4;
}

function collectNodeAgents(node: SwarmTreeWorkerNode, out: Set<string>): void {
  out.add(node.name.toLowerCase());
  for (const child of node.children) {
    collectNodeAgents(child, out);
  }
}

/**
 * Unifies plan.json workstreams, view.json workstreams, worker roster, helper delegation,
 * and aligned wave timing into one compact branching tree model.
 */
export function buildSwarmTreeModel(input: {
  members: readonly SwarmMember[];
  messages: readonly SwarmMessage[];
  tickets: readonly SwarmBoardTicket[];
  plan: SwarmPlan | null;
  workstreams: readonly SwarmWorkstream[];
  nowMs?: number;
  nowDate?: Date;
}): SwarmTreeModel {
  const { members, messages, tickets, plan, workstreams } = input;
  const nowMs = input.nowMs ?? Date.now();
  const nowDate = input.nowDate ?? new Date(nowMs);

  const coordinator =
    members.find((m) => m.role === "coordinator" || m.name.toLowerCase() === "coordinator") ?? null;
  const coordLower = coordinator?.name.toLowerCase() ?? "coordinator";
  const workerMembers = members.filter((m) => m !== coordinator);

  const membersByName = new Map(members.map((m) => [m.name, m]));
  const membersByLower = new Map<string, SwarmMember>();
  for (const member of members) {
    membersByLower.set(member.name.toLowerCase(), member);
  }

  const planTasksByLower = new Map<string, string>();
  for (const [k, v] of Object.entries(plan?.tasks ?? {})) {
    planTasksByLower.set(k.toLowerCase(), v);
  }

  const postCounts = countPostsByAgent(messages);
  const waterfall = computeSwarmWaterfall(tickets, membersByName, nowMs, nowDate);
  const barsByLower = new Map<string, SwarmWaterfallBar[]>();
  for (const bar of waterfall?.bars ?? []) {
    const lower = bar.agent.toLowerCase();
    const list = barsByLower.get(lower);
    if (list) list.push(bar);
    else barsByLower.set(lower, [bar]);
  }

  const distinctModelHints = new Set<string>();
  for (const worker of workerMembers) {
    const hint = shortModelFamilyHint(worker.model);
    if (hint) distinctModelHints.add(hint);
  }
  const hasMixedModels = distinctModelHints.size > 1;

  // Detect worker-to-helper links from the first task ticket addressed to each worker.
  const firstTaskAuthorByTargetLower = new Map<string, string>();
  const chronologicalTickets = [...tickets].sort((a, b) => a.firstSeq - b.firstSeq);
  for (const ticket of chronologicalTickets) {
    if (!ticket.task || !ticket.targetAgent) continue;
    const targetLower = ticket.targetAgent.toLowerCase();
    if (!firstTaskAuthorByTargetLower.has(targetLower)) {
      firstTaskAuthorByTargetLower.set(targetLower, ticket.task.agent.toLowerCase());
    }
  }

  const helperParentByLower = new Map<string, string>();
  for (const [targetLower, authorLower] of firstTaskAuthorByTargetLower) {
    if (targetLower === authorLower) continue;
    if (authorLower === coordLower || authorLower === "coordinator") continue;
    if (!membersByLower.has(authorLower)) continue;
    helperParentByLower.set(targetLower, authorLower);
  }

  // Break any parent cycles cleanly before constructing child maps.
  for (const targetLower of [...helperParentByLower.keys()]) {
    const seen = new Set<string>([targetLower]);
    let cur = helperParentByLower.get(targetLower);
    let hops = 0;
    while (cur && hops < 6) {
      if (seen.has(cur)) {
        helperParentByLower.delete(targetLower);
        break;
      }
      seen.add(cur);
      cur = helperParentByLower.get(cur);
      hops += 1;
    }
  }

  const helperChildrenByParentLower = new Map<string, string[]>();
  for (const [childLower, parentLower] of helperParentByLower) {
    const childCanonical = membersByLower.get(childLower)?.name ?? childLower;
    const list = helperChildrenByParentLower.get(parentLower);
    if (list) list.push(childCanonical);
    else helperChildrenByParentLower.set(parentLower, [childCanonical]);
  }

  const makeWorkerNode = (
    rawName: string,
    visited: Set<string>,
    depth = 0,
  ): SwarmTreeWorkerNode => {
    const lower = rawName.toLowerCase();
    const member = membersByLower.get(lower) ?? null;
    const name = member?.name ?? rawName;
    const doneSummary = getLatestDoneSummaryForAgent(name, tickets, 110);
    let displayState: SwarmMemberDisplayState;
    if (member) {
      displayState = resolveSwarmMemberDisplayState(member, tickets);
    } else if (doneSummary !== null) {
      displayState = "done";
    } else {
      displayState = "waiting";
    }
    const completedWithDone = displayState === "done" || (displayState === "stopped" && doneSummary !== null);
    const bars = barsByLower.get(lower) ?? [];
    let durationLabel: string | null = null;
    if (bars.length === 1) {
      durationLabel = bars[0]!.durationLabel;
    } else if (bars.length > 1) {
      let totalRunMs = 0;
      for (const bar of bars) {
        if (bar.endMs >= bar.startMs) totalRunMs += bar.endMs - bar.startMs;
      }
      durationLabel = formatDurationCompact(0, totalRunMs) ?? bars[bars.length - 1]!.durationLabel;
    }

    const children: SwarmTreeWorkerNode[] = [];
    if (depth < 3) {
      const childNames = helperChildrenByParentLower.get(lower) ?? [];
      for (const childName of childNames) {
        const childLower = childName.toLowerCase();
        if (visited.has(childLower)) continue;
        visited.add(childLower);
        children.push(makeWorkerNode(childName, visited, depth + 1));
      }
    }

    return {
      name,
      member,
      displayState,
      completedWithDone,
      postCount: postCounts.get(lower) ?? 0,
      modelHint: member ? shortModelFamilyHint(member.model) : null,
      modelLabel: member ? shortModelWithEffort(member.model) : null,
      planTaskNote: planTasksByLower.get(lower) ?? null,
      doneSummary,
      bars,
      durationLabel,
      children,
    };
  };

  const sortBranchWorkers = (nodes: SwarmTreeWorkerNode[]): SwarmTreeWorkerNode[] =>
    [...nodes].sort((a, b) => {
      const urgA = workerLiveUrgencyGroup(a.displayState);
      const urgB = workerLiveUrgencyGroup(b.displayState);
      if (urgA !== urgB) return urgA - urgB;
      return 0;
    });

  const filterGroups = buildSwarmFilterGroups(plan, workstreams);
  const placedLower = new Set<string>();
  const branches: SwarmTreeBranch[] = [];
  let directWorkers: SwarmTreeWorkerNode[] = [];
  let archivedWorkers: SwarmTreeWorkerNode[] = [];

  const hasAnyNonStoppedWorker = workerMembers.some(
    (w) => resolveSwarmMemberDisplayState(w, tickets) !== "stopped",
  );

  if (filterGroups.length > 0) {
    const planThreadsById = new Map((plan?.threads ?? []).map((t) => [`plan:${t.id}`, t]));
    for (const group of filterGroups) {
      const nodes: SwarmTreeWorkerNode[] = [];
      for (const agentName of group.agents) {
        const lower = agentName.toLowerCase();
        if (placedLower.has(lower)) continue;
        // If this worker is a helper of another worker that will be placed in this group, let it nest under its parent.
        const helperParent = helperParentByLower.get(lower);
        if (helperParent && group.agentSetLower.has(helperParent)) continue;
        const visited = new Set<string>([lower]);
        const node = makeWorkerNode(agentName, visited);
        nodes.push(node);
        collectNodeAgents(node, placedLower);
      }

      const sortedNodes = sortBranchWorkers(nodes);
      const branchAgentSet = new Set<string>(group.agentSetLower);
      for (const node of sortedNodes) {
        collectNodeAgents(node, branchAgentSet);
      }

      const planThread = planThreadsById.get(group.id);
      let done = 0;
      let total = 0;
      if (planThread) {
        const progress = computePlanThreadProgress(planThread, tickets, membersByName);
        done = progress.done;
        total = progress.total;
      } else {
        total = sortedNodes.length;
        done = sortedNodes.filter((n) => n.completedWithDone || n.displayState === "stopped").length;
      }

      branches.push({
        id: group.id,
        kind: group.kind,
        title: group.title,
        goal: group.goal,
        state: group.state,
        done,
        total,
        agentSetLower: branchAgentSet,
        workers: sortedNodes,
      });
    }

    // Any remaining unplaced workers (not in plan/workstreams and not already nested as helper children).
    const unplacedMembers = sortSwarmWorkersByPriority(
      workerMembers.filter((w) => {
        const lower = w.name.toLowerCase();
        if (placedLower.has(lower)) return false;
        const helperParent = helperParentByLower.get(lower);
        if (helperParent && membersByLower.has(helperParent)) return false;
        return true;
      }),
      tickets,
    );

    const liveUnplaced: SwarmTreeWorkerNode[] = [];
    const stoppedUnplaced: SwarmTreeWorkerNode[] = [];
    for (const member of unplacedMembers) {
      const lower = member.name.toLowerCase();
      if (placedLower.has(lower)) continue;
      const visited = new Set<string>([lower]);
      const node = makeWorkerNode(member.name, visited);
      collectNodeAgents(node, placedLower);
      if (hasAnyNonStoppedWorker && node.displayState === "stopped") {
        stoppedUnplaced.push(node);
      } else {
        liveUnplaced.push(node);
      }
    }

    if (liveUnplaced.length > 0) {
      const otherSet = new Set<string>();
      for (const node of liveUnplaced) collectNodeAgents(node, otherSet);
      branches.push({
        id: "unassigned",
        kind: "unassigned",
        title: "Other workers",
        goal: null,
        state: null,
        done: liveUnplaced.filter((n) => n.completedWithDone || n.displayState === "stopped").length,
        total: liveUnplaced.length,
        agentSetLower: otherSet,
        workers: liveUnplaced,
      });
    }
    archivedWorkers = stoppedUnplaced;
  } else {
    // Ad-hoc flat swarm without plan.json: top-level workers branch directly off @coordinator.
    const topLevelMembers = sortSwarmWorkersByPriority(
      workerMembers.filter((w) => {
        const lower = w.name.toLowerCase();
        const helperParent = helperParentByLower.get(lower);
        return !(helperParent && membersByLower.has(helperParent));
      }),
      tickets,
    );
    const { primary, archived } = partitionSwarmWorkers(topLevelMembers, tickets);
    for (const member of primary) {
      const lower = member.name.toLowerCase();
      if (placedLower.has(lower)) continue;
      const visited = new Set<string>([lower]);
      const node = makeWorkerNode(member.name, visited);
      collectNodeAgents(node, placedLower);
      directWorkers.push(node);
    }
    for (const member of archived) {
      const lower = member.name.toLowerCase();
      if (placedLower.has(lower)) continue;
      const visited = new Set<string>([lower]);
      const node = makeWorkerNode(member.name, visited);
      collectNodeAgents(node, placedLower);
      archivedWorkers.push(node);
    }
  }

  // Completeness invariant: no worker member is ever silently dropped (e.g. beyond max helper depth).
  for (const member of workerMembers) {
    const lower = member.name.toLowerCase();
    if (placedLower.has(lower)) continue;
    const node = makeWorkerNode(member.name, new Set<string>([lower]), 3);
    placedLower.add(lower);
    if (filterGroups.length > 0) {
      let otherBranch = branches.find((b) => b.id === "unassigned");
      if (!otherBranch) {
        const otherSet = new Set<string>([lower]);
        otherBranch = {
          id: "unassigned",
          kind: "unassigned",
          title: "Other workers",
          goal: null,
          state: null,
          done: node.completedWithDone || node.displayState === "stopped" ? 1 : 0,
          total: 1,
          agentSetLower: otherSet,
          workers: [node],
        };
        branches.push(otherBranch);
      } else {
        otherBranch.workers.push(node);
        otherBranch.total += 1;
        if (node.completedWithDone || node.displayState === "stopped") otherBranch.done += 1;
        otherBranch.agentSetLower = new Set([...otherBranch.agentSetLower, lower]);
      }
    } else {
      directWorkers.push(node);
    }
  }

  const allTreeAgents = new Set<string>(placedLower);
  for (const w of workerMembers) allTreeAgents.add(w.name.toLowerCase());

  return {
    coordinator,
    coordinatorModelLabel: coordinator ? shortModelWithEffort(coordinator.model) : null,
    branches,
    directWorkers,
    archivedWorkers,
    hasMixedModels,
    hasAnyBranchGoal: branches.some((b) => Boolean(b.goal)),
    totalWorkerCount: allTreeAgents.size,
    waterfall,
  };
}

export interface SwarmAutoOpenObservation {
  threadId: string;
  exists: boolean;
  swarmId: string | null;
  createdAt: string | null;
  autoOpenEnabled: boolean;
  nowMs?: number;
}

export interface SwarmAutoOpenController {
  recordAbsent(threadId: string): void;
  observeAndAutoOpen(input: SwarmAutoOpenObservation, openTab: () => boolean): boolean;
}

function addBoundedEntry(set: Set<string>, value: string, maxEntries: number): void {
  if (set.has(value)) return;
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function isRecentSwarmTimestamp(
  createdAt: string | null,
  nowMs: number,
  recentWindowMs: number,
): boolean {
  if (!createdAt) return false;
  const parsed = Date.parse(createdAt);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed <= recentWindowMs;
}

/**
 * Coordinates one-time Swarm tab auto-open across thread surfaces.
 * Preserves the absent-to-live transition marker when openTab() returns false or throws
 * so another surface with a live side panel can still open the tab once.
 */
export function createSwarmAutoOpenController({
  recentWindowMs = 2 * 60 * 1000,
  maxEntries = 256,
}: {
  recentWindowMs?: number;
  maxEntries?: number;
} = {}): SwarmAutoOpenController {
  const knownAbsent = new Set<string>();
  const autoOpened = new Set<string>();

  return {
    recordAbsent(threadId) {
      addBoundedEntry(knownAbsent, threadId, maxEntries);
    },
    observeAndAutoOpen(input, openTab) {
      if (!input.exists) {
        addBoundedEntry(knownAbsent, input.threadId, maxEntries);
        return false;
      }

      const key = `${input.threadId}:${input.swarmId ?? "default"}`;
      if (!input.autoOpenEnabled || autoOpened.has(key)) {
        knownAbsent.delete(input.threadId);
        return false;
      }

      const transitionedToLive = knownAbsent.has(input.threadId);
      const nowMs = input.nowMs ?? Date.now();
      if (!transitionedToLive && !isRecentSwarmTimestamp(input.createdAt, nowMs, recentWindowMs)) {
        return false;
      }

      try {
        const opened = openTab();
        if (opened) {
          knownAbsent.delete(input.threadId);
          addBoundedEntry(autoOpened, key, maxEntries);
          return true;
        }
      } catch {
        // Leave knownAbsent intact when the calling surface has no side panel.
      }
      return false;
    },
  };
}
