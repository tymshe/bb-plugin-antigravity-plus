// What: a minimal fake ACP agent that records every message it receives, for the proxy process test.
// Why: proves the proxy, run as a separate process, rewrites what agy receives.
// Design notes: appends each received line to the file named in RECORD_FILE; answers only what the test needs.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const bridgeTest = Boolean(process.env.AGY_TEST_SPAWNS);
const sessionId = (process.env.AGY_TEST_MODEL_DISCOVERY === '1' || process.env.AGY_TEST_MODEL_DISCOVERY === 'empty')
  ? randomUUID()
  : bridgeTest
    ? '9a6a33d2-0afa-4caa-9e67-30de71f632d5'
    : 'rec-session';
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
let stepIndex = 0;
let prompts = 0;
let pendingSteerPromptId = null;
let frontSessionEvicted = false;
let spawnCount = 0;
if (bridgeTest) {
  appendFileSync(process.env.AGY_TEST_SPAWNS, appDataDir + '\n');
  spawnCount = readFileSync(process.env.AGY_TEST_SPAWNS, 'utf8').trim().split('\n').filter(Boolean).length;
}
if (process.env.AGY_TEST_BOOTSTRAP_RECORD) {
  appendFileSync(process.env.AGY_TEST_BOOTSTRAP_RECORD, JSON.stringify({
    args: process.argv.slice(2), cwd: process.cwd(),
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
    autoCompactOverride: process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? null,
  }) + '\n');
}

