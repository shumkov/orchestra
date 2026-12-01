'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { hash } = require('node:crypto');
const { EventEmitter } = require('node:events');

const { ProcessManager } = require('../lib/process/process-manager');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeCodexProcess extends EventEmitter {
  constructor({
    sessionKey,
    spawnProfileId = 'profile',
    generationId = `gen-${sessionKey}`,
    codexHome = null,
    runtime = 'codex',
    interruptGate = null,
    failStart = null,
    startupReleaseSafe = false,
    failKill = null,
    cost = 1,
  }) {
    super();
    this.sessionKey = sessionKey;
    this.chatId = sessionKey;
    this.threadId = null;
    this.label = sessionKey;
    this.runtime = runtime;
    this.backend = runtime === 'codex' ? 'codex' : 'mock';
    this.spawnProfileId = spawnProfileId;
    this.generationId = generationId;
    this.codexHome = codexHome;
    this.hostIdentity = 'host-a';
    this.bootSessionIdentity = 'boot-a';
    this.state = runtime === 'codex' ? 'Spawning' : undefined;
    this.closed = false;
    this.inFlight = false;
    this.cost = cost;
    this.lastUsedTs = Date.now();
    this.activityEpoch = 0;
    this.providerSessionId = `thread-${sessionKey}`;
    this.desiredSettings = { model: 'gpt-5.6-sol', effort: 'high' };
    this.observedThreadSettings = null;
    this.activeTurnSettings = null;
    this.admittingTurnSettings = null;
    this.interruptGate = interruptGate;
    this.failStart = failStart;
    this.startupReleaseSafe = startupReleaseSafe;
    this.failKill = failKill;
    this.interruptReasons = [];
    this.killReasons = [];
    this.containmentCleanupCommitted = null;
    this._interruptPromise = null;
  }

  hasActiveBackgroundWork() { return false; }
  hasOpenQuestions() { return false; }
  hasPendingDeliveryWork() { return false; }

  async start() {
    if (this.failStart) {
      if (this.startupReleaseSafe) {
        this.closed = true;
        this.state = 'Closed';
        this.emit('close', 1);
      }
      throw this.failStart;
    }
    if (this.runtime === 'codex') this.state = 'Idle';
    return this;
  }

  interrupt(reason = 'interrupt') {
    if (this._interruptPromise) return this._interruptPromise;
    this.interruptReasons.push(reason);
    this._interruptPromise = (async () => {
      this.state = 'Quiescing';
      if (this.interruptGate) await this.interruptGate.promise;
      this.state = 'Stopped';
      this.emit('codex-settled', {
        kind: 'stopped',
        generationId: this.generationId,
        hostIdentity: this.hostIdentity,
        bootSessionIdentity: this.bootSessionIdentity,
        trackedTerminalCleanupAccepted: true,
        freshRegistryObservedEmpty: true,
        terminalStatus: null,
        turnId: null,
      });
      return true;
    })();
    return this._interruptPromise;
  }

  async kill(reason = 'kill') {
    this.killReasons.push(reason);
    if (this.failKill) throw this.failKill;
    this.closed = true;
    this.state = 'Closed';
    this.emit('close', 0);
  }

  async inspectCleanRestartQualification({ expectedGenerationDigest, expectedActivityEpoch, assertLease }) {
    assertLease();
    return {
      outcome: 'qualified',
      reason: 'eligible',
      generationDigest: expectedGenerationDigest,
      activityEpoch: expectedActivityEpoch,
      processState: this.state,
      activeTurnCount: 0,
      pendingDeliveryCount: 0,
      backgroundOwnerCount: 0,
      backgroundTerminalCount: 0,
      backgroundTerminalRegistryComplete: true,
      observedAtMs: Date.now(),
    };
  }
}

function containmentCleanupDetail(proc) {
  return Object.freeze({
    kind: 'containment-cleanup-committed',
    backend: 'codex',
    generationId: proc.generationId,
    hostIdentity: proc.hostIdentity,
    bootSessionIdentity: proc.bootSessionIdentity,
    containmentReason: 'test-containment',
  });
}

