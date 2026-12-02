import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatBucketWindowLabel,
  normalizeAntigravityUsageOutput,
  normalizeLanguageServerQuota,
  readAntigravityProviderUsage,
  readAntigravityUsageViaAcp,
  registerAntigravityUsageSource,
  resetAntigravityUsageProbeState,
} from '../usage.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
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
    { name: 'Monthly limit', window: 'monthly' },
    { name: 'Weekly limit' },
    { name: 'Daily limit', window: 'daily' },
    { name: 'Five hour limit' },
    { name: 'Annual limit', window: 'yearly' },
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

test('skips disabled buckets and treats omitted remaining_fraction on active buckets as 100% used', () => {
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

test('handles missing executable, unauthenticated, expired, and malformed usage responses', async () => {
  const notInstalled = await readAntigravityProviderUsage({
    resolveCommand: () => null,
  });
  assert.deepEqual(notInstalled, { supported: true, usage: { status: 'not_installed' } });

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

test('recognizes authentication failures in usage output', () => {
  assert.equal(normalizeAntigravityUsageOutput('Not signed in').usage.status, 'unauthenticated');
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

const SAMPLE_LANGUAGE_SERVER_QUOTA = {
  response: {
    description: 'Within each group, models share a weekly limit and a 5-hour limit.',
    groups: [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.9584503769874573, resetTime: '2026-11-11T18:50:51Z' },
          { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.9029293060302734, resetTime: '2026-11-05T15:30:15Z' },
        ],
      },
      {
        displayName: 'Claude and GPT models',
        buckets: [
          { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: '2026-11-11T22:11:24Z' },
          { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, disabled: true },
        ],
      },
    ],
  },
};

const INELIGIBLE_MESSAGE = 'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.';

function ineligiblePrintModeError() {
  return Object.assign(new Error('Command failed with exit code 1'), {
    stdout: JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error: INELIGIBLE_MESSAGE, finished_reason: 'error' }),
    stderr: `Error: ${INELIGIBLE_MESSAGE}\n`,
  });
}

test('normalizes the agy acp language server quota summary like agy -p /usage', () => {
  const parsed = providerUsageResultSchema.parse(normalizeLanguageServerQuota(SAMPLE_LANGUAGE_SERVER_QUOTA));
  assert.equal(parsed.usage.status, 'ok');
  assert.deepEqual(parsed.usage.windows, [
    { label: 'Gemini 5h', usedPercent: 10, resetsAt: '2026-11-05T15:30:15.000Z', kind: 'custom', model: null },
    { label: 'Gemini 7d', usedPercent: 4, resetsAt: '2026-11-11T18:50:51.000Z', kind: 'custom', model: null },
    { label: 'Claude/GPT 7d', usedPercent: 100, resetsAt: '2026-11-11T22:11:24.000Z', kind: 'custom', model: null },
  ]);
  assert.equal(normalizeLanguageServerQuota({ groups: [] }), null);
});

test('falls back to agy acp when print mode rejects the account as ineligible', async () => {
  let acpCalls = 0;
  const result = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => { throw ineligiblePrintModeError(); },
    readViaAcp: async ({ command }) => {
      acpCalls += 1;
      assert.equal(command, '/usr/bin/agy');
      return normalizeLanguageServerQuota(SAMPLE_LANGUAGE_SERVER_QUOTA);
    },
  });
  assert.equal(acpCalls, 1);
  assert.equal(result.usage.status, 'ok');
  assert.equal(result.usage.windows.length, 3);
});

test('reports the eligibility failure when the agy acp fallback also fails', async () => {
  const result = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => { throw ineligiblePrintModeError(); },
    readViaAcp: async () => null,
  });
  assert.equal(result.usage.status, 'error');
  assert.match(result.usage.message, /not eligible in this machine's region/);
});

