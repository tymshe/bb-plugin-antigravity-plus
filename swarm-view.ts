import {
  swarmMentionPattern,
  type SwarmBoardSnapshot,
  type SwarmMember,
  type SwarmMessage,
} from "./swarm-contract.ts";

export type SwarmMemberState = "working" | "thinking" | "waiting" | "error" | "stopped";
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
const DONE_STATUS_RE = /(?:\*\*|\*|`|_)*\[done\](?:\*\*|\*|`|_)*/i;
const STALL_STATUS_RE = /(?:\*\*|\*|`|_)*\[stall\](?:\*\*|\*|`|_)*/i;
const OBSERVER_NAME_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;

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
  return DONE_STATUS_RE.test(message.text);
}

export function isStallStatusMessage(message: SwarmMessage): boolean {
  return STALL_STATUS_RE.test(message.text);
}

export function classifyMessageTag(message: SwarmMessage): SwarmMessageTagKind | null {
  if (message.kind === "brief") return "brief";
  if (isDoneStatusMessage(message)) return "done";
  if (isStallStatusMessage(message)) return "stall";
  if (/\bblocked\b/i.test(message.text)) return "blocked";
  return null;
}

function isObserverOrCoordinator(member: SwarmMember): boolean {
  if (member.role === "coordinator" || member.name.toLowerCase() === "coordinator") return true;
  if (member.role === "monitor" || member.role === "narrator") return true;
  return OBSERVER_NAME_RE.test(member.name);
}

export function isSwarmLive(snapshot: SwarmBoardSnapshot | null): boolean {
  if (!snapshot?.exists) return false;
  let hasAnyWorker = false;
  let hasLiveWorker = false;
  let hasWorkingMember = false;
  for (const member of snapshot.members) {
    const isTaskWorker = !isObserverOrCoordinator(member);
    if (isTaskWorker) hasAnyWorker = true;
    const state = resolveSwarmMemberState(member);
    if (state === "stopped") continue;
    if (isTaskWorker) hasLiveWorker = true;
    if (state === "working" || state === "thinking") hasWorkingMember = true;
  }
  return hasLiveWorker || hasWorkingMember || (!hasAnyWorker && snapshot.members.some((m) => !m.killed));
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

  const extractWorkerTargets = (text: string, author: string): string[] => {
    if (BROADCAST_MENTION_RE.test(text)) return [];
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

  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  const tickets: SwarmBoardTicket[] = [];
  const openByTarget = new Map<string, SwarmBoardTicket>();

  for (const msg of sorted) {
    const authorLower = msg.agent.toLowerCase();
    const isCoord = coordNames.has(authorLower);
    const isDoneOrStall = isDoneStatusMessage(msg) || isStallStatusMessage(msg);
    const workerTargets = extractWorkerTargets(msg.text, msg.agent);
    const mentionsCoord =
      !isCoord && coordNameList.some((cName) => swarmMentionPattern(cName).test(msg.text));
    const isBrief = msg.kind === "brief";

    // Explicit brief targeting a single worker opens a new ticket.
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

    // Coordinator task assignment targeting a single worker opens a ticket once any prior ticket has a reply.
    if (isCoord && !isDoneOrStall && workerTargets.length === 1) {
      const target = workerTargets[0]!;
      const existing = openByTarget.get(target.toLowerCase());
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
        openByTarget.set(target.toLowerCase(), ticket);
        continue;
      }
    }

    // Peer-to-peer single-target request from one worker to another.
    if (!isCoord && !isDoneOrStall && !mentionsCoord && workerTargets.length === 1) {
      const target = workerTargets[0]!;
      const existing = openByTarget.get(target.toLowerCase());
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
        openByTarget.set(target.toLowerCase(), ticket);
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
        `${m.name}:${m.phase}:${m.wakeMode ?? ""}:${m.killed ? 1 : 0}:${m.turnEnded === false ? "W" : m.turnEnded === true ? "T" : "?"}:${m.activityKind ?? ""}:${m.activity ?? ""}:${m.steps ?? 0}:${m.lastActiveAtMs ?? 0}:${m.lastError ?? ""}`,
    )
    .join("|");
  const lastMsg = snapshot.messages[snapshot.messages.length - 1];
  const workstreamSig = snapshot.workstreams
    .map((ws) => `${ws.id}:${ws.title}:${ws.state}:${ws.note ?? ""}`)
    .join(";");
  const planSig = (snapshot.plan?.threads ?? [])
    .map((thread) => `${thread.id}:${thread.title}:${thread.tasks.join(",")}`)
    .join(";");
  const screenshotSig = snapshot.screenshots.map((shot) => `${shot.id}:${shot.caption ?? ""}`).join(",");
  return [
    snapshot.exists ? "1" : "0",
    snapshot.title ?? "",
    snapshot.headline ?? "",
    String(snapshot.totalMessages),
    String(lastMsg?.seq ?? 0),
    String(lastMsg?.text.length ?? 0),
    snapshot.plan?.goalTitle ?? "",
    snapshot.plan?.goalLine ?? "",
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