function makeManager({
  maxCodexSessions = 4,
  budget = 20,
  recovery = { status: 'clear' },
  codexRetirementVerifier = null,
  onCreate = null,
} = {}) {
  let seq = 0;
  const created = [];
  const pm = new ProcessManager({
    budget,
    maxCodexSessions,
    codexHostIdentity: 'host-a',
    codexBootSessionIdentity: 'boot-a',
    ...(recovery !== null ? { codexRecoveryState: recovery } : {}),
    codexRetirementVerifier,
    logger: { warn() {}, error() {} },
    processFactory: (sessionKey, ctx = {}) => {
      seq += 1;
      const runtime = ctx.runtime ?? 'claude';
      const proc = new FakeCodexProcess({
        sessionKey,
        runtime,
        spawnProfileId: ctx.spawnProfileId ?? (runtime === 'codex' ? 'profile' : null),
        generationId: runtime === 'codex' ? `gen-${seq}-${sessionKey}` : null,
        codexHome: ctx.codexHome ?? null,
        ...(onCreate ? onCreate(sessionKey, ctx, seq) : {}),
      });
      created.push(proc);
      return proc;
    },
  });
  return { pm, created };
}

describe('ProcessManager — multi-session Codex', () => {
  test('maxCodexSessions defaults to 1 and validates positive integers', () => {
    const pm = new ProcessManager({
      processFactory: () => new FakeCodexProcess({ sessionKey: 'x' }),
    });
    assert.equal(pm.maxCodexSessions, 1);
    assert.ok(pm._codexLeases instanceof Map);
    assert.ok(pm._blockedCodexHomes instanceof Set);
    assert.equal(pm._codexDaemonBlocked, null);

    for (const bad of [0, -1, 1.5, '2', NaN, null]) {
      assert.throws(
        () => new ProcessManager({
          processFactory: () => new FakeCodexProcess({ sessionKey: 'x' }),
          maxCodexSessions: bad,
        }),
        TypeError,
      );
    }
  });

  test('supports multiple concurrent Codex sessions up to maxCodexSessions', async () => {
    const { pm } = makeManager({ maxCodexSessions: 4 });
    const procs = await Promise.all([
      pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' }),
      pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' }),
      pm.getOrSpawn('s3', { runtime: 'codex', spawnProfileId: 'p3' }),
      pm.getOrSpawn('s4', { runtime: 'codex', spawnProfileId: 'p4' }),
    ]);

    assert.equal(pm._codexLeases.size, 4);
    for (let i = 0; i < 4; i += 1) {
      const key = `s${i + 1}`;
      assert.equal(pm.get(key), procs[i]);
      assert.equal(pm._codexLeases.get(key)?.proc, procs[i]);
    }
  });

  test('async idle eviction retires oldest strictly idle Codex session at capacity', async () => {
    const { pm } = makeManager({ maxCodexSessions: 2 });
    const p1 = await pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' });
    const p2 = await pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' });
    p1.lastUsedTs = 1_000;
    p2.lastUsedTs = 2_000;

    const p3 = await pm.getOrSpawn('s3', { runtime: 'codex', spawnProfileId: 'p3' });

    assert.equal(pm.has('s1'), false);
    assert.equal(pm._codexLeases.has('s1'), false);
    assert.deepEqual(p1.interruptReasons, ['codex-lru-evict']);
    assert.deepEqual(p1.killReasons, ['codex-lru-evict']);
    assert.equal(pm.get('s2'), p2);
    assert.equal(pm.get('s3'), p3);
    assert.equal(pm._codexLeases.size, 2);
  });

  test('throws CODEX_DAEMON_GENERATION_BUSY when all Codex slots are active', async () => {
    const { pm, created } = makeManager({ maxCodexSessions: 2 });
    const p1 = await pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' });
    const p2 = await pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' });
    p1.inFlight = true;
    p1.state = 'Active';
    p2.inFlight = true;
    p2.state = 'Active';

    await assert.rejects(
      pm.getOrSpawn('s3', { runtime: 'codex', spawnProfileId: 'p3' }),
      (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
    );
    assert.equal(created.length, 2);
  });

  test('concurrent capacity contention evicts distinct idle victims without deadlock', async () => {
    const gate1 = deferred();
    const gate2 = deferred();
    const { pm } = makeManager({
      maxCodexSessions: 2,
      onCreate: (sessionKey) => {
        if (sessionKey === 's1') return { interruptGate: gate1 };
        if (sessionKey === 's2') return { interruptGate: gate2 };
        return {};
      },
    });
    const p1 = await pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' });
    const p2 = await pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' });
    p1.lastUsedTs = 1_000;
    p2.lastUsedTs = 2_000;

    const spawn3 = pm.getOrSpawn('s3', { runtime: 'codex', spawnProfileId: 'p3' });
    const spawn4 = pm.getOrSpawn('s4', { runtime: 'codex', spawnProfileId: 'p4' });
    await new Promise((r) => setImmediate(r));

    gate2.resolve();
    gate1.resolve();
    const [p3, p4] = await Promise.all([spawn3, spawn4]);

    assert.equal(pm.has('s1'), false);
    assert.equal(pm.has('s2'), false);
    assert.equal(pm.get('s3'), p3);
    assert.equal(pm.get('s4'), p4);
    assert.equal(pm._codexLeases.size, 2);
  });

  test('fault-class quarantine: per-session containment leaves unrelated sessions operational', async () => {
    const { pm } = makeManager({ maxCodexSessions: 4 });
    const p1 = await pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' });
    const p2 = await pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' });

    p1.state = 'ContainmentFailed';
    p1.emit('containment-failed', {
      kind: 'containment-failed',
      generationId: p1.generationId,
      reason: 'protocol-fault',
      errorCode: 'CODEX_PROTOCOL_ERROR',
    });

    assert.equal(pm._codexLeases.get('s1')?.quarantined, true);
    assert.equal(pm._codexDaemonBlocked, null);
    assert.equal(pm._blockedCodexHomes.size, 0);
    assert.deepEqual(
      await pm.getModelSettingsStatus('s1'),
      { outcome: 'unavailable', reason: 'containment' },
    );
    assert.equal((await pm.getModelSettingsStatus('s2')).outcome, 'loaded');
    const p3 = await pm.getOrSpawn('s3', { runtime: 'codex', spawnProfileId: 'p3' });
    assert.equal(pm.get('s3'), p3);
    assert.equal(pm.get('s2'), p2);

    // Settling via managed-group-empty releases only s1's lease
    const detail = containmentCleanupDetail(p1);
    p1.containmentCleanupCommitted = detail;
    p1.closed = true;
    p1.state = 'Closed';
    p1.emit('close', 1, detail);
    await new Promise((r) => setImmediate(r));

    assert.equal(pm.has('s1'), false);
    assert.equal(pm._codexLeases.has('s1'), false);
    assert.equal(pm._codexLeases.size, 2);
  });

  test('fault-class quarantine: codexHome drift blocks only that codexHome', async () => {
    for (const driftCode of [
      'CODEX_OWNED_CONFIG_DRIFT',
      'CODEX_OWNED_HOOKS_DRIFT',
      'CODEX_INSTRUCTION_BINDING_DRIFT',
    ]) {
      const driftErr = Object.assign(new Error(driftCode), { code: driftCode });
      const { pm } = makeManager({
        maxCodexSessions: 4,
        onCreate: (sessionKey) => (
          sessionKey === 's1'
            ? { failStart: driftErr, startupReleaseSafe: true }
            : {}
        ),
      });

      await assert.rejects(
        pm.getOrSpawn('s1', {
          runtime: 'codex',
          spawnProfileId: 'p1',
          codexHome: '/var/lib/codex/home-a',
        }),
        (err) => err.code === driftCode,
      );

      assert.equal(pm._blockedCodexHomes.has('/var/lib/codex/home-a'), true);
      assert.equal(pm._codexDaemonBlocked, null);

      await assert.rejects(
        pm.getOrSpawn('s2', {
          runtime: 'codex',
          spawnProfileId: 'p2',
          codexHome: '/var/lib/codex/home-a',
        }),
        (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
      );

      const pOther = await pm.getOrSpawn('s3', {
        runtime: 'codex',
        spawnProfileId: 'p3',
        codexHome: '/var/lib/codex/home-b',
      });
      assert.equal(pm.get('s3'), pOther);
    }
  });

  test('fault-class quarantine: daemon-wide fault codes block all Codex spawns', async () => {
    for (const daemonCode of [
      'CODEX_PROCESS_CLOSE_TIMEOUT',
      'CODEX_PROCESS_CLEANUP_UNVERIFIED',
      'CODEX_BINARY_MISMATCH',
      'CODEX_SESSION_LAUNCHER_MISMATCH',
      'CODEX_DURABILITY_FAILED',
    ]) {
      const errObj = Object.assign(new Error(daemonCode), { code: daemonCode });
      const { pm } = makeManager({
        maxCodexSessions: 4,
        onCreate: (sessionKey) => (
          sessionKey === 's1'
            ? { failStart: errObj, startupReleaseSafe: true }
            : {}
        ),
      });

      await assert.rejects(
        pm.getOrSpawn('s1', {
          runtime: 'codex',
          spawnProfileId: 'p1',
          codexHome: '/var/lib/codex/home-a',
        }),
        (err) => err.code === daemonCode,
      );

      assert.ok(pm._codexDaemonBlocked);
      await assert.rejects(
        pm.getOrSpawn('s2', {
          runtime: 'codex',
          spawnProfileId: 'p2',
          codexHome: '/var/lib/codex/home-b',
        }),
        (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
      );
      assert.deepEqual(
        await pm.getModelSettingsStatus('s2'),
        { outcome: 'unavailable', reason: 'containment' },
      );
    }
  });

  test('fault-class quarantine: retirement verification failure sets daemon-wide block', async () => {
    const { pm } = makeManager({
      maxCodexSessions: 4,
      codexRetirementVerifier: async () => ({ committed: false }),
    });
    await pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' });

    await assert.rejects(
      pm.kill('s1', 'test'),
      (err) => err.code === 'CODEX_RETIREMENT_VERIFICATION_FAILED',
    );
    assert.ok(pm._codexDaemonBlocked);
    await assert.rejects(
      pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' }),
      (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
    );
  });

  test('restoreCodexRecoveryState supports legacy single quarantine and multi-lease quarantine', async () => {
    const { pm: legacyPm } = makeManager({
      maxCodexSessions: 4,
      recovery: {
        status: 'quarantined',
        hostIdentity: 'host-a',
        bootSessionIdentity: 'boot-old',
        generationId: 'legacy-gen',
      },
    });
    assert.ok(legacyPm._codexDaemonBlocked);
    await assert.rejects(
      legacyPm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' }),
      (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
    );

    const { pm: multiPm } = makeManager({
      maxCodexSessions: 4,
      recovery: {
        status: 'quarantined',
        leases: [
          {
            sessionKey: 's1',
            generationId: 'gen-q1',
            hostIdentity: 'host-a',
            bootSessionIdentity: 'boot-old',
          },
          {
            sessionKey: 's2',
            generationId: 'gen-q2',
            hostIdentity: 'host-a',
            bootSessionIdentity: 'boot-old',
          },
        ],
      },
    });
    assert.equal(multiPm._codexDaemonBlocked, null);
    assert.equal(multiPm._codexLeases.size, 2);
    assert.equal(multiPm._codexLeases.get('s1')?.quarantined, true);
    assert.equal(multiPm._codexLeases.get('s2')?.quarantined, true);
    await assert.rejects(
      multiPm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' }),
      (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
    );
    assert.deepEqual(
      await multiPm.getModelSettingsStatus('s1'),
      { outcome: 'unavailable', reason: 'containment' },
    );
    // Unrelated session s3 can still spawn since capacity 4 > 2 quarantined
    const p3 = await multiPm.getOrSpawn('s3', { runtime: 'codex', spawnProfileId: 'p3' });
    assert.equal(multiPm.get('s3'), p3);
  });

  test('retireForCleanRestart retires multiple live Codex sessions in parallel', async () => {
    const { pm } = makeManager({ maxCodexSessions: 4 });
    const p1 = await pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' });
    const p2 = await pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' });

    const results = await pm.retireForCleanRestart({
      getDeliveryEvidence: async () => ({
        fenced: true,
        pending: 0,
        outputAttempted: false,
      }),
    });

    assert.equal(results.length, 2);
    assert.equal(p1.closed, true);
    assert.equal(p2.closed, true);
    assert.equal(pm.size, 0);
    assert.equal(pm._codexLeases.size, 0);
  });

  test('inspectCleanRestartQualification handles 0, 1, and >1 leases and digest selection', async () => {
    const { pm } = makeManager({ maxCodexSessions: 4 });

    // 0 leases
    const zero = await pm.inspectCleanRestartQualification();
    assert.equal(zero.outcome, 'mismatch');
    assert.equal(zero.reason, 'no-codex-generation');

    // 1 lease
    const p1 = await pm.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1' });
    const one = await pm.inspectCleanRestartQualification();
    assert.equal(one.outcome, 'qualified');
    assert.equal(one.reason, 'eligible');

    // 2 leases without selector -> multiple-codex-generations
    const p2 = await pm.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2' });
    const multi = await pm.inspectCleanRestartQualification();
    assert.equal(multi.outcome, 'mismatch');
    assert.equal(multi.reason, 'multiple-codex-generations');

    // 2 leases WITH digest selector -> matches exact lease
    const p2Digest = hash('sha256', p2.generationId, 'hex');
    const selected = await pm.inspectCleanRestartQualification({
      expectedGenerationDigest: p2Digest,
      expectedActivityEpoch: p2.activityEpoch,
    }, { requireFence: true });
    assert.equal(selected.outcome, 'qualified');
    assert.equal(selected.reason, 'eligible');
    assert.equal(selected.generationDigest, p2Digest);

    // 2 leases with unmatched digest -> generation-drift
    const unmatched = await pm.inspectCleanRestartQualification({
      expectedGenerationDigest: hash('sha256', 'other-gen', 'hex'),
      expectedActivityEpoch: 0,
    }, { requireFence: true });
    assert.equal(unmatched.outcome, 'mismatch');
    assert.equal(unmatched.reason, 'generation-drift');
    assert.ok(p1);
  });

  test('review regressions: warm reuse enforces daemon/home blocks, containment-cleanup-failed escalates daemon block, and blocked codexHome does not evict idle victim', async () => {
    // 1. containment-cleanup-failed escalates daemon block and blocks warm reuse of unrelated session
    const { pm: pm1 } = makeManager({ maxCodexSessions: 4 });
    const p1 = await pm1.getOrSpawn('s1', { runtime: 'codex', spawnProfileId: 'p1', codexHome: '/home-a' });
    const p2 = await pm1.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2', codexHome: '/home-b' });

    p1.emit('codex-lifecycle', {
      kind: 'containment-cleanup-failed',
      errorCode: 'CODEX_CONTAINMENT_CLOSE_TIMEOUT',
      sessionKey: 's1',
      generationId: p1.generationId,
      codexHome: '/home-a',
    });
    assert.ok(pm1._codexDaemonBlocked);
    await assert.rejects(
      pm1.getOrSpawn('s2', { runtime: 'codex', spawnProfileId: 'p2', codexHome: '/home-b' }),
      (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
    );
    assert.ok(p2);

    // 2. Blocked codexHome discovered only from factory proc does NOT evict an idle victim first
    const { pm: pm2 } = makeManager({
      maxCodexSessions: 1,
      onCreate: (sessionKey) => ({
        codexHome: sessionKey === 's-blocked' ? '/blocked-home' : '/good-home',
      }),
    });
    const victim = await pm2.getOrSpawn('s-good', { runtime: 'codex', spawnProfileId: 'p-good' });
    pm2._blockedCodexHomes.add('/blocked-home');

    await assert.rejects(
      pm2.getOrSpawn('s-blocked', { runtime: 'codex', spawnProfileId: 'p-blocked' }),
      (err) => err.code === 'CODEX_DAEMON_GENERATION_BUSY',
    );
    // Victim must still be alive and untouched
    assert.equal(pm2.get('s-good'), victim);
    assert.equal(victim.closed, false);
  });
});
