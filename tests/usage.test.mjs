import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBucketWindowLabel,
  normalizeAntigravityUsageOutput,
  readAntigravityProviderUsage,
  registerAntigravityUsageSource,
} from '../usage.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withHost } from './host-bridge-fixture.mjs';
import { providerUsageResultSchema } from '@get-bb/plugin-sdk/provider-bridge';

const SAMPLE_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Flash, Gemini Pro',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.9584503769874573,
              reset_time: '2026-11-11T18:50:51Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.9029293060302734,
              reset_time: '2026-11-05T15:30:15Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus, Claude Sonnet, GPT-OSS',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.16722920536994934,
              reset_time: '2026-11-11T22:11:24Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.4976448118686676,
              reset_time: '2026-11-05T16:20:13Z',
            },
          ],
        },
        {
          name: 'Gemini 4 Argon',
          description: 'For paid Pro plans, Argon quota is separate.',
          buckets: [
            {
              id: 'gemini-argon-wtu-weekly',
              name: 'Gemini 4 Argon Weekly Limit',
              window: 'weekly',
              remaining_fraction: 0.6540166735649109,
              reset_time: '2026-11-11T20:39:54Z',
            },
          ],
        },
      ],
    },
  },
});

test('normalizes Antigravity per-model quota groups into BB usage windows', () => {
  const result = normalizeAntigravityUsageOutput(SAMPLE_USAGE_JSON);
  const parsed = providerUsageResultSchema.parse(result);
  assert.equal(parsed.supported, true);
  assert.equal(parsed.usage.status, 'ok');
  assert.deepEqual(parsed.usage.windows, [
    {
      label: 'Gemini 5h',
      usedPercent: 10,
      resetsAt: '2026-11-05T15:30:15.000Z',
      kind: 'custom',
      model: null,
    },
    {
      label: 'Gemini 7d',
      usedPercent: 4,
      resetsAt: '2026-11-11T18:50:51.000Z',
      kind: 'custom',
      model: null,
    },
    {
      label: 'Claude/GPT 5h',
      usedPercent: 50,
      resetsAt: '2026-11-05T16:20:13.000Z',
      kind: 'custom',
      model: null,
    },
    {
      label: 'Claude/GPT 7d',
      usedPercent: 83,
      resetsAt: '2026-11-11T22:11:24.000Z',
      kind: 'custom',
      model: null,
    },
    {
      label: 'Argon 7d',
      usedPercent: 35,
      resetsAt: '2026-11-11T20:39:54.000Z',
      kind: 'custom',
      model: null,
    },
  ]);
});

test('reorders ungrouped 5h and 7d quotas within their visible slots', () => {
  const buckets = [
    { name: 'Monthly limit', window: 'monthly', remaining_fraction: 0.5 },
    { name: 'Weekly limit', remaining_fraction: 0.5 },
    { name: 'Daily limit', window: 'daily', remaining_fraction: 0.5 },
    { name: 'Five hour limit', remaining_fraction: 0.5 },
    { name: 'Annual limit', window: 'yearly', remaining_fraction: 0.5 },
  ];
  const labels = (buckets) => {
    const input = JSON.stringify({ command: { name: 'usage', data: { buckets } } });
    return normalizeAntigravityUsageOutput(input).usage.windows.map(window => window.label);
  };
  assert.deepEqual(labels(buckets), ['monthly', '5h', '1d', '7d', 'yearly']);
  buckets[3].disabled = true;
  assert.deepEqual(labels(buckets), ['monthly', '7d', '1d', 'yearly']);
});

test('formats bucket window labels concisely', () => {
  assert.equal(formatBucketWindowLabel('Gemini Models', { name: 'Weekly Limit Remaining', window: 'weekly' }), 'Gemini 7d');
  assert.equal(formatBucketWindowLabel('Claude and GPT models', { name: 'Five Hour Limit Remaining', window: '5h' }), 'Claude/GPT 5h');
  assert.equal(formatBucketWindowLabel('Gemini 4 Argon', { name: 'Gemini 4 Argon Weekly Limit', window: 'weekly' }), 'Argon 7d');
  assert.equal(formatBucketWindowLabel(null, { name: 'Daily Limit', window: 'daily' }), '1d');
});

