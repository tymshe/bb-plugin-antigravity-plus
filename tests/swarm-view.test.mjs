import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBoardTickets,
  buildSwarmFilterGroups,
  buildSwarmTreeModel,
  classifyBoardTicketStatus,
  classifyMessageTag,
  computePlanThreadProgress,
  computeSwarmProgress,
  computeSwarmWaterfall,
  countPostsByAgent,
  createSwarmAutoOpenController,
  extractMessageDateKey,
  extractMessageRecipients,
  extractMessageSummaryLine,
  formatBoardTime,
  formatDateDividerLabel,
  formatDurationCompact,
  formatMemberStatusLabel,
  formatStepCount,
  formatSwarmHeaderSummary,
  getLatestDoneSummaryForAgent,
  hasMultipleDates,
  isBlockedStatusMessage,
  isDoneStatusMessage,
  isSwarmLive,
  partitionSwarmWorkers,
  resolveSwarmMemberDisplayState,
  resolveSwarmMemberState,
  shortModelFamilyHint,
  shortModelName,
  shortModelWithEffort,
  sortSwarmWorkersByPriority,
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

test("sortSwarmWorkersByPriority and partitionSwarmWorkers prioritize active/errored workers and fold killed waves only while live", () => {
  const stoppedA = member({ name: "alpha-stopped", killed: true, phase: "STOPPED" });
  const doneB = member({ name: "beta-done", turnEnded: true });
  const waitingC = member({ name: "gamma-waiting", turnEnded: true });
  const thinkingD = member({ name: "delta-thinking", turnEnded: false, activityKind: "thinking" });
  const workingE = member({ name: "epsilon-working", turnEnded: false, activityKind: "tool" });
  const errorF = member({ name: "zeta-error", lastError: "Timed out" });
  const workingA = member({ name: "aardvark-working", turnEnded: false, activityKind: "tool" });

  const tickets = buildBoardTickets(
    [
      msg(1, "coordinator", "@beta-done run audit", { kind: "brief" }),
      msg(2, "beta-done", "@coordinator [done] finished"),
    ],
    [stoppedA, doneB, waitingC, thinkingD, workingE, errorF, workingA],
  );

  const unsorted = [stoppedA, doneB, waitingC, thinkingD, workingE, errorF, workingA];
  const sorted = sortSwarmWorkersByPriority(unsorted, tickets);
  assert.deepEqual(
    sorted.map((m) => m.name),
    [
      "zeta-error",
      "aardvark-working",
      "epsilon-working",
      "delta-thinking",
      "gamma-waiting",
      "beta-done",
      "alpha-stopped",
    ],
  );
  // Original array must remain unmodified.
  assert.equal(unsorted[0].name, "alpha-stopped");

  // With live/done workers present, killed workers fold into Archive.
  const mixed = partitionSwarmWorkers(sorted, tickets);
  assert.equal(mixed.primary.length, 6);
  assert.deepEqual(mixed.archived.map((m) => m.name), ["alpha-stopped"]);

  // When every worker is stopped (e.g. completed swarm), keep all workers visible instead of archiving everything.
  const allStopped = partitionSwarmWorkers(
    [stoppedA, member({ name: "other-stopped", killed: true, phase: "STOPPED" })],
    tickets,
  );
  assert.equal(allStopped.primary.length, 2);
  assert.equal(allStopped.archived.length, 0);
});

