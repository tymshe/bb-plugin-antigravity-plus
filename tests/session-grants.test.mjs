import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const agentFixture = fileURLToPath(new URL('./fake-acp-session-grants.mjs', import.meta.url));

function editStep(toolCallId, filePath) {
  return {
    toolCall: {
      toolCallId,
      title: `Edit ${filePath}`,
      kind: 'edit',
      locations: [{ path: filePath }],
      rawInput: { Path: filePath },
    },
  };
}

function commandStep(toolCallId, command, bypassSandbox = false) {
  return {
    preUpdate: bypassSandbox
      ? {
          sessionUpdate: 'tool_call',
          toolCallId,
          title: 'run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { CommandLine: command, BypassSandbox: true },
        }
      : undefined,
    toolCall: {
      toolCallId,
      title: command,
      kind: 'execute',
      rawInput: bypassSandbox ? { command, BypassSandbox: true } : { command },
    },
  };
}

function toolUseStep(toolCallId, toolName) {
  return {
    toolCall: {
      toolCallId,
      title: toolName,
      kind: 'other',
      rawInput: { tool: toolName },
    },
  };
}

test('allow_for_session grants worktree file writes, exact commands, and tools while blocking secrets and clearing on thread/stop', { skip: process.platform === 'win32' }, async t => {
  const { root, env } = setupFakeAgy(t, agentFixture);
  const worktreeA = join(root, 'repo', '.worktrees', 'feature-a');
  const worktreeB = join(root, 'repo', '.worktrees', 'feature-b');

  await withHost(env, async ({ call, waitFor, reply, messages }) => {
    const params = sessionParams(root, 'grant-thread');
    const { options } = params;
    options.providerOptions.autoApprove = false;

    const started = await call('thread/start', params);
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));

    const steps = [
      // 1. First file edit in worktreeA -> prompts with allow_for_session + sessionGrant write root
      editStep('fc-1', join(worktreeA, 'src', 'a.ts')),
      // 2. Same file in worktreeA -> auto-approved by session grant
      editStep('fc-2', join(worktreeA, 'src', 'a.ts')),
      // 3. Sibling file in worktreeA -> auto-approved by worktreeA write root grant
      editStep('fc-3', join(worktreeA, 'tests', 'b.test.ts')),
      // 4. Sensitive .env in worktreeA -> MUST prompt and MUST NOT offer allow_for_session
      editStep('fc-env', join(worktreeA, '.env')),
      // 5. Sensitive AGENTS.md in worktreeA -> MUST prompt and MUST NOT offer allow_for_session
      editStep('fc-agents', join(worktreeA, 'AGENTS.md')),
      // 6. Different worktreeB -> MUST prompt with allow_for_session scoped to worktreeB
      editStep('fc-other-wt', join(worktreeB, 'src', 'c.ts')),
      // 7. Command npm test -> prompts with allow_for_session; user grants it
      commandStep('cmd-1', 'npm test'),
      // 8. Same command npm test -> auto-approved by session grant
      commandStep('cmd-2', 'npm test'),
      // 9. Different command -> MUST prompt
      commandStep('cmd-3', 'npm run build'),
      // 10. Sandbox escape command -> MUST prompt and MUST NOT offer allow_for_session
      commandStep('cmd-escape', 'sudo true', true),
      // 11. Custom tool -> prompts with allow_for_session; user grants it
      toolUseStep('tool-1', 'mcp_custom_fetch'),
      // 12. Same custom tool -> auto-approved by session grant
      toolUseStep('tool-2', 'mcp_custom_fetch'),
      // 13. Different custom tool -> MUST prompt
      toolUseStep('tool-3', 'mcp_custom_delete'),
    ];

    const beforeTurn1 = messages.length;
    const turn1 = await call('turn/start', {
      threadId: 'grant-thread',
      providerThreadId,
      clientRequestId: 'creq_23456789ab',
      input: [{ type: 'text', text: JSON.stringify(steps) }],
      options,
    });
    assert.ok(turn1.result, JSON.stringify(turn1));

    const waitInteraction = itemId =>
      waitFor(m => messages.indexOf(m) >= beforeTurn1 && m.method === 'interaction/request' && m.params?.payload?.subject?.itemId === itemId);

    // 1. fc-1: should offer allow_for_session and expose worktreeA in sessionGrant
    const fc1 = await waitInteraction('fc-1');
    assert.deepEqual(fc1.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
    assert.deepEqual(fc1.params.payload.subject.sessionGrant, {
      network: null,
      fileSystem: { read: [], write: [worktreeA] },
    });
    reply(fc1.id, { decision: 'allow_for_session', grantedPermissions: fc1.params.payload.subject.sessionGrant });

    // 4. fc-env arrives next because fc-2 and fc-3 were silently auto-approved
    const fcEnv = await waitInteraction('fc-env');
    assert.deepEqual(fcEnv.params.payload.availableDecisions, ['allow_once', 'deny']);
    assert.equal(fcEnv.params.payload.subject.sessionGrant, null);
    reply(fcEnv.id, { decision: 'deny', grantedPermissions: null });

    // 5. fc-agents: sensitive basename, no allow_for_session
    const fcAgents = await waitInteraction('fc-agents');
    assert.deepEqual(fcAgents.params.payload.availableDecisions, ['allow_once', 'deny']);
    assert.equal(fcAgents.params.payload.subject.sessionGrant, null);
    reply(fcAgents.id, { decision: 'deny', grantedPermissions: null });

    // 6. fc-other-wt: separate worktree, offers its own writeRoot
    const fcOther = await waitInteraction('fc-other-wt');
    assert.deepEqual(fcOther.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
    assert.deepEqual(fcOther.params.payload.subject.sessionGrant, {
      network: null,
      fileSystem: { read: [], write: [worktreeB] },
    });
    reply(fcOther.id, { decision: 'allow_once', grantedPermissions: null });

    // 7. cmd-1: offers allow_for_session
    const cmd1 = await waitInteraction('cmd-1');
    assert.deepEqual(cmd1.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
    reply(cmd1.id, { decision: 'allow_for_session', grantedPermissions: null });

    // 9. cmd-3 arrives next (cmd-2 was auto-approved)
    const cmd3 = await waitInteraction('cmd-3');
    assert.deepEqual(cmd3.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
    reply(cmd3.id, { decision: 'allow_once', grantedPermissions: null });

    // 10. cmd-escape: BypassSandbox must NOT offer allow_for_session
    const cmdEscape = await waitInteraction('cmd-escape');
    assert.deepEqual(cmdEscape.params.payload.availableDecisions, ['allow_once', 'deny']);
    reply(cmdEscape.id, { decision: 'deny', grantedPermissions: null });

    // 11. tool-1: offers allow_for_session
    const tool1 = await waitInteraction('tool-1');
    assert.deepEqual(tool1.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
    reply(tool1.id, { decision: 'allow_for_session', grantedPermissions: null });

    // 13. tool-3 arrives next (tool-2 was auto-approved)
    const tool3 = await waitInteraction('tool-3');
    assert.deepEqual(tool3.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
    reply(tool3.id, { decision: 'allow_once', grantedPermissions: null });

    const resultsMsg = await waitFor(m =>
      messages.indexOf(m) >= beforeTurn1 &&
      m.method === 'thread/delta' &&
      JSON.stringify(m).includes('RESULTS:'),
    );
    await waitFor(m =>
      messages.indexOf(m) >= beforeTurn1 &&
      m.method === 'thread/delta' &&
      m.params?.deltas?.some(d => d.kind === 'turn.boundary'),
    );

    const promptedIds = messages
      .slice(beforeTurn1)
      .filter(m => m.method === 'interaction/request')
      .map(m => m.params?.payload?.subject?.itemId);
    assert.deepEqual(promptedIds, [
      'fc-1',
      'fc-env',
      'fc-agents',
      'fc-other-wt',
      'cmd-1',
      'cmd-3',
      'cmd-escape',
      'tool-1',
      'tool-3',
    ]);

    const textDelta = resultsMsg.params.deltas.find(d => d.kind === 'item.textDelta' && typeof d.text === 'string' && d.text.includes('RESULTS:'));
    const parsedResults = JSON.parse(textDelta.text.slice(textDelta.text.indexOf('RESULTS:') + 'RESULTS:'.length));
    assert.deepEqual(parsedResults, [
      { id: 'fc-1', optionId: 'yes', error: null },
      { id: 'fc-2', optionId: 'yes', error: null },
      { id: 'fc-3', optionId: 'yes', error: null },
      { id: 'fc-env', optionId: 'no', error: null },
      { id: 'fc-agents', optionId: 'no', error: null },
      { id: 'fc-other-wt', optionId: 'yes', error: null },
      { id: 'cmd-1', optionId: 'yes', error: null },
      { id: 'cmd-2', optionId: 'yes', error: null },
      { id: 'cmd-3', optionId: 'yes', error: null },
      { id: 'cmd-escape', optionId: 'no', error: null },
      { id: 'tool-1', optionId: 'yes', error: null },
      { id: 'tool-2', optionId: 'yes', error: null },
      { id: 'tool-3', optionId: 'yes', error: null },
    ]);

    // Stopping the thread must clear all session grants so a restarted session prompts again.
    await call('thread/stop', { threadId: 'grant-thread', providerThreadId });
    const restarted = await call('thread/start', params);
    const restartedId = restarted.result?.providerThreadId;
    assert.ok(restartedId);

    const beforeTurn2 = messages.length;
    const turn2 = await call('turn/start', {
      threadId: 'grant-thread',
      providerThreadId: restartedId,
      clientRequestId: 'creq_3456789abc',
      input: [{ type: 'text', text: JSON.stringify([editStep('fc-after-stop', join(worktreeA, 'src', 'a.ts'))]) }],
      options,
    });
    assert.ok(turn2.result, JSON.stringify(turn2));
    const afterStop = await waitFor(m =>
      messages.indexOf(m) >= beforeTurn2 &&
      m.method === 'interaction/request' &&
      m.params?.payload?.subject?.itemId === 'fc-after-stop',
    );
    assert.deepEqual(afterStop.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
    reply(afterStop.id, { decision: 'allow_once', grantedPermissions: null });
    await waitFor(m =>
      messages.indexOf(m) >= beforeTurn2 &&
      m.method === 'thread/delta' &&
      m.params?.deltas?.some(d => d.kind === 'turn.boundary'),
    );
  });
});
