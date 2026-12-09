import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  readNewSwarmBoardMessages,
  readSwarmBoard,
  readSwarmScreenshot,
  readSwarmWorkerConversationIds,
} from "../swarm-board.ts";
import {
  swarmBoardSnapshotSchema,
  swarmMentionPattern,
  swarmScreenshotDataSchema,
} from "../swarm-contract.ts";

const VALID_ID = "1665e07b-1a7f-4ab3-a2df-52beefe0097f";
const WORKER_CONV_ID = "2776f18c-2b80-4bc4-b3e0-63cffff11080";
const OTHER_CONV_ID = "3887029d-3c91-4cd5-c4f1-74d000022191";
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

function withTempAppData(fn) {
  const dir = mkdtempSync(join(tmpdir(), "agy-swarm-test-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("readSwarmBoard rejects malformed provider thread IDs", () => {
  const result = readSwarmBoard("../etc/passwd");
  assert.equal(result.exists, false);
  assert.equal(result.providerThreadId, null);
});

test("readSwarmBoard returns exists=false when swarm directory is absent", () => {
  withTempAppData((appDataDir) => {
    const result = readSwarmBoard(VALID_ID, { appDataDir });
    assert.equal(result.exists, false);
    assert.equal(result.providerThreadId, VALID_ID);
    assert.deepEqual(result.members, []);
    assert.deepEqual(result.messages, []);
  });
});

test("readSwarmBoard parses members, board.jsonl, swarm.json, and plan.json", () => {
  withTempAppData((appDataDir) => {
    const swarmDir = join(appDataDir, "brain", VALID_ID, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, "swarm.json"),
      JSON.stringify({ version: 1, backend: "local", swarm_id: VALID_ID, created_at: "2026-11-23T19:43:42Z" }),
    );
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Read-only 2-worker swarm test",
        members: {
          "worker-b": {
            role: "worker",
            phase: "WAITING",
            model: "gemini-4-neon-medium",
            workspace_mode: "share",
            killed: false,
            last_read_seq: 2,
          },
          coordinator: {
            role: "coordinator",
            phase: "RUNNING",
            applied_model: "gemini-4-neon-high",
            workspace_mode: "inherit",
            killed: false,
            last_read_seq: 4,
          },
          "worker-a": {
            role: "worker",
            phase: "STOPPED",
            model: "gemini-4-neon-medium",
            workspace_mode: "inherit",
            killed: true,
            last_read_seq: 3,
          },
        },
      }),
    );
    writeFileSync(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Verify swarm board", line: "Read files and report cleanly." },
        tasks: { "worker-a": "Check package.json", "worker-b": "Check maintenance.ts" },
        threads: [{ id: "t-check", title: "Checks", goal: "Collect both answers.", tasks: ["worker-a", "worker-b"] }],
      }),
    );
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker-a Check package.json", time: "2026-11-23 20:43:44", kind: "brief" }),
        "{not valid partial json line",
        JSON.stringify({ seq: 2, agent: "worker-a", text: "@coordinator [done] bb-plugin-antigravity-plus 0.2.0", time: "2026-11-23 20:44:01" }),
      ].join("\n"),
    );

    const snapshot = readSwarmBoard(VALID_ID, { appDataDir });
    assert.equal(snapshot.exists, true);
    assert.equal(snapshot.title, "Read-only 2-worker swarm test");
    assert.equal(snapshot.swarmId, VALID_ID);
    assert.equal(snapshot.createdAt, "2026-11-23T19:43:42Z");

    // Coordinator first, then active workers, then killed workers
    assert.deepEqual(
      snapshot.members.map((m) => m.name),
      ["coordinator", "worker-b", "worker-a"],
    );
    assert.equal(snapshot.members[0].model, "gemini-4-neon-high");
    assert.equal(snapshot.members[1].workspaceMode, "share");
    assert.equal(snapshot.members[2].killed, true);

    assert.equal(snapshot.plan?.goalTitle, "Verify swarm board");
    assert.equal(snapshot.plan?.threads.length, 1);

    assert.equal(snapshot.totalMessages, 2);
    assert.equal(snapshot.truncated, false);
    assert.equal(snapshot.messages[0].kind, "brief");
    assert.match(snapshot.messages[1].text, /\[done\]/);
  });
});

