'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const protocolSchema = require('../lib/codex/protocol-schema.json');
const {
  CodexAppServerClient,
  buildCodexAppServerEnv,
  resolveCodexTargetPin,
} = require('../lib/codex/app-server-client');
const { CodexProcess } = require('../lib/process/codex-process');
const { createProcessFactory } = require('../lib/process/factory');
const {
  preflightCodexRuntime,
  createCodexSpawnProfile,
} = require('../lib/codex/preflight');
const { canonicalizeToolInput } = require('../lib/canonical-json');

const FAKE_SERVER = path.join(__dirname, 'fixtures', 'fake-codex-app-server.mjs');
const MAX_BYTES = 64 * 1024;

function digest(value) {
  return createHash('sha256')
    .update(typeof value === 'string' ? value : canonicalizeToolInput(value))
    .digest('hex');
}

function makeClientHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-dev-instr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(root, 'ws-')));
  const codexHome = fs.realpathSync(fs.mkdtempSync(path.join(root, 'home-')));
  fs.chmodSync(codexHome, 0o700);
  const configPath = path.join(codexHome, 'config.toml');
  fs.writeFileSync(configPath, 'model = "gpt-5.6-sol"\n', { mode: 0o600 });
  const configSha = createHash('sha256').update('model = "gpt-5.6-sol"\n').digest('hex');
  const scenarioPath = path.join(cwd, '.fake-codex-app-server.json');
  const logPath = path.join(cwd, 'fake-codex-requests.jsonl');
  const expectedThread = {
    id: 'thread-dev-1',
    ephemeral: false,
    cwd,
    modelProvider: 'openai',
    cliVersion: protocolSchema.cliVersion,
    preview: '',
    sessionId: 'thread-dev-1',
    source: 'app-server',
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    status: { type: 'idle' },
    turns: [],
  };
  const threadResponse = {
    thread: expectedThread,
    model: 'gpt-5.6-sol',
    modelProvider: 'openai',
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    cwd,
    sandbox: { type: 'dangerFullAccess' },
    runtimeWorkspaceRoots: [cwd],
    activePermissionProfile: { id: 'polygram-trusted', extends: null },
  };
  fs.writeFileSync(scenarioPath, JSON.stringify({
    methods: {
      'thread/start': { result: threadResponse },
      'thread/resume': { result: threadResponse },
    },
  }));

  const directBinary = path.join(cwd, 'fake-codex-direct.mjs');
  const fixtureSource = fs.readFileSync(FAKE_SERVER, 'utf8')
    .replace(/^#!.*\n/, `#!${process.execPath}\n`);
  fs.writeFileSync(directBinary, fixtureSource, { mode: 0o700 });
  fs.chmodSync(directBinary, 0o700);

  const client = new CodexAppServerClient({
    binary: directBinary,
    cwd,
    codexHome,
    expectedConfigSha256: configSha,
    onFault: () => {},
    env: {
      HOME: root,
      TMPDIR: root,
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C',
    },
    attestBinaryFn: async (bin) => {
      const st = fs.lstatSync(bin, { bigint: true });
      return {
        path: bin,
        target: resolveCodexTargetPin().target,
        sha256: resolveCodexTargetPin().binarySha256,
        version: protocolSchema.cliVersion,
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
      const cfg = path.join(home, 'config.toml');
      const st = fs.lstatSync(cfg, { bigint: true });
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

  const readLoggedRequests = () => {
    if (!fs.existsSync(logPath)) return [];
    return fs.readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  return { client, cwd, codexHome, readLoggedRequests };
}

async function makePreflightReceipt(cwd, codexHome) {
  const targetReceipt = resolveCodexTargetPin();
  const env = {
    HOME: '/srv/orchestra',
    TMPDIR: '/srv/orchestra/tmp',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'C',
  };
  const expectedConfig = {
    sha256: digest('effective-config'),
    model: 'gpt-5.6-sol',
    modelProvider: 'openai',
    defaultPermissions: 'polygram-trusted',
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    webSearch: 'live',
    allowLoginShell: false,
    shellEnvironmentInherit: 'none',
    permissionProfiles: [{
      id: 'polygram-trusted',
      extends: null,
      networkEnabled: true,
      filesystemSha256: digest({ glob_scan_max_depth: null, ':root': 'write' }),
      filesystem: [{ rootSha256: digest(':root'), access: 'write' }],
    }],
    mcpServers: { count: 0, keySha256: [] },
    plugins: { count: 0, keySha256: [] },
    modelProviders: { count: 0, keySha256: [] },
  };
  const profile = {
    runtime: 'codex',
    binary: '/opt/orchestra/codex',
    target: targetReceipt.target,
    binarySha256: targetReceipt.binarySha256,
    cliVersion: targetReceipt.cliVersion,
    protocolSchemaSha256: protocolSchema.generatedProtocolV2CanonicalSha256,
    codexHome,
    cwd,
    env,
    allowlistedEnvironmentFingerprint: digest(buildCodexAppServerEnv(codexHome, env)),
    ownedConfigSha256: digest('owned-config'),
    expectedConfigSha256: expectedConfig.sha256,
    expectedConfig,
    expectedLayers: [],
    expectedOriginsSha256: digest('origins'),
    expectedRequirements: null,
    expectedPermissionProfiles: [{
      id: 'polygram-trusted',
      allowed: true,
      descriptionSha256: digest('profile-description'),
    }],
    permissionProfileId: 'polygram-trusted',
    model: 'gpt-5.6-sol',
    effort: 'high',
  };
  const client = {
    async start() {},
    async close() {},
    async waitForFault() { return null; },
    async verifyHooks() { return []; },
    async request(method) {
      if (method === 'config/read') {
        return {
          config: profile.expectedConfig,
          layers: profile.expectedLayers,
          originsSha256: profile.expectedOriginsSha256,
        };
      }
      if (method === 'configRequirements/read') {
        return { requirements: profile.expectedRequirements };
      }
      if (method === 'permissionProfile/list') {
        return { data: profile.expectedPermissionProfiles, nextCursor: null };
      }
      if (method === 'account/read') {
        return { account: { type: 'chatgpt' }, requiresOpenaiAuth: true };
      }
      if (method === 'model/list') {
        return {
          data: [{
            id: 'gpt-5.6-sol',
            model: 'gpt-5.6-sol',
            description: 'Pinned coding model',
            displayName: 'GPT-5.6 Sol',
            defaultReasoningEffort: 'high',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            hidden: false,
            isDefault: true,
          }],
          nextCursor: null,
        };
      }
      throw new Error(`unexpected preflight method ${method}`);
    },
  };
  const result = await preflightCodexRuntime(profile, { clientFactory: () => client });
  return createCodexSpawnProfile(profile, result);
}

describe('Codex developerInstructions support', () => {
  test('protocol-schema.json allows optional developerInstructions on thread/start and thread/resume', () => {
    assert.ok(
      protocolSchema.clientRequests['thread/start'].optional.includes('developerInstructions'),
    );
    assert.ok(
      protocolSchema.clientRequests['thread/resume'].optional.includes('developerInstructions'),
    );
  });

  test('CodexAppServerClient forwards valid developerInstructions on thread/start and thread/resume and validates bounds/control chars', async (t) => {
    const { client, cwd, readLoggedRequests } = makeClientHarness(t);
    await client.start();

    const mutationOpts = {
      onWriteAttempted: async () => {},
      onResponseObserved: async () => {},
    };
    const validPrompt = 'You are the UMI assistant.\n\tRespond concisely.\r\nПривет!';
    await client.request('thread/start', {
      cwd,
      model: 'gpt-5.6-sol',
      developerInstructions: validPrompt,
    }, mutationOpts);
    await client.request('thread/resume', {
      threadId: 'thread-dev-1',
      developerInstructions: validPrompt,
    }, mutationOpts);

    // Exactly 64 KiB UTF-8 is accepted
    const exactMax = 'a'.repeat(MAX_BYTES);
    await client.request('thread/start', {
      cwd,
      model: 'gpt-5.6-sol',
      developerInstructions: exactMax,
    }, mutationOpts);

    const logged = readLoggedRequests();
    const starts = logged.filter((r) => r.method === 'thread/start');
    const resumes = logged.filter((r) => r.method === 'thread/resume');
    assert.equal(starts[0].params.developerInstructions, validPrompt);
    assert.equal(resumes[0].params.developerInstructions, validPrompt);
    assert.equal(starts[1].params.developerInstructions, exactMax);

    // Invalid cases rejected with CODEX_RPC_REJECTED
    const invalidValues = [
      '',
      null,
      123,
      {},
      'a'.repeat(MAX_BYTES + 1),
      'é'.repeat(MAX_BYTES / 2 + 1),
      'bad\x00null',
      'bad\x07bell',
      'bad\x0bvt',
      'bad\x1besc',
      'bad\x7fdel',
    ];
    for (const bad of invalidValues) {
      await assert.rejects(
        client.request('thread/start', {
          cwd,
          model: 'gpt-5.6-sol',
          developerInstructions: bad,
        }, mutationOpts),
        (err) => err.code === 'CODEX_RPC_REJECTED',
      );
      await assert.rejects(
        client.request('thread/resume', {
          threadId: 'thread-dev-1',
          developerInstructions: bad,
        }, mutationOpts),
        (err) => err.code === 'CODEX_RPC_REJECTED',
      );
    }
  });

  test('factory.js validates and forwards developerInstructions into CodexProcess spawnOptions and CodexProcess sends it on thread/start and thread/resume', async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-factory-dev-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cwd = fs.realpathSync(fs.mkdtempSync(path.join(root, 'ws-')));
    const codexHome = fs.realpathSync(fs.mkdtempSync(path.join(root, 'home-')));
    const receipt = await makePreflightReceipt(cwd, codexHome);
    const rpcCalls = [];

    const makeFakeClient = () => ({
      async start() {},
      async close() {},
      waitForFault() { return new Promise(() => {}); },
      async request(method, params) {
        rpcCalls.push({ method, params });
        if (method === 'thread/read') {
          return {
            thread: {
              id: params.threadId,
              ephemeral: false,
              status: { type: 'idle' },
              turns: [],
            },
          };
        }
        if (method === 'thread/start' || method === 'thread/resume') {
          return {
            cwd,
            thread: {
              id: params.threadId || 'thread-fresh-1',
              ephemeral: false,
              status: { type: 'idle' },
              turns: [],
            },
            model: 'gpt-5.6-sol',
            reasoningEffort: 'high',
            modelProvider: 'openai',
            approvalPolicy: 'never',
            approvalsReviewer: 'user',
            runtimeWorkspaceRoots: {
              count: 1,
              sha256: [createHash('sha256').update(cwd).digest('hex')],
            },
            sandbox: { type: 'dangerFullAccess' },
            activePermissionProfile: { id: 'polygram-trusted', extends: null },
          };
        }
        return {};
      },
    });

    const factory = createProcessFactory({
      config: {},
      logger: { warn() {}, error() {} },
      codexClientFactory: () => makeFakeClient(),
      codexCheckpointSink: async () => ({ committed: true }),
      codexHostIdentity: 'host-a',
      codexBootSessionIdentity: 'boot-a',
      codexExpectedStaticProfile: () => receipt,
    });

    const rolePrompt = 'Role: builder.\nFollow workspace rules.';

    // 1. Fresh thread/start
    const procStart = factory('s-start', {
      runtime: 'codex',
      spawnProfileId: receipt.spawnProfileId,
      modelSettings: { model: 'gpt-5.6-sol', effort: 'high' },
      developerInstructions: rolePrompt,
    });
    assert.ok(procStart instanceof CodexProcess);
    assert.equal(procStart.spawnOptions.developerInstructions, rolePrompt);
    await procStart.start(procStart.spawnOptions);
    const startRpc = rpcCalls.find((c) => c.method === 'thread/start');
    assert.equal(startRpc.params.developerInstructions, rolePrompt);

    // 2. Resumed thread/resume
    rpcCalls.length = 0;
    const procResume = factory('s-resume', {
      runtime: 'codex',
      spawnProfileId: receipt.spawnProfileId,
      existingSessionId: 'thread-existing-1',
      modelSettings: { model: 'gpt-5.6-sol', effort: 'high' },
      developerInstructions: rolePrompt,
    });
    assert.equal(procResume.spawnOptions.developerInstructions, rolePrompt);
    await procResume.start(procResume.spawnOptions);
    const resumeRpc = rpcCalls.find((c) => c.method === 'thread/resume');
    assert.equal(resumeRpc.params.developerInstructions, rolePrompt);

    // 3. Invalid developerInstructions rejected by factory
    for (const bad of ['', 'x'.repeat(MAX_BYTES + 1), 'bad\x00char', 42]) {
      assert.throws(
        () => factory('s-bad', {
          runtime: 'codex',
          spawnProfileId: receipt.spawnProfileId,
          modelSettings: { model: 'gpt-5.6-sol', effort: 'high' },
          developerInstructions: bad,
        }),
        (err) => err.code === 'CODEX_BACKEND_NOT_CONFIGURED',
      );
    }
  });
});
