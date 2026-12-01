'use strict';

const { hash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const { Process, UnsupportedOperationError } = require('./process');
const {
  parseCodexAttachmentSettings,
} = require('../codex/thread-attachment-settings');

const DEFAULT_QUEUE_CAP = 50;
const DEFAULT_TURN_START_TIMEOUT_MS = 20_000;
const DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 20_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 20_000;
const DEFAULT_CLEANUP_POLL_MS = 100;
const DEFAULT_PROTOCOL_FAULT_THRESHOLD = 1;
const DEFAULT_MAX_TURN_TEXT_BYTES = 4 * 1024 * 1024;
const DEFAULT_STREAM_CHECKPOINT_BYTES = 64 * 1024;
const DEFAULT_MAX_TURN_ITEMS = 10_000;
const DEFAULT_MAX_TERMINAL_HISTORY = 1_024;
const DEFAULT_MAX_STEER_TEXT_BYTES = 256 * 1024;
const DEFAULT_MAX_PENDING_STEERS = 16;
const MAX_OPAQUE_ID_BYTES = 512;
const MAX_DEVELOPER_INSTRUCTIONS_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;
const OPAQUE_ID_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEVELOPER_INSTRUCTIONS_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const PROVIDER_ERROR_CODE_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const RESETS_AT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const RESETS_AT_EPOCH_RE = /^\d{1,16}$/;

function validateProviderErrorCode(value) {
  return typeof value === 'string' && PROVIDER_ERROR_CODE_RE.test(value) ? value : null;
}

function validateProviderResetsAt(raw) {
  if (raw == null) return null;
  if (Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw === 'string') {
    if (RESETS_AT_EPOCH_RE.test(raw)) return raw;
    if (RESETS_AT_ISO_RE.test(raw) && !Number.isNaN(Date.parse(raw))) return raw;
  }
  return null;
}
const CLIENT_ROOT_ERROR_CODES = new Set([
  'CODEX_PROTOCOL_ERROR',
  'CODEX_TRANSPORT_ERROR',
  'CODEX_PROCESS_EXITED',
  'CODEX_PROCESS_ERROR',
  'CODEX_RPC_TIMEOUT',
  'CODEX_SINK_TIMEOUT',
  'CODEX_PROCESS_CLOSE_TIMEOUT',
  'CODEX_PROCESS_CLEANUP_UNVERIFIED',
  'unknown',
]);
const CLIENT_FAULT_CLASSES = new Set([
  'stderr-limit',
  'transport',
  'protocol',
  'process-exit',
  'rpc-timeout',
  'sink',
  'cleanup',
  'unknown',
]);
const NOTIFICATION_METHODS = new Set([
  'error',
  'thread/status/changed',
  'thread/settings/updated',
  'turn/started',
  'turn/completed',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
]);
const PROCESS_STATES = new Set([
  'Spawning',
  'Initializing',
  'AttachingThread',
  'Idle',
  'StartingTurn',
  'Active',
  'BackgroundWorking',
  'BackgroundSettling',
  'Settling',
  'Quiescing',
  'Stopped',
  'Closing',
  'Closed',
  'FailedAmbiguous',
  'RecoveryConflict',
  'DurabilityBlocked',
  'ContainmentFailed',
  'unknown',
]);

class CodexProcessError extends Error {
  constructor(message, code, options) {
    super(message, options);
    this.name = 'CodexProcessError';
    this.code = code;
  }
}

function makeDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function nonEmptyString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`CodexProcess: ${label} (string) required`);
  }
  return value;
}

function optionalString(value, label) {
  if (value == null) return null;
  return nonEmptyString(value, label);
}

function boundedOpaqueId(value, label) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || Buffer.byteLength(value, 'utf8') > MAX_OPAQUE_ID_BYTES
    || OPAQUE_ID_CONTROL_CHAR_RE.test(value)
  ) {
    throw new TypeError(`CodexProcess: bounded ${label} required`);
  }
  return value;
}

function processError(message, code, options) {
  return new CodexProcessError(message, code, options);
}

function readClientFaultProvenance(error) {
  const seen = new Set();
  let current = error;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (
      (typeof current !== 'object' && typeof current !== 'function')
      || seen.has(current)
    ) {
      break;
    }
    seen.add(current);
    const root = Object.getOwnPropertyDescriptor(
      current,
      'clientRootErrorCode',
    )?.value;
    const faultClass = Object.getOwnPropertyDescriptor(
      current,
      'clientFaultClass',
    )?.value;
    if (
      typeof root === 'string'
      && CLIENT_ROOT_ERROR_CODES.has(root)
      && typeof faultClass === 'string'
      && CLIENT_FAULT_CLASSES.has(faultClass)
      && (root !== 'unknown' || faultClass === 'unknown')
    ) {
      return Object.freeze({
        clientRootErrorCode: root,
        clientFaultClass: faultClass,
      });
    }
    current = Object.getOwnPropertyDescriptor(current, 'cause')?.value;
  }
  return Object.freeze({
    clientRootErrorCode: 'unknown',
    clientFaultClass: 'unknown',
  });
}

function attachClientFaultProvenance(error, provenance) {
  Object.defineProperties(error, {
    clientRootErrorCode: {
      value: provenance.clientRootErrorCode,
      enumerable: true,
      writable: false,
      configurable: false,
    },
    clientFaultClass: {
      value: provenance.clientFaultClass,
      enumerable: true,
      writable: false,
      configurable: false,
    },
  });
  return error;
}

function modelSettings(model, effort, label = 'settings') {
  return Object.freeze({
    model: nonEmptyString(model, `${label}.model`),
    effort: nonEmptyString(effort, `${label}.effort`),
  });
}

function dynamicSettings(source) {
  const parsed = parseCodexAttachmentSettings({
    model: source?.model,
    reasoningEffort: source?.reasoningEffort ?? source?.effort,
  });
  return modelSettings(
    parsed.model,
    parsed.effort,
    'thread settings',
  );
}

function staticThreadPolicy(source, { includeRuntimeWorkspaceRoots = false } = {}) {
  const policy = {
    modelProvider: source?.modelProvider,
    approvalPolicy: source?.approvalPolicy,
    approvalsReviewer: source?.approvalsReviewer,
    sandbox: source?.sandbox ?? source?.sandboxPolicy,
    permissionProfile: source?.activePermissionProfile,
  };
  if (includeRuntimeWorkspaceRoots) {
    policy.runtimeWorkspaceRoots = source?.runtimeWorkspaceRoots;
  }
  return policy;
}

function isDeepFrozen(value) {
  if (!value || typeof value !== 'object' || !Object.isFrozen(value)) {
    return false;
  }
  return Object.values(value).every((entry) => (
    !entry
    || typeof entry !== 'object'
    || isDeepFrozen(entry)
  ));
}