test("readSwarmBoard caps board output to the latest 200 messages", () => {
  withTempAppData((appDataDir) => {
    const swarmDir = join(appDataDir, "brain", VALID_ID, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    const lines = [];
    for (let i = 1; i <= 215; i += 1) {
      lines.push(JSON.stringify({ seq: i, agent: "worker-a", text: `post ${i}` }));
    }
    writeFileSync(join(swarmDir, "board.jsonl"), lines.join("\n"));

    const snapshot = readSwarmBoard(VALID_ID, { appDataDir });
    assert.equal(snapshot.exists, true);
    assert.equal(snapshot.totalMessages, 215);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.messages.length, 200);
    assert.equal(snapshot.messages[0].seq, 16);
    assert.equal(snapshot.messages[199].seq, 215);
  });
});

test("readSwarmBoard tail-reads oversized board.jsonl without losing trailing posts and rejects oversized JSON objects", () => {
  withTempAppData((appDataDir) => {
    const swarmDir = join(appDataDir, "brain", VALID_ID, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    // Oversized members.json (> maxFileBytes) must not be tail-sliced into invalid JSON
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({ title: "Big", padding: "x".repeat(4096), members: {} }),
    );
    const lines = [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "a".repeat(600) }),
      JSON.stringify({ seq: 2, agent: "worker-a", text: "b".repeat(600) }),
      JSON.stringify({ seq: 3, agent: "worker-b", text: "@coordinator [done] latest line" }),
    ];
    writeFileSync(join(swarmDir, "board.jsonl"), lines.join("\n"));

    const snapshot = readSwarmBoard(VALID_ID, { appDataDir, maxFileBytes: 512 });
    assert.equal(snapshot.exists, true);
    assert.equal(snapshot.title, null);
    assert.equal(snapshot.truncated, true);
    assert.equal(snapshot.messages.length, 1);
    assert.equal(snapshot.messages[0].seq, 3);
    assert.match(snapshot.messages[0].text, /latest line/);
  });
});

test("Swarm mentions match complete agent names", () => {
  const mention = swarmMentionPattern("worker-1");
  assert.equal(mention.test("Thanks, @worker-1!"), true);
  assert.equal(mention.test("@worker-10 @worker-1-backup"), false);
  assert.equal(mention.test("mail@worker-1"), false);
  assert.equal(mention.test("@worker-1é"), false);
  assert.equal(swarmMentionPattern("worker.1").test("(@worker.1)"), true);
  assert.equal(swarmMentionPattern("worker.1").test("@workerX1"), false);
});