test("countPostsByAgent, hasMultipleDates, buildSwarmFilterGroups, and formatSwarmHeaderSummary power board navigation and counts", () => {
  const counts = countPostsByAgent([
    msg(1, "coordinator", "@core-runtime-auditor audit", { kind: "brief" }),
    msg(2, "core-runtime-auditor", "@coordinator [done] report"),
    msg(3, "Core-Runtime-Auditor", "@opus-reviewer extra note"),
  ]);
  assert.equal(counts.get("core-runtime-auditor"), 2);
  assert.equal(counts.get("coordinator"), 1);

  assert.equal(hasMultipleDates([]), false);
  assert.equal(hasMultipleDates([null, "2026-12-09 11:37:28", "2026-12-09 11:56:18"]), false);
  assert.equal(hasMultipleDates(["2026-12-09 23:55:00", "2026-12-10 00:02:00"]), true);

  const filterGroups = buildSwarmFilterGroups(
    {
      goalTitle: "Audit",
      goalLine: null,
      tasks: {},
      threads: [
        { id: "ui", title: "UI & Curriculum", goal: "Check walls", tasks: ["ui-ux-auditor", "UI-UX-Auditor", "curriculum-auditor"] },
      ],
    },
    [{ id: "ws1", title: "Review", owners: ["opus-reviewer"], state: "done", note: "Wave 2" }],
  );
  assert.equal(filterGroups.length, 2);
  assert.equal(filterGroups[0].id, "plan:ui");
  assert.deepEqual(filterGroups[0].agents, ["ui-ux-auditor", "curriculum-auditor"]);
  assert.equal(filterGroups[0].agentSetLower.has("ui-ux-auditor"), true);
  assert.equal(filterGroups[1].id, "ws:ws1");
  assert.deepEqual(filterGroups[1].agents, ["opus-reviewer"]);

  // Dune synthesis state: coordinator working while all 7 workers finished and were stopped.
  const coordWorking = member({ name: "coordinator", role: "coordinator", turnEnded: false, activityKind: "tool" });
  const w1Stopped = member({ name: "ui-ux-auditor", killed: true, phase: "STOPPED" });
  const w2Stopped = member({ name: "opus-reviewer", killed: true, phase: "STOPPED" });
  const doneTickets = buildBoardTickets(
    [
      msg(1, "coordinator", "@ui-ux-auditor audit", { kind: "brief" }),
      msg(2, "ui-ux-auditor", "@coordinator [done] w1"),
      msg(3, "coordinator", "@opus-reviewer review", { kind: "brief" }),
      msg(4, "opus-reviewer", "@coordinator [done] w2"),
    ],
    [coordWorking, w1Stopped, w2Stopped],
  );
  assert.equal(
    formatSwarmHeaderSummary({
      members: [coordWorking, w1Stopped, w2Stopped],
      tickets: doneTickets,
      totalMessages: 15,
      screenshotCount: 0,
    }),
    "Coordinator working · 2/2 done · 15 posts",
  );

  // Completed swarm with screenshots and idle coordinator.
  const coordIdle = member({ name: "coordinator", role: "coordinator", turnEnded: true });
  assert.equal(
    formatSwarmHeaderSummary({
      members: [coordIdle, w1Stopped, w2Stopped],
      tickets: doneTickets,
      totalMessages: 15,
      screenshotCount: 2,
    }),
    "2/2 done · 15 posts · 2 shots",
  );

  // Mid-run with errors and active workers.
  const wErr = member({ name: "bad-worker", lastError: "crash" });
  const wRun = member({ name: "busy-worker", turnEnded: false, activityKind: "tool" });
  const wWait = member({ name: "idle-worker", turnEnded: true });
  assert.equal(
    formatSwarmHeaderSummary({
      members: [coordIdle, wErr, wRun, wWait],
      tickets: [],
      totalMessages: 3,
      screenshotCount: 0,
    }),
    "1 error · 1 working · 1 waiting · 3 posts",
  );
});