test('skips disabled and missing-data buckets while keeping exhausted buckets with reset_time at 100% used', () => {
  const json = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                reset_time: '2026-11-11T22:11:24Z',
              },
              {
                id: '3p-missing',
                name: 'Five Hour Limit Remaining',
                window: '5h',
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                disabled: true,
                remaining_fraction: 0.14,
              },
            ],
          },
        ],
      },
    },
  });
  const result = normalizeAntigravityUsageOutput(json);
  assert.equal(result.usage.status, 'ok');
  assert.deepEqual(result.usage.windows, [
    {
      label: 'Claude/GPT 7d',
      usedPercent: 100,
      resetsAt: '2026-11-11T22:11:24.000Z',
      kind: 'custom',
      model: null,
    },
  ]);
});

test('normalizes epoch and pre-epoch reset timestamps on unused quota buckets to null', () => {
  const json = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '1970-01-01T00:00:00Z',
              },
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 1,
                reset_time: '1969-12-31T23:59:59Z',
              },
            ],
          },
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.9,
                reset_time: '2026-11-05T15:30:15Z',
              },
            ],
          },
        ],
      },
    },
  });
  const parsed = providerUsageResultSchema.parse(normalizeAntigravityUsageOutput(json));
  assert.equal(parsed.usage.status, 'ok');
  assert.deepEqual(parsed.usage.windows, [
    {
      label: 'Claude/GPT 5h',
      usedPercent: 0,
      resetsAt: null,
      kind: 'custom',
      model: null,
    },
    {
      label: 'Claude/GPT 7d',
      usedPercent: 0,
      resetsAt: null,
      kind: 'custom',
      model: null,
    },
    {
      label: 'Gemini 5h',
      usedPercent: 10,
      resetsAt: '2026-11-05T15:30:15.000Z',
      kind: 'custom',
      model: null,
    },
  ]);
});

test('handles missing executable, unauthenticated, expired, and malformed usage responses', async () => {
  const notInstalled = await readAntigravityProviderUsage({
    resolveCommand: () => null,
  });
  assert.deepEqual(notInstalled, { supported: true, usage: { status: 'not_installed' } });

  const probeCalls = [];
  const okProbe = await readAntigravityProviderUsage({
    cwd: '/work',
    env: {
      PATH: '/usr/bin',
      ELECTRON_RUN_AS_NODE: '1',
      BB_ANTIGRAVITY_GEMINI_DIR: '/profiles/acct/.gemini',
      BB_ANTIGRAVITY_APP_DATA_DIR: 'antigravity-cli',
    },
    resolveCommand: () => '/usr/bin/agy',
    execFile: async (file, args, opts) => {
      probeCalls.push({ file, args, opts });
      return { stdout: SAMPLE_USAGE_JSON, stderr: '' };
    },
  });
  assert.equal(okProbe.usage.status, 'ok');
  assert.equal(probeCalls.length, 1);
  assert.deepEqual(probeCalls[0].args, [
    '--gemini_dir',
    '/profiles/acct/.gemini',
    '--app_data_dir',
    'antigravity-cli',
    'usage',
    '--json',
  ]);
  assert.equal(probeCalls[0].opts?.windowsHide, true);
  assert.equal(probeCalls[0].opts?.env?.ELECTRON_RUN_AS_NODE, undefined);

  // Older CLIs without the `usage` subcommand fall back to `-p /usage --output-format json` with windowsHide: true.
  const fallbackCalls = [];
  const fallbackProbe = await readAntigravityProviderUsage({
    cwd: '/work',
    env: {
      PATH: '/usr/bin',
      BB_ANTIGRAVITY_GEMINI_DIR: '/profiles/acct/.gemini',
      BB_ANTIGRAVITY_APP_DATA_DIR: 'antigravity-cli',
    },
    resolveCommand: () => '/usr/bin/agy',
    execFile: async (file, args, opts) => {
      fallbackCalls.push({ file, args, opts });
      if (args.includes('usage')) {
        throw Object.assign(new Error('exit 2'), { stderr: 'Error: unexpected argument "usage".\n' });
      }
      return { stdout: SAMPLE_USAGE_JSON, stderr: '' };
    },
  });
  assert.equal(fallbackProbe.usage.status, 'ok');
  assert.equal(fallbackCalls.length, 2);
  assert.deepEqual(fallbackCalls[0].args, [
    '--gemini_dir',
    '/profiles/acct/.gemini',
    '--app_data_dir',
    'antigravity-cli',
    'usage',
    '--json',
  ]);
  assert.deepEqual(fallbackCalls[1].args, [
    '-p',
    '/usage',
    '--output-format',
    'json',
    '--gemini_dir',
    '/profiles/acct/.gemini',
    '--app_data_dir',
    'antigravity-cli',
  ]);
  assert.equal(fallbackCalls[0].opts?.windowsHide, true);
  assert.equal(fallbackCalls[1].opts?.windowsHide, true);

  // Structured `agy usage --json` sign-in error maps to unauthenticated without invoking `-p /usage`.
  const signInCalls = [];
  const structuredUnauth = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async (_file, args) => {
      signInCalls.push(args);
      throw Object.assign(new Error('exit 1'), {
        stdout: '',
        stderr: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n',
      });
    },
  });
  assert.deepEqual(structuredUnauth, { supported: true, usage: { status: 'unauthenticated' } });
  assert.equal(signInCalls.length, 1);

  // Unrelated argument errors and ENOENT must NOT trigger a fallback call to `-p /usage`.
  let unrelatedCalls = 0;
  const unrelatedErr = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => {
      unrelatedCalls += 1;
      throw Object.assign(new Error('exit 2'), { stderr: 'Error: unexpected argument "--bad".\n' });
    },
  });
  assert.equal(unrelatedErr.usage.status, 'error');
  assert.equal(unrelatedCalls, 1);

  let enoentCalls = 0;
  const enoentErr = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => {
      enoentCalls += 1;
      throw Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    },
  });
  assert.deepEqual(enoentErr, { supported: true, usage: { status: 'not_installed' } });
  assert.equal(enoentCalls, 1);

  const unauth = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => {
      throw Object.assign(new Error('You are currently not signed in.'), { stdout: '', stderr: '' });
    },
  });
  assert.deepEqual(unauth, { supported: true, usage: { status: 'unauthenticated' } });

  const expired = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => {
      throw Object.assign(new Error('OAuth session expired: invalid_grant'), { stdout: '', stderr: '' });
    },
  });
  assert.deepEqual(expired, { supported: true, usage: { status: 'expired' } });

  const apiKey = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => {
      throw Object.assign(new Error('Using GEMINI_API_KEY; no account quota available'), { stdout: '', stderr: '' });
    },
  });
  assert.deepEqual(apiKey, {
    supported: true,
    usage: {
      status: 'error',
      message: 'GEMINI_API_KEY sign-in has no Antigravity subscription quota.',
      planLabel: 'GEMINI_API_KEY',
      accountEmail: null,
    },
  });

  const malformed = normalizeAntigravityUsageOutput('not json');
  assert.equal(malformed.supported, true);
  assert.equal(malformed.usage.status, 'error');
});