test("readSwarmBoard extracts live worker activity, errors, view.json, and screenshot metadata without leaking host paths", () => {
  withTempAppData((appDataDir) => {
    const swarmDir = join(appDataDir, "brain", VALID_ID, ".system_generated", "swarm");
    const workerLogsDir = join(appDataDir, "brain", WORKER_CONV_ID, ".system_generated", "logs");
    const killedLogsDir = join(appDataDir, "brain", OTHER_CONV_ID, ".system_generated", "logs");
    const workerShotPath = join(appDataDir, "brain", WORKER_CONV_ID, "after-fix.png");
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(workerLogsDir, { recursive: true });
    mkdirSync(killedLogsDir, { recursive: true });
    writeFileSync(workerShotPath, TINY_PNG);
    // Write a real transcript under the killed worker so skipping it is actively tested.
    writeFileSync(
      join(killedLogsDir, "transcript.jsonl"),
      JSON.stringify({
        step_index: 9,
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        created_at: "2026-12-09T10:00:05Z",
        tool_calls: [{ name: "edit_file", args: { Path: "\"/repo/secret.ts\"" } }],
      }),
    );

    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "UI Polish Swarm",
        members: {
          coordinator: {
            role: "coordinator",
            phase: "RUNNING",
            wake_mode: "mentions",
            model: "gemini-4-neon-high",
            killed: false,
            conversation_id: VALID_ID,
          },
          "worker-ui": {
            role: "worker",
            phase: "RUNNING",
            wake_mode: "working",
            model: "gemini-4-neon-medium",
            workspace_mode: "share",
            killed: false,
            conversation_id: WORKER_CONV_ID,
          },
          "worker-done": {
            role: "worker",
            phase: "STOPPED",
            killed: true,
            conversation_id: OTHER_CONV_ID,
          },
        },
      }),
    );

    writeFileSync(
      join(workerLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "RUNNING",
          created_at: "2026-12-09T10:00:01Z",
          thinking: "**Inspecting timeline spacing**\nChecking card padding.",
          tool_calls: [{ name: "edit_file", args: { Path: "\"/repo/app.tsx\"" } }],
        }),
      ].join("\n"),
    );

    writeFileSync(
      join(swarmDir, "view.json"),
      JSON.stringify({
        headline: "Fixing Timeline layout across dark and light themes",
        workstreams: [
          { id: "ws-ui", title: "Timeline cards", owners: ["worker-ui"], state: "active", note: "Editing padding" },
        ],
      }),
    );

    writeFileSync(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          agent: "coordinator",
          text: "@worker-ui Fix timeline card spacing",
          time: "2026-12-09 11:00:00",
          kind: "brief",
        }),
        JSON.stringify({
          seq: 2,
          agent: "worker-ui",
          text: `@coordinator [done] Fixed card spacing\nScreenshot: ${workerShotPath} | Updated timeline padding`,
          time: "2026-12-09 11:02:00",
        }),
      ].join("\n"),
    );

    const snapshot = swarmBoardSnapshotSchema.parse(readSwarmBoard(VALID_ID, { appDataDir }));
    assert.equal(snapshot.headline, "Fixing Timeline layout across dark and light themes");
    assert.equal(snapshot.workstreams.length, 1);
    assert.deepEqual(snapshot.workstreams[0], {
      id: "ws-ui",
      title: "Timeline cards",
      owners: ["worker-ui"],
      state: "active",
      note: "Editing padding",
    });

    const uiWorker = snapshot.members.find((m) => m.name === "worker-ui");
    assert.ok(uiWorker);
    assert.equal("conversationId" in uiWorker, false, "wire contract must not expose internal conversationId");
    assert.equal(uiWorker.wakeMode, "working");
    assert.equal(uiWorker.activity, "Edit app.tsx");
    assert.equal(uiWorker.activityKind, "tool");
    assert.equal(uiWorker.steps, 5);
    assert.equal(uiWorker.turnEnded, false);
    assert.equal(uiWorker.lastError, null);
    assert.equal(uiWorker.lastActiveAtMs, Date.parse("2026-12-09T10:00:01Z"));

    // Killed worker transcript must not be read.
    const killedWorker = snapshot.members.find((m) => m.name === "worker-done");
    assert.ok(killedWorker);
    assert.equal(killedWorker.activity, null);
    assert.equal(killedWorker.steps, null);

    // Screenshot metadata uses opaque id and basename, never leaking host paths.
    assert.equal(snapshot.screenshots.length, 1);
    assert.deepEqual(snapshot.screenshots[0], {
      id: "2:1",
      seq: 2,
      agent: "worker-ui",
      caption: "Updated timeline padding",
      fileName: "after-fix.png",
      time: "2026-12-09 11:02:00",
    });
    assert.equal("path" in snapshot.screenshots[0], false);

    // Updating transcript to ERROR_MESSAGE invalidates stat cache and surfaces lastError.
    writeFileSync(
      join(workerLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-09T10:00:01Z",
          tool_calls: [{ name: "swarm_wait", args: {} }],
        }),
        JSON.stringify({
          step_index: 5,
          type: "ERROR_MESSAGE",
          status: "ERROR",
          created_at: "2026-12-09T10:00:09Z",
          error: "Sandbox denied write outside workspace",
        }),
      ].join("\n"),
    );
    const updated = swarmBoardSnapshotSchema.parse(readSwarmBoard(VALID_ID, { appDataDir }));
    const errored = updated.members.find((m) => m.name === "worker-ui");
    assert.equal(errored?.lastError, "Sandbox denied write outside workspace");
    assert.equal(errored?.steps, 6);
  });
});

