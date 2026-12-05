'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  AgyAcpClient,
  AgyProcess,
  ProcessManager,
  createProcessFactory,
  preflightAgyRuntime,
  assertSubscriptionOnlySettings,
  buildAgyAcpEnv,
  validateAppDataDir,
  validateCommandPath,
  UnsupportedOperationError,
} = require('../index');

const FAKE_SERVER = path.resolve(__dirname, 'fixtures/fake-agy-acp.mjs');

function makeTempDir(prefix = '.orchestra-agy-test-') {
  const dir = fs.mkdtempSync(path.join(os.homedir(), prefix));
  fs.chmodSync(dir, 0o700);
  return fs.realpathSync(dir);
}

function makeFakeClientFactory(extraEnv = {}) {
  return (opts) => new AgyAcpClient({
    ...opts,
    spawnImpl: (_bin, _args, spawnOpts) => spawn(process.execPath, [FAKE_SERVER], {
      ...spawnOpts,
      env: { ...spawnOpts.env, ...extraEnv },
    }),
  });
}

test('buildAgyAcpEnv uses a closed allowlist and strips API keys, ADC, and bot tokens', () => {
  const env = buildAgyAcpEnv({
    commandPath: '/usr/local/bin:/usr/bin:/bin',
    platform: 'darwin',
    sourceEnv: {
      HOME: '/Users/tester',
      USER: 'tester',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      GEMINI_API_KEY: 'secret-gemini',
      GOOGLE_API_KEY: 'secret-google',
      AGY_ADC_AUTH: 'true',
      AGY_LLM_GATEWAY_TOKEN: 'secret-gw',
      CLOUDSDK_CORE_PROJECT: 'proj',
      TELEGRAM_BOT_TOKEN: 'bot-secret',
      ANTHROPIC_API_KEY: 'sk-ant',
      OPENAI_API_KEY: 'sk-oai',
      LD_PRELOAD: '/evil.so',
      DYLD_INSERT_LIBRARIES: '/evil.dylib',
      NODE_OPTIONS: '--require /evil.js',
    },
  });

  assert.equal(env.HOME, '/Users/tester');
  assert.equal(env.PATH, '/usr/local/bin:/usr/bin:/bin');
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
  assert.equal(env.LC_ALL, 'en_US.UTF-8');
  for (const forbidden of [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'AGY_ADC_AUTH',
    'AGY_LLM_GATEWAY_TOKEN',
    'CLOUDSDK_CORE_PROJECT',
    'TELEGRAM_BOT_TOKEN',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'LD_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
    'NODE_OPTIONS',
  ]) {
    assert.equal(env[forbidden], undefined, `${forbidden} must not be forwarded`);
  }
});