test('reports regional eligibility failures from agy -p /usage explicitly', async () => {
  const eligibilityMessage =
    'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.';

  const thrown = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => {
      throw Object.assign(new Error('Command failed'), {
        stdout: JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error: eligibilityMessage }),
        stderr: `Error: ${eligibilityMessage}\n`,
      });
    },
  });
  const parsedThrown = providerUsageResultSchema.parse(thrown);
  assert.equal(parsedThrown.usage.status, 'error');
  assert.match(parsedThrown.usage.message, /ineligible in this region/i);
  assert.match(parsedThrown.usage.message, /Google Antigravity FAQ/i);
  assert.match(parsedThrown.usage.message, /ACP threads may still work/i);

  const zeroExitJson = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => ({
      stdout: JSON.stringify({ status: 'ERROR', error: eligibilityMessage }),
      stderr: '',
    }),
  });
  assert.deepEqual(zeroExitJson, thrown);

  const plainText = normalizeAntigravityUsageOutput(
    'Your current account is not eligible for Antigravity, because it is not currently available in your location.',
  );
  assert.equal(plainText.usage.status, 'error');
  assert.match(plainText.usage.message, /ineligible in this region/i);

  const genericFailure = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => {
      throw Object.assign(new Error('network reset'), { stdout: '', stderr: 'connection reset by peer' });
    },
  });
  assert.equal(genericFailure.usage.status, 'error');
  assert.equal(genericFailure.usage.message, 'Antigravity CLI usage could not be collected.');
});

test('recognizes authentication failures in usage output', () => {
  assert.equal(normalizeAntigravityUsageOutput('Not signed in').usage.status, 'unauthenticated');
  assert.equal(normalizeAntigravityUsageOutput('Please sign in to view account usage.').usage.status, 'unauthenticated');
  assert.equal(normalizeAntigravityUsageOutput(JSON.stringify({ status: 'ERROR', error: 'token expired' })).usage.status, 'expired');
});