test("readSwarmScreenshot enforces board reference, per-swarm conversation containment, symlink safety, magic bytes, and size cap", () => {
  withTempAppData((appDataDir) => {
    const coordDir = join(appDataDir, "brain", VALID_ID);
    const swarmDir = join(coordDir, ".system_generated", "swarm");
    const workerDir = join(appDataDir, "brain", WORKER_CONV_ID);
    const otherConvDir = join(appDataDir, "brain", OTHER_CONV_ID);
    const outsideDir = join(appDataDir, "outside");
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(workerDir, { recursive: true });
    mkdirSync(otherConvDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const coordImg = join(coordDir, "coord.png");
    const workerImg = join(workerDir, "worker.png");
    const unreferencedImg = join(workerDir, "unreferenced.png");
    const otherConvImg = join(otherConvDir, "secret.png");
    const outsideImg = join(outsideDir, "outside.png");
    const escapedSymlink = join(workerDir, "escape.png");
    const fakePng = join(workerDir, "fake.png");
    const oversizedPng = join(workerDir, "huge.png");

    writeFileSync(coordImg, TINY_PNG);
    writeFileSync(workerImg, TINY_PNG);
    writeFileSync(unreferencedImg, TINY_PNG);
    writeFileSync(otherConvImg, TINY_PNG);
    writeFileSync(outsideImg, TINY_PNG);
    writeFileSync(fakePng, Buffer.from("not actually a png file"));
    writeFileSync(oversizedPng, Buffer.concat([TINY_PNG, Buffer.alloc(4 * 1024 * 1024 + 16)]));
    if (process.platform !== "win32") {
      symlinkSync(otherConvImg, escapedSymlink);
    }

    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Security Check",
        members: {
          coordinator: { role: "coordinator", phase: "RUNNING", killed: false, conversation_id: VALID_ID },
          "worker-a": { role: "worker", phase: "RUNNING", killed: false, conversation_id: WORKER_CONV_ID },
        },
      }),
    );

    const lines = [
      JSON.stringify({ seq: 1, agent: "coordinator", text: `Screenshot: ${coordImg} | Coordinator view` }),
      JSON.stringify({ seq: 2, agent: "worker-a", text: `Screenshot: ${workerImg} | Worker view` }),
      JSON.stringify({ seq: 3, agent: "worker-a", text: `Screenshot: ${otherConvImg} | Cross-conversation probe` }),
      JSON.stringify({ seq: 4, agent: "worker-a", text: `Screenshot: ${outsideImg} | Outside brain` }),
      JSON.stringify({ seq: 5, agent: "worker-a", text: `Screenshot: ${escapedSymlink} | Symlink escape` }),
      JSON.stringify({ seq: 6, agent: "worker-a", text: `Screenshot: ${fakePng} | Fake png magic` }),
      JSON.stringify({ seq: 7, agent: "worker-a", text: `Screenshot: ${oversizedPng} | Oversized` }),
      JSON.stringify({ seq: 8, agent: "worker-a", text: `Screenshot: ../outside/outside.png | Relative traversal` }),
    ];
    writeFileSync(join(swarmDir, "board.jsonl"), lines.join("\n"));

    // Allowed: coordinator and member conversation screenshots posted on board.
    const okCoord = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "1:0", { appDataDir }));
    assert.equal(okCoord.found, true);
    assert.equal(okCoord.dataUrl, `data:image/png;base64,${TINY_PNG.toString("base64")}`);

    const okWorker = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "2:0", { appDataDir }));
    assert.equal(okWorker.found, true);
    assert.equal(okWorker.dataUrl, `data:image/png;base64,${TINY_PNG.toString("base64")}`);

    // Blocked: cross-conversation image inside brain/<other-uuid>/.
    const crossConv = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "3:0", { appDataDir }));
    assert.equal(crossConv.found, false);
    assert.match(crossConv.error ?? "", /outside/i);

    // Blocked: outside brain directory.
    const outside = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "4:0", { appDataDir }));
    assert.equal(outside.found, false);
    assert.match(outside.error ?? "", /outside/i);

    // Blocked: symlink inside worker dir pointing to another conversation.
    if (process.platform !== "win32") {
      const escaped = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "5:0", { appDataDir }));
      assert.equal(escaped.found, false);
      assert.match(escaped.error ?? "", /outside/i);
    }

    // Blocked: non-image content disguised as .png.
    const badMagic = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "6:0", { appDataDir }));
    assert.equal(badMagic.found, false);
    assert.match(badMagic.error ?? "", /image format/i);

    // Blocked: > 4 MiB image.
    const tooBig = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "7:0", { appDataDir }));
    assert.equal(tooBig.found, false);
    assert.match(tooBig.error ?? "", /size limit/i);

    // Blocked: relative traversal path.
    const relPath = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "8:0", { appDataDir }));
    assert.equal(relPath.found, false);
    assert.match(relPath.error ?? "", /absolute|outside/i);

    // Blocked: unreferenced screenshot ID and malformed inputs.
    assert.equal(readSwarmScreenshot(VALID_ID, "99:0", { appDataDir }).found, false);
    assert.equal(readSwarmScreenshot("../etc", "1:0", { appDataDir }).found, false);
    assert.equal(readSwarmScreenshot(VALID_ID, "bad-id", { appDataDir }).found, false);
  });
});

