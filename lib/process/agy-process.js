'use strict';

const { randomUUID } = require('node:crypto');
const { Process, UnsupportedOperationError } = require('./process');
const {
  AgyAcpClient,
  AgyAcpError,
  assertAgyBinary,
  assertSubscriptionOnlySettings,
  validateAgyHome,
  validateAppDataDir,
  validateCommandPath,
} = require('../agy/acp-client');
const {
  assertSubscriptionTier,
  classifyAgyError,
  extractAgyModelCatalog,
} = require('../agy/preflight');

const DEFAULT_QUEUE_CAP = 50;
const DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_INTERRUPT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_TURN_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_SYSTEM_PROMPT_BYTES = 128 * 1024;
const FORBIDDEN_SYSTEM_PROMPT_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const RESUME_NOT_FOUND_RE = /failed to read session|session\b[^.\n]*not found|does not exist|no such session|unknown session/i;

class AgyProcessError extends AgyAcpError {
  constructor(message, code, options = {}) {
    super(message, code, options);
    this.name = 'AgyProcessError';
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

function copySettings(settings) {
  if (!settings || typeof settings !== 'object') return null;
  return Object.freeze({
    model: settings.model,
    effort: settings.effort ?? null,
  });
}

function sameSettings(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.model === b.model && (a.effort ?? null) === (b.effort ?? null);
}

function extractTextFromUpdateContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .join('');
  }
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (content.type === 'text' && typeof content.text === 'string') return content.text;
  }
  return '';
}

function isResumeNotFoundError(err, stderrTail = '') {
  const classified = classifyAgyError(err, stderrTail);
  if ([
    'AGY_AUTH_REQUIRED',
    'AGY_KEYRING_UNAVAILABLE',
    'AGY_NON_SUBSCRIPTION_AUTH',
    'AGY_TRANSPORT_ERROR',
    'AGY_PROCESS_EXITED',
    'AGY_RPC_TIMEOUT',
    'AGY_PROTOCOL_ERROR',
  ].includes(classified.code)) {
    return false;
  }
  return RESUME_NOT_FOUND_RE.test(String(err?.message || ''));
}

class AgyProcess extends Process {
  constructor({
    sessionKey,
    chatId = null,
    threadId = null,
    label,
    binary,
    home,
    appDataDir = 'polygram-agy',
    commandPath = '/usr/bin:/bin',
    cwd,
    model = null,
    effort = null,
    modelCatalog = null,
    systemPrompt = null,
    disableTelemetry = true,
    queueCap = DEFAULT_QUEUE_CAP,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    interruptTimeoutMs = DEFAULT_INTERRUPT_TIMEOUT_MS,
    rpcTimeoutMs = 30_000,
    expectedBinarySha256 = null,
    clientFactory = null,
    sourceEnv = process.env,
    logger = console,
  } = {}) {
    super({ sessionKey, chatId, threadId, label });
    this.runtime = 'agy';
    this.backend = 'agy';
    this.state = 'Spawning';
    this.generationId = randomUUID();
    this.providerSessionId = null;
    this.tier = null;

    this.binary = binary;
    this.expectedBinarySha256 = typeof expectedBinarySha256 === 'string' && expectedBinarySha256.trim()
      ? expectedBinarySha256.trim()
      : null;
    this.home = home;
    this.appDataDir = validateAppDataDir(appDataDir);
    this.commandPath = validateCommandPath(commandPath);
    this.cwd = cwd;
    this.systemPrompt = systemPrompt;
    this.disableTelemetry = disableTelemetry !== false;
    this.queueCap = queueCap;
    this.turnTimeoutMs = turnTimeoutMs;
    this.interruptTimeoutMs = interruptTimeoutMs;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this._clientFactory = clientFactory;
    this._sourceEnv = sourceEnv;
    this.logger = logger;

    this.modelCatalog = Array.isArray(modelCatalog) ? Object.freeze([...modelCatalog]) : [];
    this.model = model;
    this.effort = effort ?? null;
    this.desiredSettings = model ? copySettings({ model, effort: effort ?? null }) : null;
    this.observedThreadSettings = null;
    this.activeTurnSettings = null;
    this.admittingTurnSettings = null;

    this._client = null;
    this._current = null;
    this._settingsChain = Promise.resolve();
    this._pumping = false;
    this._usage = null;
    this._closeEmitted = false;
    this._killPromise = null;
    this._supportsSystemPromptAppend = false;
  }

