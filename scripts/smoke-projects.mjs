import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AGY_ACP_PROXY_FLAG } from '../acp-proxy.ts';
import { BB_ANTIGRAVITY_CREATE_PROJECT_ENV, BB_ANTIGRAVITY_PROJECT_DIR_ENV } from '../agy-projects.ts';

const COMMAND = 'mkdir smoke-ran';

async function startModel(results) {
  const server = createServer(async (request, reply) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    let input = {};
    try { input = JSON.parse(body); } catch { /* agy also sends requests without a body. */ }
    const contents = input.contents ?? [];
    const prompt = contents.findLastIndex(item => item.role === 'user' && item.parts?.some(part => part.text?.includes('SMOKE_RUN')));
    const responses = contents.slice(prompt + 1).flatMap(item => item.parts ?? []).filter(part => part.functionResponse);
    const canRun = input.tools?.some(tool => tool.functionDeclarations?.some(({ name }) => name === 'run_command'));
    if (responses.length > 0) results.push(responses);
    const part = canRun && prompt >= 0 && responses.length === 0
      ? { functionCall: { name: 'run_command', args: { CommandLine: COMMAND, WaitMsBeforeAsync: 5000, toolSummary: 'Smoke command' } } }
      : { text: 'done' };
    reply.setHeader('content-type', 'text/event-stream');
    reply.end(`data: ${JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    })}\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function withProxy(command, { geminiDir, folder, port, create = false }, run) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BB_')));
  const child = spawn(process.execPath, [
    '--experimental-strip-types', fileURLToPath(new URL('../host.ts', import.meta.url)), AGY_ACP_PROXY_FLAG,
    command, 'acp', '--disable-telemetry', '--process-per-session', '--gemini_dir', geminiDir,
  ], {
    cwd: folder,
    env: {
      ...env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      GEMINI_API_KEY: 'smoke',
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
      [BB_ANTIGRAVITY_PROJECT_DIR_ENV]: folder,
      ...(create ? { [BB_ANTIGRAVITY_CREATE_PROJECT_ENV]: '1' } : {}),
    },
    stdio: ['pipe', 'pipe', 'ignore'],
    shell: false,
    windowsHide: true,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  const pending = new Map();
  const permissions = [];
  let id = 0;
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  createInterface({ input: child.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === 'session/request_permission') {
      permissions.push(message.params);
      send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
    } else if (message.method === undefined) {
      pending.get(message.id)?.(message);
    }
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 20_000);
    pending.set(++id, message => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method} failed: ${message.error.message}`));
      else resolve(message.result);
    });
    send({ id, method, params });
  });
  try {
    await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    await run({ request, permissions });
  } finally {
    child.kill();
    await closed;
  }
}

export async function checkProjectRules(command) {
  const root = mkdtempSync(join(tmpdir(), 'bb-antigravity-projects-'));
  const geminiDir = join(root, 'gemini');
  const folder = join(root, 'repo');
  const projects = join(geminiDir, 'config', 'projects');
  mkdirSync(join(geminiDir, 'antigravity-cli'), { recursive: true });
  mkdirSync(folder);
  writeFileSync(join(geminiDir, 'antigravity-cli', 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
  const results = [];
  const model = await startModel(results);
  const options = { geminiDir, folder, port: model.address().port };
  const session = { cwd: folder, mcpServers: [] };
  const prompt = [{ type: 'text', text: 'SMOKE_RUN' }];
  try {
    let sessionId;
    await withProxy(command, options, async ({ request, permissions }) => {
      ({ sessionId } = await request('session/new', session));
      await request('session/prompt', { sessionId, prompt });
      assert.equal(permissions.length, 1, 'agy did not ask for a command without a rule.');
    });
    const created = existsSync(projects) ? readdirSync(projects).filter(name => name !== 'default-cli-project.json') : [];
    assert.deepEqual(created, [], 'The proxy must not auto-create Antigravity project files.');
    mkdirSync(projects, { recursive: true });
    const projectId = '11111111-2222-4333-8444-555555555555';
    writeFileSync(join(projects, `${projectId}.json`), JSON.stringify({
      id: projectId,
      name: 'repo',
      projectResources: { resources: [{ folderUri: pathToFileURL(folder).href }] },
      permissionGrants: { permissionGrants: { deny: [`command(${COMMAND})`] } },
    }, null, 2));
    for (const method of ['session/resume', 'session/new']) {
      results.length = 0;
      await withProxy(command, options, async ({ request, permissions }) => {
        const opened = await request(method, method === 'session/resume' ? { ...session, sessionId } : session);
        await request('session/prompt', { sessionId: opened?.sessionId ?? sessionId, prompt });
        assert.equal(permissions.length, 0, `agy ignored the deny rule of the project after ${method} and asked for the command.`);
        assert.ok(results.length > 0, `agy did not process the command after ${method}.`);
      });
    }
    assert.equal(existsSync(join(folder, 'smoke-ran')), false, 'agy ran a command that the project denies.');
    console.log('Existing project lookup and project deny rule passed.');

    const other = join(root, 'other');
    mkdirSync(other);
    const defaultFile = join(projects, 'default-cli-project.json');
    const defaultProject = { id: 'default-cli-project', name: 'CLI Project', projectResources: {} };
    writeFileSync(defaultFile, JSON.stringify({ ...defaultProject, permissionGrants: { permissionGrants: { deny: [`command(${COMMAND})`] } } }));
    const before = readdirSync(projects);
    for (const rules of ['copied', 'own']) {
      results.length = 0;
      await withProxy(command, { ...options, folder: other, create: true }, async ({ request, permissions }) => {
        const opened = await request('session/new', { ...session, cwd: other });
        await request('session/prompt', { sessionId: opened.sessionId, prompt });
        assert.equal(permissions.length, 0, `agy ignored the ${rules} deny rule of the created project and asked for the command.`);
        assert.ok(results.length > 0, 'agy did not process the command in the created project.');
      });
      assert.equal(readdirSync(projects).length, before.length + 1, 'The proxy must create exactly one project for the folder.');
      writeFileSync(defaultFile, JSON.stringify(defaultProject));
    }
    assert.equal(existsSync(join(other, 'smoke-ran')), false, 'agy ran a command that the created project denies.');
    console.log('Project creation with the default rules passed.');
  } finally {
    model.closeAllConnections();
    model.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