test("computeSwarmWaterfall models parallel Wave 1, follow-up ticks, Wave 2, live edge, and degenerate timestamps", () => {
  const baseMs = Date.parse("2026-12-09T11:37:00Z");
  const nowDate = new Date(2026, 11, 9, 12, 0, 0);
  const w1 = member({ name: "core-runtime-auditor", killed: true, phase: "STOPPED" });
  const w2 = member({ name: "opus-reviewer", killed: true, phase: "STOPPED" });
  const membersByName = new Map([
    [w1.name, w1],
    [w2.name, w2],
  ]);

  const tickets = buildBoardTickets(
    [
      msg(1, "coordinator", "@core-runtime-auditor audit runtime", {
        kind: "brief",
        time: "2026-12-09 11:37:00",
        timeMs: baseMs,
      }),
      msg(2, "core-runtime-auditor", "@coordinator [done] runtime findings", {
        time: "2026-12-09 11:44:00",
        timeMs: baseMs + 7 * 60_000,
      }),
      msg(3, "core-runtime-auditor", "@coordinator @opus-reviewer cross-check follow-up", {
        time: "2026-12-09 11:47:00",
        timeMs: baseMs + 10 * 60_000,
      }),
      msg(4, "coordinator", "@opus-reviewer wave 2 challenge", {
        kind: "brief",
        time: "2026-12-09 11:47:00",
        timeMs: baseMs + 10 * 60_000,
      }),
      msg(5, "opus-reviewer", "@coordinator [done] synthesis complete", {
        time: "2026-12-09 11:57:00",
        timeMs: baseMs + 20 * 60_000,
      }),
    ],
    [member({ name: "coordinator", role: "coordinator" }), w1, w2],
  );

  const waterfall = computeSwarmWaterfall(tickets, membersByName, baseMs + 30 * 60_000, nowDate);
  assert.ok(waterfall);
  assert.equal(waterfall.hasLiveBar, false);
  assert.equal(waterfall.startLabel, "11:37:00");
  assert.equal(waterfall.endLabel, "11:57:00");
  assert.equal(waterfall.totalDurationLabel, "20m");
  assert.equal(waterfall.bars.length, 2);

  // Wave 1 bar starts at 0%, spans 7/20 = 35%, and carries follow-up tick #3 at 10/20 = 50%.
  assert.equal(waterfall.bars[0].agent, "core-runtime-auditor");
  assert.equal(waterfall.bars[0].state, "done");
  assert.equal(waterfall.bars[0].startPct, 0);
  assert.equal(waterfall.bars[0].widthPct, 35);
  assert.equal(waterfall.bars[0].durationLabel, "7m");
  assert.equal(waterfall.bars[0].ticks.length, 1);
  assert.equal(waterfall.bars[0].ticks[0].seq, 3);
  assert.equal(waterfall.bars[0].ticks[0].pct, 50);

  // Wave 2 bar starts at 50% and runs to 100% (width 50%).
  assert.equal(waterfall.bars[1].agent, "opus-reviewer");
  assert.equal(waterfall.bars[1].startPct, 50);
  assert.equal(waterfall.bars[1].widthPct, 50);
  assert.equal(waterfall.bars[1].durationLabel, "10m");

  // Active live worker extends to nowMs and marks endLabel as "Now".
  const liveWorker = member({ name: "live-worker", turnEnded: false, activityKind: "tool" });
  const liveTickets = buildBoardTickets(
    [msg(1, "coordinator", "@live-worker run checks", { kind: "brief", time: "2026-12-09 11:37:00", timeMs: baseMs })],
    [member({ name: "coordinator", role: "coordinator" }), liveWorker],
  );
  const liveWaterfall = computeSwarmWaterfall(
    liveTickets,
    new Map([[liveWorker.name, liveWorker]]),
    baseMs + 90_000,
    nowDate,
  );
  assert.ok(liveWaterfall);
  assert.equal(liveWaterfall.hasLiveBar, true);
  assert.equal(liveWaterfall.endLabel, "Now");
  assert.equal(liveWaterfall.bars[0].state, "working");
  assert.equal(liveWaterfall.bars[0].durationLabel, "1m 30s");

  // Missing timestamps return null gracefully.
  const untimed = buildBoardTickets(
    [msg(1, "coordinator", "@live-worker no timestamp", { kind: "brief", time: null, timeMs: null })],
    [liveWorker],
  );
  assert.equal(computeSwarmWaterfall(untimed, new Map([[liveWorker.name, liveWorker]])), null);
});

