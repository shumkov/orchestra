// provenance: polygram lib/process/sdk-process.js — the SDK-Query backend; @anthropic-ai/claude-agent-sdk is an OPTIONAL dep, lazy-required only when a pm:sdk session actually starts
/**
 * SdkProcess — one @anthropic-ai/claude-agent-sdk Query, wrapped as a
 * Process for the generic ProcessManager.
 *
 * Direct extraction of the per-entry guts from the pre-0.10.0
 * `lib/sdk/process-manager.js` ProcessManagerSdk class. What was
 * `entry.X` is now `this.X`; what was `pm.onInit(sessionKey, ...)`
 * is now `this.emit('init', ...)`.
 *
 * Architecture invariants (unchanged from the previous pm impl):
 *   D1 stream subscription: SDKAssistantMessage cumulative
 *   D2 long-lived Query per chat
 *   D3 /effort via applyFlagSettings (no respawn)
 *   D5 Options.env SHADOW — buildSdkOptions enumerates everything
 *   D6 Query.close() is fast — close timeout safe
 *   D7 killChat Promise.allSettled with timeout per Query
 *   D8 drainQueue(code) owns drain logic
 *   Normal sends serialize; injection explicitly permits a mid-turn fold
 *
 * Phase 0 spike + audit findings preserved:
 *   R1-F1 hot-path: drainQueue / injectUserMessage / steer NEVER throw
 *   R1-F2 query.close() is synchronous void; await iteratePromise
 *   F-spike-1 — TmuxProcess uses --permission-mode acceptEdits (separate
 *               file, Phase 2); SdkProcess mirrors via Options.permissionMode
 *
 * cost = 1 (default SDK weight; tmux backend will override to 3).
 */

'use strict';

// Lazy: the Anthropic SDK is an OPTIONAL dependency. Requiring this module must NOT
// load it — only constructing an actual pm:sdk query does. cli-only consumers (water)
// never take this path, so they never need the dep installed.
let _sdkQuery = null;
function sdkQuery(...args) {
  if (!_sdkQuery) {
    try { _sdkQuery = require('@anthropic-ai/claude-agent-sdk').query; }
    catch (e) { throw new Error('orchestra: pm:sdk needs the optional @anthropic-ai/claude-agent-sdk dependency installed (' + e.message + ')'); }
  }
  return _sdkQuery(...args);
}
const { Process, UnsupportedOperationError } = require('./process');
const { randomUUID } = require('node:crypto');
const { isTransientHttpError } = require('../error/classify');

// ─── Constants ────────────────────────────────────────────────────

const DEFAULT_QUEUE_CAP = 50;
const DEFAULT_QUERY_CLOSE_TIMEOUT_MS = 5000;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 2500;
const MAX_TRANSIENT_RETRIES = 1;
const DEFAULT_IDLE_MS = 600_000;
const DEFAULT_MAX_TURN_MS = 30 * 60_000;
const VISIBILITY_HEARTBEAT_MS = 30 * 1000;

// Parity with TmuxProcess (R2-F1 / G5b): strip C0 control chars + DEL
// before sending to the SDK. Allows \t (0x09) and \n (0x0a) through.
// Same regex as `lib/tmux/tmux-runner.js` CONTROL_CHAR_RE — keep in sync.
const CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;
function sanitizeControlChars(text) {
  return typeof text === 'string' ? text.replace(CONTROL_CHAR_RE, '') : text;
}

// ─── Helpers ──────────────────────────────────────────────────────

/**
 * Pull cumulative user-visible text from an SDKAssistantMessage.
 * Same shape as today's stream-json assistant events (per D1):
 * `event.message.content[]` with text blocks. Colon-suffix
 * normalisation matches the CLI pm — "Listing deps:" → "Listing deps…"
 * so a trailing assistant message doesn't read as half-formed.
 */
function extractAssistantText(event) {
  const blocks = event?.message?.content;
  if (!Array.isArray(blocks)) return '';
  const parts = [];
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    }
  }
  return parts.join('\n\n').trim().replace(/([^:]):\s*$/, '$1…');
}

/**
 * Sum usage across distinct assistant message ids.
 */
function sumUsage(usageByMessage) {
  const out = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };
  for (const u of usageByMessage.values()) {
    if (!u) continue;
    if (Number.isFinite(u.input_tokens)) out.input_tokens += u.input_tokens;
    if (Number.isFinite(u.output_tokens)) out.output_tokens += u.output_tokens;
    if (Number.isFinite(u.cache_creation_input_tokens)) {
      out.cache_creation_input_tokens += u.cache_creation_input_tokens;
    }
    if (Number.isFinite(u.cache_read_input_tokens)) {
      out.cache_read_input_tokens += u.cache_read_input_tokens;
    }
  }
  return out;
}

