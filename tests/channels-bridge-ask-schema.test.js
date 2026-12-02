'use strict';

/**
 * The `ask` tool's advertised input schema, read back from a REAL bridge
 * subprocess over MCP stdio.
 *
 * The agent only learns which question fields exist from this schema. A
 * consumer that renders a question as a photo (and deletes it on answer, so a
 * run of frames is reviewed one after another from one ask call) is unusable
 * unless the schema names `photo` and allows that many questions.
 *
 * Run: node --test tests/channels-bridge-ask-schema.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BRIDGE_PATH = require.resolve('../lib/process/channels-bridge.mjs');

async function listToolsFromRealBridge() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-ask-schema-'));
  const sockPath = path.join(tmp, 'bridge.sock');
  const home = path.join(tmp, 'home');
  fs.mkdirSync(home);

  // The bridge exits on socket error, so the daemon end must exist first.
  const server = net.createServer((conn) => { conn.on('data', () => {}); conn.on('error', () => {}); });
  await new Promise((resolve) => server.listen(sockPath, resolve));

  const child = spawn(process.execPath, [BRIDGE_PATH], {
    env: {
      PATH: process.env.PATH,
      HOME: home,
      ORCHESTRA_SESSION_KEY: 'sess-ask-schema',
      ORCHESTRA_SOCK: sockPath,
      ORCHESTRA_SOCK_SECRET: 'secret',
      ORCHESTRA_CLAUDE_SESSION_ID: 'cs-1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const waiter = msg.id != null && pending.get(msg.id);
      if (waiter) { pending.delete(msg.id); waiter(msg); }
    }
  });
  child.stderr.on('data', () => {});

  const request = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15_000);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    await request(1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'ask-schema-test', version: '1.0.0' },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const listed = await request(2, 'tools/list', {});
    return listed.result?.tools || [];
  } finally {
    child.kill('SIGKILL');
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('the ask tool lets a question carry a photo and allows up to 10 questions', async () => {
  const tools = await listToolsFromRealBridge();
  const ask = tools.find((t) => t.name === 'ask');
  assert.ok(ask, 'the bridge advertises ask');
  const questions = ask.inputSchema.properties.questions;
  assert.match(questions.description, /Up to 10 questions, asked one at a time/);

  const item = questions.items.properties;
  assert.equal(item.photo?.type, 'string', 'a question may name a photo');
  assert.match(item.photo.description, /absolute/i, 'the agent is told it is a local absolute path');
  assert.match(item.photo.description, /deleted/i, 'and that the photo goes away once answered');

  // The fields older agents already use are unchanged.
  for (const field of ['header', 'question', 'multiSelect', 'allowOther', 'options']) {
    assert.ok(item[field], `${field} still declared`);
  }
  assert.deepEqual(questions.items.required, ['question', 'options']);
});