test("readSwarmBoard and readSwarmScreenshot handle file:// URLs, backticks, JPEG/GIF/WEBP magic bytes, negative seq, oversized view.json, and coordinator fallback", () => {
  withTempAppData((appDataDir) => {
    const coordDir = join(appDataDir, "brain", VALID_ID);
    const coordLogsDir = join(coordDir, ".system_generated", "logs");
    const swarmDir = join(coordDir, ".system_generated", "swarm");
    const workerDir = join(appDataDir, "brain", WORKER_CONV_ID);
    mkdirSync(coordLogsDir, { recursive: true });
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(workerDir, { recursive: true });

    const jpgPath = join(workerDir, "my shot.jpg");
    const gifPath = join(workerDir, "demo.gif");
    const webpPath = join(workerDir, "frame.webp");
    const dotDotPrefixPath = join(workerDir, "..leading-dots.png");

    const tinyJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const tinyGif = Buffer.from("GIF89a\x01\x00\x01\x00", "ascii");
    const tinyWebp = Buffer.from("RIFF\x10\x00\x00\x00WEBPVP8 ", "ascii");

    writeFileSync(jpgPath, tinyJpg);
    writeFileSync(gifPath, tinyGif);
    writeFileSync(webpPath, tinyWebp);
    writeFileSync(dotDotPrefixPath, TINY_PNG);

    // Coordinator entry omits conversation_id; readSwarmBoard should fall back to providerThreadId.
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Formats Check",
        members: {
          coordinator: { role: "coordinator", phase: "RUNNING", killed: false },
          "worker-a": { role: "worker", phase: "RUNNING", killed: false, conversation_id: WORKER_CONV_ID },
        },
      }),
    );
    writeFileSync(
      join(coordLogsDir, "transcript.jsonl"),
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "RUNNING",
        created_at: "2026-12-09T11:10:00Z",
        tool_calls: [{ name: "post_message", args: {} }],
      }),
    );
    // Oversized view.json (> 64 KiB) is ignored cleanly.
    writeFileSync(join(swarmDir, "view.json"), JSON.stringify({ headline: "x".repeat(70 * 1024) }));

    const fileUrl = pathToFileURL(jpgPath).href;
    writeFileSync(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: -5, agent: "worker-a", text: `Screenshot: \`${fileUrl}\` | Space path` }),
        JSON.stringify({ seq: 2, agent: "worker-a", text: `Screenshot: ${gifPath} | Gif clip` }),
        JSON.stringify({ seq: 3, agent: "worker-a", text: `Screenshot: ${webpPath} | Webp frame` }),
        JSON.stringify({ seq: 4, agent: "worker-a", text: `Screenshot: ${dotDotPrefixPath} | Double-dot filename` }),
      ].join("\n"),
    );

    const snapshot = swarmBoardSnapshotSchema.parse(readSwarmBoard(VALID_ID, { appDataDir }));
    assert.equal(snapshot.headline, null);
    assert.deepEqual(snapshot.workstreams, []);

    const coord = snapshot.members.find((m) => m.name === "coordinator");
    assert.equal(coord?.activity, "Posting to the board");
    assert.equal(coord?.steps, 3);

    // Negative seq fell back to positive fallbackSeq (1), producing a schema-valid screenshot id.
    assert.equal(snapshot.messages[0].seq, 1);
    assert.equal(snapshot.screenshots[0].id, "1:0");
    assert.equal(snapshot.screenshots[0].fileName, "my shot.jpg");

    const jpgRes = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "1:0", { appDataDir }));
    assert.equal(jpgRes.found, true);
    assert.equal(jpgRes.dataUrl, `data:image/jpeg;base64,${tinyJpg.toString("base64")}`);

    const gifRes = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "2:0", { appDataDir }));
    assert.equal(gifRes.found, true);
    assert.equal(gifRes.dataUrl, `data:image/gif;base64,${tinyGif.toString("base64")}`);

    const webpRes = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "3:0", { appDataDir }));
    assert.equal(webpRes.found, true);
    assert.equal(webpRes.dataUrl, `data:image/webp;base64,${tinyWebp.toString("base64")}`);

    const dotDotRes = swarmScreenshotDataSchema.parse(readSwarmScreenshot(VALID_ID, "4:0", { appDataDir }));
    assert.equal(dotDotRes.found, true);
    assert.equal(dotDotRes.dataUrl, `data:image/png;base64,${TINY_PNG.toString("base64")}`);
  });
});

