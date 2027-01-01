import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgyAcpProxy,
  createInstructionStore,
} from '../acp-proxy.ts';
import {
  clearPendingForkPoint,
  consumePendingForkPoint,
  createCheckpointForkController,
  extractTurnCheckpointMessageId,
  FORK_CHECKPOINT_UNSUPPORTED_CODE,
  withForkPoint,
  writePendingForkPoint,
} from '../checkpoint-fork.ts';
import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const checkpointAgent = fileURLToPath(new URL('./fake-acp-checkpoint.mjs', import.meta.url));
const posix = { skip: process.platform === 'win32' };
const line = value => JSON.stringify(value);

function makeProxy(options = {}) {
  const toAgent = [];
  const toClient = [];
  const store = createInstructionStore(undefined);
  const proxy = new AgyAcpProxy({
    toAgent: raw => toAgent.push(JSON.parse(raw)),
    toClient: raw => toClient.push(JSON.parse(raw)),
    store,
    ...options,
  });
  return { proxy, toAgent, toClient, store };
}

test('withForkPoint adds _meta.jetbrains.air.fork.messageId while preserving sibling metadata', () => {
  assert.deepEqual(
    withForkPoint({ antigravity: { systemPrompt: { append: 'BB' } }, jetbrains: { other: 1 } }, 'step-3'),
    {
      antigravity: { systemPrompt: { append: 'BB' } },
      jetbrains: { other: 1, air: { fork: { messageId: 'step-3' } } },
    },
  );
  assert.deepEqual(withForkPoint(undefined, 'step-1'), {
    jetbrains: { air: { fork: { messageId: 'step-1' } } },
  });
});

