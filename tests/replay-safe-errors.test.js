'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const {
  CliProcess,
  SdkProcess,
  CodexProcess,
  CodexAppServerClient,
  hookEventTail,
  codexProtocolSchema,
  resolveCodexTargetPin,
} = require('../index');
const { makeFakeQuery } = require('./_helpers/fake-query');

const FAKE_SERVER = path.join(__dirname, 'fixtures', 'fake-codex-app-server.mjs');
const quietLogger = { warn() {}, error() {}, log() {}, debug() {} };
const tick = () => new Promise((r) => setImmediate(r));

function makeCliProc(opts = {}) {
  const written = [];
  const proc = new CliProcess({
    sessionKey: 'sess-replay-safe',
    chatId: '12345',
    tmuxRunner: {
      sendControl: async () => {},
      killSession: async () => {},
      captureWide: async () => '',
    },
    botName: 'testbot',
    claudeBin: '/usr/bin/false',
    toolDispatcher: async () => ({ ok: true, message_id: 1 }),
    toolDispatcherCapabilities: { stream: true },
    logger: quietLogger,
    stopGraceMs: 40,
    turnQuietMs: 30,
    activityQuietMs: 120,
    turnTimeoutMs: 60_000,
    turnAbsoluteMs: 60_000,
    ...opts,
  });
  proc.bridgeReady = true;
  proc.bridgeServer = { writeMessage: (obj) => { written.push(obj); } };
  proc.tmuxSession = 'orchestra-testbot-replay';
  return { proc, written };
}

function startCliTurn(proc, written, msgId = 1) {
  const before = written.length;
  const p = proc.send('hello', { context: { sourceMsgId: msgId } });
  const settled = p.then(
    (result) => ({ outcome: 'resolved', result }),
    (err) => ({ outcome: 'rejected', err }),
  );
  const userMsg = written.slice(before).find((w) => w.kind === 'user_msg');
  return { settled, turnId: userMsg.turn_id };
}

function hook(raw) {
  return hookEventTail.normalizeHookEvent({
    session_id: 'claude-sid',
    transcript_path: '/tmp/claude-sid.jsonl',
    cwd: '/tmp',
    permission_mode: 'bypassPermissions',
    polygram_received_at_ms: Date.now(),
    ...raw,
  });
}

function upsEvent(turnIds, promptId, msgId = '1') {
  const prompt = [].concat(turnIds).map((id) => (
    `<channel source="orchestra-bridge" chat_id="12345" user="u" msg_id="${msgId}" turn_id="${id}">hello</channel>`
  )).join('\n');
  return hook({
    hook_event_name: 'UserPromptSubmit',
    prompt_id: promptId,
    prompt,
  });
}

function stopFailureEvent(promptId, error = 'rate_limit') {
  return hook({
    hook_event_name: 'StopFailure',
    prompt_id: promptId,
    error,
    error_details: 'Rate limit reached',
  });
}

