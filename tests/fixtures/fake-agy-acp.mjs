#!/usr/bin/env node
'use strict';

import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.20\n');
  process.exit(0);
}

const mode = process.env.FAKE_AGY_MODE || 'normal';
let currentModel = 'gemini-4-neon';
let currentThought = 'high';
let sessionCounter = 0;
const sessions = new Map();
let activeCancel = null;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function makeConfigOptions() {
  const opts = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    },
  ];
  if (!currentModel.startsWith('gemini-pro-orchestrator')) {
    const levels = (currentModel === 'gemini-4-neon' || currentModel === 'gemini-4-hydrogen')
      ? [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra' },
      ]
      : [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ];
    opts.push({
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThought,
      options: levels,
    });
  }
  return opts;
}

const AVAILABLE_MODELS = [
  { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
  { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
];

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Response from client to server-initiated request (e.g. session/request_permission)
  if (!msg.method && msg.id != null) {
    if (sessions.has('__perm_wait')) {
      const fn = sessions.get('__perm_wait');
      sessions.delete('__perm_wait');
      fn(msg);
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
        agentInfo: { name: 'Fake Antigravity ACP Server', version: '1.5.20' },
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    if (mode === 'auth-required') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    if (mode === 'keyring-locked') {
      process.stderr.write('Error: failed to retrieve token: secret keyring is locked\n');
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'secret keyring is locked' } });
      return;
    }
    const sid = `fake-agy-session-${++sessionCounter}`;
    const appendedPrompt = msg.params?._meta?.antigravity?.systemPrompt?.append ?? null;
    sessions.set(sid, { appendedPrompt });
    const tier = mode === 'no-tier'
      ? undefined
      : { name: 'Google AI Ultra', id: 'g1-ultra-lite-tier' };
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        models: { availableModels: AVAILABLE_MODELS, currentModelId: `${currentModel}-${currentThought}` },
        configOptions: makeConfigOptions(),
        ...(tier ? { _meta: { antigravity: { tier } } } : {}),
      },
    });
    return;
  }

  if (msg.method === 'session/resume') {
    const sid = msg.params?.sessionId;
    if (sid && sid.startsWith('missing-')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: `Failed to read session ${sid}; retry, or load it with session/load` },
      });
      return;
    }
    const appendedPrompt = msg.params?._meta?.antigravity?.systemPrompt?.append ?? null;
    sessions.set(sid, { appendedPrompt, resumed: true });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: sid,
        models: { availableModels: AVAILABLE_MODELS, currentModelId: `${currentModel}-${currentThought}` },
        configOptions: makeConfigOptions(),
        _meta: { antigravity: { tier: { name: 'Google AI Ultra', id: 'g1-ultra-lite-tier' } } },
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model') {
      currentModel = msg.params.value;
      if (currentModel.startsWith('gemini-pro-orchestrator')) {
        currentThought = null;
      } else if (!currentThought) {
        currentThought = 'high';
      }
    } else if (msg.params?.configId === 'thought_level') {
      currentThought = msg.params.value;
    }
    const configOptions = makeConfigOptions();
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params?.sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions },
      },
    });
    return;
  }

  if (msg.method === 'session/close') {
    sessions.delete(msg.params?.sessionId);
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (activeCancel) {
      const fn = activeCancel;
      activeCancel = null;
      fn();
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId;
    const text = msg.params?.prompt?.[0]?.text || '';
    const session = sessions.get(sid) || {};

    if (text === 'TRIGGER_QUOTA_EARLY') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'RESOURCE_EXHAUSTED: 429 quota exceeded Retry-After: 45' },
      });
      return;
    }

    if (text === 'TRIGGER_QUOTA_AFTER_TOOL') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'tool_call', title: 'run_command' },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'RESOURCE_EXHAUSTED: quota exceeded' },
      });
      return;
    }

    if (text === 'TRIGGER_PERM_REQUEST') {
      sessions.set('__perm_wait', (permReply) => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `perm=${JSON.stringify(permReply.result?.outcome)}` },
            },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        jsonrpc: '2.0',
        id: 9001,
        method: 'session/request_permission',
        params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-1' },
          options: [
            { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject-1', kind: 'reject_once', name: 'Deny' },
          ],
        },
      });
      return;
    }

    if (text === 'SLOW_TURN') {
      const timer = setTimeout(() => {
        activeCancel = null;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'slow-done' } },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 5000);
      activeCancel = () => {
        clearTimeout(timer);
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      };
      return;
    }

    // Standard streamed response
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'tool_call', title: 'read_file' },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
      },
    });
    const detail = `world [${currentModel}/${currentThought ?? 'none'}] sys=${session.appendedPrompt || 'none'} envKey=${process.env.GEMINI_API_KEY || 'stripped'}`;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: detail } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sid,
        update: { sessionUpdate: 'usage_update', used: 4096, size: 1048576 },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30 } },
    });
    return;
  }

  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown method: ${msg.method}` } });
});