test('extractTurnCheckpointMessageId reads agent_message_chunk and agent_thought_chunk messageIds only', () => {
  assert.equal(
    extractTurnCheckpointMessageId({
      kind: 'item.textDelta',
      noTurnFallback: {
        raw: { params: { update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-5' } } },
      },
    }),
    'step-5',
  );
  assert.equal(
    extractTurnCheckpointMessageId({
      kind: 'item.textDelta',
      noTurnFallback: {
        raw: { params: { update: { sessionUpdate: 'agent_thought_chunk', messageId: ' step-2 ' } } },
      },
    }),
    'step-2',
  );
  assert.equal(
    extractTurnCheckpointMessageId({
      kind: 'item.textDelta',
      noTurnFallback: {
        raw: { params: { update: { sessionUpdate: 'user_message_chunk', messageId: 'step-0' } } },
      },
    }),
    undefined,
  );
  assert.equal(
    extractTurnCheckpointMessageId({
      kind: 'item.textDelta',
      noTurnFallback: {
        raw: { params: { update: { sessionUpdate: 'agent_message_chunk', messageId: '   ' } } },
      },
    }),
    undefined,
  );
});

test('pending fork point storage writes atomically, unlinks on consume, rejects unsafe ids, and fails closed on corruption', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'agy-fork-point-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  assert.equal(writePendingForkPoint(stateDir, '../escape', 'step-1'), false);
  assert.equal(writePendingForkPoint(stateDir, 'src-session', '   '), false);
  assert.equal(writePendingForkPoint(stateDir, 'src-session', 'step-7'), true);

  assert.deepEqual(consumePendingForkPoint(stateDir, 'src-session'), { kind: 'point', messageId: 'step-7' });
  assert.deepEqual(consumePendingForkPoint(stateDir, 'src-session'), { kind: 'none' });

  assert.equal(writePendingForkPoint(stateDir, 'src-session', 'step-9'), true);
  clearPendingForkPoint(stateDir, 'src-session');
  assert.deepEqual(consumePendingForkPoint(stateDir, 'src-session'), { kind: 'none' });

  const pendingDir = join(stateDir, 'pending');
  mkdirSync(pendingDir, { recursive: true });
  const badFile = join(pendingDir, 'fork-corrupt-session-default.json');
  writeFileSync(badFile, '{not-json');
  assert.deepEqual(consumePendingForkPoint(stateDir, 'corrupt-session'), { kind: 'corrupt' });
  assert.equal(existsSync(badFile), false, 'corrupt fork point file is unlinked on consume');

  // Separate cwd values isolate staged fork points for the same sourceSessionId.
  assert.equal(writePendingForkPoint(stateDir, 'src-session', 'step-a', '/env/a'), true);
  assert.equal(writePendingForkPoint(stateDir, 'src-session', 'step-b', '/env/b'), true);
  assert.deepEqual(consumePendingForkPoint(stateDir, 'src-session', '/env/a'), { kind: 'point', messageId: 'step-a' });
  assert.deepEqual(consumePendingForkPoint(stateDir, 'src-session', '/env/b'), { kind: 'point', messageId: 'step-b' });

  if (process.platform !== 'win32') {
    const target = join(stateDir, 'target.json');
    writeFileSync(target, JSON.stringify({ version: 1, messageId: 'step-1' }));
    const link = join(pendingDir, 'fork-symlink-session-default.json');
    symlinkSync(target, link);
    assert.deepEqual(consumePendingForkPoint(stateDir, 'symlink-session'), { kind: 'corrupt' });
  }
});

test('AgyAcpProxy attaches _meta.jetbrains.air.fork on agy 1.5.28+ without leaking it into openInProject resume', () => {
  const assigned = [];
  let staged = { kind: 'point', messageId: 'step-3' };
  const h = makeProxy({
    launchInstructions: 'Fresh BB instructions',
    consumeForkPoint: () => {
      const value = staged;
      staged = { kind: 'none' };
      return value;
    },
    project: {
      find: () => 'proj-1',
      assign: (sid, pid) => { assigned.push([sid, pid]); return true; },
    },
  });

  h.proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
  h.proxy.fromAgent(line({
    id: 1,
    result: {
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.28' },
      agentCapabilities: { sessionCapabilities: { fork: {}, resume: {}, close: {} } },
    },
  }));

  h.proxy.fromClient(line({
    id: 2,
    method: 'session/fork',
    params: { sessionId: 'src-1', cwd: '/work', mcpServers: [] },
  }));

  const sentFork = h.toAgent.at(-1);
  assert.equal(sentFork.method, 'session/fork');
  assert.equal(sentFork.params._meta?.jetbrains?.air?.fork?.messageId, 'step-3');
  assert.equal(sentFork.params._meta?.antigravity?.systemPrompt?.append, 'Fresh BB instructions');

  // Complete session/fork -> openInProject triggers session/close then session/resume without jetbrains.air.fork.
  h.proxy.fromAgent(line({ id: 2, result: { sessionId: 'forked-1' } }));
  const closeReq = h.toAgent.at(-1);
  assert.equal(closeReq.method, 'session/close');
  h.proxy.fromAgent(line({ id: closeReq.id, result: {} }));

  const resumeReq = h.toAgent.at(-1);
  assert.equal(resumeReq.method, 'session/resume');
  assert.equal(resumeReq.params.sessionId, 'forked-1');
  assert.equal(resumeReq.params._meta?.antigravity?.systemPrompt?.append, 'Fresh BB instructions');
  assert.equal(resumeReq.params._meta?.jetbrains, undefined, 'openInProject resume must not carry jetbrains.air.fork');
  assert.deepEqual(assigned, [['forked-1', 'proj-1']]);
});

test('AgyAcpProxy fails closed with -32003 on checkpoint fork when agy < 1.5.28, fallback-only, or staged file is corrupt', () => {
  // 1. agy 1.5.27 advertises native session/fork, but does not support per-turn checkpoint forks.
  let consumed = { kind: 'point', messageId: 'step-1' };
  const oldNative = makeProxy({
    consumeForkPoint: () => {
      const value = consumed;
      consumed = { kind: 'none' };
      return value;
    },
  });
  oldNative.proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
  oldNative.proxy.fromAgent(line({
    id: 1,
    result: {
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.27' },
      agentCapabilities: { sessionCapabilities: { fork: {} } },
    },
  }));
  oldNative.proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src-1', cwd: '/work', mcpServers: [] } }));
  assert.equal(oldNative.toAgent.length, 1, 'old native agy must never receive a silent tip fork');
  assert.equal(oldNative.toClient.at(-1).error?.code, FORK_CHECKPOINT_UNSUPPORTED_CODE);

  // Tip fork (no staged point) on 1.5.27 still passes through natively.
  oldNative.proxy.fromClient(line({ id: 3, method: 'session/fork', params: { sessionId: 'src-1', cwd: '/work', mcpServers: [] } }));
  assert.equal(oldNative.toAgent.at(-1).method, 'session/fork');
  assert.equal(oldNative.toAgent.at(-1).params._meta?.jetbrains, undefined);

  // 2. Pre-1.5.23 SQLite fallback proxy must fail closed on checkpoint fork without calling options.fork().
  let fallbackCalled = 0;
  const fallbackOnly = makeProxy({
    fork: () => { fallbackCalled += 1; return 'copy-1'; },
    consumeForkPoint: () => ({ kind: 'point', messageId: 'step-1' }),
  });
  fallbackOnly.proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
  fallbackOnly.proxy.fromAgent(line({
    id: 1,
    result: { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' }, agentCapabilities: {} },
  }));
  fallbackOnly.proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src-1', cwd: '/work', mcpServers: [] } }));
  assert.equal(fallbackCalled, 0, 'SQLite tip fallback must never run for a checkpoint fork');
  assert.equal(fallbackOnly.toClient.at(-1).error?.code, FORK_CHECKPOINT_UNSUPPORTED_CODE);

  // 3. Corrupt staged file must fail closed on 1.6.7 too.
  const corrupt = makeProxy({ consumeForkPoint: () => ({ kind: 'corrupt' }) });
  corrupt.proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
  corrupt.proxy.fromAgent(line({
    id: 1,
    result: {
      protocolVersion: 1,
      agentInfo: { name: 'Antigravity ACP Server', version: '1.6.7' },
      agentCapabilities: { sessionCapabilities: { fork: {} } },
    },
  }));
  corrupt.proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src-1', cwd: '/work', mcpServers: [] } }));
  assert.equal(corrupt.toAgent.length, 1);
  assert.equal(corrupt.toClient.at(-1).error?.code, FORK_CHECKPOINT_UNSUPPORTED_CODE);
});

test('real host bridge advertises fork: "checkpoint", emits per-turn providerCheckpointId, and supports warm, cold, tip, and concurrent checkpoint forks', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, checkpointAgent);
  const recordFile = join(root, 'fork-record.jsonl');
  const readRecords = () =>
    existsSync(recordFile)
      ? readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(entry => JSON.parse(entry))
      : [];

  await withHost(
    { ...env, FAKE_AGY_VERSION: '1.6.7', FAKE_FORK_RECORD_FILE: recordFile, FAKE_FORK_DELAY_MS: '60' },
    async ({ call, messages, waitFor }) => {
      // 1. initialize advertises fork: "checkpoint" when proxy is enabled.
      const initMsg = messages.find(m => m.id === 1 && m.result?.capabilities);
      assert.equal(initMsg?.result?.capabilities?.fork, 'checkpoint');

      // 2. Start thread and verify per-turn providerCheckpointId emission.
      const srcParams = sessionParams(root, 'thr-src');
      const started = await call('thread/start', srcParams);
      assert.ok(started.result?.providerThreadId, JSON.stringify(started));
      const sourceProviderThreadId = started.result.providerThreadId;

      const countBoundaries = () =>
        messages
          .filter(m => m.method === 'thread/delta' && m.params?.threadId === 'thr-src')
          .flatMap(m => m.params.deltas)
          .filter(d => d.kind === 'turn.boundary');

      // Turn 1: thought (step-1) + message (step-2) -> providerCheckpointId === "step-2".
      const t1 = await call('turn/start', {
        ...srcParams,
        providerThreadId: sourceProviderThreadId,
        clientRequestId: 'creq_2222222222',
        input: [{ type: 'text', text: 'turn-thought-and-text' }],
      });
      assert.ok(t1.result, JSON.stringify(t1));
      await waitFor(() => countBoundaries().length >= 1);
      assert.equal(countBoundaries()[0].providerCheckpointId, 'step-2');

      // Turn 2: thought only (step-4) -> providerCheckpointId === "step-4".
      const t2 = await call('turn/start', {
        ...srcParams,
        providerThreadId: sourceProviderThreadId,
        clientRequestId: 'creq_3333333333',
        input: [{ type: 'text', text: 'turn-thought-only' }],
      });
      assert.ok(t2.result, JSON.stringify(t2));
      await waitFor(() => countBoundaries().length >= 2);
      assert.equal(countBoundaries()[1].providerCheckpointId, 'step-4');

      // Turn 3: no messageId -> omits providerCheckpointId (never leaks previous turn).
      const t3 = await call('turn/start', {
        ...srcParams,
        providerThreadId: sourceProviderThreadId,
        clientRequestId: 'creq_4444444444',
        input: [{ type: 'text', text: 'turn-no-message-id' }],
      });
      assert.ok(t3.result, JSON.stringify(t3));
      await waitFor(() => countBoundaries().length >= 3);
      assert.equal(countBoundaries()[2].providerCheckpointId, undefined);

      // 3. Warm checkpoint fork while source thread is still live (handoffSource path).
      const warmFork = await call('thread/fork', {
        ...sessionParams(root, 'thr-warm-fork'),
        sourceProviderThreadId,
        sourceProviderCheckpointId: 'step-2',
      });
      assert.ok(warmFork.result?.providerThreadId, JSON.stringify(warmFork));
      const forksAfterWarm = readRecords().filter(r => r.method === 'session/fork');
      assert.equal(forksAfterWarm.length, 1);
      assert.equal(forksAfterWarm[0].forkPoint, 'step-2');
      const pendingFilesAfterWarm = existsSync(join(stateDir, 'acp-proxy', 'instructions', 'pending'))
        ? readdirSync(join(stateDir, 'acp-proxy', 'instructions', 'pending')).filter(name => name.startsWith(`fork-${sourceProviderThreadId}-`))
        : [];
      assert.deepEqual(
        pendingFilesAfterWarm,
        [],
        'staged fork point file must be cleaned up after warm fork',
      );

      // 4. Concurrent forks of the same source session serialize cleanly without cross-contamination.
      const [concCheckpoint, concTip] = await Promise.all([
        call('thread/fork', {
          ...sessionParams(root, 'thr-conc-cp'),
          sourceProviderThreadId,
          sourceProviderCheckpointId: 'step-4',
        }),
        call('thread/fork', {
          ...sessionParams(root, 'thr-conc-tip'),
          sourceProviderThreadId,
        }),
      ]);
      assert.ok(concCheckpoint.result?.providerThreadId, JSON.stringify(concCheckpoint));
      assert.ok(concTip.result?.providerThreadId, JSON.stringify(concTip));
      const forksAfterConc = readRecords().filter(r => r.method === 'session/fork');
      assert.deepEqual(
        forksAfterConc.slice(1).map(r => r.forkPoint),
        ['step-4', null],
        'concurrent checkpoint and tip forks must keep their exact fork points',
      );

      // 5. Unknown messageId propagates agy's -32602 failure without deadlocking subsequent forks.
      const unknownFork = await call('thread/fork', {
        ...sessionParams(root, 'thr-unknown-cp'),
        sourceProviderThreadId,
        sourceProviderCheckpointId: 'unknown-step',
      });
      assert.ok(unknownFork.error, `expected error for unknown messageId: ${JSON.stringify(unknownFork)}`);

      // 6. Stop source thread, then perform a cold checkpoint fork with fresh instructions.
      const stopped = await call('thread/stop', {
        threadId: 'thr-src',
        providerThreadId: sourceProviderThreadId,
        intent: 'release',
        activeTurnId: null,
      });
      assert.equal(stopped.result?.ok, true);

      const coldFork = await call('thread/fork', {
        ...sessionParams(root, 'thr-cold-fork'),
        options: {
          ...sessionParams(root, 'thr-cold-fork').options,
          instructions: 'Cold fork instructions',
        },
        sourceProviderThreadId,
        sourceProviderCheckpointId: 'step-2',
      });
      assert.ok(coldFork.result?.providerThreadId, JSON.stringify(coldFork));
      const coldForkRecord = readRecords().filter(r => r.method === 'session/fork').at(-1);
      assert.equal(coldForkRecord?.forkPoint, 'step-2');
      assert.equal(coldForkRecord?.params?._meta?.antigravity?.systemPrompt?.append, 'Cold fork instructions');

      // 7. A stale pending fork file on disk is cleared before a tip fork so it cannot hijack the tip fork.
      const instructionsStateDir = join(stateDir, 'acp-proxy', 'instructions');
      assert.equal(writePendingForkPoint(instructionsStateDir, sourceProviderThreadId, 'step-stale', root), true);
      const tipAfterStale = await call('thread/fork', {
        ...sessionParams(root, 'thr-tip-after-stale'),
        sourceProviderThreadId,
      });
      assert.ok(tipAfterStale.result?.providerThreadId, JSON.stringify(tipAfterStale));
      const tipRecord = readRecords().filter(r => r.method === 'session/fork').at(-1);
      assert.equal(tipRecord?.forkPoint, null, 'tip fork must clear stale pending fork point before running');

      // 8. Whitespace-only sourceProviderCheckpointId fails locally with -32602 AND releases the fork slot for a follow-up fork.
      const blankCp = await call('thread/fork', {
        ...sessionParams(root, 'thr-blank-cp'),
        sourceProviderThreadId,
        sourceProviderCheckpointId: '   ',
      });
      assert.equal(blankCp.error?.code, -32602);

      const afterLocalReject = await call('thread/fork', {
        ...sessionParams(root, 'thr-after-local-reject'),
        sourceProviderThreadId,
        sourceProviderCheckpointId: 'step-2',
      });
      assert.ok(afterLocalReject.result?.providerThreadId, `fork after local -32602 rejection must not deadlock: ${JSON.stringify(afterLocalReject)}`);
      assert.equal(readRecords().filter(r => r.method === 'session/fork').at(-1)?.forkPoint, 'step-2');
    },
  );
});