test('returns error when command resolution throws', async () => {
  const result = await readAntigravityProviderUsage({
    resolveCommand: () => { throw new Error('resolution failed'); },
  });
  assert.equal(result.usage.status, 'error');
});

test('responds to provider/usage JSON-RPC requests', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-usage-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, USERPROFILE: root, BB_TEST_DATA_DIR: join(root, 'data') };
  delete env.BB_ANTIGRAVITY_TASK_STATE_DIR;
  await withHost(env, async ({ call }) => {
    const parsed = await call('provider/usage', {
      providerOptions: { acpLaunchSpec: { displayName: 'Missing', command: 'missing-antigravity-test-command', args: [], env: {} } },
    });
    assert.deepEqual(providerUsageResultSchema.parse(parsed.result), { supported: true, usage: { status: 'not_installed' } });
  });
});

test('registers discoverable provider-usage.v1 RPC handlers and returns host usage', async () => {
  let registeredContract;
  let registeredHandlers;
  let registeredOptions;

  const mockBb = {
    pluginId: 'antigravity-plus',
    rpc: {
      register(contract, handlers, options) {
        registeredContract = contract;
        registeredHandlers = handlers;
        registeredOptions = options;
      },
    },
    sdk: {
      hosts: {
        list: async () => [{ id: 'host_1', name: 'Primary Machine', status: 'connected' }],
        get: async ({ hostId }) => ({ id: hostId, name: 'Primary Machine', status: 'connected' }),
      },
      providers: {
        list: async () => [
          {
            id: 'antigravity-plus',
            pluginId: 'antigravity-plus',
            displayName: 'Antigravity Provider +',
          },
        ],
      },
      system: {
        usageLimits: async () => ({
          'antigravity-plus': normalizeAntigravityUsageOutput(SAMPLE_USAGE_JSON).usage,
        }),
      },
    },
  };

  registerAntigravityUsageSource(mockBb);
  assert.ok(registeredContract);
  assert.equal(registeredOptions?.experimental_discoverable, true);

  const listResult = await registeredHandlers['provider-usage.v1.listResources']({});
  assert.equal(listResult.resources.length, 1);
  assert.equal(listResult.resources[0].providerId, 'antigravity-plus');
  assert.equal(listResult.resources[0].scope.kind, 'host');

  const getResult = await registeredHandlers['provider-usage.v1.getResource']({
    resourceId: listResult.resources[0].id,
    refresh: true,
  });
  assert.equal(getResult.usage.status, 'ok');
  assert.equal(getResult.usage.windows.length, 5);
  assert.deepEqual(getResult.usage.windows.map(window => window.label), [
    'Gemini 5h', 'Gemini 7d', 'Claude/GPT 5h', 'Claude/GPT 7d', 'Argon 7d',
  ]);
});

test('evicts cached usage and its generation when the provider is removed', async () => {
  let handlers;
  let enabled = true;
  const refreshes = [];
  const bb = {
    pluginId: 'antigravity-plus',
    rpc: { register(_contract, registered) { handlers = registered; } },
    sdk: {
      hosts: { get: async () => ({ id: 'host_1', name: 'Machine', status: 'connected' }) },
      providers: { list: async () => enabled ? [{ id: 'antigravity-plus', pluginId: 'antigravity-plus' }] : [] },
      system: { usageLimits: async ({ refresh }) => {
        refreshes.push(refresh);
        return { 'antigravity-plus': normalizeAntigravityUsageOutput(SAMPLE_USAGE_JSON).usage };
      } },
    },
  };
  let dispose;
  bb.onDispose = callback => { dispose = callback; };
  const source = registerAntigravityUsageSource(bb);
  const getResource = handlers['provider-usage.v1.getResource'];
  const resourceId = JSON.stringify(['host_1', 'antigravity-plus']);
  source.clearCache('host_1');
  assert.equal((await getResource({ resourceId, refresh: false })).usage.status, 'ok');
  await getResource({ resourceId, refresh: false });
  assert.deepEqual(refreshes, [true]);
  enabled = false;
  await assert.rejects(getResource({ resourceId, refresh: true }), /no longer exists/);
  enabled = true;
  await getResource({ resourceId, refresh: false });
  assert.deepEqual(refreshes, [true, true]);
  source.clearCache();
  await getResource({ resourceId, refresh: false });
  assert.deepEqual(refreshes, [true, true, true]);
  dispose();
  await assert.rejects(getResource({ resourceId, refresh: false }), /disposed/);
});