describe('CliProcess replaySafe metadata', () => {
  test('_settleTurnApiError attaches replaySafe=true for clean zero-side-effect turn', async () => {
    const { proc, written } = makeCliProc();
    const { settled, turnId } = startCliTurn(proc, written, 10);
    proc._handleHookEvent(upsEvent(turnId, 'p-clean'));
    proc._handleHookEvent(stopFailureEvent('p-clean', 'rate_limit'));
    const s = await settled;
    assert.equal(s.outcome, 'rejected');
    assert.equal(s.err.code, 'CLAUDE_API_ERROR');
    assert.equal(s.err.apiError, 'rate_limit');
    assert.equal(s.err.replyCount, 0);
    assert.equal(s.err.hadToolCall, false);
    assert.equal(s.err.foldedCount, 0);
    assert.equal(s.err.replaySafe, true);
  });

  test('PreToolUse/PostToolUse hooks only taint seen pendings and ignore stream tool hooks', async () => {
    // 1. Unseen pending is NOT tainted by a foreign PreToolUse/PostToolUse
    const { proc: pUnseen, written: w1 } = makeCliProc();
    const t1 = startCliTurn(pUnseen, w1, 1);
    pUnseen._handleHookEvent(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'tu-foreign' }));
    pUnseen._handleHookEvent(hook({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'tu-foreign' }));
    pUnseen._handleHookEvent(upsEvent(t1.turnId, 'p-1'));
    pUnseen._handleHookEvent(stopFailureEvent('p-1', 'rate_limit'));
    const s1 = await t1.settled;
    assert.equal(s1.err.hadToolCall, false);
    assert.equal(s1.err.replaySafe, true);

    // 2. Seen pending ignores stream tool hooks
    const { proc: pStream, written: w2 } = makeCliProc();
    const t2 = startCliTurn(pStream, w2, 2);
    pStream._handleHookEvent(upsEvent(t2.turnId, 'p-2'));
    pStream._handleHookEvent(hook({
      hook_event_name: 'PreToolUse',
      tool_name: pStream._streamToolHookName,
      tool_use_id: 'tu-stream',
    }));
    pStream._handleHookEvent(hook({
      hook_event_name: 'PostToolUse',
      tool_name: pStream._streamToolHookName,
      tool_use_id: 'tu-stream',
    }));
    pStream._handleHookEvent(stopFailureEvent('p-2', 'rate_limit'));
    const s2 = await t2.settled;
    assert.equal(s2.err.hadToolCall, false);
    assert.equal(s2.err.replaySafe, true);

    // 3. Seen pending IS tainted by normal PreToolUse and by Agent PreToolUse
    for (const toolName of ['Bash', 'Agent']) {
      const { proc, written } = makeCliProc();
      const t = startCliTurn(proc, written, 3);
      proc._handleHookEvent(upsEvent(t.turnId, 'p-tool'));
      proc._handleHookEvent(hook({
        hook_event_name: 'PreToolUse',
        tool_name: toolName,
        tool_use_id: `tu-${toolName}`,
        tool_input: toolName === 'Agent' ? { subagent_type: 'explore' } : {},
      }));
      proc._handleHookEvent(stopFailureEvent('p-tool', 'rate_limit'));
      const s = await t.settled;
      assert.equal(s.err.hadToolCall, true, `${toolName} must set hadToolCall=true`);
      assert.equal(s.err.replaySafe, false, `${toolName} must set replaySafe=false`);
    }

    // 4. Seen pending IS tainted by PostToolUse even if PreToolUse was missed
    const { proc: pPost, written: w4 } = makeCliProc();
    const t4 = startCliTurn(pPost, w4, 4);
    pPost._handleHookEvent(upsEvent(t4.turnId, 'p-post'));
    pPost._handleHookEvent(hook({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_use_id: 'tu-edit',
    }));
    pPost._handleHookEvent(stopFailureEvent('p-post', 'rate_limit'));
    const s4 = await t4.settled;
    assert.equal(s4.err.hadToolCall, true);
    assert.equal(s4.err.replaySafe, false);
  });

  test('pendingTurns.size > 1 fails closed by marking all seen pendings hadToolCall=true', async () => {
    const { proc, written } = makeCliProc();
    const tA = startCliTurn(proc, written, 101);
    const tB = startCliTurn(proc, written, 102);
    const tC = startCliTurn(proc, written, 103); // unseen
    proc._handleHookEvent(upsEvent(tA.turnId, 'p-a', '101'));
    proc._handleHookEvent(upsEvent(tB.turnId, 'p-b', '102'));
    // Tool hook fires while both tA and tB are seen, tC is unseen
    proc._handleHookEvent(hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'tu-multi' }));

    proc._handleHookEvent(stopFailureEvent('p-a', 'rate_limit'));
    proc._handleHookEvent(stopFailureEvent('p-b', 'rate_limit'));
    const sA = await tA.settled;
    const sB = await tB.settled;
    assert.equal(sA.err.hadToolCall, true);
    assert.equal(sA.err.replaySafe, false);
    assert.equal(sB.err.hadToolCall, true);
    assert.equal(sB.err.replaySafe, false);

    // Unseen tC stayed clean
    proc._handleHookEvent(upsEvent(tC.turnId, 'p-c', '103'));
    proc._handleHookEvent(stopFailureEvent('p-c', 'rate_limit'));
    const sC = await tC.settled;
    assert.equal(sC.err.hadToolCall, false);
    assert.equal(sC.err.replaySafe, true);
  });

  test('interim reply or folded follow-up marks replaySafe=false on API error', async () => {
    // 1. Interim reply
    const { proc: p1, written: w1 } = makeCliProc();
    const t1 = startCliTurn(p1, w1, 201);
    p1._handleHookEvent(upsEvent(t1.turnId, 'p-interim', '201'));
    const pending1 = p1.pendingTurns.get(t1.turnId);
    pending1.replies.push('working...');
    pending1._interimReplyCount = 1;
    p1._handleHookEvent(stopFailureEvent('p-interim', 'rate_limit'));
    const s1 = await t1.settled;
    assert.equal(s1.err.replyCount, 1);
    assert.equal(s1.err.replaySafe, false);

    // 2. Folded via injectUserMessage
    const { proc: p2, written: w2 } = makeCliProc();
    const t2 = startCliTurn(p2, w2, 202);
    p2._handleHookEvent(upsEvent(t2.turnId, 'p-fold', '202'));
    assert.equal(p2.injectUserMessage({ content: 'also do B', msgId: 203, source: 'autosteer' }), true);
    p2._handleHookEvent(stopFailureEvent('p-fold', 'rate_limit'));
    const s2 = await t2.settled;
    assert.equal(s2.err.foldedCount, 1);
    assert.equal(s2.err.replaySafe, false);
  });

  test('_rejectPendingTurnsAuthDisabled attaches replaySafe metadata per pending', async () => {
    const { proc, written } = makeCliProc();
    const tClean = startCliTurn(proc, written, 301);
    const tDirty = startCliTurn(proc, written, 302);
    proc.pendingTurns.get(tDirty.turnId)._hadToolCall = true;
    proc.pendingTurns.get(tDirty.turnId)._foldedCount = 2;

    proc._rejectPendingTurnsAuthDisabled();
    const [sClean, sDirty] = await Promise.all([tClean.settled, tDirty.settled]);

    assert.equal(sClean.err.code, 'AUTH_DISABLED');
    assert.equal(sClean.err.replyCount, 0);
    assert.equal(sClean.err.hadToolCall, false);
    assert.equal(sClean.err.foldedCount, 0);
    assert.equal(sClean.err.replaySafe, true);

    assert.equal(sDirty.err.code, 'AUTH_DISABLED');
    assert.equal(sDirty.err.hadToolCall, true);
    assert.equal(sDirty.err.foldedCount, 2);
    assert.equal(sDirty.err.replaySafe, false);
  });
});

