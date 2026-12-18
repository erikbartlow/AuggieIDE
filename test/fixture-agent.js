'use strict';

// An ACP protocol fixture for integration tests. It is never used by the IDE itself.
const readline = require('readline');
const path = require('path');
let cwd;
let sessionId;
let pending;
let choice;
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => send({ id, result });
const update = update => send({ method: 'session/update', params: { sessionId, update } });
const configOptions = [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'review', options: [{ value: 'review', name: 'Review' }, { value: 'work', name: 'Work' }] }];

readline.createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  const params = message.params || {};
  switch (message.method) {
    case 'initialize':
      reply(message.id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'test-agent' }, authMethods: [] }); break;
    case 'session/new':
      cwd = params.cwd; sessionId = 'fixture-session';
      reply(message.id, { sessionId, configOptions }); break;
    case 'session/load':
      cwd = params.cwd; sessionId = params.sessionId;
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replay should not duplicate history' } });
      reply(message.id, { configOptions }); break;
    case 'session/set_config_option':
      configOptions[0].currentValue = params.value;
      reply(message.id, { configOptions }); break;
    case 'session/prompt':
      pending = message.id;
      if (params.prompt[0].text === 'Cancel this turn') {
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Waiting for cancellation' } });
        break;
      }
      update({ sessionUpdate: 'plan', entries: [{ content: 'Change file', priority: 'high', status: 'in_progress' }] });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'A streamed ' } });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'response.' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'Edit hello.txt', kind: 'edit', status: 'pending' });
      send({ id: 'permission', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'edit-1', title: 'Edit hello.txt', kind: 'edit' }, options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } });
      break;
    case 'session/cancel':
      reply(pending, { stopReason: 'cancelled' }); pending = undefined; break;
    default:
      if (message.id === 'permission') {
        choice = message.result.outcome.optionId;
        if (choice === 'allow') send({ id: 'write-file', method: 'fs/write_text_file', params: { sessionId, path: path.join(cwd, 'hello.txt'), content: 'Written by ACP fixture\n' } });
        else { update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'failed' }); reply(pending, { stopReason: 'end_turn' }); }
      } else if (message.id === 'write-file') {
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: message.error ? 'failed' : 'completed' });
        update({ sessionUpdate: 'plan', entries: [{ content: 'Change file', priority: 'high', status: 'completed' }] });
        reply(pending, { stopReason: 'end_turn' });
      }
  }
});
