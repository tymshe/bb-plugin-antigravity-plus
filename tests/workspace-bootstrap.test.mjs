import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const recorder = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));

for (const proxyEnabled of [true, false]) {
  test(`real SDK forwards each workspace via process cwd and ACP without synthetic authentication (proxy ${proxyEnabled ? 'enabled' : 'disabled'})`,
    { skip: process.platform === 'win32' }, async t => {
      const { root, env } = setupFakeAgy(t, recorder);
      const bootstrapRecord = join(root, 'bootstrap.jsonl');
      const wireRecord = join(root, 'wire.jsonl');
      const expectedRoots = [];
      await withHost({ ...env, BB_AGY_ACP_PROXY: proxyEnabled ? '1' : '0',
        AGY_TEST_BOOTSTRAP_RECORD: bootstrapRecord, RECORD_FILE: wireRecord,
      }, async ({ call }) => {
        for (const name of ['project a with spaces', 'project b']) {
          const cwd = join(root, name);
          mkdirSync(cwd);
          const base = sessionParams(cwd, name.replaceAll(' ', '-'));
          base.options.providerOptions.acpLaunchSpec.args.push('--disable-telemetry', '--process-per-session', '--sandbox');
          const started = await call('thread/start', base);
          const providerThreadId = started.result?.providerThreadId;
          assert.ok(providerThreadId, JSON.stringify(started));
          const stop = () => call('thread/stop', { threadId: base.threadId, providerThreadId, intent: 'release', activeTurnId: null });
          assert.equal((await stop()).result?.ok, true);
          const resumed = await call('thread/resume', { ...base, providerThreadId });
          assert.equal(resumed.result?.providerThreadId, providerThreadId, JSON.stringify(resumed));
          assert.equal((await stop()).result?.ok, true);
          expectedRoots.push(cwd, cwd);
        }
      });
      const launches = readFileSync(bootstrapRecord, 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(launches.length, 4);
      for (const [index, entry] of launches.entries()) {
        assert.deepEqual(entry.args, ['acp', '--disable-telemetry', '--process-per-session', '--sandbox']);
        assert.equal(entry.cwd, realpathSync(expectedRoots[index]));
        assert.equal(entry.electronRunAsNode, null, 'native child must retain sanitized environment');
      }
      const messages = readFileSync(wireRecord, 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(messages.filter(m => ['session/new', 'session/load'].includes(m.method))
        .map(m => m.params.cwd), expectedRoots);
      const methods = messages.map(message => message.method).filter(method => ['initialize', 'authenticate', 'session/new', 'session/load', 'session/resume'].includes(method));
      assert.deepEqual(methods, [
        'initialize', 'session/new',
        'initialize', 'session/load',
        'initialize', 'session/new',
        'initialize', 'session/load',
      ]);
    });
}

// turn/start deliberately omits cwd; the SDK retains session construction data.
test('auth reload retains process and ACP cwd on a turn without cwd',
  { skip: process.platform === 'win32' }, async t => {
    const { root, env } = setupFakeAgy(t, recorder);
    const launchesPath = join(root, 'launches.jsonl');
    const wirePath = join(root, 'wire.jsonl');
    const cwd = join(root, 'workspace with spaces');
    mkdirSync(cwd);
    const base = sessionParams(cwd, 'workspace-reload');
    await withHost({ ...env, BB_AGY_ACP_PROXY: '1',
      AGY_TEST_BOOTSTRAP_RECORD: launchesPath, RECORD_FILE: wirePath,
    }, async ({ call, waitFor }) => {
      const started = await call('thread/start', base);
      const providerThreadId = started.result?.providerThreadId;
      assert.ok(providerThreadId, JSON.stringify(started));
      const turn = await call('turn/start', {
        threadId: base.threadId, providerThreadId,
        options: { ...base.options, envVars: { BB_ANTIGRAVITY_AUTH_EPOCH: 'workspace-reload' } },
        clientRequestId: 'creq_23456789ab', input: [{ type: 'text', text: 'Continue' }],
      });
      assert.ok(turn.result, JSON.stringify(turn));
      await waitFor(m => m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    });
    const launches = readFileSync(launchesPath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(launches.length, 2, 'auth reload must launch a replacement worker');
    for (const launch of launches) {
      assert.equal(launch.cwd, realpathSync(cwd));
      assert.deepEqual(launch.args, ['acp']);
    }
    const messages = readFileSync(wirePath, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(messages.filter(m => ['session/new', 'session/load'].includes(m.method))
      .map(m => [m.method, m.params.cwd]), [['session/new', cwd], ['session/load', cwd]]);
    assert.equal(messages.some(m => m.method === 'authenticate'), false);
  });
