import { createInterface } from 'node:readline';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const sessionId = process.env.FAKE_ACP_SESSION_ID || 'session-grants-fake';

let nextReqId = 100;
let activeTurn = null;

function askNextStep() {
  if (!activeTurn) return;
  const step = activeTurn.steps[activeTurn.index];
  if (!step) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `RESULTS:${JSON.stringify(activeTurn.results)}` },
        },
      },
    });
    reply(activeTurn.promptId, { stopReason: 'end_turn' });
    activeTurn = null;
    return;
  }

  const reqId = ++nextReqId;
  activeTurn.pendingReqId = reqId;

  if (step.preUpdate) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update: step.preUpdate },
    });
  }

  send({
    jsonrpc: '2.0',
    id: reqId,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: step.toolCall,
      options: [
        { optionId: 'yes', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject once', kind: 'reject_once' },
      ],
    },
  });
}

createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    reply(m.id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fake-grants', version: '1' } });
    return;
  }
  if (m.method === 'session/new') {
    reply(m.id, { sessionId });
    return;
  }
  if (['session/load', 'session/resume', 'session/close', 'session/set_mode'].includes(m.method)) {
    reply(m.id, {});
    return;
  }
  if (m.method === 'session/prompt') {
    const promptText = Array.isArray(m.params?.prompt) ? m.params.prompt.map(p => p.text || '').join('\n') : '';
    const steps = JSON.parse(promptText);
    activeTurn = { promptId: m.id, steps, index: 0, results: [], pendingReqId: null };
    askNextStep();
    return;
  }
  if (activeTurn && m.id === activeTurn.pendingReqId) {
    const step = activeTurn.steps[activeTurn.index];
    activeTurn.results.push({
      id: step.toolCall.toolCallId,
      optionId: m.result?.outcome?.optionId ?? null,
      error: m.error?.message ?? null,
    });
    activeTurn.index += 1;
    activeTurn.pendingReqId = null;
    askNextStep();
  }
});