/**
 * Create the writable-end-of-AsyncIterable that send() / steer() /
 * injectUserMessage() push user messages onto. SDK's `query({ prompt:
 * <this> })` consumes from the read end via `for await`.
 *
 * Bounded by queueCap (D5). Push beyond cap drops OLDEST queued
 * (non-yielded) message; caller's onDrop handler rejects the
 * corresponding pending.
 */
function makeInputController({ queueCap = DEFAULT_QUEUE_CAP } = {}) {
  const queue = [];
  const waiters = [];
  let closed = false;
  let dropCallback = null;

  const iter = {
    [Symbol.asyncIterator]() { return iter; },
    next() {
      if (queue.length) {
        return Promise.resolve({ value: queue.shift(), done: false });
      }
      if (closed) {
        return Promise.resolve({ value: undefined, done: true });
      }
      return new Promise((resolve) => waiters.push(resolve));
    },
    async return() {
      closed = true;
      while (waiters.length) waiters.shift()({ value: undefined, done: true });
      return { value: undefined, done: true };
    },
  };

  function push(msg) {
    if (closed) {
      throw Object.assign(new Error('input controller closed'),
        { code: 'INPUT_CLOSED' });
    }
    if (waiters.length) {
      waiters.shift()({ value: msg, done: false });
      return;
    }
    queue.push(msg);
    while (queue.length > queueCap) {
      const dropped = queue.shift();
      if (dropCallback) {
        try { dropCallback(dropped); } catch { /* swallow */ }
      }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    while (waiters.length) waiters.shift()({ value: undefined, done: true });
  }

  function onDrop(cb) { dropCallback = cb; }

  function remove(uuid) {
    const index = queue.findIndex(msg => msg.uuid === uuid);
    if (index < 0) return false;
    queue.splice(index, 1);
    return true;
  }

  return { iter, push, close, onDrop, remove, get size() { return queue.length; } };
}

// ─── SdkProcess ────────────────────────────────────────────────────

class SdkProcess extends Process {
  /**
   * @param {object} opts
   * @param {string} opts.sessionKey
   * @param {string|null} opts.chatId
   * @param {string|null} opts.threadId
   * @param {string} opts.label
   * @param {Function} opts.spawnFn — (sessionKey, ctx) → SdkOptions OR { query, inputController } for test paths
   * @param {object} [opts.db] — used for _logEvent + clearSessionId on resetSession
   * @param {object} [opts.logger=console]
   * @param {number} [opts.queueCap]
   * @param {number} [opts.queryCloseTimeoutMs]
   */
  constructor({
    sessionKey, chatId, threadId, label,
    spawnFn,
    db = null,
    logger = console,
    queueCap = DEFAULT_QUEUE_CAP,
    queryCloseTimeoutMs = DEFAULT_QUERY_CLOSE_TIMEOUT_MS,
  } = {}) {
    super({ sessionKey, chatId, threadId, label });
    if (typeof spawnFn !== 'function') throw new TypeError('SdkProcess: spawnFn required');
    this.backend = 'sdk';
    this.spawnFn = spawnFn;
    this.db = db;
    this.logger = logger;
    this.queueCap = queueCap;
    this.queryCloseTimeoutMs = queryCloseTimeoutMs;

    // Underlying Query state
    this.query = null;
    this.inputController = null;
    this.iteratePromise = null;
    this.lastUsedTs = Date.now();
    this._replyOwner = null;
    this._activeAttempt = null;
    this._retiredInputIds = new Set();
    this._survivingInputIds = new Set();
    this._interruptPromise = null;

    // pendingQueue is inherited as [] from the abstract Process base.
    // claudeSessionId is inherited as null.
  }

  get cost() { return 1; }

  // ─── Lifecycle ──────────────────────────────────────────────────

  async start(ctx) {
    const spawnResult = this.spawnFn(this.sessionKey, ctx);
    // spawnFn may return either SdkOptions (production) or
    // { query, inputController } (test fakeQuery shortcut), or a
    // ready Query instance directly.
    if (spawnResult && typeof spawnResult.next === 'function') {
      // Already a Query instance (test path).
      this.query = spawnResult;
      this.inputController = makeInputController({ queueCap: this.queueCap });
      this.query.streamInput?.(this.inputController.iter).catch(() => {});
    } else if (spawnResult && spawnResult.query && spawnResult.inputController) {
      this.query = spawnResult.query;
      this.inputController = spawnResult.inputController;
    } else {
      this.inputController = makeInputController({ queueCap: this.queueCap });
      this.query = sdkQuery({
        prompt: this.inputController.iter,
        options: spawnResult || {},
      });
    }

    this.inputController.onDrop((dropped) => this._handleQueueDrop(dropped));

    // Run iteration in the background. When the SDK loop exits, we
    // mark closed, drain remaining pendings with err, fire 'close',
    // and `emit('idle')` so the pm can signal any parked LRU waiter.
    this.iteratePromise = this._runIteration().catch((err) => {
      this.logger.error?.(`[${this.label}] iteration crashed: ${err?.message || err}`);
      this._failAllPendings(err);
    });
  }

  async _runIteration() {
    let closeEmitted = false;
    try {
      for await (const msg of this.query) {
        await this._handleEvent(msg);
        if (this.closed) break;
      }
    } catch (err) {
      this._failAllPendings(err);
      this.emit('close', err.code === 'AbortError' ? 0 : 1);
      closeEmitted = true;
    } finally {
      const alreadyClosed = this.closed;
      this.closed = true;
      this.inFlight = false;
      if (!closeEmitted && !alreadyClosed) this.emit('close', 0);
      this.emit('idle');
    }
  }

  // ─── Event handler — the heart of the per-Process state machine ──

  async _handleEvent(msg) {
    if (this.closed) return;
    const candidate = this.pendingQueue[0];
    const child = msg.parent_tool_use_id != null;
    const ids = [...(Array.isArray(msg.user_message_uuids) ? msg.user_message_uuids : []),
      msg.user_message_uuid].filter(id => typeof id === 'string');
    const replyFrame = !child && ['assistant', 'stream_event', 'partial_assistant', 'result'].includes(msg.type);
    if (replyFrame && ids.length) {
      this._replyOwner = candidate?.inputIds?.size && ids.some(id => candidate.inputIds.has(id))
        ? { pending: candidate, attempt: candidate.attemptId, inputIds: candidate.inputIds }
        : ids.some(id => this._retiredInputIds.has(id))
          ? { retired: true, inputIds: new Set(ids) } : null;
    }
    const foreignOrigin = msg.origin && msg.origin.kind !== 'human';
    if (replyFrame && foreignOrigin && !ids.length) this._replyOwner = null;
    const bound = this._replyOwner?.pending === candidate
      && this._replyOwner?.attempt === candidate?.attemptId && !this._replyOwner?.retired;
    const head = child ? null : replyFrame
      ? (bound && (!foreignOrigin || ids.length > 0) ? candidate : null)
      : candidate;
    const retired = this._replyOwner?.retired === true;

    if (msg.type === 'result' && !child) {
      const terminalIds = ids.length ? ids : [...(this._replyOwner?.inputIds || [])];
      this._replyOwner = null;
      for (const id of terminalIds) {
        this._survivingInputIds.delete(id);
        this._interruptTerminatedIds?.add(id);
      }
      if (this._activeAttempt && (head === this._activeAttempt.pending
        || terminalIds.some(id => this._activeAttempt.inputIds.has(id)))) this._activeAttempt = null;
      if (!head) {
        this._activateNext();
        return;
      }
    }

    if (head && this._isActivityEvent(msg)) {
      head.resetIdleTimer?.();
    }

    if (msg.type === 'system' && msg.subtype === 'init') {
      this.claudeSessionId = msg.session_id || null;
      this.emit('init', msg);
      return;
    }

    // rc.29: stream_event with content_block_start of type='thinking'.
    if (msg.type === 'stream_event' && head && !head.thinkingFired) {
      const ev = msg.event;
      const isThinkingStart = ev?.type === 'content_block_start'
        && ev?.content_block?.type === 'thinking';
      if (isThinkingStart) {
        head.thinkingFired = true;
        this.emit('thinking');
      }
      return;
    }

    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      // Sequence: await listeners before processing next event so a
      // fresh assistant message after boundary routes to new bubble.
      const listeners = this.listeners('compact-boundary');
      for (const fn of listeners) {
        try { await fn(msg); }
        catch (err) { this.logger.error?.(`[${this.label}] compact-boundary listener: ${err.message}`); }
      }
      this._logEvent('compact-boundary', {
        session_key: this.sessionKey,
        trigger: msg.compact_metadata?.trigger ?? null,
        pre_tokens: msg.compact_metadata?.pre_tokens ?? null,
        post_tokens: msg.compact_metadata?.post_tokens ?? null,
      });
      return;
    }

    if (msg.type === 'assistant' && !head) {
      // Unowned assistant output can arrive while a user request is pending.
      if (msg.parent_tool_use_id != null || retired) return;
      const text = extractAssistantText(msg);
      if (!text) return;
      this.emit('autonomous-assistant-message', msg);
      return;
    }

    if (msg.type === 'assistant' && head) {
      // Subagent filter: top-level only.
      if (msg.parent_tool_use_id != null) return;

      const messageId = msg.message?.id;
      const added = extractAssistantText(msg);
      const hasToolUse = Array.isArray(msg.message?.content)
        && msg.message.content.some((b) => b?.type === 'tool_use');

      if (added || hasToolUse) {
        head.fireFirstStream?.();
        head.firstAssistantSeen = true;
      }

      if (messageId != null && msg.message?.usage) {
        head.usageByMessage.set(messageId, msg.message.usage);
      }

      if (hasToolUse) {
        for (const b of msg.message.content) {
          if (b?.type === 'tool_use') {
            head.toolUseCount++;
            if (b.name) this.emit('tool-use', b.name);
          }
        }
      }

      // rc.45: multi-segment same-bubble streaming.
      if (added) {
        const isNewMessage = head.lastAssistantMessageId != null
          && messageId != null
          && head.lastAssistantMessageId !== messageId
          && head.streamText
          && head.streamText.length > 0;
        if (isNewMessage) {
          if (head.pendingSteerCausesNewBubble) {
            // Steered: fire assistant-message-start so streamer
            // forceNewMessage's.
            const listeners = this.listeners('assistant-message-start');
            for (const fn of listeners) {
              try { await fn(); }
              catch (err) { this.logger.error?.(`[${this.label}] assistant-message-start: ${err.message}`); }
            }
            head.priorMessagesText = '';
            head.pendingSteerCausesNewBubble = false;
          } else {
            head.priorMessagesText = head.streamText;
          }
        }
        if (messageId != null) head.lastAssistantMessageId = messageId;
        head.streamText = head.priorMessagesText
          ? head.priorMessagesText + '\n\n' + added
          : added;
        this.emit('stream-chunk', head.streamText);
      }
      return;
    }

    if (msg.type === 'result' && head) {
      // Transient retry: retry once if turn hit 5xx/429 BEFORE any
      // assistant content arrived.
      const errSignal = msg.error || msg.subtype;
      const isError = msg.subtype !== 'success';
      const shouldRetry = isError
        && !head.firstAssistantSeen
        && head.transientRetries < MAX_TRANSIENT_RETRIES
        && head.prompt != null
        && isTransientHttpError({ message: errSignal, subtype: msg.subtype });
      if (shouldRetry) {
        this._retirePendingInput(head);
        head.transientRetries++;
        this._logEvent('transient-retry', {
          session_key: this.sessionKey,
          chat_id: this.chatId,
          attempt: head.transientRetries,
          subtype: msg.subtype,
          error: typeof errSignal === 'string' ? errSignal.slice(0, 200) : null,
        });
        head.usageByMessage = new Map();
        head.toolUseCount = 0;
        head.streamText = '';
        head.lastAssistantMessageId = null;
        head.resetIdleTimer?.();
        setTimeout(() => {
          if (this.pendingQueue[0] !== head || this.closed) return;
          try {
            this._submitPending(head);
          } catch (err) {
            this.pendingQueue.shift();
            head.clearTimers();
            head.reject(err);
            this._activateNext();
          }
        }, DEFAULT_TRANSIENT_RETRY_DELAY_MS);
        return;
      }

      // Normal resolution.
      this.pendingQueue.shift();
      head.clearTimers();
      this.emit('result', msg, head);
      const usageTotals = sumUsage(head.usageByMessage);
      head.resolve({
        text: msg.result || '',
        sessionId: msg.session_id,
        cost: msg.total_cost_usd,
        duration: msg.duration_ms,
        error: isError ? (msg.error || msg.subtype) : null,
        ...(isError
          ? { replaySafe: !head.firstAssistantSeen && !head.hadFoldedInput && (head.inputIds?.size ?? 0) <= 1 }
          : {}),
        metrics: {
          inputTokens: usageTotals.input_tokens,
          outputTokens: usageTotals.output_tokens,
          cacheCreationTokens: usageTotals.cache_creation_input_tokens,
          cacheReadTokens: usageTotals.cache_read_input_tokens,
          numAssistantMessages: head.usageByMessage.size,
          numToolUses: head.toolUseCount,
          resultSubtype: msg.subtype || null,
        },
      });

      this._activateNext();
      return;
    }
  }

  _isActivityEvent(msg) {
    if (!msg?.type) return false;
    if (msg.type === 'assistant') return true;
    if (msg.type === 'partial_assistant') return true;
    if (msg.type === 'stream_event') return true;
    if (msg.type === 'tool_progress') return true;
    if (msg.type === 'user') return true;
    return false;
  }

  // ─── send ──────────────────────────────────────────────────────

  send(prompt, {
    timeoutMs = DEFAULT_IDLE_MS,
    maxTurnMs = DEFAULT_MAX_TURN_MS,
    context = {},
  } = {}) {
    // Parity with TmuxProcess: strip C0/DEL control chars before any
    // queue work. Same regex (G5b). Emit 'prompt-sanitized' when we
    // actually changed something so observability matches tmux.
    const safePrompt = sanitizeControlChars(prompt);
    if (typeof prompt === 'string' && safePrompt.length !== prompt.length) {
      const stripped = prompt.length - safePrompt.length;
      this.logger.warn?.(
        `[${this.label}] stripped ${stripped} control chars from prompt`,
      );
      this.emit('prompt-sanitized', { stripped, source: 'send' });
    }
    prompt = safePrompt;

    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('No process for session'));

      this.lastUsedTs = Date.now();

      let idleTimer = null;
      let maxTimer = null;
      let visibilityTimer = null;
      let activated = false;

      const armVisibilityTimer = () => {
        if (visibilityTimer) clearInterval(visibilityTimer);
        visibilityTimer = setInterval(() => {
          if (!this.pendingQueue.includes(pending)) {
            if (visibilityTimer) { clearInterval(visibilityTimer); visibilityTimer = null; }
            return;
          }
          const r = pending.context?.reactor;
          if (r && typeof r.heartbeat === 'function') {
            try { r.heartbeat(); } catch { /* defensive */ }
          }
        }, VISIBILITY_HEARTBEAT_MS);
        visibilityTimer.unref?.();
      };

      const clearTimers = () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
        if (visibilityTimer) { clearInterval(visibilityTimer); visibilityTimer = null; }
      };

      const pending = {
        resolve: (r) => { clearTimers(); resolve(r); },
        reject: (e) => { clearTimers(); reject(e); },
        clearTimers,
        startedAt: null,
        streamText: '',
        context,
        idleTimer: null,
        maxTimer: null,
        activated: false,
        usageByMessage: new Map(),
        lastUsageMessageId: null,
        toolUseCount: 0,
        firstStreamFired: false,
        prompt,
        transientRetries: 0,
        firstAssistantSeen: false,
        thinkingFired: false,
        priorMessagesText: '',
        pendingSteerCausesNewBubble: false,
        lastAssistantMessageId: null,
        inputIds: new Set(),
        attemptId: null,
      };

      pending.fireFirstStream = () => {
        if (pending.firstStreamFired) return;
        pending.firstStreamFired = true;
        try { context?.onFirstStream?.(); }
        catch (err) { this.logger.error?.(`[${this.label}] onFirstStream: ${err.message}`); }
      };

      const fireTimeout = (reason) => {
        if (this.pendingQueue[0] !== pending) return;
        this._logEvent('turn-timeout', {
          session_key: this.sessionKey,
          chat_id: this.chatId,
          reason,
        });
        this.pendingQueue.shift();
        this._retirePendingInput(pending);
        pending.reject(new Error(reason));
        void this.interrupt();
      };

      const armIdle = () => setTimeout(
        () => fireTimeout(`Timeout: ${timeoutMs / 1000}s idle with no Claude activity`),
        timeoutMs,
      );

      pending.activate = () => {
        if (activated) return;
        activated = true;
        pending.activated = true;
        pending.startedAt = Date.now();
        idleTimer = armIdle();
        pending.idleTimer = idleTimer;
        maxTimer = setTimeout(
          () => fireTimeout(`Turn exceeded ${maxTurnMs / 1000}s wall-clock ceiling`),
          maxTurnMs,
        );
        pending.maxTimer = maxTimer;
        armVisibilityTimer();
        try { context?.onActivate?.(); }
        catch (err) { this.logger.error?.(`[${this.label}] onActivate: ${err.message}`); }
        if (this.closed || this.pendingQueue[0] !== pending) return;
        try { this._submitPending(pending); }
        catch (err) {
          const index = this.pendingQueue.indexOf(pending);
          if (index >= 0) this.pendingQueue.splice(index, 1);
          this._retirePendingInput(pending);
          pending.reject(err);
          this._activateNext();
        }
      };

      pending.resetIdleTimer = () => {
        if (!activated) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = armIdle();
        pending.idleTimer = idleTimer;
      };

      // Push into queue, enforce queueCap.
      this.pendingQueue.push(pending);
      this.inFlight = true;
      while (this.pendingQueue.length > this.queueCap) {
        const dropped = this.pendingQueue.splice(1, 1)[0];
        if (!dropped) break;
        dropped.clearTimers?.();
        const dropErr = Object.assign(
          new Error(`queue overflow: dropped (queue cap ${this.queueCap})`),
          { code: 'QUEUE_OVERFLOW' },
        );
        this._logEvent('queue-overflow-drop', {
          session_key: this.sessionKey,
          chat_id: this.chatId,
          queue_len: this.pendingQueue.length,
          source_msg_id: dropped.context?.sourceMsgId ?? null,
        });
        this.emit('queue-drop', dropped);
        dropped.reject(dropErr);
      }

      this._activateNext();
    });
  }

  // ─── Per-session control surface ────────────────────────────────

  async interrupt() {
    if (this.closed) return false;
    if (this._interruptPromise) return this._interruptPromise;
    this._interruptTerminatedIds = new Set();
    const operation = (async () => {
    try {
      const receipt = await this.query.interrupt?.();
      if (Array.isArray(receipt?.still_queued)) {
        const knownIds = new Set([...this._retiredInputIds,
          ...this.pendingQueue.flatMap(p => [...(p.inputIds || [])])]);
        for (const id of receipt.still_queued) {
          if (knownIds.has(id) && !this._interruptTerminatedIds.has(id)) this._survivingInputIds.add(id);
        }
        this._activeAttempt = null;
      }
    }
    catch (err) {
      this.logger.error?.(`[${this.label}] interrupt: ${err.message}`);
      this._failAllPendings(err);
      await this._closeQuery('interrupt-failed');
      return false;
    }
    this._logEvent('interrupt-applied', { session_key: this.sessionKey });
    // Parity with TmuxProcess: emit as event so cross-backend consumers
    // can observe interrupts without subscribing to backend-specific channels.
    this.emit('interrupt-applied', { backend: this.backend });
    return true;
    })();
    this._interruptPromise = operation;
    try { return await operation; }
    finally {
      this._interruptPromise = null;
      this._interruptTerminatedIds = null;
      this._activateNext();
    }
  }

  drainQueue(errCode = 'INTERRUPTED') {
    let count = 0;
    while (this.pendingQueue.length > 0) {
      const p = this.pendingQueue.shift();
      this._retirePendingInput(p);
      p.clearTimers?.();
      const err = Object.assign(new Error(`drained:${errCode}`), { code: errCode });
      try { p.reject(err); } catch { /* swallow */ }
      count++;
    }
    this.inFlight = false;
    this._logEvent('drain-queue', { session_key: this.sessionKey, code: errCode, count });
    return count;
  }

  async setModel(model) {
    if (this.closed) return false;
    try { await this.query.setModel?.(model); return true; }
    catch (err) {
      this.logger.error?.(`[${this.label}] setModel: ${err.message}`);
      return false;
    }
  }

  async setPermissionMode(mode) {
    if (this.closed) return false;
    try { await this.query.setPermissionMode?.(mode); return true; }
    catch (err) {
      this.logger.error?.(`[${this.label}] setPermissionMode: ${err.message}`);
      return false;
    }
  }

  async applyFlagSettings(settings) {
    if (this.closed) return false;
    try { await this.query.applyFlagSettings?.(settings); return true; }
    catch (err) {
      this.logger.error?.(`[${this.label}] applyFlagSettings: ${err.message}`);
      return false;
    }
  }

  steer(text, { shouldQuery = false } = {}) {
    if (this.closed) return false;
    try {
      this.inputController.push({
        type: 'user',
        uuid: this._injectedInputId(),
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
        priority: 'now',
        shouldQuery,
      });
      const head = this.pendingQueue?.[0];
      if (head) head.hadFoldedInput = true;
      this._logEvent('steer', {
        session_key: this.sessionKey,
        chat_id: this.chatId,
        should_query: shouldQuery,
        text_len: text?.length ?? 0,
      });
      return true;
    } catch (err) {
      this.logger.error?.(`[${this.label}] steer: ${err.message}`);
      return false;
    }
  }

  injectUserMessage({ content, priority = 'next', shouldQuery, parent_tool_use_id = null } = {}) {
    if (this.closed) return false;
    if (typeof content !== 'string' || !content) {
      // R1-F1: hot path — never throw. Just refuse.
      return false;
    }
    // Parity with TmuxProcess (G5b): strip C0/DEL before push. Refuse
    // if the result is empty so caller falls through to pm.send path.
    const safeContent = sanitizeControlChars(content);
    if (!safeContent) return false;
    if (safeContent.length !== content.length) {
      this.emit('prompt-sanitized', {
        stripped: content.length - safeContent.length,
        source: 'inject',
      });
    }
    content = safeContent;
    try {
      const msg = {
        type: 'user',
        uuid: this._injectedInputId(),
        message: { role: 'user', content },
        parent_tool_use_id,
      };
      if (priority !== undefined) msg.priority = priority;
      if (shouldQuery !== undefined) msg.shouldQuery = shouldQuery;
      this.inputController.push(msg);
      const head = this.pendingQueue?.[0];
      if (head) {
        head.pendingSteerCausesNewBubble = true;
        head.hadFoldedInput = true;
      }
      this._logEvent('inject-user-message', {
        session_key: this.sessionKey,
        chat_id: this.chatId,
        priority: priority ?? null,
        should_query: shouldQuery ?? null,
        text_len: content.length,
      });
      // Parity with TmuxProcess: emit a hot-path event so EventEmitter
      // consumers (and the cross-backend contract suite) can observe
      // injection consistently across backends.
      this.emit('inject-user-message', {
        text_len: content.length,
        priority: priority ?? null,
        shouldQuery: shouldQuery ?? null,
      });
      return true;
    } catch (err) {
      this.logger.error?.(`[${this.label}] injectUserMessage: ${err.message}`);
      // Parity with TmuxProcess: surface transport failure as an event
      // so cross-backend consumers can observe it consistently.
      this.emit('inject-fail', { err: err.message, source: 'inject' });
      return false;
    }
  }

  /**
   * Fire-and-forget user-message push. Used by polygram's slash-command
   * paths (/compact). SDK's inputController accepts pushes anytime;
   * tmux pastes into the TUI. Returns boolean.
   */
  fireUserMessage(text) {
    if (this.closed) return false;
    if (typeof text !== 'string' || !text) return false;
    try {
      this.inputController.push({
        type: 'user',
        uuid: randomUUID(),
        message: { role: 'user', content: text },
        parent_tool_use_id: null,
      });
      return true;
    } catch (err) {
      this.logger.error?.(`[${this.label}] fireUserMessage: ${err.message}`);
      return false;
    }
  }

  async resetSession({ reason = 'user-requested' } = {}) {
    const drainedPendings = this.drainQueue('RESET_SESSION');
    const closed = await this._closeQuery(reason);
    if (this.db?.clearSessionId) {
      try { this.db.clearSessionId(this.sessionKey); }
      catch (err) { this.logger.error?.(`[${this.label}] clearSessionId: ${err.message}`); }
    }
    this._logEvent('session-reset', {
      session_key: this.sessionKey, reason, drained_pendings: drainedPendings, closed,
    });
    return { closed, drainedPendings };
  }

  async getContextUsage() {
    if (this.closed) throw new UnsupportedOperationError('getContextUsage', this.backend);
    if (typeof this.query?.getContextUsage !== 'function') {
      throw new UnsupportedOperationError('getContextUsage', this.backend);
    }
    return this.query.getContextUsage();
  }

  // ─── kill ──────────────────────────────────────────────────────

  async kill(reason = 'kill') {
    this.drainQueue('KILLED');
    await this._closeQuery(reason);
  }

  /**
   * Race Query.close() against the close timeout. Returns true if
   * close resolved cleanly; false if it timed out. Per D7.
   */
  async _closeQuery(reason) {
    if (this.closed) return true;
    this.closed = true;
    this._replyOwner = null;
    try { this.inputController?.close(); } catch { /* swallow */ }
    let timedOut = false;
    const closeP = (async () => {
      try { await this.query?.close?.(); }
      catch (err) {
        this.logger.error?.(`[${this.label}] query.close: ${err.message}`);
      }
    })();
    const timerP = new Promise((resolve) => setTimeout(() => {
      timedOut = true;
      resolve();
    }, this.queryCloseTimeoutMs));
    await Promise.race([closeP, timerP]);
    if (timedOut) {
      this._logEvent('evict-close-timeout', {
        session_key: this.sessionKey, reason, timeout_ms: this.queryCloseTimeoutMs,
      });
    }
    this.emit('close', timedOut ? 1 : 0);
    this._retiredInputIds.clear();
    this._survivingInputIds.clear();
    this._activeAttempt = null;
    return !timedOut;
  }

  // ─── Helpers ────────────────────────────────────────────────────

  _failAllPendings(err) {
    const clonePerPending = this.pendingQueue.length > 1;
    while (this.pendingQueue.length > 0) {
      const p = this.pendingQueue.shift();
      this._retirePendingInput(p);
      p.clearTimers?.();
      const replaySafe = !p.firstAssistantSeen && !p.hadFoldedInput && (p.inputIds?.size ?? 0) <= 1;
      let rejection = err;
      if (err && typeof err === 'object') {
        if (clonePerPending || !Object.isExtensible(err)) {
          if (err instanceof Error) {
            rejection = new Error(err.message, { cause: err });
            rejection.name = err.name;
            for (const key of Object.keys(err)) {
              rejection[key] = err[key];
            }
          } else {
            rejection = { ...err };
          }
        }
        try { rejection.replaySafe = replaySafe; } catch { /* frozen */ }
      }
      try { p.reject(rejection); } catch { /* swallow */ }
    }
    this.inFlight = false;
  }

  _handleQueueDrop(droppedMsg) {
    // An input drop only rejects the normal submission it removed;
    // injected or standalone messages have no separate completion.
    const index = this.pendingQueue.findIndex(p => p.attemptId === droppedMsg?.uuid);
    if (index < 0) return;
    const dropped = this.pendingQueue.splice(index, 1)[0];
    if (!dropped) return;
    if (this._activeAttempt?.pending === dropped) this._activeAttempt = null;
    dropped.clearTimers?.();
    const err = Object.assign(
      new Error(`queue overflow: dropped (queue cap ${this.queueCap})`),
      { code: 'QUEUE_OVERFLOW' },
    );
    this._logEvent('queue-overflow-drop', {
      session_key: this.sessionKey,
      chat_id: this.chatId,
      queue_len: this.pendingQueue.length,
      source_msg_id: dropped.context?.sourceMsgId ?? null,
    });
    this.emit('queue-drop', dropped);
    this._retirePendingInput(dropped);
    dropped.reject(err);
    this._activateNext();
  }

  _activateNext() {
    if (this.closed || this._activeAttempt || this._interruptPromise || this._survivingInputIds.size) return;
    if (this.pendingQueue.length) this.pendingQueue[0].activate();
    else {
      this.inFlight = false;
      this.emit('idle');
    }
  }

  _submitPending(pending) {
    const uuid = randomUUID();
    pending.attemptId = uuid;
    pending.inputIds = new Set([uuid]);
    this._activeAttempt = { pending, inputIds: pending.inputIds };
    try {
      this.inputController.push({ type: 'user', uuid,
        message: { role: 'user', content: pending.prompt }, parent_tool_use_id: null });
    } catch (err) {
      this._activeAttempt = null;
      throw err;
    }
  }

  _injectedInputId() {
    const uuid = randomUUID();
    const head = this.pendingQueue[0];
    if (head?.activated) head.inputIds.add(uuid);
    return uuid;
  }

  _retirePendingInput(pending) {
    if (this._replyOwner?.pending === pending) this._replyOwner.retired = true;
    let removedActive = false;
    for (const id of pending.inputIds || []) {
      this._retiredInputIds.add(id);
      if (this.inputController?.remove?.(id) && id === pending.attemptId) removedActive = true;
    }
    if (removedActive && this._activeAttempt?.pending === pending) this._activeAttempt = null;
  }

  _logEvent(kind, detail) {
    if (!this.db?.logEvent) return;
    try { this.db.logEvent(kind, detail); }
    catch (err) { this.logger.error?.(`[sdk-process] logEvent ${kind} failed: ${err.message}`); }
  }
}

module.exports = {
  SdkProcess,
  extractAssistantText,
  sumUsage,
  makeInputController,
  // Constants exposed for tests + the pm
  DEFAULT_QUEUE_CAP,
  DEFAULT_QUERY_CLOSE_TIMEOUT_MS,
  DEFAULT_TRANSIENT_RETRY_DELAY_MS,
  MAX_TRANSIENT_RETRIES,
  DEFAULT_IDLE_MS,
  DEFAULT_MAX_TURN_MS,
};