test('keeps the generic error when print mode and agy acp both fail for other reasons', async () => {
  const result = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => { throw Object.assign(new Error('boom'), { stdout: '', stderr: '' }); },
    readViaAcp: async () => { throw new Error('spawn failed'); },
  });
  assert.equal(result.usage.status, 'error');
  assert.equal(result.usage.message, 'Antigravity CLI usage could not be collected.');
});

test('does not try agy acp for auth, API-key, or successful print-mode results', async () => {
  const readViaAcp = async () => { throw new Error('should not be called'); };
  const cases = [
    [async () => { throw Object.assign(new Error('You are currently not signed in.'), { stdout: '', stderr: '' }); }, 'unauthenticated'],
    [async () => { throw Object.assign(new Error('OAuth session expired: invalid_grant'), { stdout: '', stderr: '' }); }, 'expired'],
    [async () => { throw Object.assign(new Error('Using GEMINI_API_KEY; no account quota available'), { stdout: '', stderr: '' }); }, 'error'],
    [async () => ({ stdout: SAMPLE_USAGE_JSON, stderr: '' }), 'ok'],
  ];
  for (const [execFile, status] of cases) {
    const result = await readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', execFile, readViaAcp });
    assert.equal(result.usage.status, status);
  }
});

beforeEach(() => resetAntigravityUsageProbeState());

function fakeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; } };
}

test('gives the agy acp fallback only what is left of the usage budget', async () => {
  const clock = fakeClock();
  let printTimeout;
  let acpTimeout;
  const result = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    now: clock.now,
    execFile: async (_cmd, _args, opts) => {
      printTimeout = opts.timeout;
      clock.advance(4_000);
      throw ineligiblePrintModeError();
    },
    readViaAcp: async ({ timeoutMs }) => {
      acpTimeout = timeoutMs;
      return normalizeLanguageServerQuota(SAMPLE_LANGUAGE_SERVER_QUOTA);
    },
  });
  assert.equal(result.usage.status, 'ok');
  assert.equal(printTimeout, 15_000);
  assert.equal(acpTimeout, 21_000);
});

test('skips the agy acp fallback when print mode used up the budget', async () => {
  const clock = fakeClock();
  const result = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    now: clock.now,
    budgetMs: 16_000,
    execFile: async () => { clock.advance(14_000); throw ineligiblePrintModeError(); },
    readViaAcp: async () => { throw new Error('should not be called'); },
  });
  assert.equal(result.usage.status, 'error');
  assert.match(result.usage.message, /not eligible in this machine's region/);
});

test('goes straight to agy acp after print mode was rejected for the region', async () => {
  const clock = fakeClock();
  let printCalls = 0;
  const execFile = async () => { printCalls += 1; throw ineligiblePrintModeError(); };
  const acpOk = async ({ timeoutMs }) => {
    assert.equal(timeoutMs, 25_000);
    return normalizeLanguageServerQuota(SAMPLE_LANGUAGE_SERVER_QUOTA);
  };
  const first = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile,
    readViaAcp: async () => normalizeLanguageServerQuota(SAMPLE_LANGUAGE_SERVER_QUOTA),
  });
  assert.equal(first.usage.status, 'ok');
  assert.equal(printCalls, 1);

  clock.advance(60_000);
  const second = await readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile, readViaAcp: acpOk });
  assert.equal(second.usage.status, 'ok');
  assert.equal(printCalls, 1);

  clock.advance(31 * 60_000);
  await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile,
    readViaAcp: async () => normalizeLanguageServerQuota(SAMPLE_LANGUAGE_SERVER_QUOTA),
  });
  assert.equal(printCalls, 2, 'the remembered rejection expires');
});