test("readSwarmBoard and readSwarmScreenshot resist non-UUID member dirs, UNC/remote file URLs, unsafe integers, ReDoS lines, finished-turn stale activity, and FIFOs", () => {
  withTempAppData((appDataDir) => {
    const coordDir = join(appDataDir, "brain", VALID_ID);
    const swarmDir = join(coordDir, ".system_generated", "swarm");
    const workerDir = join(appDataDir, "brain", WORKER_CONV_ID);
    const workerLogsDir = join(workerDir, ".system_generated", "logs");
    const otherConvDir = join(appDataDir, "brain", OTHER_CONV_ID);
    mkdirSync(swarmDir, { recursive: true });
    mkdirSync(workerLogsDir, { recursive: true });
    mkdirSync(otherConvDir, { recursive: true });

    const otherConvImg = join(otherConvDir, "secret.png");
    writeFileSync(otherConvImg, TINY_PNG);

    // Malicious non-UUID conversation_id "." must NOT widen containment to all of brain/.
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Hardening Check",
        members: {
          coordinator: { role: "coordinator", phase: "RUNNING", killed: false, conversation_id: VALID_ID },
          "worker-dot": { role: "worker", phase: "RUNNING", killed: false, conversation_id: "." },
          "worker-idle": { role: "worker", phase: "RUNNING", killed: false, conversation_id: WORKER_CONV_ID },
        },
      }),
    );

    // Finished plain-text turn with an earlier tool call + unsafe step_index must clear stale activity and stay schema-valid.
    writeFileSync(
      join(workerLogsDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-09T11:00:00Z",
          tool_calls: [{ name: "read_file", args: { Path: "\"/repo/foo.ts\"" } }],
        }),
        JSON.stringify({
          step_index: 1e300,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-12-09T11:00:05Z",
          thinking: "**Thinking about final answer**",
        }),
      ].join("\n"),
    );

    const lines = [
      JSON.stringify({ seq: 1, agent: "worker-dot", text: `Screenshot: ${otherConvImg} | Dot escape probe` }),
      JSON.stringify({ seq: 2, agent: "worker-dot", text: "Screenshot: \\\\attacker\\share\\evil.png | Windows UNC" }),
      JSON.stringify({ seq: 3, agent: "worker-dot", text: "Screenshot: //attacker/share/evil.png | POSIX UNC" }),
      JSON.stringify({ seq: 4, agent: "worker-dot", text: "Screenshot: file://attacker/share/evil.png | Remote file URL" }),
      JSON.stringify({ seq: 1e21, agent: "worker-dot", text: "Unsafe huge seq" }),
      JSON.stringify({ seq: 2 ** 60, agent: "worker-dot", text: "Unsafe int64 seq" }),
    ];
    writeFileSync(join(swarmDir, "board.jsonl"), lines.join("\n"));

    const snapshot = swarmBoardSnapshotSchema.parse(readSwarmBoard(VALID_ID, { appDataDir }));
    const idleWorker = snapshot.members.find((m) => m.name === "worker-idle");
    assert.equal(idleWorker?.turnEnded, true);
    assert.equal(idleWorker?.activity, null, "Finished turn must not display stale activity");
    assert.equal(idleWorker?.activityKind, null);

    // Non-UUID "." member dir must never unlock brain/<other-uuid>.
    const dotEscape = readSwarmScreenshot(VALID_ID, "1:0", { appDataDir });
    assert.equal(dotEscape.found, false);
    assert.match(dotEscape.error ?? "", /outside/i);

    // UNC and remote file:// URLs must be rejected before touching disk (dropped by parser).
    assert.equal(readSwarmScreenshot(VALID_ID, "2:0", { appDataDir }).found, false);
    assert.equal(readSwarmScreenshot(VALID_ID, "3:0", { appDataDir }).found, false);
    assert.equal(readSwarmScreenshot(VALID_ID, "4:0", { appDataDir }).found, false);

    // 200 posts with 7,900-space Screenshot lines must parse linearly (<500ms, never quadratic ReDoS).
    const redosLines = [];
    for (let i = 1; i <= 200; i += 1) {
      redosLines.push(JSON.stringify({ seq: i, agent: "worker-dot", text: `Screenshot: a${" ".repeat(7900)}b` }));
    }
    writeFileSync(join(swarmDir, "board.jsonl"), redosLines.join("\n"));
    const startedAt = performance.now();
    swarmBoardSnapshotSchema.parse(readSwarmBoard(VALID_ID, { appDataDir }));
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 500, `Expected linear screenshot parsing (<500ms), took ${elapsedMs.toFixed(1)}ms`);

    // Named pipes (FIFOs) must never hang readSwarmScreenshot or readSwarmBoard on POSIX.
    if (process.platform !== "win32") {
      const fifoPng = join(coordDir, "pipe.png");
      const fifoView = join(swarmDir, "view.json");
      execFileSync("mkfifo", [fifoPng, fifoView]);
      writeFileSync(
        join(swarmDir, "board.jsonl"),
        JSON.stringify({ seq: 1, agent: "coordinator", text: `Screenshot: ${fifoPng} | Named pipe` }),
      );
      const fifoShot = readSwarmScreenshot(VALID_ID, "1:0", { appDataDir });
      assert.equal(fifoShot.found, false);
      const fifoBoard = swarmBoardSnapshotSchema.parse(readSwarmBoard(VALID_ID, { appDataDir }));
      assert.equal(fifoBoard.headline, null);
    }
  });
});