test("shortModelFamilyHint and buildSwarmTreeModel unify plan branches, mixed models, wave bars, helper nesting, and archive", () => {
  assert.equal(shortModelWithEffort("gemini-4-neon-xhigh"), "neon · xhigh");
  assert.equal(shortModelWithEffort("gemini-4-hydrogen-xhigh"), "hydrogen · xhigh");
  assert.equal(shortModelWithEffort("claude-opus-5-5-high"), "opus · high");
  assert.equal(shortModelWithEffort("claude-sonnet-5-5"), "sonnet");
  assert.equal(shortModelWithEffort("gpt-oss-120b-medium"), "gpt-oss · medium");
  assert.equal(shortModelWithEffort("gpt-5.2-codex-high"), "gpt-5.2 · high");
  assert.equal(shortModelWithEffort(null), null);

  assert.equal(shortModelFamilyHint("gemini-4-neon-xhigh"), "neon");
  assert.equal(shortModelFamilyHint("gemini-4-hydrogen-xhigh"), "hydrogen");
  assert.equal(shortModelFamilyHint("claude-opus-5-5-high"), "opus");
  assert.equal(shortModelFamilyHint("claude-sonnet-5-5"), "sonnet");
  assert.equal(shortModelFamilyHint("gpt-5.2-codex-high"), "gpt-5.2");
  assert.equal(shortModelFamilyHint(null), null);

  const baseMs = Date.parse("2026-12-09T11:37:00Z");
  const coord = member({ name: "coordinator", role: "coordinator", model: "gemini-4-neon-xhigh", turnEnded: true });
  const wUi = member({ name: "ui-ux-auditor", model: "gemini-4-neon-xhigh", killed: true, phase: "STOPPED" });
  const wCore = member({ name: "core-runtime-auditor", model: "gemini-4-hydrogen-xhigh", killed: true, phase: "STOPPED" });
  const wOpus = member({ name: "opus-reviewer", model: "claude-opus-5-5-high", turnEnded: false, activity: "Read diff" });
  const wOld = member({ name: "scratch-scout", model: "gemini-4-neon-xhigh", killed: true, phase: "STOPPED" });

  const messages = [
    msg(1, "coordinator", "@ui-ux-auditor Audit UI", { kind: "brief", time: "2026-12-09 11:37:00", timeMs: baseMs }),
    msg(2, "coordinator", "@core-runtime-auditor Audit core", { kind: "brief", time: "2026-12-09 11:37:00", timeMs: baseMs }),
    msg(3, "ui-ux-auditor", "@coordinator [done] UI audit done", { time: "2026-12-09 11:44:00", timeMs: baseMs + 7 * 60_000 }),
    msg(4, "core-runtime-auditor", "@coordinator [done] Core audit done", { time: "2026-12-09 11:45:00", timeMs: baseMs + 8 * 60_000 }),
    msg(5, "core-runtime-auditor", "@coordinator @opus-reviewer cross-check", { time: "2026-12-09 11:47:00", timeMs: baseMs + 10 * 60_000 }),
    msg(6, "coordinator", "@opus-reviewer Wave 2 review", { kind: "brief", time: "2026-12-09 11:47:00", timeMs: baseMs + 10 * 60_000 }),
  ];
  const members = [coord, wUi, wCore, wOpus, wOld];
  const tickets = buildBoardTickets(messages, members);
  const plan = {
    goalTitle: "Audit end to end",
    goalLine: "Check UI, runtime, and challenge",
    tasks: { "ui-ux-auditor": "Audit UI", "opus-reviewer": "Challenge" },
    threads: [
      { id: "w1", title: "Wave 1 Audits", goal: "Find leaks", tasks: ["ui-ux-auditor", "core-runtime-auditor"] },
      { id: "w2", title: "Wave 2 Challenge", goal: null, tasks: ["opus-reviewer"] },
    ],
  };

  const tree = buildSwarmTreeModel({
    members,
    messages,
    tickets,
    plan,
    workstreams: [],
    nowMs: baseMs + 15 * 60_000,
    nowDate: new Date(2026, 11, 9, 12, 0, 0),
  });

  assert.equal(tree.coordinator?.name, "coordinator");
  assert.equal(tree.coordinatorModelLabel, "neon · xhigh");
  assert.equal(tree.hasMixedModels, true);
  assert.equal(tree.hasAnyBranchGoal, true);
  assert.equal(tree.branches.length, 2);
  assert.equal(tree.directWorkers.length, 0);

  // Wave 1 planned workers remain inside their plan branch even when killed while Wave 2 is active.
  assert.equal(tree.branches[0].id, "plan:w1");
  assert.equal(tree.branches[0].done, 2);
  assert.equal(tree.branches[0].total, 2);
  assert.deepEqual(tree.branches[0].workers.map((w) => w.name), ["ui-ux-auditor", "core-runtime-auditor"]);
  assert.equal(tree.branches[0].workers[0].completedWithDone, true);
  assert.equal(tree.branches[0].workers[0].modelHint, "neon");
  assert.equal(tree.branches[0].workers[0].modelLabel, "neon · xhigh");
  assert.equal(tree.branches[0].workers[1].postCount, 2);
  assert.equal(tree.branches[0].workers[1].bars[0].ticks.length, 1);

  // Wave 2 live worker shows active state and model+effort label `opus · high`.
  assert.equal(tree.branches[1].workers[0].name, "opus-reviewer");
  assert.equal(tree.branches[1].workers[0].displayState, "working");
  assert.equal(tree.branches[1].workers[0].modelHint, "opus");
  assert.equal(tree.branches[1].workers[0].modelLabel, "opus · high");
  assert.equal(tree.branches[1].workers[0].bars[0].isLive, true);

  // Unplanned killed scout folds into archivedWorkers while Wave 2 is live.
  assert.deepEqual(tree.archivedWorkers.map((w) => w.name), ["scratch-scout"]);

  // Flat ad-hoc swarm (no plan.json) with uniform models and worker->helper nesting.
  const builder = member({ name: "builder", model: "gemini-4-neon-xhigh", turnEnded: false, activity: "Build" });
  const verifier = member({ name: "verifier", model: "gemini-4-neon-xhigh", turnEnded: true });
  const adhocMsgs = [
    msg(1, "coordinator", "@builder Build feature", { kind: "brief", timeMs: baseMs }),
    msg(2, "builder", "@verifier Verify dark mode", { kind: "brief", timeMs: baseMs + 60_000 }),
    msg(3, "verifier", "@builder [done] Verified dark mode", { timeMs: baseMs + 120_000 }),
  ];
  const adhocMembers = [coord, builder, verifier];
  const adhocTickets = buildBoardTickets(adhocMsgs, adhocMembers);
  const adhocTree = buildSwarmTreeModel({
    members: adhocMembers,
    messages: adhocMsgs,
    tickets: adhocTickets,
    plan: null,
    workstreams: [],
    nowMs: baseMs + 180_000,
  });
  assert.equal(adhocTree.hasMixedModels, false);
  assert.equal(adhocTree.branches.length, 0);
  assert.equal(adhocTree.directWorkers.length, 1);
  assert.equal(adhocTree.directWorkers[0].name, "builder");
  assert.equal(adhocTree.directWorkers[0].children.length, 1);
  assert.equal(adhocTree.directWorkers[0].children[0].name, "verifier");
  assert.equal(adhocTree.directWorkers[0].children[0].completedWithDone, true);
});