  get cost() {
    return 2;
  }

  _validateSystemPrompt(prompt) {
    if (prompt == null || prompt === '') return null;
    if (typeof prompt !== 'string') {
      throw new AgyProcessError('AGY systemPrompt must be a string.', 'AGY_AGENT_PROMPT_UNAVAILABLE');
    }
    if (FORBIDDEN_SYSTEM_PROMPT_CTRL_RE.test(prompt)) {
      throw new AgyProcessError(
        'AGY systemPrompt contains disallowed control characters.',
        'AGY_AGENT_PROMPT_UNAVAILABLE',
      );
    }
    if (Buffer.byteLength(prompt, 'utf8') > MAX_SYSTEM_PROMPT_BYTES) {
      throw new AgyProcessError(
        `AGY systemPrompt exceeds ${MAX_SYSTEM_PROMPT_BYTES} byte limit.`,
        'AGY_AGENT_PROMPT_UNAVAILABLE',
      );
    }
    return prompt;
  }

  _findCatalogModel(modelName) {
    return this.modelCatalog.find((entry) => entry?.model === modelName) || null;
  }

  _validateSettingsAgainstCatalog(settings, { allowNullEffortFallback = true } = {}) {
    if (!settings || typeof settings.model !== 'string' || !settings.model.trim()) {
      throw new AgyProcessError('AGY model selection requires a model name.', 'AGY_MODEL_UNAVAILABLE');
    }
    const model = settings.model.trim();
    const effort = settings.effort ?? null;
    const entry = this._findCatalogModel(model);
    if (!entry) {
      throw new AgyProcessError(`AGY model "${model}" is not in the authenticated catalog.`, 'AGY_MODEL_UNAVAILABLE');
    }
    const supported = Array.isArray(entry.supportedEfforts) ? entry.supportedEfforts : [];
    if (supported.length === 0) {
      if (effort !== null) {
        throw new AgyProcessError(
          `AGY model "${model}" does not support reasoning effort selection.`,
          'AGY_EFFORT_UNAVAILABLE',
        );
      }
      return copySettings({ model, effort: null });
    }
    if (effort === null && !allowNullEffortFallback) {
      throw new AgyProcessError(
        `AGY model "${model}" requires an explicit supported effort.`,
        'AGY_EFFORT_UNAVAILABLE',
      );
    }
    const resolvedEffort = effort === null ? entry.defaultEffort : effort;
    if (!resolvedEffort || !supported.includes(resolvedEffort)) {
      throw new AgyProcessError(
        `AGY effort "${String(effort)}" is not supported by model "${model}".`,
        'AGY_EFFORT_UNAVAILABLE',
      );
    }
    return copySettings({ model, effort: resolvedEffort });
  }

  _updateObservedFromConfigOptions(configOptions) {
    if (!Array.isArray(configOptions)) return;
    const modelOpt = configOptions.find((o) => o && (o.id === 'model' || o.category === 'model'));
    const thoughtOpt = configOptions.find((o) => o && (o.id === 'thought_level' || o.category === 'thought_level'));
    const observedModel = typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue.trim()
      ? modelOpt.currentValue.trim()
      : (this.observedThreadSettings?.model ?? this.model ?? null);
    const observedEffort = thoughtOpt && typeof thoughtOpt.currentValue === 'string' && thoughtOpt.currentValue.trim()
      ? thoughtOpt.currentValue.trim()
      : null;
    if (observedModel) {
      this.model = observedModel;
      this.effort = observedEffort;
      this.observedThreadSettings = copySettings({ model: observedModel, effort: observedEffort });
    }
  }

