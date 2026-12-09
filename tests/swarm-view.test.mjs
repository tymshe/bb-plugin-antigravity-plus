import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBoardTickets,
  classifyBoardTicketStatus,
  classifyMessageTag,
  computePlanThreadProgress,
  computeSwarmProgress,
  extractMessageDateKey,
  extractMessageRecipients,
  extractMessageSummaryLine,
  formatBoardTime,
  formatDateDividerLabel,
  formatDurationCompact,
  formatMemberStatusLabel,
  formatStepCount,
  getLatestDoneSummaryForAgent,
  isBlockedStatusMessage,
  isDoneStatusMessage,
  isSwarmLive,
  resolveSwarmMemberDisplayState,
  resolveSwarmMemberState,
  shortModelName,
  stripLeadingDoneTag,
  stripLeadingTargetMention,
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

test("classifyMessageTag detects anchored brief, done, stall, and blocked badges without false positives", () => {
  assert.equal(classifyMessageTag(msg(1, "coordinator", "@worker-1 build it", { kind: "brief" })), "brief");
  assert.equal(classifyMessageTag(msg(2, "worker-1", "@coordinator **[done]** built it")), "done");
  assert.equal(classifyMessageTag(msg(3, "monitor", "@coordinator [stall] no progress for 5m")), "stall");
  assert.equal(classifyMessageTag(msg(4, "worker-1", "@coordinator blocked on missing fixture")), "blocked");
  assert.equal(classifyMessageTag(msg(5, "worker-1", "@coordinator starting now")), null);
  assert.equal(classifyMessageTag(msg(6, "coordinator", "@worker-1 audit foo.ts and post [done] when finished")), null);
  assert.equal(classifyMessageTag(msg(7, "worker-1", "@coordinator not [done] yet")), null);
});

