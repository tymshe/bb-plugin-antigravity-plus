import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAntigravityLaunchSpec } from '../cli.ts';
import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

function launch(cwd, args = ['acp', '--disable-telemetry', '--process-per-session'], method = 'thread/start') {
  // A fake command exercises launch preparation only; no CLI/worker/auth is started.
  const spec = { command: process.execPath, args: [...args], env: { PRESERVE: 'fixture' } };
  const request = { method, params: { cwd, options: { providerOptions: { acpLaunchSpec: spec } } } };
  resolveAntigravityLaunchSpec(request);
  return spec;
}

function addedRoots(args) {
  return args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] :
    arg.startsWith('--add-dir=') ? [arg.slice('--add-dir='.length)] : []);
}

test('start and resume launch argv contain the absolute workspace, preserving flags and env', () => {
  const cwd = join(tmpdir(), 'workspace with spaces');
  for (const method of ['thread/start', 'thread/resume']) {
    const spec = launch(cwd, undefined, method);
    assert.deepEqual(spec.args, ['acp', '--disable-telemetry', '--process-per-session', '--add-dir', cwd]);
    assert.deepEqual(spec.env, { PRESERVE: 'fixture' });
  }
});

test('separate project launches never inherit each other\'s workspace', () => {
  const first = join(tmpdir(), 'project-a');
  const second = join(tmpdir(), 'project-b');
  assert.deepEqual(addedRoots(launch(first).args), [first]);
  assert.deepEqual(addedRoots(launch(second).args), [second]);
});

test('an explicit same-cwd add-dir is not duplicated in either flag form', () => {
  const cwd = join(tmpdir(), 'workspace');
  for (const args of [['acp', '--add-dir', cwd], ['acp', `--add-dir=${cwd}`]]) {
    assert.deepEqual(launch(cwd, args).args, args);
  }
});

test('provider maintenance, non-ACP argv and nonabsolute cwd do not gain workspace access', () => {
  const cwd = join(tmpdir(), 'workspace');
  for (const method of ['provider/usage', 'provider/health', 'provider/models', 'provider/installation/status']) {
    assert.deepEqual(launch(cwd, ['acp'], method).args, ['acp']);
  }
  assert.deepEqual(launch(cwd, ['--version']).args, ['--version']);
  for (const invalid of ['relative-workspace', '', undefined, null, 17]) {
    assert.deepEqual(launch(invalid, ['acp']).args, ['acp']);
  }
});

test('both launch-option shapes retain explicit roots and profile, permission and isolation flags', () => {
  const cwd = join(tmpdir(), 'own workspace');
  const explicitRoot = join(tmpdir(), 'explicit authorized root');
  const profile = join(tmpdir(), 'test profile');
  for (const nested of [false, true]) {
    const args = ['acp', '--sandbox', '--disable-telemetry', '--process-per-session', '--add-dir', explicitRoot];
    const spec = { command: process.execPath, args, env: { PRESERVE: 'fixture', ELECTRON_RUN_AS_NODE: '1' } };
    const envVars = { BB_ANTIGRAVITY_GEMINI_DIR: profile, BB_ANTIGRAVITY_APP_DATA_DIR: 'fixture-app', ELECTRON_RUN_AS_NODE: '1' };
    const options = { providerOptions: { acpLaunchSpec: spec }, envVars };
    const request = { method: 'thread/start', params: { cwd, ...(nested ? { options } : options) } };
    resolveAntigravityLaunchSpec(request);
    assert.deepEqual(spec.args, [...args, '--gemini-dir', profile, '--app-data-dir', 'fixture-app', '--add-dir', cwd]);
    assert.deepEqual(spec.env, { PRESERVE: 'fixture' });
    assert.deepEqual(envVars, { BB_ANTIGRAVITY_GEMINI_DIR: profile, BB_ANTIGRAVITY_APP_DATA_DIR: 'fixture-app' });
    resolveAntigravityLaunchSpec(request);
    assert.deepEqual(addedRoots(spec.args), [explicitRoot, cwd], 'repeated resolution must not duplicate cwd');
  }
});

const recorder = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));

for (const proxyEnabled of [true, false]) {
  test(`real SDK forwards only each workspace before fake authentication (proxy ${proxyEnabled ? 'enabled' : 'disabled'})`,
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
        assert.deepEqual(entry.args, ['acp', '--disable-telemetry', '--process-per-session', '--sandbox', '--add-dir', expectedRoots[index]]);
        assert.equal(entry.cwd, realpathSync(expectedRoots[index]));
        assert.equal(entry.electronRunAsNode, null, 'native child must retain sanitized environment');
      }
      const methods = readFileSync(wireRecord, 'utf8').trim().split('\n').map(JSON.parse)
        .map(message => message.method).filter(method => ['initialize', 'authenticate', 'session/new', 'session/load', 'session/resume'].includes(method));
      assert.deepEqual(methods, [
        'initialize', 'authenticate', 'session/new',
        'initialize', 'authenticate', 'session/load',
        'initialize', 'authenticate', 'session/new',
        'initialize', 'authenticate', 'session/load',
      ]);
    });
}