  async _applySettingsToSession(target) {
    if (!target || !this._client || !this.providerSessionId) return;
    const current = this.observedThreadSettings;
    if (!current || current.model !== target.model) {
      const res = await this._client.request('session/set_config_option', {
        sessionId: this.providerSessionId,
        configId: 'model',
        value: target.model,
      }, { timeoutMs: this.rpcTimeoutMs });
      if (Array.isArray(res?.configOptions)) {
        this._updateObservedFromConfigOptions(res.configOptions);
      }
    }
    if (target.effort != null && this.observedThreadSettings?.effort !== target.effort) {
      const res = await this._client.request('session/set_config_option', {
        sessionId: this.providerSessionId,
        configId: 'thought_level',
        value: target.effort,
      }, { timeoutMs: this.rpcTimeoutMs });
      if (Array.isArray(res?.configOptions)) {
        this._updateObservedFromConfigOptions(res.configOptions);
      }
    }
    this.model = target.model;
    this.effort = target.effort ?? null;
    this.observedThreadSettings = copySettings(target);
  }

  async start(opts = {}) {
    if (this.closed) {
      throw new AgyProcessError('Cannot start a closed AgyProcess.', 'AGY_PROCESS_EXITED');
    }
    const cwd = opts.cwd || this.cwd;
    if (typeof this._clientFactory !== 'function') {
      const bin = assertAgyBinary(this.binary, { probeVersion: false });
      if (this.expectedBinarySha256 && bin.sha256 !== this.expectedBinarySha256) {
        throw new AgyProcessError(
          'AGY binary SHA-256 changed since preflight attestation.',
          'AGY_BINARY_INVALID',
        );
      }
    }
    const validatedHome = validateAgyHome(this.home, { createIfMissing: true, sourceEnv: this._sourceEnv });
    this.home = validatedHome;
    assertSubscriptionOnlySettings({
      home: this.home,
      appDataDir: this.appDataDir,
      cwd,
    });
    const promptToAppend = this._validateSystemPrompt(
      opts.systemPrompt !== undefined ? opts.systemPrompt : this.systemPrompt,
    );
    const existingSessionId = typeof opts.existingSessionId === 'string' && opts.existingSessionId.trim()
      ? opts.existingSessionId.trim()
      : null;

    this.state = 'Initializing';
    const client = typeof this._clientFactory === 'function'
      ? this._clientFactory({
        binary: this.binary,
        home: this.home,
        appDataDir: this.appDataDir,
        commandPath: this.commandPath,
        cwd,
        disableTelemetry: this.disableTelemetry,
        sourceEnv: this._sourceEnv,
        rpcTimeoutMs: this.rpcTimeoutMs,
        logger: this.logger,
      })
      : new AgyAcpClient({
        binary: this.binary,
        home: this.home,
        appDataDir: this.appDataDir,
        commandPath: this.commandPath,
        cwd,
        disableTelemetry: this.disableTelemetry,
        sourceEnv: this._sourceEnv,
        rpcTimeoutMs: this.rpcTimeoutMs,
        logger: this.logger,
      });
    this._client = client;

    client.on('notification', (notif) => this._handleNotification(notif));
    client.on('permission-denied', (detail) => {
      this.emit('agy-permission-denied', detail);
    });
    client.on('error', (err) => this._handleClientFault(err));
    client.on('exit', ({ code }) => {
      if (!this.closed) {
        this._handleClientFault(new AgyProcessError(
          `AGY ACP process exited unexpectedly (code=${code})`,
          'AGY_PROCESS_EXITED',
        ));
      }
      this._emitCloseOnce(code);
    });

    try {
      client.start();
      const init = await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'orchestra-agy', version: '0.17.0' },
      }, { timeoutMs: this.rpcTimeoutMs });

      if (init?.protocolVersion !== 1) {
        throw new AgyProcessError(
          `Unsupported AGY ACP protocolVersion: ${String(init?.protocolVersion)}`,
          'AGY_PROTOCOL_ERROR',
        );
      }
      const caps = init?.agentCapabilities || {};
      this._supportsSystemPromptAppend = Boolean(caps._meta?.antigravity?.systemPrompt?.append);

      const meta = (promptToAppend && this._supportsSystemPromptAppend)
        ? { antigravity: { systemPrompt: { append: promptToAppend } } }
        : undefined;

      this.state = 'AttachingThread';
      let sessionResult = null;
      let resumed = false;
      if (existingSessionId) {
        try {
          sessionResult = await client.request('session/resume', {
            sessionId: existingSessionId,
            cwd,
            mcpServers: [],
            ...(meta ? { _meta: meta } : {}),
          }, { timeoutMs: this.rpcTimeoutMs });
          resumed = true;
        } catch (resumeErr) {
          if (!isResumeNotFoundError(resumeErr, client.stderrTail || '')) {
            throw resumeErr;
          }
          this.logger?.warn?.(
            `[${this.label}] agy session/resume missed persisted session; starting fresh session`,
          );
          this.emit('session-reset', { reason: 'resume-not-found', previousSessionId: existingSessionId });
        }
      }

      if (!sessionResult) {
        sessionResult = await client.request('session/new', {
          cwd,
          mcpServers: [],
          ...(meta ? { _meta: meta } : {}),
        }, { timeoutMs: this.rpcTimeoutMs });
      }

      const sessionId = typeof sessionResult?.sessionId === 'string' && sessionResult.sessionId.trim()
        ? sessionResult.sessionId.trim()
        : (resumed ? existingSessionId : null);
      if (!sessionId) {
        throw new AgyProcessError('AGY ACP session attach did not return sessionId.', 'AGY_PROTOCOL_ERROR');
      }

      this.tier = assertSubscriptionTier(sessionResult);
      const liveCatalog = extractAgyModelCatalog(sessionResult);
      if (liveCatalog.length > 0) {
        this.modelCatalog = liveCatalog;
      }

      this.providerSessionId = sessionId;
      this.claudeSessionId = sessionId;
      this._updateObservedFromConfigOptions(sessionResult.configOptions);

      const initialModel = opts.modelSettings?.model ?? opts.model ?? this.desiredSettings?.model ?? this.observedThreadSettings?.model;
      const initialEffort = opts.modelSettings != null
        ? (opts.modelSettings.effort ?? null)
        : (opts.effort !== undefined ? opts.effort : (this.desiredSettings?.effort ?? this.observedThreadSettings?.effort ?? null));

      if (initialModel) {
        const validated = this._validateSettingsAgainstCatalog({
          model: initialModel,
          effort: initialEffort,
        });
        this.desiredSettings = validated;
        await this._applySettingsToSession(validated);
      } else if (this.observedThreadSettings) {
        this.desiredSettings = copySettings(this.observedThreadSettings);
      }

      this.state = 'Idle';
      this.emit('init', {
        sessionId: this.providerSessionId,
        runtime: 'agy',
        backend: 'agy',
        model: this.model,
        effort: this.effort,
        tierId: this.tier?.id || null,
        resumed,
      });
    } catch (err) {
      const classified = classifyAgyError(err, client.stderrTail || '');
      const replaySafe = classified.code === 'AGY_AUTH_REQUIRED'
        || classified.code === 'AGY_KEYRING_UNAVAILABLE'
        || classified.code === 'AGY_QUOTA_EXHAUSTED'
        || classified.code === 'AGY_PROVIDER_TRANSIENT';
      const wrapped = new AgyProcessError(err?.message || classified.code, classified.code, {
        cause: err,
        rpcCode: err?.rpcCode,
        providerErrorCode: classified.providerErrorCode,
        replaySafe,
        retryAfterMs: classified.retryAfterMs,
      });
      await this.kill('start-failed').catch(() => {});
      throw wrapped;
    }
  }

  _handleNotification({ method, params }) {
    if (method !== 'session/update') return;
    if (params?.sessionId && this.providerSessionId && params.sessionId !== this.providerSessionId) {
      return;
    }
    const update = params?.update;
    if (!update || typeof update !== 'object') return;
    const kind = update.sessionUpdate;

    if (kind === 'config_option_update') {
      this._updateObservedFromConfigOptions(update.configOptions);
      return;
    }

    if (kind === 'usage_update') {
      const used = Number(update.used);
      const size = Number(update.size);
      if (Number.isFinite(used) && used >= 0 && Number.isFinite(size) && size > 0) {
        this._usage = { used, size };
      }
      return;
    }

    const turn = this._current;
    if (!turn) return;

    if (kind === 'agent_message_chunk') {
      const delta = extractTextFromUpdateContent(update.content);
      if (!delta) return;
      turn.hadSideEffects = true;
      turn.numAssistantMessages = Math.max(1, turn.numAssistantMessages);
      if (Buffer.byteLength(turn.accumulatedText + delta, 'utf8') <= DEFAULT_MAX_TURN_TEXT_BYTES) {
        turn.accumulatedText += delta;
      }
      if (!turn.internal) {
        // Emit cumulative snapshot to match SdkProcess/CodexProcess and streamer contract
        this.emit('stream-chunk', turn.accumulatedText);
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      if (!turn.internal) {
        // Zero args: ProcessManager._wireCallbacks appends proc as arg 2 for onThinking(sessionKey, entry)
        this.emit('thinking');
      }
      return;
    }

    if (kind === 'tool_call') {
      turn.hadSideEffects = true;
      turn.numToolUses += 1;
      const toolName = (
        (typeof update.title === 'string' && update.title.trim())
        || (typeof update.toolName === 'string' && update.toolName.trim())
        || (typeof update.kind === 'string' && update.kind.trim())
        || 'tool'
      );
      if (!turn.internal) {
        this.emit('tool-use', toolName);
      }
      return;
    }
  }

  _handleClientFault(err) {
    if (this.closed) return;
    this.closed = true;
    this.state = 'Closed';
    const classified = classifyAgyError(err, this._client?.stderrTail || '');
    if (this._current) {
      const turn = this._current;
      this._current = null;
      this.inFlight = false;
      this.activeTurnSettings = null;
      this.admittingTurnSettings = null;
      if (turn.timer) clearTimeout(turn.timer);
      if (turn.killTimer) clearTimeout(turn.killTimer);
      const wrapped = new AgyProcessError(err?.message || classified.code, classified.code, {
        cause: err,
        rpcCode: err?.rpcCode,
        providerErrorCode: classified.providerErrorCode,
        replaySafe: !turn.hadSideEffects,
        retryAfterMs: classified.retryAfterMs,
      });
      turn.deferred.reject(wrapped);
    }
    this.drainQueue(classified.code || 'AGY_PROCESS_EXITED');
    if (this._client) {
      void this._client.close().catch(() => {}).finally(() => this._emitCloseOnce(1));
    } else {
      this._emitCloseOnce(1);
    }
  }

  _emitCloseOnce(code = 0) {
    if (this._closeEmitted) return;
    this._closeEmitted = true;
    this.emit('close', code);
  }

  async send(prompt, opts = {}) {
    if (this.closed) {
      throw new AgyProcessError('AGY process is closed.', 'AGY_PROCESS_EXITED');
    }
    if (typeof prompt !== 'string') {
      throw new TypeError('AgyProcess.send: prompt (string) required');
    }
    if (this.pendingQueue.length >= this.queueCap) {
      throw new AgyProcessError('AGY turn queue is full.', 'QUEUE_FULL');
    }
    const deferred = makeDeferred();
    const item = {
      prompt,
      opts,
      context: opts.context ?? null,
      internal: opts._internal === true,
      isCompact: opts._isCompact === true,
      deferred,
      accumulatedText: '',
      hadSideEffects: false,
      numToolUses: 0,
      numAssistantMessages: 0,
      cancelling: false,
      timer: null,
      killTimer: null,
    };
    this.pendingQueue.push(item);
    void this._pumpQueue();
    return deferred.promise;
  }

  async _pumpQueue() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      while (!this.closed && this.pendingQueue.length > 0) {
        const turn = this.pendingQueue[0];
        this._current = turn;
        this.inFlight = true;
        this.state = 'Active';
        const startedAt = Date.now();
        const turnTimeoutMs = Number.isFinite(turn.opts?.maxTurnMs) && turn.opts.maxTurnMs > 0
          ? turn.opts.maxTurnMs
          : (Number.isFinite(turn.opts?.timeoutMs) && turn.opts.timeoutMs > 0
            ? turn.opts.timeoutMs
            : this.turnTimeoutMs);

        try {
          // Wait for any in-flight idle selectModelSettings RPC before reading/applying desiredSettings.
          await this._settingsChain.catch(() => {});
          if (this.desiredSettings && !sameSettings(this.desiredSettings, this.observedThreadSettings)) {
            this.admittingTurnSettings = copySettings(this.desiredSettings);
            await this._applySettingsToSession(this.desiredSettings);
          }
          if (turn.cancelling || this.closed) {
            throw new AgyProcessError('AGY turn interrupted.', 'INTERRUPTED', {
              providerErrorCode: 'INTERRUPTED',
              replaySafe: false,
            });
          }
          this.activeTurnSettings = copySettings(this.observedThreadSettings || this.desiredSettings);
          this.admittingTurnSettings = null;
          if (!turn.internal) {
            this.emit('turn-start', {
              backend: this.backend,
              sessionId: this.providerSessionId,
              hasPending: this.pendingQueue.length > 0,
            });
          }

          if (Number.isFinite(turnTimeoutMs) && turnTimeoutMs > 0) {
            turn.timer = setTimeout(() => {
              if (this._current === turn && !turn.cancelling) {
                turn.timedOut = true;
                this._client?.notify('session/cancel', { sessionId: this.providerSessionId });
                turn.killTimer = setTimeout(() => {
                  if (this._current === turn) {
                    void this.kill('turn-timeout');
                  }
                }, this.interruptTimeoutMs);
                turn.killTimer.unref?.();
              }
            }, turnTimeoutMs);
            turn.timer.unref?.();
          }

          const promptResult = await this._client.request('session/prompt', {
            sessionId: this.providerSessionId,
            prompt: [{ type: 'text', text: turn.prompt }],
          }, { timeoutMs: 0 });

          if (turn.timer) clearTimeout(turn.timer);
          if (turn.killTimer) clearTimeout(turn.killTimer);
          if (this._current === turn) {
            this._current = null;
          }
          if (this.pendingQueue[0] === turn) {
            this.pendingQueue.shift();
          }
          this.activeTurnSettings = null;
          this.inFlight = this.pendingQueue.length > 0;
          if (!this.closed && this.pendingQueue.length === 0) this.state = 'Idle';

          const stopReason = typeof promptResult?.stopReason === 'string'
            ? promptResult.stopReason
            : 'end_turn';

          if (turn.timedOut) {
            turn.deferred.reject(new AgyProcessError(
              `AGY turn timed out after ${turnTimeoutMs}ms.`,
              'AGY_TURN_TIMEOUT',
              { providerErrorCode: 'TURN_TIMEOUT', replaySafe: !turn.hadSideEffects },
            ));
          } else if (turn.cancelling || stopReason === 'cancelled') {
            turn.deferred.reject(new AgyProcessError(
              'AGY turn interrupted.',
              'INTERRUPTED',
              { providerErrorCode: 'INTERRUPTED', replaySafe: false },
            ));
          } else {
            const usage = promptResult?.usage || {};
            const inputTokens = Number.isFinite(usage.inputTokens) ? usage.inputTokens : 0;
            const outputTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : 0;
            if (turn.isCompact) {
              this.emit('compact-boundary', {
                trigger: 'manual',
                backend: this.backend,
                sessionId: this.providerSessionId,
              });
            }
            const result = {
              text: turn.accumulatedText,
              sessionId: this.providerSessionId,
              providerSessionId: this.providerSessionId,
              runtime: 'agy',
              backend: 'agy',
              cost: 0,
              duration: Date.now() - startedAt,
              error: null,
              stopReason,
              metrics: {
                inputTokens,
                outputTokens,
                cacheCreationTokens: 0,
                cacheReadTokens: 0,
                numAssistantMessages: turn.numAssistantMessages,
                numToolUses: turn.numToolUses,
                resultSubtype: 'success',
              },
            };
            turn.deferred.resolve(result);
            if (!turn.internal) {
              this.emit('result', result);
            }
          }
        } catch (err) {
          if (turn.timer) clearTimeout(turn.timer);
          if (turn.killTimer) clearTimeout(turn.killTimer);
          if (this._current === turn) {
            this._current = null;
          }
          if (this.pendingQueue[0] === turn) {
            this.pendingQueue.shift();
          }
          this.activeTurnSettings = null;
          this.admittingTurnSettings = null;
          this.inFlight = this.pendingQueue.length > 0;
          if (!this.closed && this.pendingQueue.length === 0) this.state = 'Idle';

          if (turn.timedOut) {
            turn.deferred.reject(new AgyProcessError(
              `AGY turn timed out after ${turnTimeoutMs}ms.`,
              'AGY_TURN_TIMEOUT',
              { cause: err, providerErrorCode: 'TURN_TIMEOUT', replaySafe: !turn.hadSideEffects },
            ));
          } else if (turn.cancelling) {
            turn.deferred.reject(new AgyProcessError(
              'AGY turn interrupted.',
              'INTERRUPTED',
              { cause: err, providerErrorCode: 'INTERRUPTED', replaySafe: false },
            ));
          } else {
            const classified = classifyAgyError(err, this._client?.stderrTail || '');
            const wrapped = new AgyProcessError(err?.message || classified.code, classified.code, {
              cause: err,
              rpcCode: err?.rpcCode,
              providerErrorCode: classified.providerErrorCode,
              replaySafe: !turn.hadSideEffects,
              retryAfterMs: classified.retryAfterMs,
            });
            turn.deferred.reject(wrapped);
          }
        }

        if (!this.closed && this.pendingQueue.length === 0) {
          this.emit('idle');
        }
      }
    } finally {
      this._pumping = false;
    }
  }

  async interrupt() {
    if (this.closed) return false;
    const turn = this._current;
    if (!turn) return false;
    turn.cancelling = true;
    this._client?.notify('session/cancel', { sessionId: this.providerSessionId });
    let timer = null;
    const settled = await Promise.race([
      turn.deferred.promise.then(() => true, () => true),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), this.interruptTimeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!settled) {
      await this.kill('interrupt-timeout');
    }
    return true;
  }

  async selectModelSettings(settings) {
    if (this.closed) {
      return { outcome: 'unavailable', reason: 'stale-generation', nextTurn: copySettings(settings) };
    }
    const validated = this._validateSettingsAgainstCatalog(settings, { allowNullEffortFallback: false });
    const previousDesired = this.desiredSettings;
    this.desiredSettings = validated;
    if (this.inFlight || this._current) {
      return {
        outcome: 'updated-live',
        generationId: this.generationId,
        currentTurn: copySettings(this.activeTurnSettings || this.admittingTurnSettings || this.observedThreadSettings),
        nextTurn: validated,
      };
    }
    const run = this._settingsChain
      .catch(() => {})
      .then(async () => {
        if (this.closed) {
          throw new AgyProcessError('AGY process closed during model switch.', 'AGY_PROCESS_EXITED');
        }
        await this._applySettingsToSession(validated);
      });
    this._settingsChain = run;
    try {
      await run;
    } catch (err) {
      if (this.desiredSettings === validated) {
        this.desiredSettings = previousDesired;
      }
      throw err;
    }
    return {
      outcome: 'updated-live',
      generationId: this.generationId,
      currentTurn: null,
      nextTurn: validated,
    };
  }

  async setModel(model) {
    const entry = this._findCatalogModel(model);
    if (!entry) {
      throw new AgyProcessError(`AGY model "${model}" is not in the authenticated catalog.`, 'AGY_MODEL_UNAVAILABLE');
    }
    const nextEffort = entry.supportedEfforts.length === 0
      ? null
      : (entry.supportedEfforts.includes(this.effort) ? this.effort : entry.defaultEffort);
    const res = await this.selectModelSettings({ model, effort: nextEffort });
    return res.outcome === 'updated-live';
  }

  async applyFlagSettings(settings = {}) {
    if (!settings || settings.effortLevel === undefined) return false;
    const res = await this.selectModelSettings({
      model: this.desiredSettings?.model || this.model,
      effort: settings.effortLevel,
    });
    return res.outcome === 'updated-live';
  }

  async getContextUsage() {
    if (!this._usage || this._usage.size <= 0) {
      throw new UnsupportedOperationError('getContextUsage', 'agy');
    }
    return {
      totalTokens: this._usage.used,
      maxTokens: this._usage.size,
      percentage: (this._usage.used / this._usage.size) * 100,
      model: this.model || null,
    };
  }

  async steerTurn() {
    return { outcome: 'unavailable', reason: 'not-supported-v1' };
  }

  injectUserMessage() {
    return false;
  }

  fireUserMessage(text) {
    if (this.closed || this.inFlight || this.pendingQueue.length > 0) return false;
    if (typeof text !== 'string' || !text.trim()) return false;
    const isCompact = /^\/compact(?:\s|$)/i.test(text.trim());
    void this.send(text, { _internal: true, _isCompact: isCompact }).catch((err) => {
      this.logger?.warn?.(`[${this.label}] agy internal turn failed: ${err?.code || err?.message}`);
    });
    return true;
  }

  drainQueue(code = 'INTERRUPTED') {
    const drained = [];
    // Skip index 0 if it is currently executing; caller uses interrupt() or kill() for active turn
    const startIdx = this._current && this.pendingQueue[0] === this._current ? 1 : 0;
    while (this.pendingQueue.length > startIdx) {
      drained.push(this.pendingQueue.pop());
    }
    const err = new AgyProcessError(`AGY queued turn drained (${code}).`, code, {
      providerErrorCode: code,
      replaySafe: true,
    });
    for (const item of drained) {
      item.deferred.reject(err);
    }
    return drained.length;
  }

  async resetSession() {
    const hadOpen = !this.closed;
    const drained = this.drainQueue('RESET_SESSION');
    await this.kill('reset-session');
    return { closed: hadOpen, drainedPendings: drained };
  }

  async kill(reason = 'kill') {
    if (this._killPromise) return this._killPromise;
    this._killPromise = (async () => {
      this.closed = true;
      this.state = 'Closed';
      const active = this._current;
      this._current = null;
      this.inFlight = false;
      this.activeTurnSettings = null;
      this.admittingTurnSettings = null;
      if (active) {
        if (active.timer) clearTimeout(active.timer);
        if (active.killTimer) clearTimeout(active.killTimer);
        if (this.pendingQueue[0] === active) this.pendingQueue.shift();
        active.deferred.reject(new AgyProcessError(
          `AGY process killed (${reason}).`,
          reason === 'interrupt-timeout'
            ? 'INTERRUPTED'
            : reason === 'turn-timeout'
              ? 'AGY_TURN_TIMEOUT'
              : 'PROCESS_KILLED',
          { replaySafe: !active.hadSideEffects },
        ));
      }
      this.drainQueue('PROCESS_KILLED');

      const client = this._client;
      if (client) {
        if (this.providerSessionId && !client.closed) {
          await client.request('session/close', { sessionId: this.providerSessionId }, { timeoutMs: 1_000 })
            .catch(() => {});
        }
        await client.close().catch(() => {});
      }
      this._emitCloseOnce(0);
    })();
    return this._killPromise;
  }
}

module.exports = {
  AgyProcess,
  AgyProcessError,
  isResumeNotFoundError,
};