test("buildBoardTickets groups single-target briefs and replies while keeping broadcasts standalone", () => {
  const members = [
    member({ name: "coordinator", role: "coordinator", phase: "RUNNING", wakeMode: "mentions" }),
    member({ name: "worker-a", turnEnded: false, activity: "Edit app.tsx", activityKind: "tool" }),
    member({ name: "worker-b", killed: true, phase: "STOPPED" }),
  ];
  const membersByName = new Map(members.map((m) => [m.name, m]));

  const messages = [
    msg(1, "coordinator", "@all @worker-a Kickoff: verify layout across themes"),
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

test("buildBoardTickets prevents peer FYI hijacks, attaches coordinator acks, anchors [done], and keeps @all briefs ticketized", () => {
  const members = [
    member({ name: "coordinator", role: "coordinator" }),
    member({ name: "alice", turnEnded: true }),
    member({ name: "bob", turnEnded: true }),
  ];
  const membersByName = new Map(members.map((m) => [m.name, m]));

  // Peer FYI must not hijack bob's active brief; coordinator closing ack must not open a phantom ticket.
  const flow1 = buildBoardTickets(
    [
      msg(1, "coordinator", "@bob Audit auth-reload.ts and post [done] when finished", { kind: "brief" }),
      msg(2, "bob", "@coordinator starting now"),
      msg(3, "alice", "FYI @bob check line 40 too"),
      msg(4, "bob", "@coordinator not [done] yet, running tests"),
      msg(5, "bob", "@coordinator [done] Audit complete"),
      msg(6, "coordinator", "@bob thanks, nothing further"),
    ],
    members,
  );
  assert.equal(flow1.length, 2);
  assert.equal(flow1[0].task?.seq, 1);
  assert.equal(flow1[0].targetAgent, "bob");
  assert.deepEqual(flow1[0].replies.map((r) => r.seq), [2, 4, 5, 6]);
  assert.equal(classifyBoardTicketStatus(flow1[0], membersByName), "done");
  assert.equal(flow1[1].task, null);
  assert.equal(flow1[1].replies[0].seq, 3);
  assert.deepEqual(computeSwarmProgress(flow1, membersByName), { done: 1, total: 1, percent: 100 });

  // Non-brief coordinator assignment mentioning [done] still opens a ticket, and "not [done] yet" stays active.
  const flow2 = buildBoardTickets(
    [
      msg(1, "coordinator", "@bob check foo.ts and post [done] when finished"),
      msg(2, "bob", "@coordinator not [done] yet"),
    ],
    members,
  );
  assert.equal(flow2.length, 1);
  assert.equal(flow2[0].task?.seq, 1);
  assert.equal(classifyBoardTicketStatus(flow2[0], membersByName), "active");
  assert.deepEqual(computeSwarmProgress(flow2, membersByName), { done: 0, total: 1, percent: 0 });

  // Explicit brief mentioning @all plus a single worker still opens a ticket for that worker.
  const flow3 = buildBoardTickets(
    [msg(1, "coordinator", "@all shared context — @bob take task 1", { kind: "brief" })],
    members,
  );
  assert.equal(flow3.length, 1);
  assert.equal(flow3[0].task?.seq, 1);
  assert.equal(flow3[0].targetAgent, "bob");
});

test("swarmSnapshotSignature stays stable for identical snapshots and changes on every rendered field", () => {
  const base = {
    exists: true,
    providerThreadId: "1665e07b-1a7f-4ab3-a2df-52beefe0097f",
    title: "UI Swarm",
    swarmId: "1665e07b-1a7f-4ab3-a2df-52beefe0097f",
    createdAt: "2026-12-09T10:00:00Z",
    headline: "Polishing cards",
    plan: { goalTitle: "Goal", goalLine: null, tasks: { "worker-1": "initial" }, threads: [] },
    workstreams: [{ id: "ws1", title: "UI", owners: ["worker-1"], state: "active", note: null }],
    members: [member({ activity: "Edit app.tsx", steps: 3, turnEnded: false })],
    messages: [msg(1, "coordinator", "@worker-1 start", { kind: "brief", timeMs: 1_000 })],
    screenshots: [],
    totalMessages: 1,
    truncated: false,
  };
  assert.equal(swarmSnapshotSignature(base), swarmSnapshotSignature(structuredClone(base)));
  assert.equal(isSwarmLive(base, 60_000), true);

  for (const mutate of [
    (s) => { s.members[0].steps = 4; },
    (s) => { s.members[0].model = "claude-sonnet-5-5"; },
    (s) => { s.workstreams[0].owners = ["worker-1", "worker-2"]; },
    (s) => { s.plan.tasks["worker-1"] = "updated"; },
    (s) => { s.truncated = true; },
  ]) {
    const mutated = structuredClone(base);
    mutate(mutated);
    assert.notEqual(swarmSnapshotSignature(base), swarmSnapshotSignature(mutated));
  }

  // Waiting workers with an older message drop to idle cadence (4s poll).
  const idleWaiting = structuredClone(base);
  idleWaiting.members[0].turnEnded = true;
  idleWaiting.members[0].activity = null;
  assert.equal(isSwarmLive(idleWaiting, 60_000), false);
  // Immediately after a fresh post (within 30s) stays live briefly before dropping to idle.
  assert.equal(isSwarmLive(idleWaiting, 15_000), true);

  const finished = structuredClone(base);
  finished.members[0].killed = true;
  assert.equal(isSwarmLive(finished, 15_000), false);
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

test("shortModelName, formatStepCount, stripLeadingTargetMention, and computePlanThreadProgress support compact UI layout", () => {
  assert.equal(shortModelName("gemini-4-neon-xhigh"), "neon · xhigh");
  assert.equal(shortModelName("gemini-4-hydrogen-xhigh"), "hydrogen · xhigh");
  assert.equal(shortModelName("gemini-pro-orchestrator-neon"), "orch-neon");
  assert.equal(shortModelName("claude-sonnet-5-5-medium"), "sonnet-5-5 · medium");
  assert.equal(shortModelName("claude-opus-5-5"), "opus-5-5");
  assert.equal(shortModelName(null), null);

  assert.equal(formatStepCount(5279), "5,279");
  assert.equal(formatStepCount(76), "76");
  assert.equal(formatStepCount(0), null);
  assert.equal(formatStepCount(null), null);

  assert.equal(
    stripLeadingTargetMention("@ui-ux-auditor You are W1 in a read-only audit.", "ui-ux-auditor"),
    "You are W1 in a read-only audit.",
  );
  assert.equal(
    stripLeadingTargetMention("@ui-ux-auditor: Check Zone 2 walls", "ui-ux-auditor"),
    "Check Zone 2 walls",
  );
  assert.equal(
    stripLeadingTargetMention("Check @ui-ux-auditor output", "ui-ux-auditor"),
    "Check @ui-ux-auditor output",
  );

  const members = [
    member({ name: "ui-ux-auditor", turnEnded: false }),
    member({ name: "curriculum-auditor", turnEnded: true }),
  ];
  const membersByName = new Map(members.map((m) => [m.name, m]));
  const tickets = buildBoardTickets(
    [
      msg(1, "coordinator", "@ui-ux-auditor Audit UI", { kind: "brief" }),
      msg(2, "coordinator", "@curriculum-auditor Audit curriculum", { kind: "brief" }),
      msg(3, "curriculum-auditor", "@coordinator [done] Audited curriculum"),
    ],
    members,
  );
  const group = { id: "g1", title: "UI & Curriculum", goal: null, tasks: ["ui-ux-auditor", "curriculum-auditor"] };
  assert.deepEqual(computePlanThreadProgress(group, tickets, membersByName), { done: 1, total: 2 });
});

test("resolveSwarmMemberDisplayState, extractMessageRecipients, extractMessageSummaryLine, and formatDurationCompact power Tasks and Feed views", () => {
  const coord = member({ name: "coordinator", role: "coordinator", turnEnded: true });
  const doneWorker = member({ name: "ui-ux-auditor", turnEnded: true });
  const busyWorker = member({ name: "harness-workbench", turnEnded: false, activity: "Run check" });
  const waitingWorker = member({ name: "opus-reviewer", turnEnded: true });
  const tickets = buildBoardTickets(
    [
      msg(1, "coordinator", "@ui-ux-auditor Audit UI", { kind: "brief", timeMs: 1_000 }),
      msg(2, "coordinator", "@opus-reviewer Review findings", { kind: "brief", timeMs: 2_000 }),
      msg(3, "ui-ux-auditor", "@coordinator [done] **W1 UI audit complete** on `dach-german`\nDetails below", {
        timeMs: 435_000,
      }),
    ],
    [coord, doneWorker, busyWorker, waitingWorker],
  );

  assert.equal(resolveSwarmMemberDisplayState(doneWorker, tickets), "done");
  assert.equal(resolveSwarmMemberDisplayState(busyWorker, tickets), "working");
  assert.equal(resolveSwarmMemberDisplayState(waitingWorker, tickets), "waiting");
  assert.equal(resolveSwarmMemberDisplayState(coord, tickets), "waiting");

  assert.equal(
    getLatestDoneSummaryForAgent("ui-ux-auditor", tickets),
    "W1 UI audit complete on dach-german",
  );
  assert.equal(getLatestDoneSummaryForAgent("opus-reviewer", tickets), null);

  assert.deepEqual(
    extractMessageRecipients("@coordinator [done] Finished", "ui-ux-auditor", ["coordinator", "ui-ux-auditor"]),
    ["coordinator"],
  );
  assert.deepEqual(
    extractMessageRecipients("@all @ui-ux-auditor sync now", "coordinator", ["coordinator", "ui-ux-auditor"]),
    ["all", "ui-ux-auditor"],
  );
  assert.deepEqual(
    extractMessageRecipients("Self mention @ui-ux-auditor ignored", "ui-ux-auditor", ["coordinator", "ui-ux-auditor"]),
    [],
  );

  assert.equal(
    extractMessageSummaryLine("@coordinator [done] ## **Headline** with `code`\nLine 2"),
    "Headline with code",
  );
  assert.equal(formatDurationCompact(1_000, 43_000), "42s");
  assert.equal(formatDurationCompact(1_000, 435_000), "7m 14s");
  assert.equal(formatDurationCompact(0, 3_780_000), "1h 3m");
  assert.equal(formatDurationCompact(5_000, 1_000), null);
  assert.equal(formatDurationCompact(5, 0), null);
  assert.equal(formatDurationCompact(null, 1_000), null);

  // Edge cases from audit: linear asterisk matching, Unicode mentions, surrogate-safe slicing, degenerate models, deduped plan tasks.
  const t0 = performance.now();
  assert.equal(isDoneStatusMessage(msg(10, "worker-1", `@coordinator ${"*".repeat(200)}\nStatus`)), false);
  assert.equal(isBlockedStatusMessage(msg(11, "worker-1", "@coordinator nothing is blocked here")), false);
  assert.equal(isBlockedStatusMessage(msg(12, "worker-1", "@ünal [blocked] need key")), true);
  assert.equal(isDoneStatusMessage(msg(13, "worker-1", "@ünal [done] finished")), true);
  assert.ok(performance.now() - t0 < 50);

  assert.equal(stripLeadingDoneTag("**[done]** W1 complete"), "W1 complete");
  assert.equal(shortModelName("gemini-2.5-"), null);
  assert.equal(shortModelName("-low"), null);

  const emojiSummary = extractMessageSummaryLine("😀".repeat(20), { maxLen: 8 });
  assert.equal(emojiSummary, "😀😀😀😀😀...");

  const dedupeGroup = {
    id: "g2",
    title: "Case & Dedupe",
    goal: null,
    tasks: ["UI-UX-Auditor", "ui-ux-auditor", "opus-reviewer"],
  };
  assert.deepEqual(computePlanThreadProgress(dedupeGroup, tickets, new Map([[doneWorker.name, doneWorker], [waitingWorker.name, waitingWorker]])), {
    done: 1,
    total: 2,
  });
});
