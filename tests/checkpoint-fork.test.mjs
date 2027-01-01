import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgyAcpProxy,
  clearPendingForkPoint,
  consumePendingForkPoint,
  createInstructionStore,
  FORK_CHECKPOINT_UNSUPPORTED_CODE,
  withForkPoint,
  writePendingForkPoint,
} from '../acp-proxy.ts';
import { extractTurnCheckpointMessageId } from '../host.ts';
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
  const badFile = join(pendingDir, 'fork-corrupt-session.json');
  writeFileSync(badFile, '{not-json');
  assert.deepEqual(consumePendingForkPoint(stateDir, 'corrupt-session'), { kind: 'corrupt' });
  assert.equal(existsSync(badFile), false, 'corrupt fork point file is unlinked on consume');

  if (process.platform !== 'win32') {
    const target = join(stateDir, 'target.json');
    writeFileSync(target, JSON.stringify({ version: 1, messageId: 'step-1' }));
    const link = join(pendingDir, 'fork-symlink-session.json');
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
      assert.equal(
        existsSync(join(stateDir, 'acp-proxy', 'instructions', 'pending', `fork-${sourceProviderThreadId}.json`)),
        false,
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
      assert.equal(writePendingForkPoint(instructionsStateDir, sourceProviderThreadId, 'step-stale'), true);
      const tipAfterStale = await call('thread/fork', {
        ...sessionParams(root, 'thr-tip-after-stale'),
        sourceProviderThreadId,
      });
      assert.ok(tipAfterStale.result?.providerThreadId, JSON.stringify(tipAfterStale));
      const tipRecord = readRecords().filter(r => r.method === 'session/fork').at(-1);
      assert.equal(tipRecord?.forkPoint, null, 'tip fork must clear stale pending fork point before running');

      // 8. Whitespace-only sourceProviderCheckpointId fails with -32602.
      const blankCp = await call('thread/fork', {
        ...sessionParams(root, 'thr-blank-cp'),
        sourceProviderThreadId,
        sourceProviderCheckpointId: '   ',
      });
      assert.equal(blankCp.error?.code, -32602);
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