test('falls back to print mode when agy acp fails after a remembered rejection', async () => {
  await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => { throw ineligiblePrintModeError(); },
    readViaAcp: async () => null,
  });
  let acpCalls = 0;
  const readViaAcp = async () => { acpCalls += 1; return null; };
  const signedOut = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => { throw Object.assign(new Error('You are currently not signed in.'), { stdout: '', stderr: '' }); },
    readViaAcp,
  });
  assert.equal(signedOut.usage.status, 'unauthenticated');
  assert.equal(acpCalls, 1);

  // The rejection is forgotten once print mode stops reporting it.
  const ok = await readAntigravityProviderUsage({
    resolveCommand: () => '/usr/bin/agy',
    execFile: async () => ({ stdout: SAMPLE_USAGE_JSON, stderr: '' }),
    readViaAcp,
  });
  assert.equal(ok.usage.status, 'ok');
  assert.equal(acpCalls, 1);
});

test('shares one collection between concurrent usage requests', async () => {
  let printCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const execFile = async () => { printCalls += 1; await gate; return { stdout: SAMPLE_USAGE_JSON, stderr: '' }; };
  const first = readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', execFile });
  const second = readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', execFile });
  await new Promise(resolve => setImmediate(resolve));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(printCalls, 1);
  assert.equal(a.usage.status, 'ok');
  assert.equal(b, a);
});

test('reuses a fresh successful result for 20 seconds, but not errors', async () => {
  const clock = fakeClock();
  let calls = 0;
  const ok = async () => { calls += 1; return { stdout: SAMPLE_USAGE_JSON, stderr: '' }; };
  await readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile: ok });
  clock.advance(19_000);
  await readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile: ok });
  assert.equal(calls, 1);
  clock.advance(2_000);
  await readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile: ok });
  assert.equal(calls, 2);

  resetAntigravityUsageProbeState();
  let failing = 0;
  const signedOut = async () => { failing += 1; throw Object.assign(new Error('You are currently not signed in.'), { stdout: '', stderr: '' }); };
  await readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile: signedOut });
  await readAntigravityProviderUsage({ resolveCommand: () => '/usr/bin/agy', now: clock.now, execFile: signedOut });
  assert.equal(failing, 2);
});

const FAKE_AGY_ACP = `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] !== 'acp' || !args.includes('--disable-telemetry')) process.exit(3);
const logFile = args[args.indexOf('--log-file') + 1];
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'session/new') process.exit(4);
  if (message.method === 'session/list') {
    appendFileSync(logFile, 'I1201 server.go:1360] Language server listening on random port at 1 for HTTPS (gRPC)\\n');
    appendFileSync(logFile, 'I1201 server.go:1368] Language server listening on random port at ' + process.env.FAKE_LS_PORT + ' for HTTP\\n');
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: message.method === 'session/list' ? { sessions: [] } : {} }) + '\\n');
});
`;

test('reads quota from the agy acp language server and stops the process', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-acp-usage-'));
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, body, contentType: req.headers['content-type'] });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(SAMPLE_LANGUAGE_SERVER_QUOTA));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const script = join(dir, 'fake-agy.mjs');
    writeFileSync(script, FAKE_AGY_ACP);
    let child;
    const result = await readAntigravityUsageViaAcp({
      command: 'agy',
      cwd: dir,
      env: { ...process.env, FAKE_LS_PORT: String(server.address().port) },
      timeoutMs: 10_000,
      spawn: (_command, args, options) => {
        child = spawn(process.execPath, [script, ...args], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
        return child;
      },
    });
    assert.equal(result?.usage.status, 'ok');
    assert.equal(result.usage.windows.length, 3);
    assert.deepEqual(requests, [{
      method: 'POST',
      url: '/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary',
      body: '{}',
      contentType: 'application/json',
    }]);
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => child.once('exit', resolve));
    }
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agy acp quota reader returns null when the process exits early', async () => {
  const result = await readAntigravityUsageViaAcp({
    command: process.execPath,
    cwd: tmpdir(),
    env: process.env,
    timeoutMs: 5_000,
    spawn: (_command, _args, options) => spawn(process.execPath, ['-e', 'process.exit(1)'], { ...options, stdio: ['pipe', 'pipe', 'pipe'] }),
  });
  assert.equal(result, null);
});