createInterface({ input: process.stdin }).on('line', line => {
  if (process.env.RECORD_FILE) appendFileSync(process.env.RECORD_FILE, line + '\n');
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      ...(process.env.AGY_TEST_SYSTEM_PROMPT_CAPABILITY === '1'
        ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
        : {}),
    },
    ...(process.env.AGY_TEST_BOOTSTRAP_RECORD
      ? { authMethods: ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'].map(id => ({ id, name: id })) }
      : {}),
    _meta: { electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null },
  } });
  if (m.method === 'authenticate') send({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.method === 'session/new') {
    if (process.env.AGY_TEST_MODEL_DISCOVERY === '1' || process.env.AGY_TEST_MODEL_DISCOVERY === 'empty') {
      mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
      mkdirSync(join(appDataDir, 'brain', sessionId, '.user_uploaded'), { recursive: true });
      mkdirSync(join(appDataDir, 'brain', sessionId, 'scratch'), { recursive: true });
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${sessionId}.db`));
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text)');
      db.exec('CREATE TABLE steps (idx integer PRIMARY KEY)');
      db.close();
      if (process.env.AGY_TEST_MODEL_DISCOVERY === 'empty') {
        send({ jsonrpc: '2.0', id: m.id, result: { sessionId } });
        return;
      }
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          sessionId,
          models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels: [
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
              { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
              { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
              { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
              { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
              { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
              { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
              { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              type: 'select',
              currentValue: 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              name: 'Thought Level',
              type: 'select',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'Extra' },
              ],
            },
          ],
        },
      });
    } else if (process.env.AGY_TEST_ZOMBIE_CONFIG_CRASH === '1') {
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          sessionId,
          configOptions: [{
            id: 'model',
            category: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'default-model',
            options: [
              { value: 'default-model', name: 'Default' },
              { value: 'zombie-model', name: 'Zombie' },
            ],
          }],
        },
      });
    } else {
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId } });
    }
  }
  if (m.method === 'session/set_config_option') {
    if (frontSessionEvicted) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: `Session not found: ${sessionId}` } });
      return;
    }
    if (process.env.AGY_TEST_ZOMBIE_CONFIG_CRASH === '1' && spawnCount === 1 && m.params?.value === 'zombie-model') {
      frontSessionEvicted = true;
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'The Antigravity process serving this session exited unexpectedly' } });
      return;
    }
    send({ jsonrpc: '2.0', id: m.id, result: {} });
  }
  if (['session/resume', 'session/load'].includes(m.method)) {
    const failSpawns = (process.env.AGY_TEST_FAIL_RESUME_SPAWNS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    if (process.env.AGY_TEST_FAIL_RESUME === '1' || failSpawns.includes(String(spawnCount))) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'trajectory not found' } });
    } else {
      send({ jsonrpc: '2.0', id: m.id, result: {} });
    }
  }
  if (m.method === 'session/close') send({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.method === 'session/cancel' && pendingSteerPromptId !== null) {
    const id = pendingSteerPromptId;
    pendingSteerPromptId = null;
    send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    return;
  }
  if (m.method === 'session/prompt') {
    if (process.env.AGY_TEST_STEER_IN_PLACE === '1' || process.env.AGY_TEST_STEER_IN_PLACE === 'reject') {
      prompts += 1;
      if (prompts === 1) {
        pendingSteerPromptId = m.id;
        if (process.env.AGY_TEST_STEER_IN_PLACE === '1') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'call_long_cmd',
                name: 'run_command',
                kind: 'execute',
                status: 'in_progress',
                title: 'Run long command',
                rawInput: { CommandLine: 'sleep 12' },
              },
            },
          });
        } else {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'waiting on prompt 1' } },
            },
          });
        }
        return;
      }
      if (process.env.AGY_TEST_STEER_IN_PLACE === 'reject' && pendingSteerPromptId !== null) {
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'question is pending' } });
        return;
      }
      if (process.env.AGY_TEST_STEER_IN_PLACE === 'reject') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fallback resend reply' } },
          },
        });
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
        return;
      }
      if (prompts === 2) {
        const supersededId = pendingSteerPromptId;
        pendingSteerPromptId = m.id;
        send({
          jsonrpc: '2.0',
          id: supersededId,
          result: {
            stopReason: 'end_turn',
            usage: { totalTokens: 150, inputTokens: 100, outputTokens: 30, thoughtTokens: 20, cachedReadTokens: 40 },
          },
        });
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'call_long_cmd',
                name: 'run_command',
                kind: 'execute',
                status: 'completed',
                title: 'Run long command',
                content: [{ type: 'content', content: { type: 'text', text: 'done\nExit code: 0' } }],
              },
            },
          });
        }, 15);
        return;
      }
      if (prompts === 3) {
        const supersededId = pendingSteerPromptId;
        pendingSteerPromptId = null;
        send({
          jsonrpc: '2.0',
          id: supersededId,
          result: {
            stopReason: 'end_turn',
            usage: { totalTokens: 200, inputTokens: 120, outputTokens: 50, thoughtTokens: 30, cachedReadTokens: 60 },
          },
        });
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'all steered work complete' } },
            },
          });
          send({
            jsonrpc: '2.0',
            id: m.id,
            result: {
              stopReason: 'end_turn',
              usage: { totalTokens: 250, inputTokens: 150, outputTokens: 70, thoughtTokens: 30, cachedReadTokens: 80 },
            },
          });
        }, 15);
        return;
      }
    }
    if (process.env.AGY_TEST_STEER_STREAM === '1') {
      if (++prompts === 1) {
        pendingSteerPromptId = m.id;
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'half written reply' } },
        } });
      } else {
        if (pendingSteerPromptId !== null) {
          // Mirror real agy 1.5.0+: a second session/prompt supersedes the first prompt in place.
          const supersededId = pendingSteerPromptId;
          pendingSteerPromptId = null;
          send({ jsonrpc: '2.0', id: supersededId, result: { stopReason: 'end_turn' } });
          setTimeout(() => {
            send({ jsonrpc: '2.0', method: 'session/update', params: {
              sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh reply after steer' } },
            } });
            send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
          }, 15);
          return;
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh reply after steer' } },
        } });
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (process.env.AGY_TEST_LAZY_MCP === '1') {
      const rawInput = { Arguments: { msg: 'hello' }, ServerName: 'demo-srv', ToolName: 'ping_demo' };
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_lazy_mcp_1',
          name: 'call_mcp_tool',
          args: rawInput,
          status: 'in_progress',
          kind: 'execute',
          title: 'MCP Tool ping_demo',
          rawInput,
        },
      } });
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_lazy_mcp_1',
          name: 'call_mcp_tool',
          status: 'completed',
          title: 'MCP Tool ping_demo',
          content: [{ type: 'content', content: { type: 'text', text: '{"pong":"hello"}' } }],
        },
      } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (process.env.AGY_TEST_ZOMBIE_FRONT || process.env.AGY_TEST_ZOMBIE_CONFIG_CRASH === '1') {
      const crashSpawns = (process.env.AGY_TEST_ZOMBIE_FRONT ?? '').split(',').map(s => s.trim()).filter(Boolean);
      const bareNotFoundSpawns = (process.env.AGY_TEST_ZOMBIE_NOT_FOUND_SPAWNS ?? '').split(',').map(s => s.trim()).filter(Boolean);
      if (frontSessionEvicted) {
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: `Session not found: ${sessionId}` } });
        return;
      }
      if (bareNotFoundSpawns.includes(String(spawnCount))) {
        frontSessionEvicted = true;
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: `Session not found: ${sessionId}` } });
        return;
      }
      if (crashSpawns.includes(String(spawnCount))) {
        frontSessionEvicted = true;
        send({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: 'The Antigravity process serving this session exited unexpectedly' } });
        return;
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `healthy-spawn-${spawnCount}` } },
      } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (process.env.AGY_TEST_POISON_EXECUTOR === 'once' || process.env.AGY_TEST_POISON_EXECUTOR === 'always') {
      const promptText = Array.isArray(m.params?.prompt) ? m.params.prompt.map(block => block.text || '').join('\n') : '';
      const shouldFail =
        process.env.AGY_TEST_POISON_EXECUTOR === 'always' ||
        (spawnCount === 1 && (promptText.includes('poison-executor-test') || promptText.includes('pls continue')));
      if (shouldFail) {
        const notice = promptText.includes('poison-executor-test')
          ? '\n⚠ agent executor error: generating and executing: unknown model key MODEL_PLACEHOLDER_M535: model not found\n'
          : '\n⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M535: model not found\n';
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: notice } },
        } });
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
        return;
      }
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `healthy-spawn-${spawnCount}` } },
      } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (process.env.AGY_TEST_BUSY_ONCE === '1') {
      if (++prompts === 1) {
        send({ jsonrpc: '2.0', id: m.id, error: {
          code: -32603, message: 'executor has not processed the previous input yet',
        } });
      } else {
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (bridgeTest && (++stepIndex === 1 || m.params.prompt.some(block => block.text === 'auto-checkpoint'))) {
      const path = join(appDataDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify({
        type: 'CHECKPOINT', status: 'DONE', step_index: stepIndex, input_tokens: 50000, output_tokens: 2000,
      }) + '\n');
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId, update: { sessionUpdate: 'usage_update', used: 20000, size: 100000 },
      } });
    }
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});