test('keeps healthy hosts visible and preserves cache when one host lookup fails', async () => {
  let handlers;
  let failHost2 = false;
  let hostLookupError;
  let host2Collections = 0;
  const bb = {
    pluginId: 'antigravity-plus',
    rpc: { register(_contract, registered) { handlers = registered; } },
    sdk: {
      hosts: {
        list: async () => [
          { id: 'host_1', name: 'Healthy Mac', status: 'connected' },
          { id: 'host_2', name: 'Flaky Box', status: 'connected' },
        ],
        get: async ({ hostId }) => {
          if (hostId === 'host_2' && hostLookupError) throw hostLookupError;
          return { id: hostId, name: hostId, status: 'connected' };
        },
      },
      providers: {
        list: async ({ hostId }) => {
          if (hostId === 'host_2' && failHost2) throw new Error('host unreachable');
          return [{ id: 'antigravity-plus', pluginId: 'antigravity-plus', displayName: 'Antigravity Provider +' }];
        },
      },
      system: {
        usageLimits: async ({ hostId }) => {
          if (hostId === 'host_2') host2Collections += 1;
          return { 'antigravity-plus': normalizeAntigravityUsageOutput(SAMPLE_USAGE_JSON).usage };
        },
      },
    },
  };
  registerAntigravityUsageSource(bb);
  const listResources = handlers['provider-usage.v1.listResources'];
  const getResource = handlers['provider-usage.v1.getResource'];

  // Warm cache on host_2 while both hosts are healthy.
  const host2Id = JSON.stringify(['host_2', 'antigravity-plus']);
  const cached = await getResource({ resourceId: host2Id, refresh: true });
  assert.equal(cached.usage.status, 'ok');
  assert.equal(host2Collections, 1);

  // When host_2 fails provider inventory, host_1 remains visible and host_2 cache is not evicted.
  failHost2 = true;
  const degraded = await listResources({});
  assert.equal(degraded.resources.length, 1);
  assert.equal(degraded.resources[0].scope.hostId, 'host_1');
  const unavailable = {
    ...cached,
    usage: { status: 'error', plan: null, accountEmail: null, planLabel: null, message: 'Usage could not be collected from this machine.' },
  };
  assert.deepEqual(await getResource({ resourceId: host2Id, refresh: true }), unavailable);

  failHost2 = false;
  hostLookupError = new Error('host lookup unavailable');
  assert.deepEqual(await getResource({ resourceId: host2Id, refresh: true }), unavailable);
  hostLookupError = undefined;
  assert.equal((await getResource({ resourceId: host2Id, refresh: false })).usage.status, 'ok');
  assert.equal(host2Collections, 1);
  hostLookupError = Object.assign(new Error('missing host'), { status: 404 });
  await assert.rejects(getResource({ resourceId: host2Id, refresh: true }), /no longer exists/);
  hostLookupError = undefined;
  assert.equal((await getResource({ resourceId: host2Id, refresh: false })).usage.status, 'ok');
  assert.equal(host2Collections, 2);
});

test('a late-resolving usage fetch after dispose does not repopulate the cache', async () => {
  let handlers;
  let disposeHook;
  let releaseFetch;
  const fetchStarted = new Promise(resolve => { releaseFetch = resolve; });
  let resolveUsage;
  const usagePending = new Promise(resolve => { resolveUsage = resolve; });
  const bb = {
    pluginId: 'antigravity-plus',
    onDispose(fn) { disposeHook = fn; },
    rpc: { register(_contract, registered) { handlers = registered; } },
    sdk: {
      hosts: {
        list: async () => [{ id: 'host_1', name: 'Mac', status: 'connected' }],
        get: async () => ({ id: 'host_1', name: 'Mac', status: 'connected' }),
      },
      providers: {
        list: async () => [{ id: 'antigravity-plus', pluginId: 'antigravity-plus', displayName: 'Antigravity Provider +' }],
      },
      system: {
        usageLimits: async () => {
          releaseFetch();
          return usagePending;
        },
      },
    },
  };
  const source = registerAntigravityUsageSource(bb);
  const resourceId = JSON.stringify(['host_1', 'antigravity-plus']);
  const inflight = handlers['provider-usage.v1.getResource']({ resourceId, refresh: true });
  await fetchStarted;
  disposeHook();
  resolveUsage({ 'antigravity-plus': normalizeAntigravityUsageOutput(SAMPLE_USAGE_JSON).usage });
  await inflight;
  assert.equal(source.cachedResourceCount(), 0);
});