test('real host bridge fails closed on checkpoint fork for agy 1.5.27, BB_AGY_ACP_PROXY=0, and unproxied live source sessions', posix, async t => {
  // A. agy 1.5.27 rejects checkpoint fork with -32003 and flags thread_rewind requirement as unsupported.
  {
    const { root, env } = setupFakeAgy(t, checkpointAgent);
    const recordFile = join(root, 'old-record.jsonl');
    await withHost(
      { ...env, FAKE_AGY_VERSION: '1.5.27', FAKE_FORK_RECORD_FILE: recordFile },
      async ({ call }) => {
        const installStatus = await call('provider/installation/status', {
          providerId: 'antigravity-plus',
          cwd: root,
          requirement: 'thread_rewind',
          checkUpdates: false,
          providerOptions: { acpLaunchSpec: { displayName: 'Fake agy', command: 'agy', args: ['acp'], env: {} } },
        });
        assert.equal(installStatus.result?.currentVersion, '1.5.27');
        assert.equal(installStatus.result?.minimumSupportedVersion, '1.5.28');
        assert.equal(installStatus.result?.versionUnsupported, true);

        const started = await call('thread/start', sessionParams(root, 'thr-old'));
        const sourceProviderThreadId = started.result.providerThreadId;
        const rejected = await call('thread/fork', {
          ...sessionParams(root, 'thr-old-cp'),
          sourceProviderThreadId,
          sourceProviderCheckpointId: 'step-1',
        });
        assert.equal(rejected.error?.code, FORK_CHECKPOINT_UNSUPPORTED_CODE);
        const forks = existsSync(recordFile)
          ? readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(entry => JSON.parse(entry)).filter(r => r.method === 'session/fork')
          : [];
        assert.equal(forks.length, 0, 'agy 1.5.27 must not receive a silent tip fork');
      },
    );
  }

  // B. Global BB_AGY_ACP_PROXY=0 keeps initialize fork capability at "tip" and rejects checkpoint forks with -32003.
  {
    const { root, env } = setupFakeAgy(t, checkpointAgent);
    await withHost(
      { ...env, FAKE_AGY_VERSION: '1.6.7', BB_AGY_ACP_PROXY: '0' },
      async ({ call, messages }) => {
        const initMsg = messages.find(m => m.id === 1 && m.result?.capabilities);
        assert.equal(initMsg?.result?.capabilities?.fork, 'tip');
        const rejected = await call('thread/fork', {
          ...sessionParams(root, 'thr-noproxy-cp'),
          sourceProviderThreadId: '11111111-1111-4111-8111-111111111111',
          sourceProviderCheckpointId: 'step-1',
        });
        assert.equal(rejected.error?.code, FORK_CHECKPOINT_UNSUPPORTED_CODE);
      },
    );
  }

  // C. A live source thread launched with per-request BB_AGY_ACP_PROXY=0 rejects a subsequent proxied checkpoint fork fail-closed.
  {
    const { root, env } = setupFakeAgy(t, checkpointAgent);
    const recordFile = join(root, 'unproxied-source.jsonl');
    await withHost(
      { ...env, FAKE_AGY_VERSION: '1.6.7', FAKE_FORK_RECORD_FILE: recordFile },
      async ({ call }) => {
        const unproxiedStart = sessionParams(root, 'thr-unproxied-src');
        unproxiedStart.options.envVars = { BB_AGY_ACP_PROXY: '0' };
        const started = await call('thread/start', unproxiedStart);
        assert.ok(started.result?.providerThreadId, JSON.stringify(started));
        const rejected = await call('thread/fork', {
          ...sessionParams(root, 'thr-proxied-child'),
          sourceProviderThreadId: started.result.providerThreadId,
          sourceProviderCheckpointId: 'step-1',
        });
        assert.equal(rejected.error?.code, FORK_CHECKPOINT_UNSUPPORTED_CODE);
        const forks = existsSync(recordFile)
          ? readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(entry => JSON.parse(entry)).filter(r => r.method === 'session/fork')
          : [];
        assert.equal(forks.length, 0, 'unproxied live source session must not receive a silent tip fork');
      },
    );
  }
});