test("readSwarmWorkerConversationIds and readNewSwarmBoardMessages expose stat-cached worker UUIDs and incremental board cursors", () => {
  withTempAppData((appDataDir) => {
    const swarmDir = join(appDataDir, "brain", VALID_ID, ".system_generated", "swarm");
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          coordinator: { role: "coordinator", phase: "RUNNING", killed: false, conversation_id: VALID_ID },
          "worker-1": { role: "worker", phase: "RUNNING", killed: false, conversation_id: WORKER_CONV_ID.toUpperCase() },
          "worker-bad": { role: "worker", phase: "RUNNING", killed: false, conversation_id: "." },
        },
      }),
    );

    const firstIds = readSwarmWorkerConversationIds(VALID_ID, { appDataDir });
    assert.deepEqual([...firstIds], [WORKER_CONV_ID]);

    // Adding a second worker updates the stat-cached set.
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        members: {
          coordinator: { role: "coordinator", phase: "RUNNING", killed: false, conversation_id: VALID_ID },
          "worker-1": { role: "worker", phase: "RUNNING", killed: false, conversation_id: WORKER_CONV_ID },
          "worker-2": { role: "worker", phase: "RUNNING", killed: false, conversation_id: OTHER_CONV_ID },
        },
      }),
    );
    const updatedIds = readSwarmWorkerConversationIds(VALID_ID, { appDataDir });
    assert.deepEqual([...updatedIds].sort(), [WORKER_CONV_ID, OTHER_CONV_ID].sort());

    writeFileSync(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker-1 start", kind: "brief" }),
        JSON.stringify({ seq: 2, agent: "worker-1", text: "@coordinator [done] finished part 1" }),
      ].join("\n"),
    );
    const initial = readNewSwarmBoardMessages(VALID_ID, 0, { appDataDir });
    assert.equal(initial.latestSeq, 2);
    assert.deepEqual(initial.messages.map((m) => m.seq), [1, 2]);
    assert.deepEqual(readNewSwarmBoardMessages(VALID_ID, 2, { appDataDir }).messages, []);

    writeFileSync(
      join(swarmDir, "board.jsonl"),
      [
        JSON.stringify({ seq: 1, agent: "coordinator", text: "@worker-1 start", kind: "brief" }),
        JSON.stringify({ seq: 2, agent: "worker-1", text: "@coordinator [done] finished part 1" }),
        JSON.stringify({ seq: 3, agent: "worker-2", text: "@coordinator [done] finished part 2" }),
      ].join("\n"),
    );
    const next = readNewSwarmBoardMessages(VALID_ID, 2, { appDataDir });
    assert.equal(next.latestSeq, 3);
    assert.deepEqual(next.messages.map((m) => m.seq), [3]);
  });
});