test('buildAgyAcpEnv validates Linux DBUS_SESSION_BUS_ADDRESS and rejects non-unix transports', () => {
  const privDir = makeTempDir('agy-dbus-');
  try {
    const validEnv = buildAgyAcpEnv({
      commandPath: '/usr/bin:/bin',
      platform: 'linux',
      sourceEnv: {
        HOME: privDir,
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(privDir, 'bus')}`,
        XDG_RUNTIME_DIR: privDir,
      },
    });
    assert.equal(validEnv.DBUS_SESSION_BUS_ADDRESS, `unix:path=${path.join(privDir, 'bus')}`);
    assert.equal(validEnv.XDG_RUNTIME_DIR, privDir);

    const evilEnv = buildAgyAcpEnv({
      commandPath: '/usr/bin:/bin',
      platform: 'linux',
      sourceEnv: {
        HOME: privDir,
        DBUS_SESSION_BUS_ADDRESS: 'unixexec:path=/bin/sh',
      },
    });
    assert.equal(evilEnv.DBUS_SESSION_BUS_ADDRESS, undefined);
  } finally {
    fs.rmSync(privDir, { recursive: true, force: true });
  }
});

test('validateAppDataDir and validateCommandPath reject traversal, antigravity-cli, and relative PATH', () => {
  assert.equal(validateAppDataDir('polygram-agy'), 'polygram-agy');
  assert.throws(() => validateAppDataDir('antigravity-cli'), /AGY_BACKEND_NOT_CONFIGURED|must not equal/);
  assert.throws(() => validateAppDataDir('../escape'));
  assert.throws(() => validateAppDataDir('--flag'));
  assert.throws(() => validateCommandPath('/usr/bin::/bin'));
  assert.throws(() => validateCommandPath('.:/usr/bin'));
});

test('assertSubscriptionOnlySettings rejects modelProvider: gemini, enableAdc, and gcp config', () => {
  const home = makeTempDir('agy-home-');
  try {
    assertSubscriptionOnlySettings({ home, appDataDir: 'polygram-agy' });

    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
    assert.throws(
      () => assertSubscriptionOnlySettings({ home, appDataDir: 'polygram-agy' }),
      (err) => err.code === 'AGY_NON_SUBSCRIPTION_AUTH',
    );

    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ enableAdc: true }));
    assert.throws(
      () => assertSubscriptionOnlySettings({ home, appDataDir: 'polygram-agy' }),
      (err) => err.code === 'AGY_NON_SUBSCRIPTION_AUTH',
    );

    fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ gcp: { project: 'my-proj' } }));
    assert.throws(
      () => assertSubscriptionOnlySettings({ home, appDataDir: 'polygram-agy' }),
      (err) => err.code === 'AGY_NON_SUBSCRIPTION_AUTH',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('preflightAgyRuntime extracts catalog (including Orchestrator effort:null) and enforces tier', async () => {
  const home = makeTempDir('agy-pf-');
  const cwd = makeTempDir('agy-cwd-');
  try {
    const receipt = await preflightAgyRuntime({
      binary: process.execPath,
      home,
      appDataDir: 'polygram-agy',
      commandPath: '/usr/bin:/bin',
      cwd,
      skipBinaryAttestation: true,
      clientFactory: makeFakeClientFactory(),
    });
    assert.equal(receipt.runtime, 'agy');
    assert.equal(receipt.version, '1.5.20');
    assert.equal(receipt.tier.id, 'g1-ultra-lite-tier');
    assert.equal(receipt.supportsSystemPromptAppend, true);

    const neon = receipt.models.find((m) => m.model === 'gemini-4-neon');
    assert.deepEqual(neon.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
    assert.equal(neon.defaultEffort, 'high');

    const carbon = receipt.models.find((m) => m.model === 'gemini-4-carbon');
    assert.deepEqual(carbon.supportedEfforts, ['low', 'medium', 'high']);

    const orch = receipt.models.find((m) => m.model === 'gemini-pro-orchestrator-neon');
    assert.deepEqual(orch.supportedEfforts, []);
    assert.equal(orch.defaultEffort, null);

    await assert.rejects(
      () => preflightAgyRuntime({
        binary: process.execPath,
        home,
        cwd,
        skipBinaryAttestation: true,
        clientFactory: makeFakeClientFactory({ FAKE_AGY_MODE: 'auth-required' }),
      }),
      (err) => err.code === 'AGY_AUTH_REQUIRED' && err.replaySafe === true,
    );

    await assert.rejects(
      () => preflightAgyRuntime({
        binary: process.execPath,
        home,
        cwd,
        skipBinaryAttestation: true,
        clientFactory: makeFakeClientFactory({ FAKE_AGY_MODE: 'keyring-locked' }),
      }),
      (err) => err.code === 'AGY_KEYRING_UNAVAILABLE' && err.replaySafe === true,
    );

    await assert.rejects(
      () => preflightAgyRuntime({
        binary: process.execPath,
        home,
        cwd,
        skipBinaryAttestation: true,
        clientFactory: makeFakeClientFactory({ FAKE_AGY_MODE: 'no-tier' }),
      }),
      (err) => err.code === 'AGY_NON_SUBSCRIPTION_AUTH',
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('AgyProcess streams cumulative chunks, zero-arg thinking, tool-use, usage_update, model switch (incl. effort:null), compact, interrupt, and replaySafe', async () => {
  const home = makeTempDir('agy-proc-');
  const cwd = makeTempDir('agy-proc-cwd-');
  try {
    const proc = new AgyProcess({
      sessionKey: 'chat:1',
      chatId: '1',
      label: 'test-agy',
      binary: process.execPath,
      home,
      appDataDir: 'polygram-agy',
      commandPath: '/usr/bin:/bin',
      cwd,
      model: 'gemini-4-carbon',
      effort: 'medium',
      systemPrompt: 'Role instructions here',
      sourceEnv: { ...process.env, GEMINI_API_KEY: 'must-be-stripped' },
      clientFactory: makeFakeClientFactory(),
    });

    const chunks = [];
    const thinkingArgs = [];
    const tools = [];
    let compactEvents = 0;
    let permDeniedCount = 0;
    proc.on('stream-chunk', (text) => chunks.push(text));
    proc.on('thinking', (...args) => thinkingArgs.push(args));
    proc.on('tool-use', (toolName) => tools.push(toolName));
    proc.on('compact-boundary', () => { compactEvents++; });
    proc.on('agy-permission-denied', () => { permDeniedCount++; });

    await proc.start({ existingSessionId: 'missing-old-session' });
    assert.ok(proc.providerSessionId.startsWith('fake-agy-session-'));
    await assert.rejects(() => proc.getContextUsage(), (err) => err instanceof UnsupportedOperationError);

    const res = await proc.send('hello');
    assert.equal(res.runtime, 'agy');
    assert.equal(res.backend, 'agy');
    assert.equal(res.cost, 0);
    assert.ok(res.text.includes('Hello world [gemini-4-carbon/medium] sys=Role instructions here envKey=stripped'));
    // Cumulative chunks (not deltas!)
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0], 'Hello ');
    assert.ok(chunks[1].startsWith('Hello world'));
    // Zero-arg thinking event
    assert.equal(thinkingArgs.length, 1);
    assert.equal(thinkingArgs[0].length, 0);
    assert.deepEqual(tools, ['read_file']);

    // Context usage shape matches lib/context-format.js
    const usage = await proc.getContextUsage();
    assert.equal(usage.totalTokens, 4096);
    assert.equal(usage.maxTokens, 1048576);
    assert.equal(usage.model, 'gemini-4-carbon');
    assert.ok(usage.percentage > 0);

    // Live switch to Orchestrator with effort: null
    const switched = await proc.selectModelSettings({ model: 'gemini-pro-orchestrator-neon', effort: null });
    assert.equal(switched.outcome, 'updated-live');
    assert.equal(switched.nextTurn.model, 'gemini-pro-orchestrator-neon');
    assert.equal(switched.nextTurn.effort, null);
    const res2 = await proc.send('after-switch');
    assert.ok(res2.text.includes('[gemini-pro-orchestrator-neon/none]'));

    // Unexpected permission request auto-denies cleanly without hanging
    const permRes = await proc.send('TRIGGER_PERM_REQUEST');
    assert.ok(permRes.text.includes('reject-1'));
    assert.equal(permDeniedCount, 1);

    // replaySafe: true before any side effects, false after tool_call
    await assert.rejects(
      () => proc.send('TRIGGER_QUOTA_EARLY'),
      (err) => err.code === 'AGY_QUOTA_EXHAUSTED' && err.replaySafe === true && err.retryAfterMs === 45_000,
    );
    await assert.rejects(
      () => proc.send('TRIGGER_QUOTA_AFTER_TOOL'),
      (err) => err.code === 'AGY_QUOTA_EXHAUSTED' && err.replaySafe === false,
    );

    // Non-destructive interrupt preserves warm session
    const slowP = proc.send('SLOW_TURN');
    await new Promise((r) => setTimeout(r, 40));
    const interrupted = await proc.interrupt();
    assert.equal(interrupted, true);
    await assert.rejects(() => slowP, (err) => err.code === 'INTERRUPTED');
    assert.equal(proc.closed, false);

    // /compact via fireUserMessage emits compact-boundary without emitting stream-chunk
    const chunksBeforeCompact = chunks.length;
    const fired = proc.fireUserMessage('/compact');
    assert.equal(fired, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(compactEvents, 1);
    assert.equal(chunks.length, chunksBeforeCompact);

    await proc.kill('test-done');
    assert.equal(proc.closed, true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('ProcessManager supports AGY factory, maxAgySessions idle LRU eviction, cold modelSettingsStatus, and Orchestrator effort:null', async () => {
  const home = makeTempDir('agy-pm-');
  const cwd = makeTempDir('agy-pm-cwd-');
  try {
    const factory = createProcessFactory({
      agyClientFactory: makeFakeClientFactory(),
    });
    const pm = new ProcessManager({
      processFactory: factory,
      maxAgySessions: 2,
      budget: 10,
    });

    // Cold AGY status must NOT leak Codex recovery/lease errors
    const coldStatus = await pm.getModelSettingsStatus('chat:cold', { runtime: 'agy' });
    assert.equal(coldStatus.outcome, 'not-loaded');

    const makeCtx = (label) => ({
      runtime: 'agy',
      label,
      modelSettings: { model: 'gemini-4-neon', effort: 'high' },
      agyOptions: {
        binary: process.execPath,
        home,
        appDataDir: 'polygram-agy',
        commandPath: '/usr/bin:/bin',
        cwd,
      },
    });

    const p1 = await pm.getOrSpawn('chat:1', makeCtx('c1'));
    p1.lastUsedTs = 1000;
    const p2 = await pm.getOrSpawn('chat:2', makeCtx('c2'));
    p2.lastUsedTs = 2000;

    // 3rd AGY spawn evicts oldest idle session (chat:1)
    const p3 = await pm.getOrSpawn('chat:3', makeCtx('c3'));
    assert.equal(pm.has('chat:1'), false);
    assert.equal(p1.closed, true);
    assert.equal(pm.has('chat:2'), true);
    assert.equal(pm.has('chat:3'), true);

    // Live selectModelSettings with effort: null (Orchestrator)
    const sel = await pm.selectModelSettings('chat:3', {
      model: 'gemini-pro-orchestrator-neon',
      effort: null,
    }, { runtime: 'agy' });
    assert.equal(sel.outcome, 'updated-live');
    assert.equal(sel.nextTurn.effort, null);

    // Busy cap throws AGY_SESSION_CAP_REACHED when all slots are active
    const t2 = pm.send('chat:2', 'SLOW_TURN').catch((e) => e);
    const t3 = pm.send('chat:3', 'SLOW_TURN').catch((e) => e);
    await new Promise((r) => setTimeout(r, 40));
    await assert.rejects(
      () => pm.getOrSpawn('chat:4', makeCtx('c4')),
      (err) => err.code === 'AGY_SESSION_CAP_REACHED',
    );
    await pm.interrupt('chat:2');
    await pm.interrupt('chat:3');
    const [e2, e3] = await Promise.all([t2, t3]);
    assert.equal(e2.code, 'INTERRUPTED');
    assert.equal(e3.code, 'INTERRUPTED');
    await pm.shutdown();
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
