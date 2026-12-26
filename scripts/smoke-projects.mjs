import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_ACP_PROXY_FLAG } from '../acp-proxy.ts';
import { BB_ANTIGRAVITY_PROJECT_DIR_ENV } from '../agy-projects.ts';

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

async function withProxy(command, { geminiDir, folder, port }, run) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('BB_')));
  const child = spawn(process.execPath, [
    '--experimental-strip-types', fileURLToPath(new URL('../host.ts', import.meta.url)), AGY_ACP_PROXY_FLAG,
    command, 'acp', '--disable-telemetry', '--gemini_dir', geminiDir,
  ], {
    cwd: folder,
    env: {
      ...env,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      GEMINI_API_KEY: 'smoke',
      GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${port}`,
      [BB_ANTIGRAVITY_PROJECT_DIR_ENV]: folder,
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
    const file = readdirSync(projects).map(name => join(projects, name))
      .find(path => JSON.parse(readFileSync(path, 'utf8')).name === 'repo');
    assert.ok(file, 'The proxy did not create a project for the folder.');
    const project = JSON.parse(readFileSync(file, 'utf8'));
    writeFileSync(file, JSON.stringify({ ...project, permissionGrants: { permissionGrants: { deny: [`command(${COMMAND})`] } } }));
    results.length = 0;
    await withProxy(command, options, async ({ request, permissions }) => {
      await request('session/resume', { ...session, sessionId });
      await request('session/prompt', { sessionId, prompt });
      assert.equal(permissions.length, 0, 'agy ignored the deny rule of the project and asked for the command.');
      assert.ok(results.length > 0, 'agy did not process the command.');
    });
    assert.equal(existsSync(join(folder, 'smoke-ran')), false, 'agy ran a command that the project denies.');
    console.log('Project creation and project deny rule passed.');
  } finally {
    model.closeAllConnections();
    model.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