test('real host bridge preserves checkpoints across auto-compaction and never leaks checkpoints on manual /compact, failed turns, or idle thread/stop', posix, async t => {
  const { root, env } = setupFakeAgy(t, checkpointAgent);
  await withHost(
    { ...env, FAKE_AGY_VERSION: '1.6.7' },
    async ({ call, messages, waitFor }) => {
      const srcParams = sessionParams(root, 'thr-edge');
      const started = await call('thread/start', srcParams);
      const sourceProviderThreadId = started.result?.providerThreadId;
      assert.ok(sourceProviderThreadId, JSON.stringify(started));

      const boundaries = () =>
        messages
          .filter(m => m.method === 'thread/delta' && m.params?.threadId === 'thr-edge')
          .flatMap(m => m.params.deltas)
          .filter(d => d.kind === 'turn.boundary');

      // 1. Normal turn with mid-turn auto-compaction MUST preserve providerCheckpointId.
      const tAuto = await call('turn/start', {
        ...srcParams,
        providerThreadId: sourceProviderThreadId,
        clientRequestId: 'creq_5555555555',
        input: [{ type: 'text', text: 'turn-auto-compact' }],
      });
      assert.ok(tAuto.result, JSON.stringify(tAuto));
      await waitFor(() => boundaries().length >= 1);
      assert.equal(boundaries()[0].status, 'completed');
      assert.equal(
        boundaries()[0].providerCheckpointId,
        'step-12',
        'mid-turn auto-compaction must not strip providerCheckpointId from a completed turn',
      );

      // 2. Manual /compact that replies as chat (failing compaction) MUST omit providerCheckpointId.
      const tCompact = await call('turn/start', {
        ...srcParams,
        providerThreadId: sourceProviderThreadId,
        clientRequestId: 'creq_6666666666',
        input: [{
          type: 'text',
          text: '/compact',
          mentions: [{
            start: 0,
            end: 8,
            resource: { kind: 'command', trigger: '/', name: 'compact', label: 'compact', argumentHint: '', source: 'command', origin: 'builtin' },
          }],
        }],
      });
      assert.ok(tCompact.result, JSON.stringify(tCompact));
      await waitFor(() => boundaries().length >= 2);
      assert.equal(boundaries()[1].status, 'failed');
      assert.equal(
        boundaries()[1].providerCheckpointId,
        undefined,
        'failed manual /compact must never attach its chat reply messageId as a turn checkpoint',
      );

      // 3. Quota/API error notice rewritten to failed turn.boundary MUST omit providerCheckpointId.
      const t404 = await call('turn/start', {
        ...srcParams,
        providerThreadId: sourceProviderThreadId,
        clientRequestId: 'creq_7777777777',
        input: [{ type: 'text', text: 'turn-api-error-404' }],
      });
      assert.ok(t404.result, JSON.stringify(t404));
      await waitFor(() => boundaries().length >= 3);
      assert.equal(boundaries()[2].status, 'failed');
      assert.equal(
        boundaries()[2].providerCheckpointId,
        undefined,
        'failed API-error turn must not attach the error notice messageId as a checkpoint',
      );

      // 4. Turn that streams a thought then settles via provider.error MUST clear its pending checkpoint
      // so even an interrupt thread/stop right afterward cannot leak the failed turn's messageId.
      const beforeErr = messages.length;
      const tErr = await call('turn/start', {
        ...srcParams,
        providerThreadId: sourceProviderThreadId,
        clientRequestId: 'creq_8888888888',
        input: [{ type: 'text', text: 'turn-provider-error' }],
      });
      assert.ok(tErr.result, JSON.stringify(tErr));
      await waitFor(m =>
        messages.indexOf(m) >= beforeErr &&
        m.method === 'thread/delta' &&
        m.params?.deltas?.some(d => d.kind === 'provider.error' && d.settlesTurn === true),
      );
      const stopped = await call('thread/stop', {
        threadId: 'thr-edge',
        providerThreadId: sourceProviderThreadId,
        intent: 'interrupt',
        activeTurnId: 'turn-err',
      });
      assert.equal(stopped.result?.ok, true);
      assert.equal(
        stopped.result?.providerCheckpointId,
        undefined,
        'interrupt thread/stop after provider.error must not leak a stale providerCheckpointId',
      );
    },
  );
});

