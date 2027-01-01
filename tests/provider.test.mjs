import { emptySwarmBoardSnapshot, swarmBoardSnapshotSchema } from '../swarm-contract.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import plugin, {
  AGY_CLI_AUTO_COMPACT_OVERRIDE_ENV,
  AUTO_COMPACT_OVERRIDE_OPTIONS,
  resolveAutoCompactOverrideEnv,
} from '../server.ts';
import { experimental_acpLaunchSpecSchema } from '@get-bb/plugin-sdk/provider-bridge/acp';

test('registers a native ACP provider without changing credentials or bypassing approvals', async () => {
  const declarations = [];
  await plugin({
    settings: {
      define(descriptors) {
        assert.deepEqual(Object.keys(descriptors), [
          'autoOpenSwarmBoard',
          'commandDescriptionsEnabled',
          'subagentsDisabled',
          'acceptEditsApproval',
          'sandbox',
          'autoCompactOverride',
        ]);
        assert.equal(descriptors.autoOpenSwarmBoard.default, true);
        assert.equal(descriptors.commandDescriptionsEnabled.default, true);
        assert.equal(descriptors.subagentsDisabled.default, false);
        assert.equal(descriptors.acceptEditsApproval.type, 'select');
        assert.equal(descriptors.acceptEditsApproval.default, 'ask');
        assert.deepEqual(descriptors.acceptEditsApproval.options, ['ask', 'auto-in-sandbox', 'auto-all']);
        assert.equal(descriptors.sandbox.default, false);
        assert.equal(descriptors.autoCompactOverride.type, 'select');
        assert.equal(descriptors.autoCompactOverride.default, 'default');
        assert.deepEqual(descriptors.autoCompactOverride.options, [...AUTO_COMPACT_OVERRIDE_OPTIONS]);
        for (const option of AUTO_COMPACT_OVERRIDE_OPTIONS) {
          assert.equal(typeof descriptors.autoCompactOverride.experimental_optionLabels?.[option], 'string');
        }
        return { get: async () => ({}), onChange() {} };
      },
    },
    providers: { register(value) { declarations.push(value); return { dispose() {} }; } },
  });
  assert.equal(declarations.length, 1);
  const provider = declarations[0];
  assert.equal(provider.id, 'antigravity-plus');
  assert.equal(provider.displayName, 'Antigravity Provider +');
  assert.equal(provider.icon, './assets/provider.svg');
  assert.equal(provider.completedTurnDisplay, 'flat');
  assert.deepEqual(provider.composerActions, ['plan']);
  assert.equal(provider.capabilities.supportsNativeUserQuestion, true);
  const spec = experimental_acpLaunchSpecSchema.parse(provider.experimental_bridgeOptions.acpLaunchSpec);
  assert.equal(spec.command, 'agy');
  assert.deepEqual(spec.args, ['acp', '--disable-telemetry']);
  assert.deepEqual(spec.env, {});
  assert.equal(spec.cwd, undefined);
  assert.equal(spec.permissionCli, undefined);
  assert.deepEqual(provider.capabilities.permissionModes, ['accept-edits', 'auto', 'full']);
  assert.deepEqual(provider.capabilities.reasoningLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(provider.maintenance, { health: true, usage: true, installation: true });
  assert.equal(provider.experimental_bridgeOptions.acpDialect, 'antigravity-plus');
});

test('deriveProviderOptions always isolates sessions and maps approval and sandbox settings cleanly', async () => {
  let provider;
  await plugin({
    settings: { define() { return { get: async () => ({}), onChange() {} }; } },
    providers: { register(value) { provider = value; return { dispose() {} }; } },
  });
  for (const sandbox of [undefined, false, true, 'true']) {
    const options = provider.deriveProviderOptions({ settings: { sandbox } });
    const spec = experimental_acpLaunchSpecSchema.parse(options.acpLaunchSpec);
    assert.deepEqual(spec.args, [
      'acp',
      '--disable-telemetry',
      '--process-per-session',
      ...(sandbox === true ? ['--sandbox'] : []),
    ]);
    assert.equal(spec.command, 'agy');
    assert.deepEqual(spec.env, {});
    assert.equal(options.acpDialect, 'antigravity-plus');
  }

  // acceptEditsApproval select mapping
  const askDefault = provider.deriveProviderOptions({ settings: {} });
  assert.equal(askDefault.autoApprove, false);
  assert.equal(askDefault.promptOnSandboxEscape, true);

  const askExplicit = provider.deriveProviderOptions({ settings: { acceptEditsApproval: 'ask' } });
  assert.equal(askExplicit.autoApprove, false);
  assert.equal(askExplicit.promptOnSandboxEscape, true);

  const inSandbox = provider.deriveProviderOptions({ settings: { acceptEditsApproval: 'auto-in-sandbox' } });
  assert.equal(inSandbox.autoApprove, true);
  assert.equal(inSandbox.promptOnSandboxEscape, true);

  const autoAll = provider.deriveProviderOptions({ settings: { acceptEditsApproval: 'auto-all' } });
  assert.equal(autoAll.autoApprove, true);
  assert.equal(autoAll.promptOnSandboxEscape, false);

  for (const subagentsDisabled of [undefined, false, true, 'true']) {
    assert.equal(
      provider.deriveProviderOptions({ settings: { subagentsDisabled } }).providerSubagentsEnabled,
      subagentsDisabled !== true
    );
  }
  for (const commandDescriptionsEnabled of [undefined, false, true, 'false']) {
    assert.equal(
      provider.deriveProviderOptions({ settings: { commandDescriptionsEnabled } }).commandDescriptionsEnabled,
      commandDescriptionsEnabled !== false
    );
  }

  // autoCompactOverride select mapping and safe fallback
  assert.equal(resolveAutoCompactOverrideEnv(undefined), undefined);
  assert.equal(resolveAutoCompactOverrideEnv('default'), undefined);
  assert.equal(resolveAutoCompactOverrideEnv(''), undefined);
  assert.equal(resolveAutoCompactOverrideEnv(' 80% '), '80%');
  assert.equal(resolveAutoCompactOverrideEnv('100%'), undefined);
  assert.equal(resolveAutoCompactOverrideEnv('700K'), undefined);
  assert.equal(resolveAutoCompactOverrideEnv(80), undefined);

  for (const preset of AUTO_COMPACT_OVERRIDE_OPTIONS.filter(option => option !== 'default')) {
    const derived = provider.deriveProviderOptions({ settings: { autoCompactOverride: preset } });
    const spec = experimental_acpLaunchSpecSchema.parse(derived.acpLaunchSpec);
    assert.deepEqual(spec.env, { [AGY_CLI_AUTO_COMPACT_OVERRIDE_ENV]: preset });
  }
  for (const fallback of [undefined, 'default', '', 'bogus', '120%', 80, null]) {
    const derived = provider.deriveProviderOptions({ settings: { autoCompactOverride: fallback } });
    const spec = experimental_acpLaunchSpecSchema.parse(derived.acpLaunchSpec);
    assert.deepEqual(spec.env, {});
  }
  // Ensure deriveProviderOptions never mutates shared base launchSpec.env
  assert.deepEqual(provider.experimental_bridgeOptions.acpLaunchSpec.env, {});
  assert.ok(provider.experimental_nativeSkillRoots.user.includes('.gemini/antigravity-cli/skills'));
  const userRootPaths = provider.experimental_nativeSkillRoots.user.map(
    root => (typeof root === 'string' ? root : root.path)
  );
  assert.ok(
    !userRootPaths.includes('.gemini/antigravity-cli/builtin/skills'),
    'internal CLI builtin/skills must stay internal to agy so /swarm and internal worker prompts do not duplicate in BB Skills'
  );
  assert.ok(userRootPaths.includes('.gemini/config/skills'));
  assert.ok(userRootPaths.includes('.agents/skills'));
  assert.ok(
    userRootPaths.indexOf('.gemini/config/skills') < userRootPaths.indexOf('.agents/skills'),
    'Antigravity-specific user skill roots must take precedence over the cross-agent .agents/skills fallback'
  );
  assert.ok(provider.experimental_nativeSkillRoots.project.some(
    root => typeof root === 'object' && root.path === '.agents/skills' && root.ancestors === true
  ));
  assert.ok(provider.experimental_nativeSkillRoots.project.some(
    root => typeof root === 'object' && root.path === '.agent/skills' && root.ancestors === true
  ));
  assert.equal(provider.experimental_resolvesNativeRoots, true, 'installed agy plugins are resolved on the host');
  assert.equal(provider.capabilities.fork, 'checkpoint');
  assert.equal(provider.capabilities.supportsManualCompaction, true);
  assert.equal(provider.models.scope, 'host');
  assert.equal(typeof provider.strings.planModeCopy, 'string');
  assert.deepEqual(provider.env.passthrough, [
    'BB_ANTIGRAVITY_GEMINI_DIR',
    'BB_ANTIGRAVITY_APP_DATA_DIR',
    'BB_AGY_ACP_PROXY',
    'AGY_CLI_AUTO_COMPACT_OVERRIDE',
  ]);
});

test('Swarm board refreshes its target after the thread timeline changes', async () => {
  const events = new Map();
  const called = [];
  const invalidations = [];
  let handlers;
  let identityReads = 0;
  let providerThreadId = 'original-session';
  const thread = { id: 't', providerId: 'antigravity-plus' };
  await plugin({
    settings: { define() { return {}; } },
    providers: { register() {} },
    hosts: {
      experimental_client() {
        return {
          async call(_method, params, { hostId }) {
            called.push({ ...params, hostId });
            return swarmBoardSnapshotSchema.parse(emptySwarmBoardSnapshot(params.providerThreadId));
          },
        };
      },
    },
    rpc: {
      register(contract, registered) {
        if (registered.getSwarmBoard) handlers = registered;
      },
      experimental_invalidate(keys) { invalidations.push(keys); },
    },
    events: { on(event, handler) { events.set(event, handler); } },
    sdk: {
      threads: {
        async get() { return { thread, environment: { hostId: 'agent-host' } }; },
        events: {
          async list() {
            identityReads += 1;
            return [{ data: { providerThreadId } }];
          },
        },
      },
    },
  });
  const context = { experimental_signal: new AbortController().signal };
  await handlers.getSwarmBoard({ threadId: thread.id }, context);
  await handlers.getSwarmBoard({ threadId: thread.id }, context);
  assert.equal(identityReads, 1);
  providerThreadId = 'replacement-session';
  events.get('experimental_thread.events')({ thread, sequence: 2 });
  assert.deepEqual(invalidations, [['swarm:t']]);
  await handlers.getSwarmBoard({ threadId: thread.id }, context);
  assert.equal(identityReads, 2);
  assert.deepEqual(called.at(-1), { providerThreadId: 'replacement-session', hostId: 'agent-host' });
});

test('getSwarmScreenshot blocks non-antigravity-plus threads and forwards valid requests to readSwarmScreenshot', async () => {
  const calls = [];
  let handlers;
  let currentProviderId = 'claude-code';
  await plugin({
    settings: { define() { return {}; } },
    providers: { register() {} },
    hosts: {
      experimental_client() {
        return {
          async call(method, params, { hostId }) {
            calls.push({ method, params, hostId });
            return { found: true, dataUrl: 'data:image/png;base64,AA==', error: null };
          },
        };
      },
    },
    rpc: {
      register(_contract, registered) {
        if (registered.getSwarmScreenshot) handlers = registered;
      },
      experimental_invalidate() {},
    },
    events: { on() {} },
    sdk: {
      threads: {
        async get({ threadId }) {
          return { thread: { id: threadId, providerId: currentProviderId }, environment: { hostId: 'host-1' } };
        },
        events: {
          async list() {
            return [{ data: { providerThreadId: '1665e07b-1a7f-4ab3-a2df-52beefe0097f' } }];
          },
        },
      },
    },
  });

  const context = { experimental_signal: new AbortController().signal };
  const denied = await handlers.getSwarmScreenshot({ threadId: 'thr_other', screenshotId: '1:0' }, context);
  assert.equal(denied.found, false);
  assert.equal(denied.dataUrl, null);
  assert.equal(calls.length, 0);

  currentProviderId = 'antigravity-plus';
  const allowed = await handlers.getSwarmScreenshot({ threadId: 'thr_agy', screenshotId: '2:1' }, context);
  assert.equal(allowed.found, true);
  assert.equal(allowed.dataUrl, 'data:image/png;base64,AA==');
  assert.deepEqual(calls, [
    {
      method: 'readSwarmScreenshot',
      params: { providerThreadId: '1665e07b-1a7f-4ab3-a2df-52beefe0097f', screenshotId: '2:1' },
      hostId: 'host-1',
    },
  ]);
});

test('getSwarmBoard rejects on transient lookup or host failures while preserving empty snapshots for confirmed absence and structured screenshot errors', async () => {
  let handlers;
  let threadMode = 'ok';
  let envMode = 'ok';
  let eventsMode = 'ok';
  let hostMode = 'ok';
  await plugin({
    settings: { define() { return {}; } },
    providers: { register() {} },
    hosts: {
      experimental_client() {
        return {
          async call(_method, params) {
            if (hostMode === 'fail') throw new Error('host disconnected');
            return swarmBoardSnapshotSchema.parse(emptySwarmBoardSnapshot(params.providerThreadId));
          },
        };
      },
    },
    rpc: {
      register(_contract, registered) {
        if (registered.getSwarmBoard) handlers = registered;
      },
      experimental_invalidate() {},
    },
    events: { on() {} },
    sdk: {
      threads: {
        async get({ threadId }) {
          if (threadMode === 'fail') throw new Error('server timeout');
          if (threadMode === 'not_found') throw Object.assign(new Error('not found'), { status: 404, code: 'thread_not_found' });
          if (threadMode === 'other_provider') return { thread: { id: threadId, providerId: 'claude-code' }, environment: { hostId: 'h1' } };
          if (threadMode === 'need_env') return { thread: { id: threadId, providerId: 'antigravity-plus', environmentId: 'env-1' } };
          return { thread: { id: threadId, providerId: 'antigravity-plus' }, environment: { hostId: 'h1' } };
        },
        events: {
          async list() {
            if (eventsMode === 'fail') throw new Error('events unavailable');
            if (eventsMode === 'empty') return [];
            return [{ data: { providerThreadId: '1665e07b-1a7f-4ab3-a2df-52beefe0097f' } }];
          },
        },
      },
      environments: {
        async get() {
          if (envMode === 'fail') throw new Error('env lookup failed');
          if (envMode === 'not_found') throw Object.assign(new Error('missing env'), { status: 404, code: 'environment_not_found' });
          return { environment: { hostId: 'h1' } };
        },
      },
    },
  });

  const context = { experimental_signal: new AbortController().signal };

  threadMode = 'fail';
  await assert.rejects(
    () => handlers.getSwarmBoard({ threadId: 'thr_err_thread' }, context),
    /server timeout/,
    'transient threads.get error must reject instead of returning an absent board',
  );
  const shotOnThreadErr = await handlers.getSwarmScreenshot({ threadId: 'thr_err_thread', screenshotId: '1:0' }, context);
  assert.deepEqual(shotOnThreadErr, { found: false, dataUrl: null, error: 'Failed to load screenshot' });

  threadMode = 'need_env';
  envMode = 'fail';
  await assert.rejects(
    () => handlers.getSwarmBoard({ threadId: 'thr_err_env' }, context),
    /env lookup failed/,
    'transient environments.get error must reject instead of returning an absent board',
  );

  threadMode = 'ok';
  envMode = 'ok';
  eventsMode = 'fail';
  await assert.rejects(
    () => handlers.getSwarmBoard({ threadId: 'thr_err_events' }, context),
    /events unavailable/,
    'transient events.list error must reject instead of returning an absent board',
  );

  eventsMode = 'ok';
  hostMode = 'fail';
  await assert.rejects(
    () => handlers.getSwarmBoard({ threadId: 'thr_err_host' }, context),
    /host disconnected/,
    'host readSwarmBoard error must reject instead of returning an empty snapshot',
  );
  const shotOnHostErr = await handlers.getSwarmScreenshot({ threadId: 'thr_err_host', screenshotId: '1:0' }, context);
  assert.deepEqual(shotOnHostErr, { found: false, dataUrl: null, error: 'Failed to load screenshot' });

  hostMode = 'ok';
  threadMode = 'not_found';
  assert.equal((await handlers.getSwarmBoard({ threadId: 'thr_404' }, context)).exists, false, '404 thread returns absent snapshot');
  assert.deepEqual(
    await handlers.getSwarmScreenshot({ threadId: 'thr_404', screenshotId: '1:0' }, context),
    { found: false, dataUrl: null, error: 'Swarm thread not found' },
  );

  threadMode = 'other_provider';
  assert.equal((await handlers.getSwarmBoard({ threadId: 'thr_claude' }, context)).exists, false, 'non-antigravity thread returns absent snapshot');

  threadMode = 'need_env';
  envMode = 'not_found';
  assert.equal((await handlers.getSwarmBoard({ threadId: 'thr_no_env' }, context)).exists, false, '404 environment returns absent snapshot');

  threadMode = 'ok';
  envMode = 'ok';
  eventsMode = 'empty';
  assert.equal((await handlers.getSwarmBoard({ threadId: 'thr_no_id' }, context)).exists, false, 'thread with no identity event yet returns absent snapshot');
});
