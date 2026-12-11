import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const sessionId = 'deferred-tool-session';
let bridgeServer;

async function runDeferredFlow() {
  assert.ok(bridgeServer, 'session/new must pass bb-bridge MCP server');
  const env = { ...process.env };
  for (const entry of bridgeServer.env ?? []) env[entry.name] = entry.value;
  assert.equal(env.BB_ACP_DYNAMIC_TOOLS_DEFERRED, '1');

  const mcp = spawn(bridgeServer.command, bridgeServer.args, {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  let nextId = 0;
  const pending = new Map();
  createInterface({ input: mcp.stdout }).on('line', line => {
    const message = JSON.parse(line);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else waiter.resolve(message.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'fake-agy', version: '1' },
    });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const listed = await request('tools/list', {});
    assert.deepEqual(listed.tools.map(t => t.name), ['visible_tool', 'bb_search_tools', 'bb_call_tool']);

    // 1. Search deferred tools via Antigravity's lazy call_mcp_tool wire shape.
    const searchUpdate = {
      toolCallId: 'call_search',
      name: 'call_mcp_tool',
      title: 'MCP Tool bb_search_tools',
      kind: 'execute',
      rawInput: {
        ServerName: 'bb-bridge',
        ToolName: 'bb_search_tools',
        Arguments: { query: 'weather' },
      },
    };
    send({ method: 'session/update', params: { sessionId, update: { ...searchUpdate, sessionUpdate: 'tool_call', status: 'in_progress' } } });
    const found = await request('tools/call', { name: 'bb_search_tools', arguments: { query: 'weather' } });
    assert.match(found.content[0].text, /weather_probe/);
    send({ method: 'session/update', params: { sessionId, update: { ...searchUpdate, sessionUpdate: 'tool_call_update', status: 'completed' } } });

    // 2. Invoke weather_probe through bb_call_tool using the requested wire shape.
    const wrapper = process.env.FAKE_AGY_DEFERRED_WRAPPER ?? 'object';
    const toolArgs = wrapper === 'omitted'
      ? undefined
      : wrapper === 'object'
        ? { city: 'Sample City', details: ['Preview data:image/png;base64,c3ludGhldGlj', 'x'.repeat(70 * 1024)] }
        : { city: 'Sample City' };
    const callArgs = toolArgs === undefined ? { name: 'weather_probe' } : { name: 'weather_probe', arguments: toolArgs };

    let wireArguments;
    if (wrapper === 'encoded_inner') {
      wireArguments = { name: 'weather_probe', arguments: JSON.stringify(toolArgs) };
    } else if (wrapper === 'encoded_outer') {
      wireArguments = JSON.stringify(callArgs);
    } else {
      wireArguments = callArgs;
    }

    const callUpdate = {
      toolCallId: 'call_weather',
      name: 'call_mcp_tool',
      title: 'MCP Tool bb_call_tool',
      kind: 'execute',
      rawInput: {
        ServerName: 'bb-bridge',
        ToolName: 'bb_call_tool',
        Arguments: wireArguments,
      },
    };
    send({ method: 'session/update', params: { sessionId, update: { ...callUpdate, sessionUpdate: 'tool_call', status: 'in_progress' } } });
    const called = await request('tools/call', { name: 'bb_call_tool', arguments: callArgs });
    assert.equal(called.isError ?? false, false, JSON.stringify(called));
    send({ method: 'session/update', params: { sessionId, update: { ...callUpdate, sessionUpdate: 'tool_call_update', status: 'completed' } } });
    return called.content[0].text;
  } finally {
    mcp.stdin.end();
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  let result = {};
  if (message.method === 'initialize') {
    result = {
      protocolVersion: 1,
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    };
  } else if (message.method === 'session/new') {
    bridgeServer = message.params.mcpServers?.find(candidate => candidate.name === 'bb-bridge');
    result = { sessionId };
  } else if (message.method === 'session/prompt') {
    const text = await runDeferredFlow().catch(error => String(error?.stack ?? error));
    send({
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
    });
    result = { stopReason: 'end_turn' };
  }
  if (message.id !== undefined) send({ id: message.id, result });
}