test("createSwarmAutoOpenController preserves absent-to-live marker until openTab succeeds and opens once", () => {
  const nowMs = Date.parse("2026-12-10T12:00:00.000Z");
  const oldCreatedAt = "2026-12-10T11:30:00.000Z";
  const recentCreatedAt = "2026-12-10T11:59:30.000Z";
  const controller = createSwarmAutoOpenController({ recentWindowMs: 120_000, maxEntries: 2 });

  // Thread observed absent, then transitions to live outside the recent window:
  // failed or throwing openTab calls must NOT consume the transition marker.
  controller.recordAbsent("thr_1");
  let attempts = 0;
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_1", exists: true, swarmId: "sw_1", createdAt: oldCreatedAt, autoOpenEnabled: true, nowMs },
      () => { attempts += 1; return false; },
    ),
    false,
  );
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_1", exists: true, swarmId: "sw_1", createdAt: oldCreatedAt, autoOpenEnabled: true, nowMs },
      () => { attempts += 1; throw new Error("no side panel"); },
    ),
    false,
  );
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_1", exists: true, swarmId: "sw_1", createdAt: oldCreatedAt, autoOpenEnabled: true, nowMs },
      () => { attempts += 1; return true; },
    ),
    true,
  );
  assert.equal(attempts, 3);

  // Once opened, subsequent renders do not reopen the closable tab.
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_1", exists: true, swarmId: "sw_1", createdAt: oldCreatedAt, autoOpenEnabled: true, nowMs },
      () => { attempts += 1; return true; },
    ),
    false,
  );
  assert.equal(attempts, 3);

  // Auto-open disabled consumes the transition marker so toggling it on later does not surprise-open old swarms.
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_2", exists: false, swarmId: null, createdAt: null, autoOpenEnabled: false, nowMs },
      () => { throw new Error("should not call openTab when absent"); },
    ),
    false,
  );
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_2", exists: true, swarmId: "sw_2", createdAt: oldCreatedAt, autoOpenEnabled: false, nowMs },
      () => { throw new Error("should not call openTab when disabled"); },
    ),
    false,
  );
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_2", exists: true, swarmId: "sw_2", createdAt: oldCreatedAt, autoOpenEnabled: true, nowMs },
      () => { throw new Error("should not reopen after disabled transition"); },
    ),
    false,
  );

  // Unseen old swarm never auto-opens; unseen recent swarm retries until opened once.
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_old", exists: true, swarmId: "sw_old", createdAt: oldCreatedAt, autoOpenEnabled: true, nowMs },
      () => { throw new Error("old unseen swarm must not auto-open"); },
    ),
    false,
  );
  let recentAttempts = 0;
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_recent", exists: true, swarmId: "sw_recent", createdAt: recentCreatedAt, autoOpenEnabled: true, nowMs },
      () => { recentAttempts += 1; return false; },
    ),
    false,
  );
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_recent", exists: true, swarmId: "sw_recent", createdAt: recentCreatedAt, autoOpenEnabled: true, nowMs },
      () => { recentAttempts += 1; return true; },
    ),
    true,
  );
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_recent", exists: true, swarmId: "sw_recent", createdAt: recentCreatedAt, autoOpenEnabled: true, nowMs },
      () => { recentAttempts += 1; return true; },
    ),
    false,
  );
  assert.equal(recentAttempts, 2);

  // Bounded eviction drops oldest absent entry past maxEntries=2.
  controller.recordAbsent("thr_a");
  controller.recordAbsent("thr_b");
  controller.recordAbsent("thr_c");
  assert.equal(
    controller.observeAndAutoOpen(
      { threadId: "thr_a", exists: true, swarmId: "sw_a", createdAt: oldCreatedAt, autoOpenEnabled: true, nowMs },
      () => { throw new Error("evicted absent marker should not trigger"); },
    ),
    false,
  );
});
