// Fake agy ACP agent for checkpoint forking integration tests.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

function flag(names, fallback) {
  for (const name of names) {
    const index = process.argv.indexOf(name, 2);
    if (index >= 0 && process.argv[index + 1] !== undefined) return process.argv[index + 1];
  }
  return fallback;
}
const geminiDir = resolve(homedir(), flag(['--gemini_dir', '--gemini-dir'], '.gemini'));
const appData = flag(['--app_data_dir', '--app-data-dir'], 'antigravity-cli');
const appDataDir = isAbsolute(appData) ? appData : join(geminiDir, appData);

const version = process.env.FAKE_AGY_VERSION || '1.6.7';
if (process.argv.includes('--version')) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const recordFile = process.env.FAKE_FORK_RECORD_FILE;
const record = entry => {
  if (recordFile) appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
};

const sessionId = process.env.FAKE_SESSION_ID || '11111111-1111-4111-8111-111111111111';
const nativeFork = process.env.FAKE_NATIVE_FORK !== '0';
const forkDelayMs = Number(process.env.FAKE_FORK_DELAY_MS || '0');
let forkSeq = 0;

createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            resume: {},
            close: {},
            load: {},
            ...(nativeFork ? { fork: {} } : {}),
          },
          _meta: {
            antigravity: {
              systemPrompt: { append: true },
            },
          },
        },
      },
    });
    return;
  }
  if (m.method === 'session/new') {
    record({ method: 'session/new', params: m.params });
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId } });
    return;
  }
  if (m.method === 'session/resume' || m.method === 'session/load' || m.method === 'session/close') {
    record({ method: m.method, params: m.params });
    send({ jsonrpc: '2.0', id: m.id, result: {} });
    return;
  }
  if (m.method === 'session/fork') {
    const forkPoint = m.params?._meta?.jetbrains?.air?.fork?.messageId ?? null;
    record({ method: 'session/fork', params: m.params, forkPoint });
    const respond = () => {
      if (forkPoint === 'unknown-step') {
        send({
          jsonrpc: '2.0',
          id: m.id,
          error: { code: -32602, message: `fork point message "${forkPoint}" is not a message of this agent` },
        });
        return;
      }
      const nextId = `${String(++forkSeq).padStart(8, '0')}-${randomUUID().slice(9)}`;
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: nextId } });
    };
    if (forkDelayMs > 0) setTimeout(respond, forkDelayMs);
    else respond();
    return;
  }
  if (m.method === 'session/prompt') {
    const sid = m.params?.sessionId || sessionId;
    const text = Array.isArray(m.params?.prompt) ? m.params.prompt.map(b => b.text || '').join('\n') : '';
    if (text.includes('turn-thought-and-text')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' }, messageId: 'step-1' } },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply-1' }, messageId: 'step-2' } },
      });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('turn-thought-only')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'only-thought' }, messageId: 'step-4' } },
      });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('turn-auto-compact')) {
      const transcriptPath = join(appDataDir, 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl');
      mkdirSync(dirname(transcriptPath), { recursive: true });
      appendFileSync(transcriptPath, `${JSON.stringify({ type: 'CHECKPOINT', status: 'DONE', step_index: 5, input_tokens: 40000, output_tokens: 1000 })}\n`);
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after-auto-compact' }, messageId: 'step-12' } },
      });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.trim() === '/compact') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Nothing to compact yet.' }, messageId: 'step-99' } },
      });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('turn-provider-error')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'partial thought' }, messageId: 'step-err' } },
      });
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'synthetic prompt failure' } });
      return;
    }
    if (text.includes('turn-api-error-404')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ NOT_FOUND (code 404): Requested entity was not found.' }, messageId: 'step-404' } },
      });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('turn-no-message-id')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'legacy-reply' } } },
      });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' }, messageId: 'step-9' } },
    });
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});