test('real host bridge isolates concurrent forks across two bridge processes sharing stateDir and fails closed if a staged checkpoint goes unconsumed', posix, async t => {
  // Part A: Two independent bridge processes sharing one bridge-data stateDir fork the same
  // sourceProviderThreadId into two different environment directories (cwdA vs cwdB) concurrently:
  // neither fork can steal or clear the other's staged checkpoint file.
  {
    const { root, env } = setupFakeAgy(t, checkpointAgent);
    const cwdA = join(root, 'env-a');
    const cwdB = join(root, 'env-b');
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });
    const recordFile = join(root, 'two-bridge-record.jsonl');
    const readForks = () =>
      existsSync(recordFile)
        ? readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.method === 'session/fork')
        : [];
    const sharedEnv = { ...env, FAKE_AGY_VERSION: '1.6.7', FAKE_FORK_RECORD_FILE: recordFile, FAKE_FORK_DELAY_MS: '80' };
    const sourceProviderThreadId = '11111111-1111-4111-8111-111111111111';

    await withHost(sharedEnv, async hostA => {
      await withHost(sharedEnv, async hostB => {
        const [tipRes, cpRes] = await Promise.all([
          hostA.call('thread/fork', { ...sessionParams(cwdA, 'thr-env-a-tip'), sourceProviderThreadId }),
          hostB.call('thread/fork', {
            ...sessionParams(cwdB, 'thr-env-b-cp'),
            sourceProviderThreadId,
            sourceProviderCheckpointId: 'step-2',
          }),
        ]);
        assert.ok(tipRes.result?.providerThreadId, JSON.stringify(tipRes));
        assert.ok(cpRes.result?.providerThreadId, JSON.stringify(cpRes));
      });
    });

    const forks = readForks();
    assert.equal(forks.length, 2);
    const forkA = forks.find(f => f.params?.cwd === cwdA);
    const forkB = forks.find(f => f.params?.cwd === cwdB);
    assert.equal(forkA?.forkPoint, null, 'env-a tip fork must not be truncated by env-b checkpoint');
    assert.equal(forkB?.forkPoint, 'step-2', 'env-b checkpoint fork must not be cleared by env-a tip fork');
  }

  // Part B: If a live unproxied source session is discarded from host tracking (thread/discard leaves
  // the SDK session alive), a subsequent checkpoint fork sees the unconsumed staged file on reply
  // and fails closed with -32003 instead of accepting a silent tip fork.
  {
    const { root, env } = setupFakeAgy(t, checkpointAgent);
    await withHost(
      { ...env, FAKE_AGY_VERSION: '1.6.7' },
      async ({ call }) => {
        const unproxiedStart = sessionParams(root, 'thr-discard-src');
        unproxiedStart.options.envVars = { BB_AGY_ACP_PROXY: '0' };
        const started = await call('thread/start', unproxiedStart);
        assert.ok(started.result?.providerThreadId, JSON.stringify(started));

        const discarded = await call('thread/discard', {
          threadId: 'thr-discard-src',
          providerThreadId: started.result.providerThreadId,
        });
        assert.equal(discarded.result?.ok, true);

        const rejected = await call('thread/fork', {
          ...sessionParams(root, 'thr-after-discard-cp'),
          sourceProviderThreadId: started.result.providerThreadId,
          sourceProviderCheckpointId: 'step-1',
        });
        assert.equal(
          rejected.error?.code,
          FORK_CHECKPOINT_UNSUPPORTED_CODE,
          `unconsumed staged checkpoint after thread/discard must fail closed with -32003: ${JSON.stringify(rejected)}`,
        );
      },
    );
  }
});

