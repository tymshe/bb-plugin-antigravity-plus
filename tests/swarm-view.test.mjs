import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBoardTickets,
  classifyBoardTicketStatus,
  classifyMessageTag,
  computeSwarmProgress,
  extractMessageDateKey,
  formatBoardTime,
  formatDateDividerLabel,
  formatMemberStatusLabel,
  isSwarmLive,
  resolveSwarmMemberState,
  swarmSnapshotSignature,
} from "../swarm-view.ts";

function member(overrides = {}) {
  return {
    name: "worker-1",
    role: "worker",
    phase: "RUNNING",
    wakeMode: null,
    model: "gemini-4-neon-medium",
    workspaceMode: "share",
    killed: false,
    lastReadSeq: null,
    activity: null,
    activityKind: null,
    steps: null,
    turnEnded: null,
    lastError: null,
    lastActiveAtMs: null,
    ...overrides,
  };
}

function msg(seq, agent, text, overrides = {}) {
  return {
    seq,
    agent,
    text,
    time: "2026-12-09 10:00:00",
    timeMs: Date.parse("2026-12-09T10:00:00Z"),
    kind: null,
    channel: null,
    ...overrides,
  };
}

test("resolveSwarmMemberState distinguishes working, thinking, waiting, error, and stopped", () => {
  assert.equal(resolveSwarmMemberState(member({ killed: true, lastError: "old" })), "stopped");
  assert.equal(resolveSwarmMemberState(member({ lastError: "Sandbox denied" })), "error");
  assert.equal(resolveSwarmMemberState(member({ turnEnded: false, activityKind: "tool" })), "working");
  assert.equal(resolveSwarmMemberState(member({ turnEnded: false, activityKind: "thinking" })), "thinking");
  assert.equal(resolveSwarmMemberState(member({ turnEnded: true })), "waiting");
  assert.equal(resolveSwarmMemberState(member({ phase: "RUNNING", wakeMode: "mentions" })), "waiting");
  assert.equal(formatMemberStatusLabel(member({ phase: "RUNNING", wakeMode: "mentions" })), "waiting (@mention)");
  assert.equal(formatMemberStatusLabel(member({ phase: "RUNNING", wakeMode: "anything" })), "waiting (any post)");
  assert.equal(formatMemberStatusLabel(member({ lastError: "boom" })), "error");
});

test("classifyMessageTag detects brief, done, stall, and blocked badges", () => {
  assert.equal(classifyMessageTag(msg(1, "coordinator", "@worker-1 build it", { kind: "brief" })), "brief");
  assert.equal(classifyMessageTag(msg(2, "worker-1", "@coordinator **[done]** built it")), "done");
  assert.equal(classifyMessageTag(msg(3, "monitor", "@coordinator [stall] no progress for 5m")), "stall");
  assert.equal(classifyMessageTag(msg(4, "worker-1", "@coordinator blocked on missing fixture")), "blocked");
  assert.equal(classifyMessageTag(msg(5, "worker-1", "@coordinator starting now")), null);
});