test('retries once when generation or auth stamp changes mid-fetch and bounds retry under continuous churn', async () => {
  const makeUsage = (usedPercent) => ({
    'antigravity-plus': {
      status: 'ok',
      accountEmail: null,
      planLabel: null,
      windows: [{ label: 'Gemini 5h', usedPercent, resetsAt: '2026-12-01T00:00:00.000Z', kind: 'custom', model: null }],
    },
  });

  // 1. Mid-fetch clearCache(hostId) -> original caller gets fresh post-reload observation and cache stores it.
  {
    let handlers;
    let calls = 0;
    let firstStarted;
    const firstFetchRunning = new Promise(resolve => { firstStarted = resolve; });
    let releaseFirst;
    const firstPending = new Promise(resolve => { releaseFirst = resolve; });
    const bb = {
      pluginId: 'antigravity-plus',
      rpc: { register(_contract, registered) { handlers = registered; } },
      sdk: {
        hosts: {
          list: async () => [{ id: 'host_1', name: 'Mac', status: 'connected' }],
          get: async () => ({ id: 'host_1', name: 'Mac', status: 'connected' }),
        },
        providers: {
          list: async () => [{ id: 'antigravity-plus', pluginId: 'antigravity-plus', displayName: 'Antigravity Provider +' }],
        },
        system: {
          usageLimits: async () => {
            calls += 1;
            if (calls === 1) {
              firstStarted();
              return firstPending;
            }
            return makeUsage(7);
          },
        },
      },
    };
    const source = registerAntigravityUsageSource(bb);
    const resourceId = JSON.stringify(['host_1', 'antigravity-plus']);
    const pending = handlers['provider-usage.v1.getResource']({ resourceId, refresh: true });
    await firstFetchRunning;
    source.clearCache('host_1');
    releaseFirst(makeUsage(91));
    const observed = await pending;
    assert.equal(observed.usage.windows[0].usedPercent, 7);
    assert.equal(calls, 2);
    assert.equal(source.cachedResourceCount(), 1);
  }

  // 2. Mid-fetch auth stamp change -> single caller gets fresh account usage; continuous churn stops after 1 retry.
  {
    let handlers;
    let stamp = 'stamp-1';
    let calls = 0;
    let firstStarted;
    const firstFetchRunning = new Promise(resolve => { firstStarted = resolve; });
    let releaseFirst;
    const firstPending = new Promise(resolve => { releaseFirst = resolve; });
    let churn = false;
    const bb = {
      pluginId: 'antigravity-plus',
      rpc: { register(_contract, registered) { handlers = registered; } },
      sdk: {
        hosts: {
          list: async () => [{ id: 'host_1', name: 'Mac', status: 'connected' }],
          get: async () => ({ id: 'host_1', name: 'Mac', status: 'connected' }),
        },
        providers: {
          list: async () => [{ id: 'antigravity-plus', pluginId: 'antigravity-plus', displayName: 'Antigravity Provider +' }],
        },
        system: {
          usageLimits: async () => {
            calls += 1;
            if (calls === 1) {
              firstStarted();
              return firstPending;
            }
            if (churn) {
              stamp = `stamp-churn-${calls}`;
              return makeUsage(50 + calls);
            }
            return makeUsage(15);
          },
        },
      },
    };
    const source = registerAntigravityUsageSource(bb, {
      readHostAuthStamp: async () => stamp,
    });
    const resourceId = JSON.stringify(['host_1', 'antigravity-plus']);
    const pending = handlers['provider-usage.v1.getResource']({ resourceId, refresh: false });
    await firstFetchRunning;
    stamp = 'stamp-2';
    releaseFirst(makeUsage(82));
    const fresh = await pending;
    assert.equal(fresh.usage.windows[0].usedPercent, 15);
    assert.equal(calls, 2);
    assert.equal(source.cachedResourceCount(), 1);

    // Continuous churn on every fetch must stop after 1 bounded retry (2 fetches) and never poison cache.
    source.clearCache('host_1');
    churn = true;
    const beforeChurnCalls = calls;
    const churnResult = await handlers['provider-usage.v1.getResource']({ resourceId, refresh: true });
    assert.equal(calls - beforeChurnCalls, 2);
    assert.equal(churnResult.usage.windows[0].usedPercent, 50 + calls);
    assert.equal(source.cachedResourceCount(), 0);
  }
});