describe('SdkProcess replaySafe metadata', () => {
  test('error result includes replaySafe=!firstAssistantSeen', async (t) => {
    const fake = makeFakeQuery({ echoUserUuids: false });
    const proc = new SdkProcess({
      sessionKey: 'sdk-replay-1',
      label: 'sdk-replay',
      spawnFn: () => fake.query,
      logger: quietLogger,
      queryCloseTimeoutMs: 5,
    });
    await proc.start({});
    t.after(() => proc.kill('test-complete'));

    // 1. Error before any assistant output -> replaySafe: true
    const p1 = proc.send('hello', { timeoutMs: 1000, maxTurnMs: 1500 });
    await tick();
    const uuid1 = fake.pushedMessages[0].uuid;
    await proc._handleEvent({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error: 'billing_error',
      result: '',
      session_id: 's1',
      user_message_uuid: uuid1,
    });
    const r1 = await p1;
    assert.equal(r1.error, 'billing_error');
    assert.equal(r1.replaySafe, true);

    // 2. Error after assistant content -> replaySafe: false
    const p2 = proc.send('hello 2', { timeoutMs: 1000, maxTurnMs: 1500 });
    await tick();
    const uuid2 = fake.pushedMessages[1].uuid;
    await proc._handleEvent({
      type: 'assistant',
      parent_tool_use_id: null,
      user_message_uuid: uuid2,
      message: { id: 'm1', content: [{ type: 'text', text: 'partial' }] },
    });
    await proc._handleEvent({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      error: 'billing_error',
      result: '',
      session_id: 's1',
      user_message_uuid: uuid2,
    });
    const r2 = await p2;
    assert.equal(r2.error, 'billing_error');
    assert.equal(r2.replaySafe, false);
  });

  test('_failAllPendings attaches distinct per-pending replaySafe without clobbering', async (t) => {
    const fake = makeFakeQuery({ echoUserUuids: false });
    const proc = new SdkProcess({
      sessionKey: 'sdk-replay-2',
      label: 'sdk-replay-2',
      spawnFn: () => fake.query,
      logger: quietLogger,
      queryCloseTimeoutMs: 5,
    });
    await proc.start({});
    t.after(() => proc.kill('test-complete'));

    const p1 = proc.send('first', { timeoutMs: 1000, maxTurnMs: 1500 });
    const p2 = proc.send('second', { timeoutMs: 1000, maxTurnMs: 1500 });
    const s1 = p1.then(() => null, (e) => e);
    const s2 = p2.then(() => null, (e) => e);
    await tick();
    const uuid1 = fake.pushedMessages[0].uuid;
    await proc._handleEvent({
      type: 'assistant',
      parent_tool_use_id: null,
      user_message_uuid: uuid1,
      message: { id: 'm-head', content: [{ type: 'text', text: 'started' }] },
    });

    const sharedErr = Object.assign(new Error('stream died'), { code: 'SDK_ERROR' });
    proc._failAllPendings(sharedErr);

    const [e1, e2] = await Promise.all([s1, s2]);
    assert.equal(e1.code, 'SDK_ERROR');
    assert.equal(e2.code, 'SDK_ERROR');
    assert.equal(e1.replaySafe, false);
    assert.equal(e2.replaySafe, true);
    assert.notEqual(e1, e2);
  });
});