test("buildBoardTickets groups single-target briefs and replies while keeping broadcasts standalone", () => {
  const members = [
    member({ name: "coordinator", role: "coordinator", phase: "RUNNING", wakeMode: "mentions" }),
    member({ name: "worker-a", turnEnded: false, activity: "Edit app.tsx", activityKind: "tool" }),
    member({ name: "worker-b", killed: true, phase: "STOPPED" }),
  ];
  const membersByName = new Map(members.map((m) => [m.name, m]));

  const messages = [
    msg(1, "coordinator", "@all Kickoff: verify layout across themes"),
    msg(2, "coordinator", "@worker-a Fix timeline card padding", { kind: "brief" }),
    msg(3, "coordinator", "@worker-b Check dark mode screenshots", { kind: "brief" }),
    msg(4, "worker-a", "@coordinator Progress update: checking CSS"),
    msg(5, "worker-b", "@coordinator [done] Verified dark mode screenshots"),
    msg(6, "coordinator", "@worker-b Follow-up: also check mobile width"),
  ];

  const tickets = buildBoardTickets(messages, members);
  assert.equal(tickets.length, 4);

  // 1: broadcast stays standalone
  assert.equal(tickets[0].task, null);
  assert.equal(tickets[0].replies.length, 1);
  assert.equal(classifyBoardTicketStatus(tickets[0], membersByName), "standalone");

  // 2: worker-a brief + progress reply stays active
  assert.equal(tickets[1].task?.seq, 2);
  assert.equal(tickets[1].targetAgent, "worker-a");
  assert.deepEqual(tickets[1].replies.map((r) => r.seq), [4]);
  assert.equal(tickets[1].latestSeq, 4);
  assert.equal(classifyBoardTicketStatus(tickets[1], membersByName), "active");

  // 3: worker-b brief + [done] reply is done
  assert.equal(tickets[2].task?.seq, 3);
  assert.equal(tickets[2].targetAgent, "worker-b");
  assert.deepEqual(tickets[2].replies.map((r) => r.seq), [5]);
  assert.equal(classifyBoardTicketStatus(tickets[2], membersByName), "done");

  // 4: coordinator follow-up after worker-b replied opens a new ticket (done because worker-b is killed)
  assert.equal(tickets[3].task?.seq, 6);
  assert.equal(tickets[3].targetAgent, "worker-b");
  assert.equal(tickets[3].replies.length, 0);
  assert.equal(classifyBoardTicketStatus(tickets[3], membersByName), "done");

  const progress = computeSwarmProgress(tickets, membersByName);
  assert.deepEqual(progress, { done: 2, total: 3, percent: 67 });
});

test("buildBoardTickets supports peer-to-peer single-target requests without capturing done reports", () => {
  const members = [
    member({ name: "coordinator", role: "coordinator" }),
    member({ name: "builder" }),
    member({ name: "verifier" }),
  ];
  const tickets = buildBoardTickets(
    [
      msg(1, "builder", "@verifier Please run the dark-mode smoke check"),
      msg(2, "verifier", "@builder [done] Smoke check passed"),
    ],
    members,
  );
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].task?.seq, 1);
  assert.equal(tickets[0].targetAgent, "verifier");
  assert.deepEqual(tickets[0].replies.map((r) => r.seq), [2]);
});

test("swarmSnapshotSignature stays stable for identical snapshots and changes on meaningful updates", () => {
  const base = {
    exists: true,
    providerThreadId: "1665e07b-1a7f-4ab3-a2df-52beefe0097f",
    title: "UI Swarm",
    swarmId: "1665e07b-1a7f-4ab3-a2df-52beefe0097f",
    createdAt: "2026-12-09T10:00:00Z",
    headline: "Polishing cards",
    plan: null,
    workstreams: [],
    members: [member({ activity: "Edit app.tsx", steps: 3, turnEnded: false })],
    messages: [msg(1, "coordinator", "@worker-1 start", { kind: "brief" })],
    screenshots: [],
    totalMessages: 1,
    truncated: false,
  };
  assert.equal(swarmSnapshotSignature(base), swarmSnapshotSignature(structuredClone(base)));
  assert.equal(isSwarmLive(base), true);

  const updated = structuredClone(base);
  updated.members[0].steps = 4;
  assert.notEqual(swarmSnapshotSignature(base), swarmSnapshotSignature(updated));

  const finished = structuredClone(base);
  finished.members[0].killed = true;
  assert.equal(isSwarmLive(finished), false);
});

test("date divider and short time helpers format Today, Yesterday, and older dates deterministically", () => {
  const now = new Date(2026, 11, 9, 14, 30, 0);
  assert.equal(extractMessageDateKey("2026-12-09 10:15:22"), "2026-12-09");
  assert.equal(formatDateDividerLabel("2026-12-09", now), "Today · 2026-12-09");
  assert.equal(formatDateDividerLabel("2026-12-08", now), "Yesterday · 2026-12-08");
  assert.equal(formatDateDividerLabel("2026-12-01", now), "2026-12-01");
  assert.equal(formatBoardTime("2026-12-09 10:15:22", now), "10:15:22");
  assert.equal(formatBoardTime("2026-12-08 10:15:22", now), "12-08 10:15:22");
});