function timeout(promise, timeoutMs, message, code) {
  let timer;
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(processError(message, code)), timeoutMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

function delay(timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
}

class CodexProcess extends Process {
  get state() {
    return this._state;
  }

  set state(next) {
    if (
      this._state === 'ContainmentFailed'
      && next !== 'ContainmentFailed'
      && !(
        next === 'Closed'
        && this.containmentCleanupCommitted
      )
    ) return;
    if (
      this._state === 'DurabilityBlocked'
      && next !== 'DurabilityBlocked'
      && next !== 'ContainmentFailed'
    ) return;
    if (
      this._state === 'FailedAmbiguous'
      && ![
        'FailedAmbiguous',
        'DurabilityBlocked',
        'ContainmentFailed',
      ].includes(next)
    ) return;
    this._state = next;
  }

  constructor({
    sessionKey,
    chatId,
    threadId,
    label,
    cwd,
    codexHome = null,
    clientFactory,
    staticPolicyAttestor = async () => {},
    hookVerifier = null,
    checkpointSink,
    hostIdentity,
    bootSessionIdentity,
    generationIdFactory = randomUUID,
    clientUserMessageIdFactory = randomUUID,
    mutationAttemptIdFactory = randomUUID,
    expectedStaticPolicy,
    expectedThreadPolicy,
    modelCatalog,
    queueCap = DEFAULT_QUEUE_CAP,
    turnStartTimeoutMs = DEFAULT_TURN_START_TIMEOUT_MS,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    interruptTimeoutMs = DEFAULT_INTERRUPT_TIMEOUT_MS,
    cleanupTimeoutMs = DEFAULT_CLEANUP_TIMEOUT_MS,
    cleanupPollMs = DEFAULT_CLEANUP_POLL_MS,
    protocolFaultThreshold = DEFAULT_PROTOCOL_FAULT_THRESHOLD,
    maxTurnTextBytes = DEFAULT_MAX_TURN_TEXT_BYTES,
    streamCheckpointBytes = DEFAULT_STREAM_CHECKPOINT_BYTES,
    maxTurnItems = DEFAULT_MAX_TURN_ITEMS,
    maxTerminalHistory = DEFAULT_MAX_TERMINAL_HISTORY,
    maxSteerTextBytes = DEFAULT_MAX_STEER_TEXT_BYTES,
    maxPendingSteers = DEFAULT_MAX_PENDING_STEERS,
    logger = console,
  } = {}) {
    super({ sessionKey, chatId, threadId, label });
    this.backend = 'codex';
    this.cwd = nonEmptyString(cwd, 'cwd');
    this.codexHome = codexHome ?? null;
    if (typeof clientFactory !== 'function') {
      throw new TypeError('CodexProcess: clientFactory required');
    }
    if (typeof checkpointSink !== 'function') {
      throw new TypeError('CodexProcess: checkpointSink required');
    }
    if (typeof staticPolicyAttestor !== 'function') {
      throw new TypeError(
        'CodexProcess: staticPolicyAttestor must be a function',
      );
    }
    if (hookVerifier !== null && typeof hookVerifier !== 'function') {
      throw new TypeError('CodexProcess: hookVerifier must be a function');
    }
    if (typeof generationIdFactory !== 'function') {
      throw new TypeError('CodexProcess: generationIdFactory must be a function');
    }
    if (typeof clientUserMessageIdFactory !== 'function') {
      throw new TypeError(
        'CodexProcess: clientUserMessageIdFactory must be a function',
      );
    }
    if (typeof mutationAttemptIdFactory !== 'function') {
      throw new TypeError(
        'CodexProcess: mutationAttemptIdFactory must be a function',
      );
    }
    for (const [value, name] of [
      [queueCap, 'queueCap'],
      [turnStartTimeoutMs, 'turnStartTimeoutMs'],
      [turnTimeoutMs, 'turnTimeoutMs'],
      [interruptTimeoutMs, 'interruptTimeoutMs'],
      [cleanupTimeoutMs, 'cleanupTimeoutMs'],
      [cleanupPollMs, 'cleanupPollMs'],
      [protocolFaultThreshold, 'protocolFaultThreshold'],
      [maxTurnTextBytes, 'maxTurnTextBytes'],
      [streamCheckpointBytes, 'streamCheckpointBytes'],
      [maxTurnItems, 'maxTurnItems'],
      [maxTerminalHistory, 'maxTerminalHistory'],
      [maxSteerTextBytes, 'maxSteerTextBytes'],
      [maxPendingSteers, 'maxPendingSteers'],
    ]) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new TypeError(`CodexProcess: ${name} must be a positive integer`);
      }
    }

    this.clientFactory = clientFactory;
    this.staticPolicyAttestor = staticPolicyAttestor;
    this.hookVerifier = hookVerifier;
    this.checkpointSink = checkpointSink;
    this.hostIdentity = nonEmptyString(hostIdentity, 'hostIdentity');
    this.bootSessionIdentity = nonEmptyString(
      bootSessionIdentity,
      'bootSessionIdentity',
    );
    this.generationId = boundedOpaqueId(
      generationIdFactory(),
      'generationId',
    );
    this.clientUserMessageIdFactory = clientUserMessageIdFactory;
    this.mutationAttemptIdFactory = mutationAttemptIdFactory;
    const legacyPolicy = expectedThreadPolicy;
    const resolvedStaticPolicy = expectedStaticPolicy ?? (
      legacyPolicy
        ? Object.freeze({
            modelProvider: legacyPolicy.modelProvider,
            approvalPolicy: legacyPolicy.approvalPolicy,
            approvalsReviewer: legacyPolicy.approvalsReviewer,
            sandbox: legacyPolicy.sandbox,
            permissionProfile: legacyPolicy.permissionProfile,
          })
        : null
    );
    if (!isDeepFrozen(resolvedStaticPolicy)) {
      throw new TypeError(
        'CodexProcess: expectedStaticPolicy must be deeply frozen',
      );
    }
    this.expectedStaticPolicy = resolvedStaticPolicy;
    const {
      runtimeWorkspaceRoots: _runtimeWorkspaceRoots,
      ...expectedSettingsPolicy
    } = resolvedStaticPolicy;
    this.expectedSettingsPolicy = Object.freeze(expectedSettingsPolicy);
    this.expectedPermissionProfileId = nonEmptyString(
      resolvedStaticPolicy.permissionProfile?.id,
      'expectedStaticPolicy.permissionProfile.id',
    );
    const resolvedCatalog = modelCatalog ?? (
      legacyPolicy?.model && legacyPolicy?.effort
        ? [{
            model: legacyPolicy.model,
            supportedReasoningEfforts: [legacyPolicy.effort],
          }]
        : null
    );
    if (!Array.isArray(resolvedCatalog) || resolvedCatalog.length === 0) {
      throw new TypeError('CodexProcess: modelCatalog required');
    }
    this.modelCatalog = Object.freeze(resolvedCatalog.map((entry) => {
      const model = nonEmptyString(entry?.model, 'modelCatalog.model');
      if (
        !Array.isArray(entry.supportedReasoningEfforts)
        || entry.supportedReasoningEfforts.length === 0
      ) {
        throw new TypeError(
          'CodexProcess: modelCatalog supportedReasoningEfforts required',
        );
      }
      return Object.freeze({
        model,
        supportedReasoningEfforts: Object.freeze(
          entry.supportedReasoningEfforts.map((effort) => (
            nonEmptyString(effort, 'modelCatalog.effort')
          )),
        ),
      });
    }));
    this.queueCap = queueCap;
    this.streamCheckpointBytes = streamCheckpointBytes;
    this.turnStartTimeoutMs = turnStartTimeoutMs;
    this.turnTimeoutMs = turnTimeoutMs;
    this.interruptTimeoutMs = interruptTimeoutMs;
    this.cleanupTimeoutMs = cleanupTimeoutMs;
    this.cleanupPollMs = cleanupPollMs;
    this.protocolFaultThreshold = protocolFaultThreshold;
    this.maxTurnTextBytes = maxTurnTextBytes;
    this.maxTurnItems = maxTurnItems;
    this.maxTerminalHistory = maxTerminalHistory;
    this.maxSteerTextBytes = maxSteerTextBytes;
    this.maxPendingSteers = maxPendingSteers;
    this.logger = logger;

    this.state = 'Spawning';
    this.lifecycleEpoch = 0;
    this.activityEpoch = 0;
    this.providerSessionId = null;
    this._resumeAttestation = null;
    Object.defineProperty(this, 'resumeAttestation', {
      enumerable: true,
      configurable: false,
      get: () => this._resumeAttestation,
    });
    this.attachingThreadId = null;
    this.activeTurnId = null;
    this.lastTurnId = null;
    this.lastTerminal = null;
    this.threadStatusType = null;
    this.desiredSettings = null;
    this.observedThreadSettings = null;
    this.provisionalAttachmentModel = null;
    this.attachmentResponseValidated = false;
    this.admittingTurnSettings = null;
    this.activeTurnSettings = null;
    this.lastAcceptedTurnSettings = null;
    this.settingsGate = Promise.resolve();
    this.settingsAdmissionClosed = false;
    this.client = null;
    this.current = null;
    this.steerChain = Promise.resolve();
    this.pendingSteerCount = 0;
    this.startPromise = null;
    this.killPromise = null;
    this.interruptPromise = null;
    this.backgroundSettlementPromise = null;
    this.backgroundOwner = null;
    this.backgroundWatchdog = null;
    this.backgroundWatchdogDeadlineAt = null;
    this.backgroundWatchdogPromise = null;
    this.backgroundCleanupProof = null;
    this.cancellationFlushPromise = null;
    this.pendingCancellations = [];
    this.cancellationSequence = 0;
    this.containmentClosePromise = null;
    this.closeEmitted = false;
    this.protocolFaultCount = 0;
    this.containmentReason = null;
    this.containmentError = null;
    this.containmentErrorCode = null;
    this.containmentTurnId = null;
    this.containmentProvenance = null;
    this.containmentCleanupCommitted = null;
    this.startupReleaseSafe = false;
    this.stateChangingWriteCommitted = false;
    this.terminalTurnIds = new Set();
    this.terminalTurnOrder = [];
    this.lastUsedTs = Date.now();
  }

  get cost() {
    return 1;
  }

  _captureLifecycle() {
    return Object.freeze({ epoch: this.lifecycleEpoch });
  }

  _advanceLifecycle() {
    this.lifecycleEpoch += 1;
  }

  _advanceActivityEpoch() {
    if (this.activityEpoch === Number.MAX_SAFE_INTEGER) {
      throw processError(
        'Codex activity epoch is exhausted',
        'CODEX_ACTIVITY_EPOCH_EXHAUSTED',
      );
    }
    this.activityEpoch += 1;
  }

  _assertLifecycle(fence) {
    if (
      fence?.epoch !== this.lifecycleEpoch
      || this.state === 'ContainmentFailed'
      || this.state === 'DurabilityBlocked'
      || this.state === 'FailedAmbiguous'
    ) {
      throw this._lifecycleFenceError();
    }
  }

  _lifecycleFenceError() {
    if (this.state === 'ContainmentFailed') {
      return processError(
        'Codex lifecycle was superseded by containment',
        'CODEX_CONTAINMENT_FAILED',
        { cause: this.containmentError },
      );
    }
    if (this.state === 'DurabilityBlocked') {
      return processError(
        'Codex lifecycle was superseded by a durability fence',
        'CODEX_DURABILITY_FAILED',
      );
    }
    return processError(
      'Codex lifecycle continuation was superseded',
      'CODEX_LIFECYCLE_SUPERSEDED',
    );
  }

  start(options = {}) {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this._start(options);
    return this.startPromise;
  }

  async _start(options) {
    const lifecycle = this._captureLifecycle();
    this._resumeAttestation = null;
    const existingSessionId = optionalString(
      options.existingSessionId
        ?? options.providerSessionId
        ?? options.codexThreadId,
      'existingSessionId',
    );
    if (
      options.resumePolicy != null
      && options.resumePolicy !== 'require-interrupted-turn'
    ) {
      throw processError(
        'Unsupported Codex resume policy',
        'CODEX_STRICT_RESUME_INVALID',
      );
    }
    const strictResume = options.resumePolicy === 'require-interrupted-turn';
    if (!strictResume && options.expectedInterruptedTurnId != null) {
      throw processError(
        'Expected interrupted turn requires strict Codex resume',
        'CODEX_STRICT_RESUME_INVALID',
      );
    }
    const expectedInterruptedTurnId = strictResume
      ? boundedOpaqueId(
        options.expectedInterruptedTurnId,
        'expectedInterruptedTurnId',
      )
      : null;
    if (strictResume && !existingSessionId) {
      throw processError(
        'Strict Codex resume requires an existing thread',
        'CODEX_STRICT_RESUME_INVALID',
      );
    }
    let developerInstructions = null;
    if (options.developerInstructions != null) {
      if (
        typeof options.developerInstructions !== 'string'
        || options.developerInstructions.length === 0
        || Buffer.byteLength(options.developerInstructions, 'utf8')
          > MAX_DEVELOPER_INSTRUCTIONS_BYTES
        || DEVELOPER_INSTRUCTIONS_CONTROL_CHAR_RE.test(
          options.developerInstructions,
        )
      ) {
        throw processError(
          'Codex developerInstructions must be a bounded string without control characters',
          'CODEX_DEVELOPER_INSTRUCTIONS_INVALID',
        );
      }
      developerInstructions = options.developerInstructions;
    }
    this.desiredSettings = this._validatedModelSettings({
      model: options.model ?? options.chatConfig?.model,
      effort: options.effort ?? options.chatConfig?.effort,
    });
    this.state = 'Initializing';
    const generationId = this.generationId;
    let threadAccepted = false;
    try {
      this.client = this.clientFactory({
        onNotification: (notification) => {
          if (generationId !== this.generationId) return undefined;
          return this._handleNotification(notification);
        },
        onFault: (outcome) => {
          if (generationId !== this.generationId) return undefined;
          return this._handleClientFault(outcome);
        },
      });
      if (
        !this.client
        || typeof this.client.start !== 'function'
        || typeof this.client.request !== 'function'
        || typeof this.client.close !== 'function'
        || typeof this.client.waitForFault !== 'function'
        || (
          this.hookVerifier !== null
          && typeof this.client.verifyHooks !== 'function'
        )
      ) {
        throw new TypeError(
          'CodexProcess: clientFactory returned an invalid client',
        );
      }
      await this.client.start();
      this._assertLifecycle(lifecycle);
      // A resumed thread executes hooks exactly as a fresh one does, so trust
      // is proven before either kind of attachment.
      await this._verifyHookTrust();
      this._assertLifecycle(lifecycle);
      if (existingSessionId) {
        const metadata = await this.client.request('thread/read', {
          threadId: existingSessionId,
          includeTurns: false,
        });
        this._assertLifecycle(lifecycle);
        if (metadata?.thread?.id !== existingSessionId || metadata.thread.ephemeral !== false) {
          throw processError('Codex saved thread metadata is inconsistent', 'CODEX_PROTOCOL_ERROR');
        }
      }
      this.state = 'AttachingThread';
      this.attachingThreadId = existingSessionId;
      const result = await this._withSettingsGate(async () => (
        existingSessionId
          ? this._mutation('thread/resume', {
            threadId: existingSessionId,
            ...(developerInstructions == null ? {} : { developerInstructions }),
          }, { source: null })
          : this._mutation('thread/start', {
            cwd: this.cwd,
            model: this.desiredSettings.model,
            ...(developerInstructions == null ? {} : { developerInstructions }),
          }, { source: null })
      ));
      this._assertLifecycle(lifecycle);
      threadAccepted = true;
      if (typeof result?.thread?.id === 'string' && result.thread.id.length > 0) {
        this.providerSessionId = result.thread.id;
      }
      this._validateThreadResult(result, existingSessionId);
      if (strictResume) {
        await this._attestStrictResume(
          result,
          existingSessionId,
          expectedInterruptedTurnId,
          lifecycle,
        );
      }
      if (
        this.attachingThreadId
        && result.thread.id !== this.attachingThreadId
      ) {
        throw processError(
          'Codex thread notifications disagreed with the attached thread',
          'CODEX_PROTOCOL_ERROR',
        );
      }
      this.attachingThreadId = null;
      this.claudeSessionId = this.providerSessionId;
      await this._checkpoint('thread-initialized', {
        threadId: this.providerSessionId,
        model: this.desiredSettings.model,
        effort: this.desiredSettings.effort,
        resumed: Boolean(existingSessionId),
      });
      this._assertLifecycle(lifecycle);
      if (strictResume) {
        this._resumeAttestation = Object.freeze({
          namespace: 'codex:app-server',
          sessionId: existingSessionId,
          interruptedTurnId: expectedInterruptedTurnId,
          resumed: true,
          freshFallback: false,
          idle: true,
        });
      }
      const init = {
        type: 'system',
        subtype: 'init',
        session_id: this.providerSessionId,
        providerSessionId: this.providerSessionId,
        generationId: this.generationId,
        backend: this.backend,
      };
      this.emit('init', init);
      if (result.thread.status.type === 'active') {
        this.state = 'RecoveryConflict';
        this.emit('codex-lifecycle', this._lifecyclePayload(
          'recovery-conflict',
          { reason: 'resumed-thread-active' },
        ));
      } else {
        this.state = 'Idle';
        this.emit('idle');
      }
      return this;
    } catch (error) {
      const durability = this._durabilityFailure(error);
      if (
        !threadAccepted
        && !this.stateChangingWriteCommitted
        && durability?.deliveryState === 'not-sent'
      ) {
        this._blockDurability(durability);
        throw processError(
          'Codex startup durability failed before thread attachment',
          'CODEX_DURABILITY_FAILED',
          { cause: durability },
        );
      }
      if (
        threadAccepted
        || this.stateChangingWriteCommitted
        || this.state === 'ContainmentFailed'
        || this.state === 'DurabilityBlocked'
        || this.state === 'FailedAmbiguous'
        || error?.code === 'CODEX_RPC_OUTCOME_UNKNOWN'
        || error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
        || error?.code === 'CODEX_DURABILITY_FAILED'
      ) {
        if (this.state !== 'ContainmentFailed') {
          await this._enterContainment(
            threadAccepted
              ? 'thread-accepted-before-startup-failure'
              : 'thread-attach-outcome-unknown',
            error,
          );
        }
        throw error;
      }
      try {
        await this._verifyStartupRelease();
      } catch (closeError) {
        await this._enterContainment(
          'startup-close-unverified',
          closeError,
        );
      }
      throw error;
    }
  }

  async _verifyHookTrust() {
    if (!this.hookVerifier) return;
    try {
      await this.hookVerifier(this.client, 'trusted');
    } catch (cause) {
      throw processError(
        'Codex hook trust could not be verified',
        cause?.code ?? 'CODEX_HOOK_TRUST_UNVERIFIED',
        { cause },
      );
    }
  }

  async _verifyStartupRelease() {
    if (!this.client) {
      this.startupReleaseSafe = true;
    } else {
      await this.client.close();
      const terminalOutcome = await this.client.waitForFault();
      const verifiedSafeFault = (
        terminalOutcome?.boundary === 'pre-spawn'
        && terminalOutcome?.containment === 'safe'
        && terminalOutcome?.cleanup === 'completed'
        && terminalOutcome?.mutationOutcomeUnknown !== true
      );
      if (terminalOutcome !== null && !verifiedSafeFault) {
        throw processError(
          'Codex startup client did not prove a safe terminal close',
          'CODEX_STARTUP_CLOSE_UNVERIFIED',
        );
      }
      this.startupReleaseSafe = true;
    }
    this.state = 'Closed';
    this.closed = true;
    this._emitClose(1);
  }

  _validateThreadResult(result, expectedThreadId) {
    if (!result?.thread?.id) {
      throw processError(
        'Codex thread response omitted the thread ID',
        'CODEX_PROTOCOL_ERROR',
      );
    }
    if (expectedThreadId && result.thread.id !== expectedThreadId) {
      throw processError(
        'Codex resumed a different provider thread',
        'CODEX_PROTOCOL_ERROR',
      );
    }
    this._validateAndObserveThreadPolicy(result, {
      attachmentResponse: true,
    });
    this.attachmentResponseValidated = true;
  }

  async _attestStrictResume(
    result,
    expectedThreadId,
    expectedInterruptedTurnId,
    lifecycle,
  ) {
    const thread = result?.thread;
    const tail = Array.isArray(thread?.turns) ? thread.turns.at(-1) : null;
    if (
      thread?.id !== expectedThreadId
      || thread.ephemeral !== false
      || thread.status?.type !== 'idle'
      || tail?.id !== expectedInterruptedTurnId
      || tail.status !== 'interrupted'
    ) {
      throw processError(
        'Codex strict resume did not attest the exact interrupted turn',
        'CODEX_STRICT_RESUME_MISMATCH',
      );
    }
    const background = await this.client.request(
      'thread/backgroundTerminals/list',
      { threadId: expectedThreadId, limit: 100 },
      { timeoutMs: this.cleanupTimeoutMs },
    );
    this._assertLifecycle(lifecycle);
    if (background?.count !== 0 || background.nextCursor != null) {
      throw processError(
        'Codex strict resume found unresolved background work',
        'CODEX_STRICT_RESUME_MISMATCH',
      );
    }
  }

  _validateAndObserveThreadPolicy(
    source,
    { attachmentResponse = false } = {},
  ) {
    const actualStaticPolicy = staticThreadPolicy(source, {
      includeRuntimeWorkspaceRoots: (
        attachmentResponse
        && Object.hasOwn(this.expectedStaticPolicy, 'runtimeWorkspaceRoots')
      ),
    });
    const expectedStaticPolicy = attachmentResponse
      ? this.expectedStaticPolicy
      : this.expectedSettingsPolicy;
    if (!isDeepStrictEqual(actualStaticPolicy, expectedStaticPolicy)) {
      throw processError(
        'Codex thread did not attest the exact trusted static policy',
        'CODEX_THREAD_POLICY_MISMATCH',
      );
    }
    if (attachmentResponse) {
      let attachmentSettings;
      try {
        attachmentSettings = parseCodexAttachmentSettings(source);
      } catch (cause) {
        throw processError(
          'Codex thread returned malformed attachment settings',
          'CODEX_PROTOCOL_ERROR',
          { cause },
        );
      }
      const collaboration = source?.collaborationMode;
      if (
        collaboration != null
        && (
          collaboration.mode !== 'default'
          || collaboration.model !== attachmentSettings.model
          || (
            attachmentSettings.complete
            && collaboration.reasoningEffort != null
            && collaboration.reasoningEffort !== attachmentSettings.effort
          )
        )
      ) {
        throw processError(
          'Codex collaboration settings disagreed with the observed turn settings',
          'CODEX_THREAD_POLICY_MISMATCH',
        );
      }
      const accepted = this._completeThreadSettingsCandidates();
      if (attachmentSettings.complete) {
        const observed = modelSettings(
          attachmentSettings.model,
          attachmentSettings.effort,
          'thread settings',
        );
        if (
          accepted.length > 0
          && !accepted.some((candidate) => isDeepStrictEqual(candidate, observed))
        ) {
          throw processError(
            'Codex thread attachment reported inconsistent dynamic settings',
            'CODEX_THREAD_SETTINGS_MISMATCH',
          );
        }
        this.observedThreadSettings = observed;
        this.provisionalAttachmentModel = null;
        return;
      }
      if (
        accepted.length > 0
        && !accepted.some(
          (candidate) => candidate.model === attachmentSettings.model,
        )
      ) {
        throw processError(
          'Codex thread attachment reported inconsistent dynamic settings',
          'CODEX_THREAD_SETTINGS_MISMATCH',
        );
      }
      if (accepted.length === 0) {
        this.provisionalAttachmentModel = attachmentSettings.model;
      } else {
        this.provisionalAttachmentModel = null;
      }
      return;
    }
    let observed;
    try {
      observed = dynamicSettings(source);
    } catch (cause) {
      throw processError(
        'Codex thread omitted its dynamic settings',
        'CODEX_PROTOCOL_ERROR',
        { cause },
      );
    }
    const collaboration = source?.collaborationMode;
    if (
      collaboration != null
      && (
        collaboration.mode !== 'default'
        || collaboration.model !== observed.model
        || (
          collaboration.reasoningEffort != null
          && collaboration.reasoningEffort !== observed.effort
        )
      )
    ) {
      throw processError(
        'Codex collaboration settings disagreed with the observed turn settings',
        'CODEX_THREAD_POLICY_MISMATCH',
      );
    }
    const accepted = this._completeThreadSettingsCandidates();
    if (
      accepted.length > 0
      && !accepted.some((candidate) => isDeepStrictEqual(candidate, observed))
    ) {
      throw processError(
        'Codex thread reported unexplained dynamic settings',
        'CODEX_THREAD_SETTINGS_MISMATCH',
      );
    }
    if (
      accepted.length === 0
      && this.provisionalAttachmentModel
      && observed.model !== this.provisionalAttachmentModel
    ) {
      throw processError(
        'Codex thread reported unexplained dynamic settings',
        'CODEX_THREAD_SETTINGS_MISMATCH',
      );
    }
    if (
      accepted.length === 0
      && !this.provisionalAttachmentModel
      && !(
        this.state === 'AttachingThread'
        && !this.attachmentResponseValidated
      )
    ) {
      throw processError(
        'Codex thread reported unexplained dynamic settings',
        'CODEX_THREAD_SETTINGS_MISMATCH',
      );
    }
    this.observedThreadSettings = observed;
    this.provisionalAttachmentModel = null;
  }

  _completeThreadSettingsCandidates() {
    return [
      this.observedThreadSettings,
      this.admittingTurnSettings,
      this.activeTurnSettings,
      this.lastAcceptedTurnSettings,
    ].filter(Boolean);
  }

  _validatedModelSettings(settings) {
    const selected = modelSettings(settings?.model, settings?.effort);
    const catalogEntry = this.modelCatalog.find(
      (entry) => entry.model === selected.model,
    );
    if (!catalogEntry) {
      throw processError(
        'Codex model is unavailable in the authenticated catalog',
        'CODEX_MODEL_UNAVAILABLE',
      );
    }
    if (!catalogEntry.supportedReasoningEfforts.includes(selected.effort)) {
      throw processError(
        'Codex reasoning effort is unavailable for the selected model',
        'CODEX_EFFORT_UNAVAILABLE',
      );
    }
    return selected;
  }

  _withSettingsGate(operation) {
    const run = this.settingsGate
      .catch(() => {})
      .then(operation);
    this.settingsGate = run.catch(() => {});
    return run;
  }

  _closeSettingsAdmission() {
    // Closing admission must be observable by a turn start that currently
    // holds the gate so interruption can cancel it before transport dispatch.
    this.settingsAdmissionClosed = true;
  }

  send(prompt, {
    timeoutMs = this.turnTimeoutMs,
    maxTurnMs = this.turnTimeoutMs,
    context = {},
  } = {}) {
    if (typeof prompt !== 'string' || prompt.length === 0) {
      return Promise.reject(new TypeError('CodexProcess.send: prompt required'));
    }
    const safePrompt = prompt.replace(CONTROL_CHAR_RE, '');
    if (safePrompt.length !== prompt.length) {
      this.emit('prompt-sanitized', {
        stripped: prompt.length - safePrompt.length,
        source: 'send',
      });
      prompt = safePrompt;
    }
    if (prompt.length === 0) {
      return Promise.reject(new TypeError(
        'CodexProcess.send: prompt was empty after sanitization',
      ));
    }
    const unavailable = this._newWorkError();
    if (unavailable) return Promise.reject(unavailable);
    if (
      !Number.isSafeInteger(timeoutMs)
      || timeoutMs < 1
      || !Number.isSafeInteger(maxTurnMs)
      || maxTurnMs < 1
    ) {
      return Promise.reject(new TypeError('CodexProcess.send: invalid timeout'));
    }

    this.lastUsedTs = Date.now();
    const pending = {
      prompt,
      context,
      timeoutMs: Math.min(timeoutMs, maxTurnMs),
      maxTurnMs,
      clientUserMessageId: nonEmptyString(
        this.clientUserMessageIdFactory(),
        'generated clientUserMessageId',
      ),
      attemptId: boundedOpaqueId(
        this.mutationAttemptIdFactory(),
        'mutation attemptId',
      ),
      turnId: null,
      responseSeen: false,
      startedSeen: false,
      startDeliveryState: 'queued',
      startResponseOutcome: null,
      startCancellationRequested: false,
      startPreparationDisposition: makeDeferred(),
      startDisposition: makeDeferred(),
      terminal: null,
      terminalDeferred: makeDeferred(),
      turnReady: makeDeferred(),
      streamText: '',
      streamTextBytes: 0,
      uncheckpointedDeltaBytes: 0,
      deltaCheckpointObserved: false,
      lastStreamItemId: null,
      itemText: new Map(),
      completedItemText: new Map(),
      itemIds: new Set(),
      firstStreamFired: false,
      hadSideEffects: false,
      providerError: null,
      providerErrorCode: null,
      providerErrorHttpStatus: null,
      providerErrorResetsAt: null,
      startedAt: null,
      deadlineAt: null,
      settled: false,
      cancelled: false,
      resolve: null,
      reject: null,
      promise: null,
    };
    pending.promise = new Promise((resolve, reject) => {
      pending.resolve = resolve;
      pending.reject = reject;
    });
    pending.promise.catch(() => {});
    this.pendingQueue.push(pending);

    const waitingCount = this.pendingQueue.length - (this.current ? 1 : 0);
    if (waitingCount > this.queueCap) {
      this.pendingQueue.pop();
      const error = processError(
        `Codex send queue is full (cap ${this.queueCap})`,
        'QUEUE_OVERFLOW',
      );
      error.context = context;
      pending.settled = true;
      pending.reject(error);
      this.emit('queue-drop', pending);
      return pending.promise;
    }
    this._advanceActivityEpoch();
    this._pump();
    return pending.promise;
  }

  _pump() {
    if (
      this.current
      || this.closed
      || [
        'Quiescing',
        'Stopped',
        'ContainmentFailed',
        'FailedAmbiguous',
        'RecoveryConflict',
        'DurabilityBlocked',
        'Settling',
        'BackgroundWorking',
        'BackgroundSettling',
      ]
        .includes(this.state)
    ) return;
    const pending = this.pendingQueue[0];
    if (!pending) {
      this.inFlight = false;
      if (this.state !== 'BackgroundWorking') this.state = 'Idle';
      this.emit('idle');
      return;
    }
    this.current = pending;
    this.inFlight = true;
    pending.startDeliveryState = 'attesting';
    pending.startedAt = Date.now();
    pending.deadlineAt = pending.startedAt + pending.maxTurnMs;
    this.state = 'StartingTurn';
    try {
      pending.context?.onActivate?.();
    } catch (error) {
      this.logger.error?.(`[${this.label}] onActivate: ${error.message}`);
    }
    void this._runTurn(pending);
  }

  async _runTurn(pending) {
    const lifecycle = this._captureLifecycle();
    try {
      const responseTurnId = await this._withSettingsGate(async () => {
        if (this.settingsAdmissionClosed || this.state === 'Quiescing') {
          throw processError(
            'Codex turn start was cancelled before admission',
            'CODEX_RPC_NOT_SENT',
          );
        }
        const admittedSettings = this.desiredSettings;
        pending.admittedSettings = admittedSettings;
        this.admittingTurnSettings = admittedSettings;
        this.provisionalAttachmentModel = null;
        const params = {
          threadId: this.providerSessionId,
          input: [{ type: 'text', text: pending.prompt }],
          clientUserMessageId: pending.clientUserMessageId,
          model: admittedSettings.model,
          effort: admittedSettings.effort,
        };
        try {
          try {
            await this.staticPolicyAttestor(this.client);
          } catch (cause) {
            const error = processError(
              'Codex static policy changed before turn dispatch',
              cause?.code ?? 'CODEX_STATIC_PROFILE_MISMATCH',
              { cause },
            );
            error.deliveryState = 'not-sent';
            throw error;
          }
          // A long-lived session must not drift between attachment and its
          // next turn, so trust is re-proven for every turn.
          try {
            await this._verifyHookTrust();
          } catch (cause) {
            cause.deliveryState = 'not-sent';
            throw cause;
          }
          const assertTurnStartAdmission = () => {
            if (
              pending.startCancellationRequested
              || this.settingsAdmissionClosed
              || this.state === 'Quiescing'
            ) {
              if (pending.turnId) return;
              throw processError(
                'Codex turn start was cancelled before dispatch',
                'CODEX_RPC_NOT_SENT',
              );
            }
            this._assertLifecycle(lifecycle);
          };
          assertTurnStartAdmission();
          pending.startDeliveryState = 'preparing';
          const result = await this._mutation('turn/start', params, {
            source: pending.context?.sourceMsgId ?? null,
            clientUserMessageId: pending.clientUserMessageId,
            attemptId: pending.attemptId,
            timeoutMs: this._remainingTurnBudget(pending),
            onDeliveryState: (deliveryState, outcome = null) => {
              pending.startDeliveryState = deliveryState;
              if (deliveryState === 'response-observed') {
                pending.startResponseOutcome = outcome;
              }
            },
            onPreparationDisposition: (disposition) => {
              pending.startPreparationDisposition.resolve(disposition);
            },
            assertCanWrite: assertTurnStartAdmission,
            assertCanCommit: assertTurnStartAdmission,
          });
          this._assertLifecycle(lifecycle);
          const turnId = result?.turn?.id;
          if (!turnId) {
            throw await this._runtimeProtocolFault(
              'turn-start-response-missing-id',
              'Codex turn/start response omitted its turn ID',
            );
          }
          if (pending.turnId && pending.turnId !== turnId) {
            throw await this._runtimeProtocolFault(
              'turn-start-id-mismatch',
              'Codex turn/start response disagreed with turn/started',
            );
          }
          await this._checkpoint('turn-accepted', {
            ...this._turnDetail(pending),
            turnId,
            model: admittedSettings.model,
            effort: admittedSettings.effort,
          });
          this._assertLifecycle(lifecycle);
          this.lastAcceptedTurnSettings = admittedSettings;
          this.activeTurnSettings = admittedSettings;
          return turnId;
        } finally {
          if (this.admittingTurnSettings === admittedSettings) {
            this.admittingTurnSettings = null;
          }
        }
      });
      this._assertLifecycle(lifecycle);
      pending.turnId = responseTurnId;
      pending.responseSeen = true;
      pending.startDeliveryState = 'accepted';
      this.activeTurnId = responseTurnId;
      this.lastTurnId = responseTurnId;
      pending.startDisposition.resolve({
        kind: 'accepted',
        turnId: responseTurnId,
      });
      if (pending.startedSeen) pending.turnReady.resolve(responseTurnId);
      await timeout(
        pending.turnReady.promise,
        Math.min(
          this.turnStartTimeoutMs,
          this._remainingTurnBudget(pending),
        ),
        'Codex turn/started notification was not observed',
        'CODEX_TURN_START_TIMEOUT',
      );
      this._assertLifecycle(lifecycle);
      if (this.state === 'StartingTurn') {
        this.state = 'Active';
      }

      const terminal = await timeout(
        pending.terminalDeferred.promise,
        Math.min(pending.timeoutMs, this._remainingTurnBudget(pending)),
        'Codex turn did not reach a terminal state',
        'CODEX_TURN_TIMEOUT',
      );
      this._assertLifecycle(lifecycle);
      if (pending.settled) return;
      try {
        await this._refreshBackgroundState(pending, lifecycle);
        this._assertLifecycle(lifecycle);
      } catch (error) {
        if (this.state !== 'ContainmentFailed') {
          await this._enterContainment(
            'background-probe-failed',
            error,
            pending,
          );
        }
        throw error;
      }
      this._assertLifecycle(lifecycle);
      this._resolveTurn(pending, terminal);
    } catch (error) {
      this._resolveStartDispositionFromError(pending, error);
      if (pending.settled) return;
      if (
        this.state === 'ContainmentFailed'
        || this.state === 'DurabilityBlocked'
        || this.state === 'FailedAmbiguous'
      ) {
        const durability = this._durabilityFailure(error);
        const rejection = (
          error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
          || durability
        )
          ? processError(
            'Codex durability checkpoint failed after dispatch',
            'CODEX_DURABILITY_FAILED',
            { cause: error },
          )
          : this._lifecycleFenceError();
        this._rejectPending(pending, rejection);
        return;
      }
      const normalized = await this._classifyTurnFailure(error, pending);
      this._rejectPending(pending, normalized);
    } finally {
      this._finishPending(pending);
    }
  }

  _remainingTurnBudget(pending) {
    const remaining = (pending.deadlineAt ?? Date.now()) - Date.now();
    if (remaining < 1) {
      throw processError(
        'Codex turn exceeded its activation deadline',
        'CODEX_TURN_TIMEOUT',
      );
    }
    return remaining;
  }

  _resolveStartAsNotStarted(pending) {
    pending.startDeliveryState = 'definitely-not-sent';
    pending.startPreparationDisposition.resolve({ kind: 'not-started' });
    pending.startDisposition.resolve({ kind: 'not-started' });
  }

  _resolveStartDispositionFromError(pending, error) {
    if (pending.startDeliveryState === 'accepted') return;
    const durability = this._durabilityFailure(error);
    if (
      pending.startDeliveryState === 'queued'
      || pending.startDeliveryState === 'attesting'
    ) {
      this._resolveStartAsNotStarted(pending);
      return;
    }
    if (pending.startDeliveryState === 'checkpoint-not-committed') {
      const disposition = {
        kind: 'checkpoint-not-committed',
        cause: durability ?? error,
      };
      pending.startDisposition.resolve(disposition);
      return;
    }
    if (pending.startDeliveryState === 'checkpoint-unknown') {
      const disposition = {
        kind: 'checkpoint-unknown',
        cause: durability ?? error,
      };
      pending.startDisposition.resolve(disposition);
      return;
    }
    if (
      error?.code === 'CODEX_RPC_NOT_SENT'
      || durability?.deliveryState === 'not-sent'
    ) {
      if (
        pending.startDeliveryState === 'prepared'
        || pending.startDeliveryState === 'write-checkpointing'
      ) {
        pending.startDisposition.resolve({ kind: 'checkpoint-committed' });
        return;
      }
      this._resolveStartAsNotStarted(pending);
      return;
    }
    if (
      error?.code === 'CODEX_RPC_OUTCOME_UNKNOWN'
      || error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
      || durability?.deliveryState === 'ambiguous'
      || pending.startDeliveryState === 'write-attempted'
      || pending.startDeliveryState === 'response-observed'
    ) {
      pending.startDeliveryState = 'outcome-unknown';
      pending.startDisposition.resolve({ kind: 'outcome-unknown' });
      return;
    }
    this._resolveStartAsNotStarted(pending);
  }

  async _resolveInterruptStartDisposition(
    pending,
    controlDeadline,
    lifecycle,
  ) {
    if (
      pending.startDeliveryState === 'queued'
      || pending.startDeliveryState === 'attesting'
      || pending.startDeliveryState === 'definitely-not-sent'
    ) {
      return { kind: 'not-started' };
    }
    const waitMs = Math.max(
      1,
      Math.min(this.turnStartTimeoutMs, controlDeadline - Date.now()),
    );
    if (
      pending.startDeliveryState === 'preparing'
      || pending.startDeliveryState === 'checkpoint-not-committed'
      || pending.startDeliveryState === 'checkpoint-unknown'
    ) {
      try {
        return await timeout(
          pending.startPreparationDisposition.promise,
          waitMs,
          'Codex turn preparation disposition was not observed before interruption',
          'CODEX_TURN_START_TIMEOUT',
        );
      } catch (error) {
        return { kind: 'checkpoint-unknown', cause: error };
      }
    }
    if (pending.startDeliveryState === 'prepared') {
      return { kind: 'checkpoint-committed' };
    }
    if (
      pending.startDeliveryState === 'write-checkpointing'
      || pending.startDeliveryState === 'write-attempted'
      || pending.startDeliveryState === 'response-observed'
      || pending.startDeliveryState === 'outcome-unknown'
    ) {
      try {
        const disposition = await timeout(
          pending.startDisposition.promise,
          waitMs,
          'Codex turn start disposition was not observed before interruption',
          'CODEX_TURN_START_TIMEOUT',
        );
        this._assertLifecycle(lifecycle);
        return disposition;
      } catch (error) {
        return { kind: 'checkpoint-unknown', cause: error };
      }
    }
    if (pending.startDeliveryState === 'accepted') {
      return { kind: 'accepted', turnId: pending.turnId };
    }
    return { kind: pending.startDeliveryState };
  }

  async _classifyTurnFailure(error, pending) {
    const durability = this._durabilityFailure(error);
    if (durability?.deliveryState === 'not-sent') {
      this._blockDurability(durability, pending);
      return processError(
        'Codex durability checkpoint failed before dispatch',
        'CODEX_DURABILITY_FAILED',
        { cause: durability },
      );
    }
    if (pending.startCancellationRequested && error?.code === 'CODEX_RPC_NOT_SENT') {
      return processError('Codex turn start was interrupted', 'INTERRUPTED', {
        cause: error,
      });
    }
    if (error?.code === 'CODEX_RPC_NOT_SENT') return error;
    if (
      (
        error?.code === 'CODEX_TURN_TIMEOUT'
        || error?.code === 'CODEX_TURN_START_TIMEOUT'
      )
      && pending.responseSeen
    ) {
      try {
        await this.interrupt('timeout');
      } catch (interruptError) {
        if (this.state !== 'ContainmentFailed') {
          await this._enterContainment(
            'turn-timeout-cleanup-failed',
            interruptError,
            pending,
          );
        }
      }
      return error;
    }
    if (
      error?.code === 'CODEX_RPC_OUTCOME_UNKNOWN'
      || error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
      || (
        error?.code === 'CODEX_RPC_ERROR'
        && pending.startResponseOutcome === 'error'
      )
      || (
        error?.code === 'CODEX_DURABILITY_FAILED'
        && error.deliveryState !== 'not-sent'
      )
    ) {
      const durability = error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
        || error?.code === 'CODEX_DURABILITY_FAILED';
      await this._enterFailedAmbiguous(
        durability ? 'durability-failed-after-dispatch' : 'turn-start-outcome-unknown',
        error,
        pending,
      );
      return durability
        ? processError(
          'Codex durability checkpoint failed after dispatch',
          'CODEX_DURABILITY_FAILED',
          { cause: error },
        )
        : error;
    }
    if (this.state === 'ContainmentFailed') return error;
    return error;
  }

  _recordProviderErrorDetails(pending, error) {
    if (!pending || !error || typeof error !== 'object') return;
    const info = error.codexErrorInfo;
    let code = null;
    let httpStatus = null;
    if (typeof info === 'string' && info.length > 0) {
      code = validateProviderErrorCode(info);
    } else if (info && typeof info === 'object' && !Array.isArray(info)) {
      if (Object.hasOwn(info, 'kind') && typeof info.kind === 'string' && info.kind.length > 0) {
        code = validateProviderErrorCode(info.kind);
        if (
          Object.hasOwn(info, 'httpStatusCode')
          && Number.isSafeInteger(info.httpStatusCode)
          && info.httpStatusCode >= 0
          && info.httpStatusCode <= 65_535
        ) {
          httpStatus = info.httpStatusCode;
        }
      } else {
        const keys = Object.keys(info);
        if (keys.length === 1) {
          code = validateProviderErrorCode(keys[0]);
          const inner = info[keys[0]];
          if (
            inner
            && typeof inner === 'object'
            && !Array.isArray(inner)
            && Object.hasOwn(inner, 'httpStatusCode')
            && Number.isSafeInteger(inner.httpStatusCode)
            && inner.httpStatusCode >= 0
            && inner.httpStatusCode <= 65_535
          ) {
            httpStatus = inner.httpStatusCode;
          }
        }
      }
    } else if (Object.hasOwn(error, 'code') && typeof error.code === 'string' && error.code.length > 0) {
      code = validateProviderErrorCode(error.code);
    }
    if (code != null) pending.providerErrorCode = code;
    if (httpStatus != null) pending.providerErrorHttpStatus = httpStatus;
    const resetsAt = validateProviderResetsAt(Object.hasOwn(error, 'resetsAt') ? error.resetsAt : null);
    if (resetsAt != null) {
      pending.providerErrorResetsAt = resetsAt;
    }
  }

  _resolveTurn(pending, terminal) {
    const status = terminal.status;
    const text = this._finalTurnText(pending);
    const duration = Math.max(0, Date.now() - pending.startedAt);
    const result = {
      runtime: 'codex',
      backend: 'codex',
      text,
      sessionId: this.providerSessionId,
      providerSessionId: this.providerSessionId,
      providerTurnId: pending.turnId,
      generationId: this.generationId,
      cost: 0,
      duration,
      error: status === 'completed' ? null : status,
      ...(status === 'failed' ? {
        providerErrorCode: pending.providerErrorCode ?? null,
        ...(pending.providerErrorHttpStatus != null
          ? { providerErrorHttpStatus: pending.providerErrorHttpStatus }
          : {}),
        ...(pending.providerErrorResetsAt != null
          ? { providerErrorResetsAt: pending.providerErrorResetsAt }
          : {}),
        replaySafe: !pending.hadSideEffects,
      } : {}),
      metrics: {
        inputTokens: null,
        outputTokens: null,
        cacheCreationTokens: null,
        cacheReadTokens: null,
        numAssistantMessages: pending.completedItemText.size,
        numToolUses: 0,
        resultSubtype: status === 'completed' ? 'success' : status,
      },
    };
    Object.defineProperty(result, 'attemptId', {
      value: boundedOpaqueId(pending.attemptId, 'mutation attemptId'),
      enumerable: true,
    });
    this.emit('result', {
      subtype: result.metrics.resultSubtype,
      session_id: this.providerSessionId,
      turn_id: pending.turnId,
      generation_id: this.generationId,
    }, pending);
    this._settlePending(pending, 'resolve', result);
  }

  _finalTurnText(pending) {
    const completed = [...pending.completedItemText.values()]
      .filter(Boolean)
      .join('\n\n');
    return completed || pending.streamText;
  }

  _finishPending(pending) {
    const index = this.pendingQueue.indexOf(pending);
    if (index !== -1) this.pendingQueue.splice(index, 1);
    if (this.current === pending) this.current = null;
    if (this.activeTurnId === pending.turnId) this.activeTurnId = null;
    if (this.activeTurnSettings === pending.admittedSettings) {
      this.activeTurnSettings = null;
    }
    const backgroundOwned = (
      this.state === 'BackgroundWorking'
      || this.state === 'BackgroundSettling'
    );
    if (!backgroundOwned) this.inFlight = false;
    if (
      !this.closed
      && ![
        'Quiescing',
        'Stopped',
        'ContainmentFailed',
        'RecoveryConflict',
        'DurabilityBlocked',
        'BackgroundWorking',
        'BackgroundSettling',
      ]
        .includes(this.state)
    ) {
      this.state = 'Idle';
      this._pump();
    }
  }

  steerTurn(text, { context = {} } = {}) {
    if (
      typeof text === 'string'
      && Buffer.byteLength(text) > this.maxSteerTextBytes
    ) {
      return Promise.resolve({
        outcome: 'unavailable',
        reason: 'input-too-large',
      });
    }
    if (this.pendingSteerCount >= this.maxPendingSteers) {
      return Promise.reject(processError(
        'Codex steer queue is full',
        'CODEX_STEER_QUEUE_OVERFLOW',
      ));
    }
    this._advanceActivityEpoch();
    this.pendingSteerCount += 1;
    const operation = this.steerChain.then(
      () => this._steerTurn(text, context),
      () => this._steerTurn(text, context),
    );
    const tracked = operation.finally(() => {
      this.pendingSteerCount -= 1;
    });
    this.steerChain = tracked.catch(() => {});
    return tracked;
  }

  async _steerTurn(text, context) {
    const lifecycle = this._captureLifecycle();
    if (typeof text !== 'string' || text.length === 0) {
      return { outcome: 'unavailable', reason: 'empty-input' };
    }
    const unavailableReason = this._steerUnavailableReason();
    if (unavailableReason) {
      return { outcome: 'unavailable', reason: unavailableReason };
    }

    let turnId = this.activeTurnId;
    const pending = this.current;
    if (pending && this.state === 'StartingTurn') {
      try {
        turnId = await timeout(
          pending.turnReady.promise,
          Math.min(
            this.turnStartTimeoutMs,
            this._remainingTurnBudget(pending),
          ),
          'Codex turn ID was not observed before steering',
          'CODEX_TURN_START_TIMEOUT',
        );
        this._assertLifecycle(lifecycle);
      } catch (error) {
        if (this.state === 'ContainmentFailed') throw error;
        return { outcome: 'unavailable', reason: 'turn-start-pending' };
      }
    }
    if (!turnId || !this.current || this.current.terminal) {
      return {
        outcome: 'queueable-not-active',
        turnId: turnId ?? this.lastTurnId,
      };
    }

    const clientUserMessageId = nonEmptyString(
      this.clientUserMessageIdFactory(),
      'generated clientUserMessageId',
    );
    const attemptId = boundedOpaqueId(
      this.mutationAttemptIdFactory(),
      'mutation attemptId',
    );
    const targetAttemptId = boundedOpaqueId(
      pending.attemptId,
      'target mutation attemptId',
    );
    try {
      const result = await this._mutation('turn/steer', {
        threadId: this.providerSessionId,
        expectedTurnId: turnId,
        input: [{ type: 'text', text }],
        clientUserMessageId,
      }, {
        source: context?.sourceMsgId ?? null,
        clientUserMessageId,
        turnId,
        attemptId,
        timeoutMs: this._remainingTurnBudget(pending),
        assertCanWrite: () => {
          const reason = this._steerUnavailableReason();
          if (reason) {
            throw processError(
              `Codex steering became unavailable: ${reason}`,
              'CODEX_RPC_NOT_SENT',
            );
          }
        },
      });
      this._assertLifecycle(lifecycle);
      if (result.turnId !== turnId) {
        throw await this._runtimeProtocolFault(
          'steer-turn-id-mismatch',
          'Codex turn/steer acknowledged a different turn',
        );
      }
      if (this.current?.turnId === turnId) {
        this.current.hadSideEffects = true;
      }
      await this._checkpoint('turn-steer-accepted', {
        threadId: this.providerSessionId,
        turnId,
        source: context?.sourceMsgId ?? null,
        clientUserMessageId,
        attemptId,
      });
      this._assertLifecycle(lifecycle);
      return Object.freeze({
        outcome: 'accepted',
        turnId: boundedOpaqueId(turnId, 'turnId'),
        generationId: this.generationId,
        attemptId,
        targetAttemptId,
      });
    } catch (error) {
      const durabilityFailure = this._durabilityFailure(error);
      if (durabilityFailure?.deliveryState === 'not-sent') {
        this._blockDurability(durabilityFailure, this.current);
        throw processError(
          'Codex durability checkpoint failed before steering dispatch',
          'CODEX_DURABILITY_FAILED',
          { cause: durabilityFailure },
        );
      }
      if (
        error?.code === 'CODEX_RPC_ERROR'
        && error.rpcMessage === 'no active turn to steer'
      ) {
        return { outcome: 'queueable-not-active', turnId };
      }
      if (
        error?.code === 'CODEX_RPC_NOT_SENT'
        && !this._steerUnavailableReason()
      ) {
        return { outcome: 'queueable-not-active', turnId };
      }
      if (
        error?.code === 'CODEX_RPC_OUTCOME_UNKNOWN'
        || error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
        || error?.code === 'CODEX_DURABILITY_FAILED'
        || error?.code === 'CODEX_RPC_ERROR'
      ) {
        const reason = error.code === 'CODEX_RPC_OUTCOME_UNKNOWN'
          ? 'steer-outcome-unknown'
          : error.code === 'CODEX_RPC_ERROR'
            ? 'steer-rpc-error-unclassified'
            : 'durability-failed-after-dispatch';
        await this._enterFailedAmbiguous(
          reason,
          error,
        );
        if (
          error.code === 'CODEX_RPC_CHECKPOINT_FAILED'
          || error.code === 'CODEX_DURABILITY_FAILED'
        ) {
          throw processError(
            'Codex durability checkpoint failed after steering dispatch',
            'CODEX_DURABILITY_FAILED',
            { cause: error },
          );
        }
      }
      throw error;
    }
  }

  async interrupt(reason = 'interrupt') {
    if (this.interruptPromise) return this.interruptPromise;
    const interruptionReason = boundedOpaqueId(reason, 'interruption reason');
    this.interruptPromise = this._interrupt(interruptionReason);
    return this.interruptPromise;
  }

  async _interrupt(interruptionReason, controlDeadlineOverride = null) {
    if (this.closed) return false;
    if (this.state === 'ContainmentFailed') {
      throw processError(
        'Codex generation is containment-failed',
        'CODEX_CONTAINMENT_FAILED',
      );
    }
    if (this.state === 'FailedAmbiguous') {
      throw processError(
        'Codex generation has an ambiguous mutation outcome',
        'CODEX_RPC_OUTCOME_UNKNOWN',
      );
    }
    if (this.state === 'RecoveryConflict') {
      return false;
    }
    this._closeSettingsAdmission();
    const priorState = this.state;
    this._clearBackgroundWatchdog();
    const backgroundSettlement = this.backgroundSettlementPromise;
    const pending = this.current;
    let backgroundOwnership = null;
    if (
      priorState === 'BackgroundWorking'
      || priorState === 'BackgroundSettling'
    ) {
      try {
        backgroundOwnership = this._requireBackgroundOwner();
      } catch (error) {
        await this._enterContainment(
          'background-ownership-unknown',
          error,
        );
        throw error;
      }
    }
    const controlDeadline = controlDeadlineOverride
      ?? pending?.deadlineAt
      ?? backgroundOwnership?.owner.deadlineAt
      ?? (Date.now() + this.interruptTimeoutMs + this.cleanupTimeoutMs);
    let turnId = this.activeTurnId
      ?? pending?.turnId
      ?? backgroundOwnership?.owner.turnId
      ?? null;
    if (pending && priorState === 'StartingTurn') {
      pending.startCancellationRequested = true;
    }
    this.state = 'Quiescing';
    const lifecycle = this._captureLifecycle();
    this._drainWaiting('INTERRUPTED', interruptionReason);
    await this.steerChain;
    this._assertLifecycle(lifecycle);
    await this._flushPendingCancellations();
    this._assertLifecycle(lifecycle);
    if (backgroundSettlement) {
      await backgroundSettlement;
      this._assertLifecycle(lifecycle);
    }
    let interruptEventEmitted = false;
    if (pending && priorState === 'StartingTurn') {
      const disposition = await this._resolveInterruptStartDisposition(
        pending,
        controlDeadline,
        lifecycle,
      );
      if (disposition.kind === 'accepted') {
        turnId = disposition.turnId ?? pending.turnId;
      } else if (disposition.kind === 'not-started') {
        turnId = null;
        const cancelled = processError(
          'Codex turn start was interrupted before preparation',
          'INTERRUPTED',
        );
        pending.cancelled = true;
        this._rejectPending(pending, cancelled);
        this._finishPending(pending);
      } else if (disposition.kind === 'checkpoint-committed') {
        turnId = null;
        try {
          await this._checkpoint('active-start-cancelled', {
            ...this._turnDetail(pending),
            method: 'turn/start',
            attemptId: pending.attemptId,
            deliveryState: 'definitely-not-sent',
            reason: interruptionReason,
          });
          this._assertLifecycle(lifecycle);
        } catch (error) {
          pending.cancelled = true;
          this._blockDurability(error);
          throw processError(
            'Codex active-start cancellation was not durable',
            'CODEX_DURABILITY_FAILED',
            { cause: error },
          );
        }
        const cancelled = processError(
          'Codex turn start was interrupted before dispatch',
          'INTERRUPTED',
        );
        pending.cancelled = true;
        this._rejectPending(pending, cancelled);
        this._finishPending(pending);
      } else if (disposition.kind === 'checkpoint-not-committed') {
        const cause = disposition.cause ?? processError(
          'Codex turn preparation was rejected without a committed attempt',
          'CODEX_DURABILITY_FAILED',
        );
        this._blockDurability(cause, pending);
        throw processError(
          'Codex turn preparation was not durably committed',
          'CODEX_DURABILITY_FAILED',
          { cause },
        );
      } else {
        const error = disposition.cause ?? processError(
          'Codex turn start delivery outcome is unknown',
          'CODEX_RPC_OUTCOME_UNKNOWN',
        );
        await this._enterFailedAmbiguous(
          'interrupt-turn-start-outcome-unknown',
          error,
          pending,
        );
        throw error;
      }
    }

    try {
      const cleanupProof = this.backgroundCleanupProof;
      const reuseBackgroundCleanup = (
        cleanupProof?.turnId != null
        && cleanupProof.turnId === turnId
        && cleanupProof.deadlineAt === backgroundOwnership?.owner.deadlineAt
      );
      let terminal = pending?.terminal
        ?? (
          this.lastTerminal?.turnId === turnId
            ? this.lastTerminal
            : null
        );
      if (turnId && !terminal) {
        try {
          await this._mutation('turn/interrupt', {
            threadId: this.providerSessionId,
            turnId,
          }, {
            source: pending?.context?.sourceMsgId ?? null,
            turnId,
            timeoutMs: Math.max(1, controlDeadline - Date.now()),
          });
          this._assertLifecycle(lifecycle);
          this.emit('interrupt-applied', {
            backend: this.backend,
            generationId: this.generationId,
            turnId,
          });
          interruptEventEmitted = true;
        } catch (error) {
          const naturalRace = (
            error?.code === 'CODEX_RPC_ERROR'
            && error.rpcMessage === 'no active turn to interrupt'
          );
          if (!naturalRace) throw error;
        }
        terminal = pending?.terminal ?? await timeout(
          pending.terminalDeferred.promise,
          Math.max(
            1,
            Math.min(this.interruptTimeoutMs, controlDeadline - Date.now()),
          ),
          'Codex interrupted turn did not reach an exact terminal state',
          'CODEX_INTERRUPT_TIMEOUT',
        );
        this._assertLifecycle(lifecycle);
      }
      if (turnId) {
        if (!terminal || terminal.turnId !== turnId) {
          throw processError(
            'Codex interruption did not reconcile the exact turn',
            'CODEX_INTERRUPT_UNMATCHED',
          );
        }
        if (reuseBackgroundCleanup) {
          await this._checkpoint('stop-background-cleanup-reused', {
            threadId: this.providerSessionId,
            turnId,
            terminalStatus: cleanupProof.terminalStatus,
          });
        } else {
          await this._checkpoint('stop-terminal-reconciled', {
            threadId: this.providerSessionId,
            turnId,
            terminalStatus: terminal.status,
          });
        }
        this._assertLifecycle(lifecycle);
      }

      if (!reuseBackgroundCleanup) {
        await this._mutation('thread/backgroundTerminals/clean', {
          threadId: this.providerSessionId,
        }, {
          source: null,
          turnId,
          timeoutMs: Math.max(1, controlDeadline - Date.now()),
        });
        this._assertLifecycle(lifecycle);
        await this._checkpoint('stop-clean-accepted', {
          threadId: this.providerSessionId,
          turnId,
        });
        this._assertLifecycle(lifecycle);
        await this._waitForFreshEmptyRegistry(controlDeadline, lifecycle);
        this._assertLifecycle(lifecycle);
        await this._checkpoint('stop-empty-registry-observed', {
          threadId: this.providerSessionId,
          turnId,
        });
        this._assertLifecycle(lifecycle);
      }
      if (!interruptEventEmitted) {
        this.emit('interrupt-applied', {
          backend: this.backend,
          generationId: this.generationId,
          turnId,
        });
      }
      this.backgroundOwner = null;
      this.state = 'Stopped';
      this.inFlight = false;
      this.emit('codex-settled', this._lifecyclePayload('stopped', {
        turnId,
        terminalStatus: terminal?.status ?? null,
        trackedTerminalCleanupAccepted: true,
        freshRegistryObservedEmpty: true,
      }));
      return true;
    } catch (error) {
      if (
        this.state !== 'ContainmentFailed'
        && this.state !== 'DurabilityBlocked'
      ) {
        await this._enterContainment(
          error?.code === 'CODEX_DURABILITY_FAILED'
            || error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
            ? 'stop-checkpoint-failed'
            : 'stop-cleanup-failed',
          error,
        );
      }
      if (error?.code === 'CODEX_RPC_CHECKPOINT_FAILED') {
        throw processError(
          'Codex durability checkpoint failed during stop',
          'CODEX_DURABILITY_FAILED',
          { cause: error },
        );
      }
      throw error;
    }
  }

  async _waitForFreshEmptyRegistry(
    deadline = Date.now() + this.cleanupTimeoutMs,
    lifecycle = this._captureLifecycle(),
  ) {
    do {
      const page = await this.client.request(
        'thread/backgroundTerminals/list',
        { threadId: this.providerSessionId, limit: 100 },
        { timeoutMs: Math.max(1, deadline - Date.now()) },
      );
      this._assertLifecycle(lifecycle);
      if (page.count === 0 && page.nextCursor == null) return;
      if (Date.now() >= deadline) break;
      await delay(Math.min(this.cleanupPollMs, deadline - Date.now()));
      this._assertLifecycle(lifecycle);
    } while (Date.now() < deadline);
    throw processError(
      'Codex background terminal registry did not become freshly empty',
      'CODEX_TERMINAL_CLEANUP_TIMEOUT',
    );
  }

  async _refreshBackgroundState(pending, lifecycle) {
    if (
      this.state === 'Quiescing'
      || this.state === 'ContainmentFailed'
      || this.state === 'FailedAmbiguous'
      || this.state === 'DurabilityBlocked'
    ) return;
    if (this.state !== 'Settling' || this.current !== pending) return;
    const probeState = this.state;
    const page = await this.client.request(
      'thread/backgroundTerminals/list',
      { threadId: this.providerSessionId, limit: 100 },
      {
        timeoutMs: Math.max(1, this._remainingTurnBudget(pending)),
      },
    );
    this._assertLifecycle(lifecycle);
    if (this.state !== probeState || this.current !== pending) return;
    if (page.count > 0 || page.nextCursor != null) {
      this._bindBackgroundOwnerFromPending(pending);
      this._activateBackgroundOwnership();
      this._armBackgroundWatchdog();
      if (this.threadStatusType === 'idle') {
        this._scheduleBackgroundSettlement();
      }
    }
  }

  _activateBackgroundOwnership() {
    this._requireBackgroundOwner();
    if (!this.hasActiveBackgroundWork()) {
      this._advanceActivityEpoch();
      this.state = 'BackgroundWorking';
    }
  }

  _backgroundOwnershipError(message) {
    return processError(message, 'CODEX_BACKGROUND_OWNERSHIP_UNKNOWN');
  }

  _ownerFromTerminal(terminal, { requireLive = false } = {}) {
    if (
      !terminal
      || !Number.isSafeInteger(terminal.deadlineAt)
      || terminal.deadlineAt < 1
      || !['completed', 'interrupted', 'failed'].includes(terminal.status)
      || (requireLive && terminal.deadlineAt <= Date.now())
    ) {
      throw this._backgroundOwnershipError(
        'Codex background work had no exact live terminal owner',
      );
    }
    let turnId;
    try {
      turnId = boundedOpaqueId(terminal.turnId, 'background owner turnId');
    } catch {
      throw this._backgroundOwnershipError(
        'Codex background work had no exact live terminal owner',
      );
    }
    return Object.freeze({
      turnId,
      deadlineAt: terminal.deadlineAt,
    });
  }

  _bindBackgroundOwner(terminal, options = {}) {
    const owner = this._ownerFromTerminal(terminal, options);
    if (this.backgroundOwner) {
      if (
        !Object.isFrozen(this.backgroundOwner)
        || this.backgroundOwner.turnId !== owner.turnId
        || this.backgroundOwner.deadlineAt !== owner.deadlineAt
      ) {
        throw this._backgroundOwnershipError(
          'Codex background owner changed before cleanup',
        );
      }
      return this.backgroundOwner;
    }
    this.backgroundCleanupProof = null;
    this.backgroundOwner = owner;
    return owner;
  }

  _bindBackgroundOwnerFromPending(pending) {
    const terminal = pending?.terminal;
    if (
      pending !== this.current
      || !terminal
      || terminal !== this.lastTerminal
      || terminal.turnId !== pending.turnId
      || terminal.deadlineAt !== pending.deadlineAt
    ) {
      throw this._backgroundOwnershipError(
        'Codex background registry had no exact pending terminal owner',
      );
    }
    return this._bindBackgroundOwner(terminal);
  }

  _captureBackgroundPromotionCandidate() {
    const terminal = this.lastTerminal;
    if (!terminal) return null;
    return Object.freeze({
      terminal,
      turnId: terminal.turnId,
      status: terminal.status,
      deadlineAt: terminal.deadlineAt,
    });
  }

  _promoteBackgroundCandidateToOwner(admission) {
    const candidate = admission?.candidate;
    const terminal = this.lastTerminal;
    if (
      !admission
      || this.activityEpoch !== admission.activityEpoch
      || this.state !== admission.state
      || this.current !== admission.current
      || !candidate
      || candidate.terminal !== terminal
      || candidate.turnId !== terminal?.turnId
      || candidate.status !== terminal?.status
      || candidate.deadlineAt !== terminal?.deadlineAt
    ) {
      throw this._backgroundOwnershipError(
        'Codex background status candidate changed before ownership',
      );
    }
    return this._bindBackgroundOwner(terminal, {
      requireLive: true,
    });
  }

  _requireBackgroundOwner() {
    const owner = this.backgroundOwner;
    const terminal = this.lastTerminal;
    if (
      !owner
      || !Object.isFrozen(owner)
      || !terminal
      || owner.turnId !== terminal.turnId
      || owner.deadlineAt !== terminal.deadlineAt
    ) {
      throw this._backgroundOwnershipError(
        'Codex background work had missing or mismatched ownership',
      );
    }
    this._ownerFromTerminal(terminal);
    return { owner, terminal };
  }

  _qualificationFenceError() {
    return processError(
      'Codex clean-restart qualification fence changed',
      'CODEX_QUALIFICATION_FENCE',
    );
  }

  _assertQualificationFence(fence, assertLease) {
    if (
      fence.lifecycleEpoch !== this.lifecycleEpoch
      || fence.generationId !== this.generationId
      || fence.activityEpoch !== this.activityEpoch
    ) {
      throw this._qualificationFenceError();
    }
    if (typeof assertLease !== 'function') return;
    try {
      if (assertLease() === false) throw this._qualificationFenceError();
    } catch (error) {
      if (
        error?.code === 'CODEX_QUALIFICATION_FENCE'
        || error?.code === 'CODEX_QUALIFICATION_LEASE_DRIFT'
      ) throw error;
      throw this._qualificationFenceError();
    }
  }

  _qualificationResult({
    outcome,
    reason,
    backgroundTerminalCount = 0,
    backgroundTerminalRegistryComplete = true,
    observedAtMs = Date.now(),
  }) {
    return Object.freeze({
      outcome,
      reason,
      generationDigest: hash('sha256', this.generationId, 'hex'),
      activityEpoch: this.activityEpoch,
      processState: PROCESS_STATES.has(this.state) ? this.state : 'unknown',
      activeTurnCount: this.current ? 1 : 0,
      pendingDeliveryCount: this.hasPendingDeliveryWork() ? 1 : 0,
      backgroundOwnerCount: this.hasActiveBackgroundWork() ? 1 : 0,
      backgroundTerminalCount,
      backgroundTerminalRegistryComplete,
      observedAtMs,
    });
  }

  async inspectCleanRestartQualification({
    expectedGenerationDigest = hash('sha256', this.generationId, 'hex'),
    expectedActivityEpoch = this.activityEpoch,
    assertLease,
  } = {}) {
    const fence = Object.freeze({
      lifecycleEpoch: this.lifecycleEpoch,
      generationId: this.generationId,
      activityEpoch: this.activityEpoch,
    });
    const generationDigest = hash('sha256', fence.generationId, 'hex');
    if (
      expectedGenerationDigest !== generationDigest
      || expectedActivityEpoch !== fence.activityEpoch
    ) {
      throw this._qualificationFenceError();
    }
    this._assertQualificationFence(fence, assertLease);

    if (this.state !== 'Idle') {
      return this._qualificationResult({
        outcome: 'mismatch',
        reason: this.current ? 'active-turn' : 'process-not-idle',
      });
    }
    if (!this.client || !this.providerSessionId) {
      return this._qualificationResult({
        outcome: 'mismatch',
        reason: 'process-not-ready',
      });
    }

    let backgroundTerminalCount = 0;
    try {
      const page = await this.client.request(
        'thread/backgroundTerminals/list',
        { threadId: this.providerSessionId, limit: 100 },
        { timeoutMs: this.cleanupTimeoutMs },
      );
      this._assertQualificationFence(fence, assertLease);
      if (
        !page
        || !Number.isSafeInteger(page.count)
        || page.count < 0
        || page.count > 100
        || (page.nextCursor != null && typeof page.nextCursor !== 'string')
      ) {
        throw processError(
          'Codex qualification returned an invalid terminal page',
          'CODEX_QUALIFICATION_FAILED',
        );
      }
      backgroundTerminalCount = page.count;
      this._assertQualificationFence(fence, assertLease);
      const observedAtMs = Date.now();
      if (page.nextCursor != null) {
        return this._qualificationResult({
          outcome: 'mismatch',
          reason: page.count > 0 ? 'background-terminals' : 'pagination-incomplete',
          backgroundTerminalCount,
          backgroundTerminalRegistryComplete: false,
          observedAtMs,
        });
      }
      if (backgroundTerminalCount > 0) {
        return this._qualificationResult({
          outcome: 'mismatch',
          reason: 'background-terminals',
          backgroundTerminalCount,
          observedAtMs,
        });
      }
      if (this.current) {
        return this._qualificationResult({
          outcome: 'mismatch',
          reason: 'active-turn',
          observedAtMs,
        });
      }
      if (this.hasPendingDeliveryWork()) {
        return this._qualificationResult({
          outcome: 'mismatch',
          reason: 'pending-delivery',
          observedAtMs,
        });
      }
      if (this.hasActiveBackgroundWork()) {
        return this._qualificationResult({
          outcome: 'mismatch',
          reason: 'background-owner',
          observedAtMs,
        });
      }
      if (this.state !== 'Idle') {
        return this._qualificationResult({
          outcome: 'mismatch',
          reason: 'process-not-idle',
          observedAtMs,
        });
      }
      return this._qualificationResult({
        outcome: 'qualified',
        reason: 'eligible',
        observedAtMs,
      });
    } catch (error) {
      if (
        error?.code === 'CODEX_QUALIFICATION_FENCE'
        || error?.code === 'CODEX_QUALIFICATION_LEASE_DRIFT'
      ) throw error;
      throw processError(
        'Codex clean-restart qualification inspection failed',
        'CODEX_QUALIFICATION_FAILED',
      );
    }
  }

  async _mutation(method, params, detail) {
    const attemptId = boundedOpaqueId(
      detail.attemptId ?? this.mutationAttemptIdFactory(),
      'mutation attemptId',
    );
    const prepared = {
      method,
      attemptId,
      threadId: params.threadId ?? this.providerSessionId,
      turnId: detail.turnId ?? params.turnId ?? params.expectedTurnId ?? null,
      source: detail.source ?? null,
      clientUserMessageId: detail.clientUserMessageId ?? null,
    };
    try {
      await this._checkpoint('request-prepared', prepared);
    } catch (error) {
      const dispositionAware = (
        typeof detail.onPreparationDisposition === 'function'
      );
      const notCommitted = (
        dispositionAware
        && error?.checkpointDisposition === 'not-committed'
      );
      const durability = processError(
        `Codex ${method} prepared checkpoint failed`,
        'CODEX_DURABILITY_FAILED',
        { cause: error },
      );
      durability.deliveryState = (
        dispositionAware && !notCommitted ? 'ambiguous' : 'not-sent'
      );
      if (dispositionAware) {
        const disposition = {
          kind: notCommitted
            ? 'checkpoint-not-committed'
            : 'checkpoint-unknown',
          cause: durability,
        };
        detail.onDeliveryState?.(disposition.kind);
        detail.onPreparationDisposition(disposition);
      }
      throw durability;
    }
    detail.onDeliveryState?.('prepared');
    detail.onPreparationDisposition?.({ kind: 'checkpoint-committed' });
    detail.assertCanWrite?.();
    return this.client.request(method, params, {
      timeoutMs: detail.timeoutMs,
      onWriteAttempted: async (transport) => {
        detail.assertCanWrite?.();
        detail.onDeliveryState?.('write-checkpointing');
        await this._transportCheckpoint(
          'request-write-attempted',
          prepared,
          transport,
          () => {
            this.stateChangingWriteCommitted = true;
            detail.onDeliveryState?.('write-attempted');
          },
          detail.assertCanCommit,
        );
      },
      onResponseObserved: async (transport) => {
        await this._transportCheckpoint(
          'request-response-observed',
          { ...prepared, outcome: transport.outcome },
          transport,
        );
        detail.onDeliveryState?.('response-observed', transport.outcome);
      },
    });
  }

  async _transportCheckpoint(
    kind,
    detail,
    transport,
    onCommitted = null,
    assertCanCommit = null,
  ) {
    transport.assertActive?.();
    const payload = this._checkpointPayload(kind, {
      ...detail,
      requestId: transport.id,
    });
    const properties = {
      signal: {
        value: transport.signal,
        enumerable: false,
      },
      assertActive: {
        value: transport.assertActive,
        enumerable: false,
      },
    };
    let writeCommitted = false;
    let commitRejection = null;
    const markWriteCommitted = () => {
      transport.assertActive?.();
      if (writeCommitted) return;
      try {
        assertCanCommit?.();
      } catch (error) {
        commitRejection = error;
        throw error;
      }
      transport.markWriteCommitted?.();
      writeCommitted = true;
      onCommitted?.();
    };
    if (kind === 'request-write-attempted') {
      properties.markWriteCommitted = {
        value: markWriteCommitted,
        enumerable: false,
      };
    }
    Object.defineProperties(payload, properties);
    try {
      await this.checkpointSink(payload);
    } catch (error) {
      if (error === commitRejection) throw error;
      const durability = processError(
        `Codex checkpoint ${kind} failed`,
        'CODEX_DURABILITY_FAILED',
        { cause: error },
      );
      durability.deliveryState = kind === 'request-write-attempted'
        ? writeCommitted ? 'ambiguous' : 'not-sent'
        : 'ambiguous';
      if (
        kind === 'request-response-observed'
        || (kind === 'request-write-attempted' && writeCommitted)
      ) {
        await this._enterFailedAmbiguous(
          kind === 'request-response-observed'
            ? 'response-checkpoint-failed-after-dispatch'
            : 'write-checkpoint-failed-after-commit',
          durability,
          this.current,
        );
      }
      throw durability;
    }
    if (kind === 'request-write-attempted') {
      markWriteCommitted();
    }
    transport.assertActive?.();
  }

  async _checkpoint(kind, detail = {}, fence = null) {
    fence?.assertActive?.();
    const payload = this._checkpointPayload(kind, detail);
    if (fence) {
      Object.defineProperties(payload, {
        signal: {
          value: fence.signal,
          enumerable: false,
        },
        assertActive: {
          value: fence.assertActive,
          enumerable: false,
        },
      });
    }
    try {
      await this.checkpointSink(payload);
    } catch (error) {
      const durability = processError(
        `Codex checkpoint ${kind} failed`,
        'CODEX_DURABILITY_FAILED',
        { cause: error },
      );
      durability.deliveryState = 'ambiguous';
      if (error?.checkpointDisposition === 'not-committed') {
        durability.checkpointDisposition = 'not-committed';
      }
      throw durability;
    }
    fence?.assertActive?.();
  }

  _checkpointPayload(kind, detail) {
    return {
      kind,
      generationId: this.generationId,
      threadId: detail.threadId ?? this.providerSessionId,
      turnId: detail.turnId ?? null,
      source: detail.source ?? null,
      clientUserMessageId: detail.clientUserMessageId ?? null,
      hostIdentity: this.hostIdentity,
      bootSessionIdentity: this.bootSessionIdentity,
      ...detail,
    };
  }

  async _handleNotification(notification) {
    const fence = {
      signal: notification?.signal,
      assertActive: notification?.assertActive,
    };
    fence.assertActive?.();
    try {
      return await this._handleNotificationWithFence(notification, fence);
    } catch (error) {
      const durability = this._durabilityFailure(error);
      if (
        durability
        && this.state !== 'ContainmentFailed'
        && this.state !== 'DurabilityBlocked'
      ) {
        await this._enterFailedAmbiguous(
          'notification-checkpoint-failed',
          durability,
        );
      }
      throw error;
    } finally {
      fence.assertActive?.();
    }
  }

  async _handleNotificationWithFence(notification, fence) {
    if (
      this.closed
      || this.state === 'Closed'
      || this.state === 'ContainmentFailed'
    ) return;
    const { method, params = {} } = notification ?? {};
    if (
      params.threadId
      && !this.providerSessionId
      && this.state === 'AttachingThread'
      && !this.attachingThreadId
    ) {
      this.attachingThreadId = params.threadId;
    }
    const ownedThreadId = this.providerSessionId ?? this.attachingThreadId;
    if (params.threadId && params.threadId !== ownedThreadId) {
      await this._notificationProtocolFault(
        'cross-thread-notification',
        'Codex emitted traffic for another provider thread',
        fence,
        {
          notificationMethod: NOTIFICATION_METHODS.has(method) ? method : null,
          observedProcessState: PROCESS_STATES.has(this.state)
            ? this.state
            : 'unknown',
        },
      );
      return;
    }
    if (method === 'thread/settings/updated') {
      try {
        this._validateAndObserveThreadPolicy(params.threadSettings);
      } catch (error) {
        await this._enterContainment(
          'thread-settings-drift',
          error,
          null,
          fence,
        );
      }
      fence.assertActive?.();
      return;
    }
    if (method === 'thread/status/changed') {
      const statusType = params.status?.type ?? null;
      const activateBackground = (
        statusType === 'active'
        && !this.current
        && this.state === 'Idle'
      );
      const backgroundCandidate = activateBackground
        ? this._captureBackgroundPromotionCandidate()
        : null;
      if (activateBackground) this._advanceActivityEpoch();
      const backgroundAdmission = activateBackground
        ? Object.freeze({
          candidate: backgroundCandidate,
          activityEpoch: this.activityEpoch,
          state: this.state,
          current: this.current,
        })
        : null;
      await this._checkpoint('thread-status-changed', {
        threadId: ownedThreadId,
        statusType,
      }, fence);
      fence.assertActive?.();
      this.threadStatusType = statusType;
      if (activateBackground) {
        try {
          this._promoteBackgroundCandidateToOwner(backgroundAdmission);
        } catch (error) {
          await this._enterContainment(
            'background-ownership-unknown',
            error,
            null,
            fence,
          );
          return;
        }
        this.state = 'BackgroundWorking';
        this._armBackgroundWatchdog();
      } else if (
        statusType === 'idle'
        && this.state === 'BackgroundWorking'
      ) {
        this._scheduleBackgroundSettlement();
      }
      fence.assertActive?.();
      return;
    }
    if (method === 'error') {
      const pending = await this._notificationPending(params.turnId, fence);
      if (!pending) return;
      await this._checkpoint('turn-error-observed', {
        ...this._turnDetail(pending),
        willRetry: params.willRetry,
      }, fence);
      if (!params.willRetry) {
        pending.providerError = 'provider-error';
        this._recordProviderErrorDetails(pending, params.error);
      }
      fence.assertActive?.();
      return;
    }
    if (method === 'turn/started') {
      const pending = this.current;
      const turnId = params.turn?.id;
      if (!pending) {
        if (!this.terminalTurnIds.has(turnId)) {
          await this._notificationProtocolFault(
            'unexpected-turn-start',
            'Codex started a turn without an owned send',
            fence,
          );
        }
        return;
      }
      if (pending.turnId && pending.turnId !== turnId) {
        throw await this._notificationProtocolFault(
          'turn-start-id-mismatch',
          'Codex turn/started disagreed with the owned turn',
          fence,
        );
      }
      await this._checkpoint('turn-started', {
        ...this._turnDetail(pending),
        turnId,
      }, fence);
      pending.turnId = turnId;
      pending.startedSeen = true;
      this.activeTurnId = turnId;
      this.lastTurnId = turnId;
      if (pending.admittedSettings) {
        this.activeTurnSettings = pending.admittedSettings;
      }
      if (pending.responseSeen) pending.turnReady.resolve(turnId);
      fence.assertActive?.();
      return;
    }
    if (method === 'item/agentMessage/delta') {
      const pending = await this._notificationPending(params.turnId, fence);
      if (!pending) return;
      if (!this._canTrackItem(pending, params.itemId)) {
        await this._notificationProtocolFault(
          'turn-item-limit-exceeded',
          'Codex turn exceeded its bounded item history',
          fence,
        );
        return;
      }
      const prior = pending.itemText.get(params.itemId) ?? '';
      const nextText = prior + params.delta;
      const deltaBytes = Buffer.byteLength(params.delta);
      const isNewItem = !pending.itemText.has(params.itemId);
      const separatorBytes = isNewItem && pending.itemText.size > 0 ? 2 : 0;
      const streamTextBytes = (
        pending.streamTextBytes
        + separatorBytes
        + deltaBytes
      );
      if (streamTextBytes > this.maxTurnTextBytes) {
        await this._notificationProtocolFault(
          'turn-text-limit-exceeded',
          'Codex turn exceeded its bounded text history',
          fence,
        );
        return;
      }
      const batchedDeltaBytes = (
        pending.uncheckpointedDeltaBytes
        + deltaBytes
      );
      if (
        !pending.deltaCheckpointObserved
        || batchedDeltaBytes >= this.streamCheckpointBytes
      ) {
        await this._checkpoint('item-delta-observed', {
          ...this._turnDetail(pending),
          itemId: params.itemId,
          deltaBytes,
          batchedDeltaBytes,
        }, fence);
        pending.deltaCheckpointObserved = true;
        pending.uncheckpointedDeltaBytes = 0;
      } else {
        pending.uncheckpointedDeltaBytes = batchedDeltaBytes;
      }
      let streamText;
      if (isNewItem) {
        streamText = pending.streamText
          + (pending.itemText.size > 0 ? '\n\n' : '')
          + params.delta;
      } else if (pending.lastStreamItemId === params.itemId) {
        streamText = pending.streamText + params.delta;
      } else {
        const nextItems = new Map(pending.itemText);
        nextItems.set(params.itemId, nextText);
        streamText = [...nextItems.values()].join('\n\n');
      }
      pending.itemIds.add(params.itemId);
      pending.itemText.set(params.itemId, nextText);
      pending.streamText = streamText;
      pending.streamTextBytes = streamTextBytes;
      if (typeof params.delta === 'string' && params.delta.length > 0) {
        pending.hadSideEffects = true;
      }
      if (isNewItem) pending.lastStreamItemId = params.itemId;
      this._fireFirstStream(pending);
      this.emit('stream-chunk', pending.streamText);
      fence.assertActive?.();
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      const pending = await this._notificationPending(params.turnId, fence);
      if (!pending) return;
      const item = params.item;
      if (!item?.id || !this._canTrackItem(pending, item.id)) {
        await this._notificationProtocolFault(
          'turn-item-limit-exceeded',
          'Codex turn exceeded its bounded item history',
          fence,
        );
        return;
      }
      let authoritative = null;
      let authoritativeIsNew = false;
      if (
        method === 'item/completed'
        && item.type === 'agentMessage'
        && typeof item.text === 'string'
      ) {
        authoritativeIsNew = !pending.itemText.has(item.id);
        const nextItems = new Map(pending.itemText);
        nextItems.set(item.id, item.text);
        authoritative = [...nextItems.values()].join('\n\n');
        if (Buffer.byteLength(authoritative) > this.maxTurnTextBytes) {
          await this._notificationProtocolFault(
            'turn-text-limit-exceeded',
            'Codex turn exceeded its bounded text history',
            fence,
          );
          return;
        }
      }
      await this._checkpoint(
        method === 'item/started' ? 'item-started' : 'item-completed',
        {
          ...this._turnDetail(pending),
          itemId: item.id,
          itemType: item.type,
        },
        fence,
      );
      pending.itemIds.add(item.id);
      if (item.type !== 'userMessage') {
        pending.hadSideEffects = true;
      }
      if (authoritative != null) {
        pending.completedItemText.set(item.id, item.text);
        pending.itemText.set(item.id, item.text);
        pending.streamTextBytes = Buffer.byteLength(authoritative);
        pending.uncheckpointedDeltaBytes = 0;
        if (authoritativeIsNew) pending.lastStreamItemId = item.id;
        if (authoritative !== pending.streamText) {
          pending.streamText = authoritative;
          this._fireFirstStream(pending);
          this.emit('stream-chunk', pending.streamText);
        }
      }
      fence.assertActive?.();
      return;
    }
    if (method === 'turn/completed') {
      const turnId = params.turn?.id;
      if (this.terminalTurnIds.has(turnId)) return;
      const pending = await this._notificationPending(turnId, fence);
      if (!pending) return;
      const status = params.turn.status;
      if (!['completed', 'interrupted', 'failed'].includes(status)) {
        throw await this._notificationProtocolFault(
          'invalid-turn-terminal',
          'Codex emitted a non-terminal turn/completed state',
          fence,
        );
      }
      const terminal = {
        turnId,
        status,
        error: params.turn.error ?? null,
        deadlineAt: pending.deadlineAt,
      };
      if (
        Array.isArray(params.turn.items)
        && params.turn.items.some((item) => item?.type !== 'userMessage')
      ) {
        pending.hadSideEffects = true;
      }
      if (params.turn.error != null) {
        this._recordProviderErrorDetails(pending, params.turn.error);
      }
      await this._checkpoint('turn-terminal', {
        ...this._turnDetail(pending),
        terminalStatus: status,
      }, fence);
      pending.terminal = terminal;
      this.lastTerminal = terminal;
      this._rememberTerminal(turnId);
      if (
        this.state !== 'Quiescing'
        && this.state !== 'DurabilityBlocked'
      ) {
        this.state = 'Settling';
      }
      pending.terminalDeferred.resolve(terminal);
      fence.assertActive?.();
    }
  }

  async _notificationPending(turnId, fence) {
    const pending = this.current;
    if (!pending || !turnId || pending.turnId !== turnId) {
      if (turnId && this.terminalTurnIds.has(turnId)) {
        return null;
      }
      await this._notificationProtocolFault(
        'foreign-turn-notification',
        'Codex emitted an event for a turn not owned by this generation',
        fence,
      );
      return null;
    }
    return pending;
  }

  _canTrackItem(pending, itemId) {
    return (
      pending.itemIds.has(itemId)
      || pending.itemIds.size < this.maxTurnItems
    );
  }

  _fireFirstStream(pending) {
    if (pending.firstStreamFired) return;
    pending.firstStreamFired = true;
    try {
      pending.context?.onFirstStream?.();
    } catch (error) {
      this.logger.error?.(`[${this.label}] onFirstStream: ${error.message}`);
    }
  }

  _rememberTerminal(turnId) {
    this.terminalTurnIds.add(turnId);
    this.terminalTurnOrder.push(turnId);
    while (this.terminalTurnOrder.length > this.maxTerminalHistory) {
      this.terminalTurnIds.delete(this.terminalTurnOrder.shift());
    }
  }

  async _notificationProtocolFault(reason, message, fence, detail = {}) {
    const error = this._protocolFault(reason, message, false);
    if (this.protocolFaultCount >= this.protocolFaultThreshold) {
      await this._enterContainment(reason, error, null, fence, detail);
    }
    return error;
  }

  async _runtimeProtocolFault(reason, message) {
    const error = this._protocolFault(reason, message, false);
    if (this.protocolFaultCount >= this.protocolFaultThreshold) {
      await this._enterContainment(reason, error);
    }
    return error;
  }

  async _handleClientFault(outcome) {
    if (this.closed) return;
    if (
      outcome?.boundary === 'post-spawn'
      || outcome?.containment === 'unverified'
    ) {
      const error = attachClientFaultProvenance(
        processError(
          'Codex app-server faulted after spawn',
          outcome?.errorCode ?? 'CODEX_PROCESS_EXITED',
        ),
        readClientFaultProvenance(outcome),
      );
      await this._enterContainment(
        this.state === 'AttachingThread' && this.providerSessionId == null
          ? 'thread-attach-outcome-unknown'
          : outcome?.errorCode === 'CODEX_RPC_OUTCOME_UNKNOWN'
            ? 'rpc-outcome-unknown'
            : 'app-server-fault',
        error,
      );
    }
  }

  async _settleNaturalBackgroundWork() {
    const lifecycle = this._captureLifecycle();
    try {
      this._assertLifecycle(lifecycle);
      const { owner, terminal } = this._requireBackgroundOwner();
      const deadline = owner.deadlineAt;
      await this._checkpoint('background-terminal-reconciled', {
        threadId: this.providerSessionId,
        turnId: owner.turnId,
        terminalStatus: terminal.status,
      });
      this._assertLifecycle(lifecycle);
      await this._mutation('thread/backgroundTerminals/clean', {
        threadId: this.providerSessionId,
      }, {
        source: null,
        turnId: owner.turnId,
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      this._assertLifecycle(lifecycle);
      await this._checkpoint('background-clean-accepted', {
        threadId: this.providerSessionId,
        turnId: owner.turnId,
      });
      this._assertLifecycle(lifecycle);
      await this._waitForFreshEmptyRegistry(deadline, lifecycle);
      this._assertLifecycle(lifecycle);
      await this._checkpoint('background-empty-registry-observed', {
        threadId: this.providerSessionId,
        turnId: owner.turnId,
      });
      this._assertLifecycle(lifecycle);
      this.backgroundCleanupProof = Object.freeze({
        turnId: owner.turnId,
        terminalStatus: terminal.status,
        deadlineAt: deadline,
      });
      this._clearBackgroundWatchdog();
      this.backgroundOwner = null;
      if (this.state === 'Quiescing') return this.backgroundCleanupProof;
      this.state = 'Idle';
      this.inFlight = false;
      this.emit('codex-settled', this._lifecyclePayload(
        'background-settled',
        {
          turnId: owner.turnId,
          terminalStatus: terminal.status,
          trackedTerminalCleanupAccepted: true,
          freshRegistryObservedEmpty: true,
        },
      ));
      this.emit('idle');
      this._pump();
      return this.backgroundCleanupProof;
    } catch (error) {
      if (this.state !== 'ContainmentFailed') {
        await this._enterContainment(
          error?.code === 'CODEX_DURABILITY_FAILED'
            || error?.code === 'CODEX_RPC_CHECKPOINT_FAILED'
            ? 'background-checkpoint-failed'
            : 'background-cleanup-failed',
          error,
        );
      }
      throw error;
    }
  }

  _scheduleBackgroundSettlement() {
    if (this.backgroundSettlementPromise) return;
    this.state = 'BackgroundSettling';
    this.inFlight = true;
    this.backgroundSettlementPromise = Promise.resolve()
      .then(() => this._settleNaturalBackgroundWork())
      .finally(() => {
        this.backgroundSettlementPromise = null;
      });
    this.backgroundSettlementPromise.catch(() => {});
  }

  _armBackgroundWatchdog() {
    const { owner } = this._requireBackgroundOwner();
    const { deadlineAt } = owner;
    const retirementReserveMs = (
      this.interruptTimeoutMs + this.cleanupTimeoutMs
    );
    if (
      this.backgroundWatchdog
      && this.backgroundWatchdogDeadlineAt === deadlineAt
    ) return;
    this._clearBackgroundWatchdog();
    this.backgroundWatchdogDeadlineAt = deadlineAt;
    this.backgroundWatchdog = setTimeout(() => {
      this.backgroundWatchdog = null;
      this.backgroundWatchdogDeadlineAt = null;
      if (
        this.state !== 'BackgroundWorking'
        && this.state !== 'BackgroundSettling'
      ) return;
      let currentOwner;
      try {
        currentOwner = this._requireBackgroundOwner().owner;
      } catch (error) {
        this.backgroundWatchdogPromise = this._enterContainment(
          'background-ownership-unknown',
          error,
        ).finally(() => {
          this.backgroundWatchdogPromise = null;
        });
        return;
      }
      if (!this.interruptPromise) {
        this.interruptPromise = this._interrupt(
          'timeout',
          currentOwner.deadlineAt,
        );
      }
      this.backgroundWatchdogPromise = this.interruptPromise
        .catch(async (error) => {
          if (
            this.state !== 'ContainmentFailed'
            && this.state !== 'DurabilityBlocked'
          ) {
            await this._enterContainment(
              'background-deadline-stop-failed',
              error,
            );
          }
        })
        .finally(() => {
          this.backgroundWatchdogPromise = null;
        });
    }, Math.max(1, deadlineAt - retirementReserveMs - Date.now()));
    this.backgroundWatchdog.unref?.();
  }

  _clearBackgroundWatchdog() {
    if (this.backgroundWatchdog) clearTimeout(this.backgroundWatchdog);
    this.backgroundWatchdog = null;
    this.backgroundWatchdogDeadlineAt = null;
  }

  _protocolFault(reason, message, enterContainment = true) {
    const error = attachClientFaultProvenance(
      processError(message, 'CODEX_PROTOCOL_ERROR'),
      {
        clientRootErrorCode: 'CODEX_PROTOCOL_ERROR',
        clientFaultClass: 'protocol',
      },
    );
    this.protocolFaultCount += 1;
    this.emit('protocol-security-fault', this._lifecyclePayload(
      'protocol-security-fault',
      { reason, count: this.protocolFaultCount },
    ));
    if (enterContainment && this.protocolFaultCount >= this.protocolFaultThreshold) {
      void this._enterContainment(reason, error);
    }
    return error;
  }

  async _enterFailedAmbiguous(reason, error, excludedPending = null) {
    if (
      this.state === 'ContainmentFailed'
      || this.state === 'FailedAmbiguous'
    ) return;
    this._advanceLifecycle();
    this.state = 'FailedAmbiguous';
    this.inFlight = false;
    const provenance = readClientFaultProvenance(error);
    try {
      await this._checkpoint('failed-ambiguous-entered', {
        reason,
        errorCode: error?.code ?? null,
        turnId: this.activeTurnId
          ?? this.current?.turnId
          ?? this.lastTurnId,
        ...provenance,
      });
    } catch (checkpointError) {
      this.containmentError = checkpointError;
    }
    this.emit('codex-lifecycle', this._lifecyclePayload(
      'failed-ambiguous',
      {
        reason,
        errorCode: error?.code ?? null,
      },
    ));
    await this._enterContainment(reason, error, excludedPending);
  }

  async _enterContainment(
    reason,
    error,
    excludedPending = null,
    fence = null,
    detail = {},
  ) {
    this._closeSettingsAdmission();
    if (this.state === 'ContainmentFailed') return;
    this._clearBackgroundWatchdog();
    const ownedTurnId = this.activeTurnId
      ?? this.current?.turnId
      ?? this.lastTurnId;
    this._advanceLifecycle();
    const notificationMethod = NOTIFICATION_METHODS.has(detail.notificationMethod)
      ? detail.notificationMethod
      : null;
    this.containmentProvenance = Object.freeze({
      ...readClientFaultProvenance(error),
      ...(notificationMethod ? { notificationMethod } : {}),
      observedProcessState: PROCESS_STATES.has(detail.observedProcessState)
        ? detail.observedProcessState
        : 'unknown',
    });
    this.state = 'ContainmentFailed';
    this.containmentReason = reason;
    this.containmentError = error;
    this.containmentErrorCode = error?.code ?? null;
    this.containmentTurnId = ownedTurnId ?? null;
    this.inFlight = false;
    try {
      await this._checkpoint('containment-entered', {
        reason,
        threadId: this.providerSessionId ?? this.attachingThreadId ?? null,
        errorCode: error?.code ?? null,
        turnId: ownedTurnId ?? null,
        ...this.containmentProvenance,
      }, fence);
    } catch (checkpointError) {
      this.containmentError = checkpointError;
    }
    const containment = processError(
      `Codex generation containment failed: ${reason}`,
      'CODEX_CONTAINMENT_FAILED',
      { cause: error },
    );
    for (const pending of [...this.pendingQueue]) {
      if (pending !== excludedPending && !pending?.settled) {
        this._rejectPending(pending, containment);
      }
    }
    this.pendingQueue = excludedPending && this.pendingQueue.includes(excludedPending)
      ? [excludedPending]
      : [];
    if (this.current !== excludedPending) this.current = null;
    this.activeTurnId = null;
    this.admittingTurnSettings = null;
    this.activeTurnSettings = null;
    const payload = this._lifecyclePayload('containment-failed', {
      reason,
      errorCode: error?.code ?? null,
      turnId: ownedTurnId ?? null,
    });
    this.emit('containment-failed', payload);
    this.emit('codex-lifecycle', payload);
    this._scheduleContainedTransportClose();
  }

  _scheduleContainedTransportClose() {
    if (this.containmentClosePromise) return this.containmentClosePromise;
    this.containmentClosePromise = new Promise((resolve, reject) => {
      setImmediate(() => {
        this._finalizeContainedTransportClose().then(resolve, reject);
      });
    });
    this.containmentClosePromise.catch((closeError) => {
      this.logger.error?.(
        `[${this.label}] Codex containment close: ${closeError.message}`,
      );
      this.emit('codex-lifecycle', Object.freeze({
        kind: 'containment-cleanup-failed',
        errorCode: closeError?.code ?? 'CODEX_PROCESS_CLEANUP_UNVERIFIED',
        sessionKey: this.sessionKey,
        generationId: this.generationId,
        codexHome: this.codexHome ?? null,
      }));
    });
    return this.containmentClosePromise;
  }

  async _finalizeContainedTransportClose() {
    await timeout(
      Promise.resolve().then(() => this.client?.close()),
      this.cleanupTimeoutMs,
      'Codex contained transport did not close in time',
      'CODEX_CONTAINMENT_CLOSE_TIMEOUT',
    );
    if (this.state !== 'ContainmentFailed') return null;
    await this._checkpoint('containment-cleanup-completed', {
      reason: this.containmentReason,
      threadId: this.providerSessionId ?? this.attachingThreadId ?? null,
      errorCode: this.containmentErrorCode,
      turnId: this.containmentTurnId,
      ...this.containmentProvenance,
    });
    const detail = Object.freeze({
      kind: 'containment-cleanup-committed',
      backend: this.backend,
      generationId: this.generationId,
      hostIdentity: this.hostIdentity,
      bootSessionIdentity: this.bootSessionIdentity,
      containmentReason: this.containmentReason,
      ...this.containmentProvenance,
    });
    this.containmentCleanupCommitted = detail;
    this.closed = true;
    this.state = 'Closed';
    this._emitClose(1, null, detail);
    return detail;
  }

  _durabilityFailure(error) {
    let current = error;
    for (let depth = 0; current && depth < 8; depth += 1) {
      if (current.code === 'CODEX_DURABILITY_FAILED') return current;
      current = current.cause;
    }
    return null;
  }

  _blockDurability(error, excludedPending = null) {
    this._clearBackgroundWatchdog();
    if (this.state !== 'DurabilityBlocked') this._advanceLifecycle();
    this.state = 'DurabilityBlocked';
    this.inFlight = false;
    const blocked = processError(
      'Codex durability is unavailable',
      'CODEX_DURABILITY_FAILED',
      { cause: error },
    );
    for (const pending of [...this.pendingQueue]) {
      if (pending !== excludedPending && !pending?.settled) {
        this._rejectPending(pending, blocked);
      }
    }
    this.pendingQueue = excludedPending && this.pendingQueue.includes(excludedPending)
      ? [excludedPending]
      : [];
    if (this.current !== excludedPending) this.current = null;
    this.admittingTurnSettings = null;
    this.activeTurnSettings = null;
    this.emit('codex-lifecycle', this._lifecyclePayload(
      'durability-blocked',
      { errorCode: error.code },
    ));
  }

  blockDurability(error) {
    if (this.state === 'ContainmentFailed') return true;
    this._blockDurability(error);
    return true;
  }

  _turnDetail(pending) {
    return {
      threadId: this.providerSessionId,
      turnId: pending.turnId,
      source: pending.context?.sourceMsgId ?? null,
      clientUserMessageId: pending.clientUserMessageId,
      attemptId: pending.attemptId,
    };
  }

  _lifecyclePayload(kind, detail = {}) {
    return {
      kind,
      generationId: this.generationId,
      threadId: this.providerSessionId,
      hostIdentity: this.hostIdentity,
      bootSessionIdentity: this.bootSessionIdentity,
      ...detail,
    };
  }

  _newWorkError() {
    if (this.closed || this.state === 'Closed') {
      return processError('Codex process is closed', 'CODEX_PROCESS_CLOSED');
    }
    if (this.state === 'ContainmentFailed') {
      return processError(
        'Codex generation is containment-failed',
        'CODEX_CONTAINMENT_FAILED',
      );
    }
    if (this.state === 'FailedAmbiguous') {
      return processError(
        'Codex generation has an ambiguous mutation outcome',
        'CODEX_RPC_OUTCOME_UNKNOWN',
      );
    }
    if (this.state === 'RecoveryConflict') {
      return processError(
        'Codex resumed thread is already active',
        'CODEX_RECOVERY_CONFLICT',
      );
    }
    if (this.state === 'Quiescing' || this.state === 'Stopped') {
      return processError(
        'Codex process is quiescing',
        'CODEX_PROCESS_QUIESCING',
      );
    }
    if (this.state === 'DurabilityBlocked') {
      return processError(
        'Codex durability is unavailable',
        'CODEX_DURABILITY_FAILED',
      );
    }
    if (this.state !== 'Idle' && this.state !== 'BackgroundWorking'
      && this.state !== 'BackgroundSettling'
      && this.state !== 'StartingTurn' && this.state !== 'Active'
      && this.state !== 'Settling') {
      return processError(
        'Codex process is not ready',
        'CODEX_PROCESS_NOT_READY',
      );
    }
    return null;
  }

  _steerUnavailableReason() {
    if (this.closed || this.state === 'Closed') return 'closed';
    if (this.state === 'ContainmentFailed') return 'containment-failed';
    if (this.state === 'FailedAmbiguous') return 'outcome-unknown';
    if (this.state === 'RecoveryConflict') return 'recovery-conflict';
    if (this.state === 'Quiescing' || this.state === 'Stopped') {
      return 'quiescing';
    }
    if (this.state === 'DurabilityBlocked') return 'durability-blocked';
    return null;
  }

  _settlePending(pending, action, value) {
    if (pending.settled) return false;
    pending.settled = true;
    if (action === 'resolve') pending.resolve(value);
    else pending.reject(value);
    return true;
  }

  _rejectPending(pending, error) {
    pending.turnReady.reject(error);
    pending.terminalDeferred.reject(error);
    this._settlePending(pending, 'reject', error);
  }

  _drainWaiting(code, reason = 'interrupt') {
    let count = 0;
    for (const pending of [...this.pendingQueue]) {
      if (pending === this.current) continue;
      this._reserveCancellation(pending, code, reason);
      count += 1;
    }
    return count;
  }

  drainQueue(code = 'INTERRUPTED') {
    if (this.current) return this._drainWaiting(code);
    return this._drainAll(code);
  }

  _drainAll(code, reason = 'interrupt') {
    let count = 0;
    for (const pending of [...this.pendingQueue]) {
      this._reserveCancellation(pending, code, reason);
      count += 1;
    }
    return count;
  }

  _reserveCancellation(pending, code, reason) {
    const index = this.pendingQueue.indexOf(pending);
    if (index !== -1) this.pendingQueue.splice(index, 1);
    try {
      pending.cancelled = true;
      pending.cancellationCode = code;
    } catch {}
    if (!this.pendingCancellations.some(({ pending: owned }) => owned === pending)) {
      this.cancellationSequence += 1;
      this.pendingCancellations.push({
        pending,
        code,
        reason,
        attemptId: pending?.attemptId
          ?? `${this.generationId}:cancel:${this.cancellationSequence}`,
      });
    }
  }

  async _flushPendingCancellations() {
    if (this.cancellationFlushPromise) return this.cancellationFlushPromise;
    this.cancellationFlushPromise = (async () => {
      while (this.pendingCancellations.length > 0) {
        const cancellation = this.pendingCancellations[0];
        const { pending } = cancellation;
        try {
          await this._checkpoint('queued-send-cancelled', {
            method: 'queued/send',
            threadId: this.providerSessionId,
            turnId: pending.turnId ?? null,
            source: pending.context?.sourceMsgId ?? null,
            clientUserMessageId: pending.clientUserMessageId ?? null,
            attemptId: cancellation.attemptId,
            cancellationCode: cancellation.code,
            reason: cancellation.reason,
          });
        } catch (error) {
          const durability = processError(
            'Codex queued cancellation was not durably recorded',
            'CODEX_DURABILITY_FAILED',
            { cause: error },
          );
          if (!cancellation.handlerSettled) {
            cancellation.handlerSettled = true;
            try {
              if (pending.turnReady) pending.turnReady.reject(durability);
              if (pending.terminalDeferred) {
                pending.terminalDeferred.reject(durability);
              }
              if (pending.settled === false) {
                this._settlePending(pending, 'reject', durability);
              } else if (typeof pending.reject === 'function') {
                pending.reject(durability);
              }
            } catch {}
          }
          this._blockDurability(error, this.current);
          throw durability;
        }
        this.pendingCancellations.shift();
        const error = processError(
          `drained:${cancellation.code}`,
          cancellation.code,
        );
        try {
          if (pending.turnReady) pending.turnReady.reject(error);
          if (pending.terminalDeferred) pending.terminalDeferred.reject(error);
          if (pending.settled === false) {
            this._settlePending(pending, 'reject', error);
          } else if (typeof pending.reject === 'function') {
            pending.reject(error);
          }
        } catch {}
        cancellation.handlerSettled = true;
      }
    })().finally(() => {
      this.cancellationFlushPromise = null;
    });
    return this.cancellationFlushPromise;
  }

  async selectModelSettings(settings) {
    const selected = this._validatedModelSettings(settings);
    return this._withSettingsGate(() => {
      let reason = null;
      if (this.settingsAdmissionClosed || [
        'Quiescing',
        'Stopped',
      ].includes(this.state)) {
        reason = 'quiescing';
      } else if ([
        'ContainmentFailed',
        'FailedAmbiguous',
        'DurabilityBlocked',
      ].includes(this.state)) {
        reason = 'containment';
      } else if (
        this.closed
        || this.state === 'Closed'
        || this.state === 'RecoveryConflict'
      ) {
        reason = 'stale-generation';
      }
      if (reason) {
        return {
          outcome: 'unavailable',
          reason,
          nextTurn: selected,
        };
      }
      this.desiredSettings = selected;
      return {
        outcome: 'updated-live',
        threadId: this.providerSessionId,
        generationId: this.generationId,
        currentTurn: this.activeTurnSettings ?? this.admittingTurnSettings,
        nextTurn: selected,
      };
    });
  }

  injectUserMessage() {
    return false;
  }

  steer() {
    return false;
  }

  fireUserMessage() {
    return false;
  }

  hasPendingDeliveryWork() {
    return Boolean(
      this.current
      || this.pendingQueue.length > 0
      || this.pendingCancellations.length > 0
      || this.cancellationFlushPromise
      || this.backgroundSettlementPromise
      || this.state === 'ContainmentFailed'
      || this.state === 'FailedAmbiguous'
      || this.state === 'DurabilityBlocked',
    );
  }

  captureCleanRestartCandidate() {
    const pending = this.current;
    const sourceMsgId = pending?.context?.sourceMsgId ?? null;
    const settings = pending?.admittedSettings ?? this.activeTurnSettings;
    if (
      this.state !== 'Active'
      || !pending
      || pending.settled
      || pending.terminal
      || pending.startDeliveryState !== 'accepted'
      || pending.turnId == null
      || pending.turnId !== this.activeTurnId
      || this.pendingQueue.length < 1
      || this.pendingQueue[0] !== pending
      || this.pendingSteerCount !== 0
      || this.pendingCancellations.length !== 0
      || this.cancellationFlushPromise
      || this.backgroundSettlementPromise
      || this.hasActiveBackgroundWork()
      || sourceMsgId == null
      || !settings
      || typeof this.generationId !== 'string'
      || this.generationId.length === 0
      || typeof pending.attemptId !== 'string'
      || pending.attemptId.length === 0
      || typeof this.providerSessionId !== 'string'
      || this.providerSessionId.length === 0
      || typeof this.spawnProfileId !== 'string'
      || this.spawnProfileId.length === 0
    ) return null;
    const seenClientIds = new Set([pending.clientUserMessageId]);
    const seenAttemptIds = new Set([pending.attemptId]);
    for (const follower of this.pendingQueue.slice(1)) {
      const followerSource = follower?.context?.sourceMsgId ?? null;
      if (
        !follower
        || follower === pending
        || follower.settled
        || follower.terminal
        || follower.turnId != null
        || follower.startedAt != null
        || follower.startDeliveryState !== 'queued'
        || followerSource == null
        || typeof follower.clientUserMessageId !== 'string'
        || follower.clientUserMessageId.length === 0
        || typeof follower.attemptId !== 'string'
        || follower.attemptId.length === 0
        || seenClientIds.has(follower.clientUserMessageId)
        || seenAttemptIds.has(follower.attemptId)
      ) return null;
      seenClientIds.add(follower.clientUserMessageId);
      seenAttemptIds.add(follower.attemptId);
    }
    return Object.freeze({
      runtime: 'codex',
      namespace: 'codex:app-server',
      sessionKey: this.sessionKey,
      generationId: this.generationId,
      attemptId: pending.attemptId,
      providerSessionId: this.providerSessionId,
      providerTurnId: pending.turnId,
      sourceMsgId,
      cwd: this.cwd,
      model: settings.model,
      effort: settings.effort,
      spawnProfileId: this.spawnProfileId,
    });
  }

  hasActiveBackgroundWork() {
    return (
      this.state === 'BackgroundWorking'
      || this.state === 'BackgroundSettling'
    );
  }

  async getContextUsage() {
    throw new UnsupportedOperationError('getContextUsage', this.backend);
  }

  async resetSession() {
    throw new UnsupportedOperationError('resetSession', this.backend);
  }

  kill(reason = 'kill') {
    if (this.killPromise) return this.killPromise;
    const interruptionReason = boundedOpaqueId(reason, 'interruption reason');
    this.killPromise = this._kill(interruptionReason);
    return this.killPromise;
  }

  async _kill(reason) {
    if (this.closed) return;
    this._closeSettingsAdmission();
    this._clearBackgroundWatchdog();
    const lifecycle = this._captureLifecycle();
    if (this.state === 'RecoveryConflict') {
      await this._enterContainment(
        'recovery-conflict-unresolved',
        processError(
          'Codex resumed thread ownership remained unresolved',
          'CODEX_RECOVERY_CONFLICT',
        ),
      );
    }
    if (this.state === 'ContainmentFailed') {
      return this._scheduleContainedTransportClose();
    }
    if (this.state === 'DurabilityBlocked') {
      this._scheduleContainedTransportClose();
      return;
    }

    this._drainWaiting('KILLED', reason);
    if (!this.current) this._drainAll('KILLED', reason);
    await this._flushPendingCancellations();
    this._assertLifecycle(lifecycle);

    if (this.backgroundSettlementPromise) {
      await this.backgroundSettlementPromise;
      this._assertLifecycle(lifecycle);
    }
    if (
      this.current
      || this.state === 'BackgroundWorking'
      || this.state === 'Settling'
    ) {
      await this.interrupt(reason);
      this._assertLifecycle(lifecycle);
    } else if (
      this.state !== 'Stopped'
      && this.state !== 'Idle'
    ) {
      await this.interrupt(reason);
      this._assertLifecycle(lifecycle);
    }

    this.state = 'Closing';
    try {
      await this.client?.close();
    } catch (error) {
      await this._enterContainment('app-server-close-unverified', error);
    }
    if (
      this.state === 'ContainmentFailed'
      || this.state === 'DurabilityBlocked'
    ) {
      // The transport may be closed, but this object remains the ownership
      // fence until containment or durability recovery is proved.
      return;
    }
    this._assertLifecycle(lifecycle);
    this.closed = true;
    this.state = 'Closed';
    this._emitClose(0, reason);
  }

  _emitClose(code, reason = null, exactDetail = null) {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.emit('close', code, exactDetail ?? {
      backend: this.backend,
      generationId: this.generationId,
      reason,
      containmentReason: this.containmentReason,
    });
  }
}

module.exports = {
  CodexProcess,
  CodexProcessError,
};