test('createCheckpointForkController attaches stop checkpoints only on interrupt, skips manual compaction, and rejects non-string checkpoints', t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'agy-cp-ctrl-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const replayed = [];
  const ctrl = createCheckpointForkController({
    getStateDir: () => stateDir,
    isThreadProxied: () => true,
    isProxyActiveForRequest: () => true,
    replayQueuedLine: raw => replayed.push(raw),
  });

  // 1. Mid-turn messageId attaches on intent: "interrupt" stop, NOT on intent: "release".
  ctrl.processThreadDeltas('thr-int', [
    { kind: 'turn.open' },
    {
      kind: 'item.textDelta',
      noTurnFallback: { raw: { params: { update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-21' } } } },
    },
  ]);
  const releaseResult = { ok: true };
  assert.equal(
    ctrl.attachStopCheckpoint('thr-int', { method: 'thread/stop', params: { intent: 'release' } }, releaseResult),
    false,
    'release thread/stop must never attach providerCheckpointId',
  );
  assert.equal(releaseResult.providerCheckpointId, undefined);

  const interruptResult = { ok: true };
  assert.equal(
    ctrl.attachStopCheckpoint('thr-int', { method: 'thread/stop', params: { intent: 'interrupt' } }, interruptResult),
    true,
    'interrupt thread/stop must attach unemitted providerCheckpointId',
  );
  assert.equal(interruptResult.providerCheckpointId, 'step-21');

  // 2. Manual compaction turn does not attach on interrupt stop or boundary.
  ctrl.processThreadDeltas('thr-cmp', [
    { kind: 'turn.open' },
    { kind: 'item.open', key: { channel: 'compaction' }, item: { type: 'compaction' } },
    {
      kind: 'item.textDelta',
      noTurnFallback: { raw: { params: { update: { sessionUpdate: 'agent_message_chunk', messageId: 'step-99' } } } },
    },
  ]);
  const compactInterrupt = { ok: true };
  assert.equal(
    ctrl.attachStopCheckpoint('thr-cmp', { method: 'thread/stop', params: { intent: 'interrupt' } }, compactInterrupt),
    false,
  );
  assert.equal(compactInterrupt.providerCheckpointId, undefined);

  // 3. Non-string sourceProviderCheckpointId rejects with -32602 and clears any stale fork file.
  assert.equal(writePendingForkPoint(stateDir, 'src-nonstring', 'step-stale'), true);
  const badRes = ctrl.prepareForkRequest({
    id: 42,
    method: 'thread/fork',
    params: { sourceProviderThreadId: 'src-nonstring', sourceProviderCheckpointId: 123 },
  });
  assert.equal(badRes.kind, 'error');
  assert.equal(badRes.code, -32602);
  assert.deepEqual(consumePendingForkPoint(stateDir, 'src-nonstring'), { kind: 'none' });
  assert.deepEqual(replayed, []);
});