describe('CodexAppServerClient & CodexProcess structured errors and replaySafe', () => {
  test('CodexAppServerClient projects bounded structured error fields on error notification and turn/completed while redacting extra fields', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-codex-err-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(root, 'ws-')));
    const codexHome = fs.realpathSync(fs.mkdtempSync(path.join(root, 'home-')));
    fs.chmodSync(codexHome, 0o700);
    const cfg = 'model = "gpt-5.6-sol"\n';
    const cfgPath = path.join(codexHome, 'config.toml');
    fs.writeFileSync(cfgPath, cfg, { mode: 0o600 });
    const configSha = createHash('sha256').update(cfg).digest('hex');

    const secret = 'SECRET_UNPROJECTED_DETAIL';
    const notifications = [];
    fs.writeFileSync(path.join(cwd, '.fake-codex-app-server.json'), JSON.stringify({
      methods: {
        'config/read': {
          beforeResponseMessages: [{
            method: 'error',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              willRetry: false,
              error: {
                message: 'Rate limit exceeded',
                codexErrorInfo: 'usageLimitExceeded',
                resetsAt: 1_796_200_000,
                additionalDetails: secret,
                command: secret,
                cwd: secret,
              },
            },
          }, {
            method: 'turn/completed',
            params: {
              threadId: 'thread-1',
              turn: {
                id: 'turn-1',
                status: 'failed',
                items: [],
                error: {
                  message: 'Upstream 503',
                  codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } },
                  additionalDetails: secret,
                },
              },
            },
          }],
          result: {
            config: {
              model: 'gpt-5.6-sol',
              model_provider: 'openai',
              default_permissions: 'polygram-session',
              approval_policy: 'never',
              approvals_reviewer: 'user',
              web_search: 'disabled',
              allow_login_shell: false,
              shell_environment_policy: { inherit: 'none' },
              permissions: {
                'polygram-session': {
                  network: { enabled: false },
                  filesystem: { '.': 'write' },
                },
              },
              mcp_servers: {},
              plugins: {},
              model_providers: {},
            },
            layers: [],
            origins: {},
          },
        },
      },
    }));

    const directBinary = path.join(cwd, 'fake-codex-direct.mjs');
    fs.writeFileSync(
      directBinary,
      fs.readFileSync(FAKE_SERVER, 'utf8').replace(/^#!.*\n/, `#!${process.execPath}\n`),
      { mode: 0o700 },
    );

    const client = new CodexAppServerClient({
      binary: directBinary,
      cwd,
      codexHome,
      expectedConfigSha256: configSha,
      onFault: () => {},
      onNotification: async (n) => { notifications.push(n); },
      env: { HOME: root, TMPDIR: root, LANG: 'en_US.UTF-8', LC_ALL: 'C' },
      attestBinaryFn: async (bin) => {
        const st = fs.lstatSync(bin, { bigint: true });
        return {
          path: bin,
          target: resolveCodexTargetPin().target,
          sha256: resolveCodexTargetPin().binarySha256,
          version: codexProtocolSchema.cliVersion,
          fingerprint: {
            dev: st.dev.toString(),
            ino: st.ino.toString(),
            size: st.size.toString(),
            mtimeNs: st.mtimeNs.toString(),
            ctimeNs: st.ctimeNs.toString(),
            mode: Number(st.mode),
            uid: Number(st.uid),
            nlink: Number(st.nlink),
          },
        };
      },
      attestCodexHomeFn: async (home) => {
        const st = fs.lstatSync(path.join(home, 'config.toml'), { bigint: true });
        return {
          path: home,
          configSha256: configSha,
          configFingerprint: {
            dev: st.dev.toString(),
            ino: st.ino.toString(),
            size: st.size.toString(),
            mtimeNs: st.mtimeNs.toString(),
            ctimeNs: st.ctimeNs.toString(),
            mode: Number(st.mode),
            uid: Number(st.uid),
            nlink: Number(st.nlink),
          },
          authFingerprint: null,
        };
      },
    });
    t.after(() => client.close().catch(() => {}));
    await client.start();
    await client.request('config/read', { cwd, includeLayers: true });

    assert.equal(notifications.length, 2);
    assert.deepEqual(notifications[0].params.error, {
      present: true,
      codexErrorInfo: { kind: 'usageLimitExceeded' },
      resetsAt: 1_796_200_000,
    });
    assert.deepEqual(notifications[1].params.turn.error, {
      present: true,
      codexErrorInfo: { kind: 'httpConnectionFailed', httpStatusCode: 503 },
    });
    assert.doesNotMatch(JSON.stringify(notifications), new RegExp(secret));
  });

  test('CodexProcess resolves failed turns with providerErrorCode, providerErrorMessage, and replaySafe', async () => {
    const cwd = '/tmp/codex-replay-test';
    const runScenario = async (emitBeforeFail) => {
      let notify = null;
      const client = {
        async start() {},
        async close() {},
        waitForFault() { return new Promise(() => {}); },
        async request(method) {
          if (method === 'thread/start') {
            return {
              cwd,
              thread: { id: 'thread-r1', ephemeral: false, status: { type: 'idle' }, turns: [] },
              model: 'gpt-5.6-sol',
              reasoningEffort: 'high',
              modelProvider: 'openai',
              approvalPolicy: 'never',
              approvalsReviewer: 'user',
              sandbox: { type: 'dangerFullAccess' },
              activePermissionProfile: { id: 'polygram-trusted', extends: null },
            };
          }
          if (method === 'turn/start') {
            setImmediate(async () => {
              await notify({
                method: 'turn/started',
                params: { threadId: 'thread-r1', turn: { id: 'turn-r1', status: 'inProgress' } },
              });
              await notify({
                method: 'item/started',
                params: { threadId: 'thread-r1', turnId: 'turn-r1', item: { id: 'u1', type: 'userMessage' } },
              });
              await notify({
                method: 'item/completed',
                params: { threadId: 'thread-r1', turnId: 'turn-r1', item: { id: 'u1', type: 'userMessage' } },
              });
              await emitBeforeFail(notify);
              await notify({
                method: 'error',
                params: {
                  threadId: 'thread-r1',
                  turnId: 'turn-r1',
                  willRetry: false,
                  error: {
                    present: true,
                    message: 'Usage limit reached',
                    codexErrorInfo: { kind: 'UsageLimitExceeded' },
                  },
                },
              });
              await notify({
                method: 'turn/completed',
                params: {
                  threadId: 'thread-r1',
                  turn: {
                    id: 'turn-r1',
                    status: 'failed',
                    error: {
                      present: true,
                      message: 'Usage limit reached',
                      codexErrorInfo: { kind: 'UsageLimitExceeded' },
                    },
                  },
                },
              });
            });
            return { turn: { id: 'turn-r1', status: 'inProgress' } };
          }
          if (method === 'thread/backgroundTerminals/list') {
            return { count: 0, nextCursor: null };
          }
          return {};
        },
      };

      const proc = new CodexProcess({
        sessionKey: 'codex-replay',
        cwd,
        clientFactory: ({ onNotification }) => { notify = onNotification; return client; },
        checkpointSink: async () => ({ committed: true }),
        hostIdentity: 'host-a',
        bootSessionIdentity: 'boot-a',
        expectedStaticPolicy: Object.freeze({
          modelProvider: 'openai',
          approvalPolicy: 'never',
          approvalsReviewer: 'user',
          sandbox: Object.freeze({ type: 'dangerFullAccess' }),
          permissionProfile: Object.freeze({ id: 'polygram-trusted', extends: null }),
        }),
        modelCatalog: Object.freeze([Object.freeze({
          model: 'gpt-5.6-sol',
          supportedReasoningEfforts: Object.freeze(['high']),
        })]),
        logger: quietLogger,
      });
      await proc.start({ model: 'gpt-5.6-sol', effort: 'high' });
      const res = await proc.send('hello');
      await proc.kill('test');
      return res;
    };

    // 1. Only userMessage observed -> replaySafe: true, and raw prose message is never projected
    const clean = await runScenario(async () => {});
    assert.equal(clean.error, 'failed');
    assert.equal(clean.providerErrorCode, 'UsageLimitExceeded');
    assert.equal(clean.providerErrorMessage, undefined);
    assert.equal(clean.replaySafe, true);

    // 2. Non-user item (commandExecution) observed -> replaySafe: false
    const withTool = await runScenario(async (notify) => {
      await notify({
        method: 'item/started',
        params: { threadId: 'thread-r1', turnId: 'turn-r1', item: { id: 'cmd-1', type: 'commandExecution' } },
      });
    });
    assert.equal(withTool.error, 'failed');
    assert.equal(withTool.providerErrorCode, 'UsageLimitExceeded');
    assert.equal(withTool.replaySafe, false);

    // 3. Assistant delta text observed -> replaySafe: false
    const withDelta = await runScenario(async (notify) => {
      await notify({
        method: 'item/agentMessage/delta',
        params: { threadId: 'thread-r1', turnId: 'turn-r1', itemId: 'msg-1', delta: 'Partial answer' },
      });
    });
    assert.equal(withDelta.error, 'failed');
    assert.equal(withDelta.replaySafe, false);
  });

  test('createProcessFactory honors explicit ctx.backend override even when persisted chat pm is codex', () => {
    const { createProcessFactory } = require('../lib/process/factory');
    const warnings = [];
    const created = [];
    class FakeSdkProcess {
      constructor(opts) {
        this.backend = 'sdk';
        this.opts = opts;
        created.push({ kind: 'sdk', opts });
      }
    }
    const factory = createProcessFactory({
      config: {
        bot: { pm: 'cli' },
        chats: { '100': { pm: 'codex', cwd: '/tmp' } },
      },
      buildSdkOptions: () => ({}),
      SdkProcess: FakeSdkProcess,
      logger: { warn: (m) => warnings.push(m), log: () => {}, error: () => {} },
    });
    const proc = factory('100', { chatId: '100', backend: 'sdk' });
    assert.equal(proc.backend, 'sdk');
    assert.equal(created.length, 1);
    assert.equal(warnings.length, 0);

    // Invalid non-null ctx.backend must throw instead of silently falling through
    assert.throws(
      () => factory('100', { chatId: '100', backend: 'bogus' }),
      (err) => err.code === 'RUNTIME_CONFIG_INVALID',
    );
  });

  test('review regressions: SdkProcess folded input and CliProcess in-flight/tool/fold safety mark replaySafe=false', async () => {
    // SdkProcess steer() and injectUserMessage() mark head.hadFoldedInput so replaySafe=false
    const { SdkProcess } = require('../lib/process/sdk-process');
    const sdkProc = Object.create(SdkProcess.prototype);
    sdkProc.closed = false;
    sdkProc.label = 'sdk-test';
    sdkProc.sessionKey = 'sk-sdk';
    sdkProc.chatId = '100';
    sdkProc.logger = quietLogger;
    sdkProc._logEvent = () => {};
    sdkProc._injectedInputId = () => 'inj-1';
    sdkProc._retirePendingInput = () => {};
    sdkProc.emit = () => {};
    sdkProc.inputController = { push: () => {} };
    let rejectedErr = null;
    sdkProc.pendingQueue = [{
      firstAssistantSeen: false,
      inputIds: new Set(['u1']),
      clearTimers: () => {},
      reject: (e) => { rejectedErr = e; },
    }];
    assert.equal(sdkProc.steer('extra user input'), true);
    sdkProc._failAllPendings(Object.assign(new Error('rate limit'), { code: 'CLAUDE_API_ERROR' }));
    assert.equal(rejectedErr.replaySafe, false);

    // CliProcess in-flight reply deliveries and _consumedByText mark replaySafe=false
    const { CliProcess } = require('../lib/process/cli-process');
    const cliProc = Object.create(CliProcess.prototype);
    cliProc.pendingTurns = new Map();
    cliProc._logEvent = () => {};
    let settledErr = null;
    const pendingInFlight = {
      turnId: 't-if',
      _promptId: 'p1',
      replies: [],
      _replyDeliveriesInFlight: 1,
      _hadToolCall: false,
      _foldedCount: 0,
      resolve: () => {},
      reject: (e) => { settledErr = e; },
      clearTimers: () => {},
    };
    cliProc.pendingTurns.set('t-if', pendingInFlight);
    cliProc._markPendingToolCall([]);
    assert.equal(pendingInFlight._hadToolCall, true);

    // _noteFoldHost marks _foldedCount across multiple hosts sharing a promptId
    const pA = { _promptId: 'shared-p', _foldedCount: 0 };
    const pB = { _promptId: 'shared-p', _foldedCount: 0 };
    cliProc.pendingTurns = new Map([['tA', pA], ['tB', pB]]);
    const lEntry = { source: 'follow-up' };
    cliProc._noteFoldHost(lEntry, 'shared-p');
    assert.equal(pA._foldedCount, 1);
    assert.equal(pB._foldedCount, 1);
    assert.equal(lEntry.foldHostTurnId, undefined);
    assert.equal(settledErr, null);
  });
});
