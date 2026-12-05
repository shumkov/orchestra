// provenance: polygram@0.17.11 lib/process/factory.js (git 746bca6) — adapt: env prefix WATER_, bridge name water-bridge, vendor path (SHARED-LIB.md).
/**
 * Process factory — chooses + constructs the right Process subclass
 * per session, based on chat / topic / bot config.
 *
 * Backends (post-0.12):
 *   - 'sdk' → SdkProcess (long-lived SDK Query, per-token API billing)
 *   - 'cli' → CliProcess (claude TUI in tmux + Channels MCP bridge + hooks ndjson,
 *                          subscription billing; default production path)
 *
 * Config aliases (back-compat for existing chat configs):
 *   - 'channels' → 'cli' (0.11.0-channels driver folded into CliProcess)
 *   - 'tmux'     → 'cli' (0.10.0 tmux backend deleted in 0.12 Phase 4;
 *                          existing configs keep working via this alias)
 *
 * Backend selection precedence:
 *   topicConfig.pm > chatConfig.pm > config.bot.pm > 'sdk'
 *
 * Per-backend wiring requirements:
 *   cli — tmuxRunner + botName + toolDispatcher + claudeBin
 *
 * If a backend is configured but its wiring is missing, we log a loud
 * warning and fall back to SDK so the daemon stays up (R2-F7 — never
 * silent-fail config).
 *
 * @see docs/0.10.0-process-manager-abstraction-plan.md §6.4
 * @see docs/0.11.0-channels-driver-plan.md
 * @see docs/0.12.0-cli-driver-plan.md
 */

'use strict';

const path = require('node:path');
const { createHash } = require('node:crypto');

// orchestra ships BOTH Claude-session backends. The SDK backend lives in
// ./sdk-process; @anthropic-ai/claude-agent-sdk is an OPTIONAL dependency that
// sdk-process lazy-requires only when a pm:'sdk' session actually starts — so
// requiring this factory (or the whole package) never loads the SDK, and cli-only
// consumers (water) can install with --omit=optional. A consumer may still inject a
// custom SdkProcess via createProcessFactory({ SdkProcess }); the default is ours.
const { SdkProcess: DefaultSdkProcess } = require('./sdk-process');
const { CliProcess } = require('./cli-process');
const { CodexProcess: DefaultCodexProcess } = require('./codex-process');
const { AgyProcess: DefaultAgyProcess } = require('./agy-process');
const {
  assertCodexSpawnProfile,
  reattestCodexStaticPolicy,
} = require('../codex/preflight');

const MAX_CODEX_ID_BYTES = 512;
const MAX_CODEX_DEVELOPER_INSTRUCTIONS_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEVELOPER_INSTRUCTIONS_CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const FORBIDDEN_CODEX_CONTEXT_FIELDS = new Set([
  'cwd',
  'model',
  'effort',
  'autoCompactWindow',
  'promptCacheTtl',
  'env',
  'sessionLauncher',
  'binary',
  'codexHome',
  'permissionProfileId',
  'approvalPolicy',
  'approvalsReviewer',
  'webSearch',
  'sandbox',
  'sandboxPolicy',
  'permissions',
  'config',
  'expectedStaticProfile',
  'backend',
]);

class CodexBackendNotConfiguredError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'CodexBackendNotConfiguredError';
    this.code = 'CODEX_BACKEND_NOT_CONFIGURED';
  }
}

class AgyBackendNotConfiguredError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'AgyBackendNotConfiguredError';
    this.code = 'AGY_BACKEND_NOT_CONFIGURED';
  }
}

function agyConfigurationError(message, options) {
  return new AgyBackendNotConfiguredError(
    `AGY backend is not configured: ${message}`,
    options,
  );
}

function createAgyProcess({
  AgyProcess,
  sessionKey,
  ctx,
  clientFactory,
  logger,
  queueCap,
}) {
  if (!isConstructor(AgyProcess)) {
    throw agyConfigurationError('AgyProcess constructor is required');
  }
  const agyOptions = ctx?.agyOptions;
  if (!agyOptions || typeof agyOptions !== 'object' || Array.isArray(agyOptions)) {
    throw agyConfigurationError('ctx.agyOptions object is required');
  }
  const {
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
    sourceEnv,
    turnTimeoutMs,
    rpcTimeoutMs,
  } = agyOptions;
  if (typeof binary !== 'string' || !path.isAbsolute(binary)) {
    throw agyConfigurationError('agyOptions.binary must be an absolute path');
  }
  if (typeof home !== 'string' || !path.isAbsolute(home)) {
    throw agyConfigurationError('agyOptions.home must be an absolute path');
  }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw agyConfigurationError('agyOptions.cwd must be an absolute path');
  }
  const proc = new AgyProcess({
    sessionKey,
    chatId: ctx?.chatId ?? null,
    threadId: ctx?.threadId ?? null,
    label: ctx?.label || sessionKey,
    binary,
    home,
    appDataDir,
    commandPath,
    cwd,
    model: ctx?.modelSettings?.model ?? model,
    effort: ctx?.modelSettings != null ? (ctx.modelSettings.effort ?? null) : (effort ?? null),
    modelCatalog,
    systemPrompt,
    disableTelemetry,
    queueCap,
    turnTimeoutMs,
    rpcTimeoutMs,
    expectedBinarySha256: agyOptions.expectedBinarySha256 ?? ctx?.expectedBinarySha256 ?? null,
    clientFactory: agyOptions.clientFactory ?? clientFactory ?? null,
    sourceEnv,
    logger,
  });
  proc.runtime = 'agy';
  proc.spawnOptions = {
    cwd,
    existingSessionId: ctx?.existingSessionId ?? null,
    model: ctx?.modelSettings?.model ?? model,
    effort: ctx?.modelSettings != null ? (ctx.modelSettings.effort ?? null) : (effort ?? null),
    modelSettings: ctx?.modelSettings ?? undefined,
    systemPrompt,
  };
  return proc;
}

class RuntimeSelectionError extends Error {
  constructor(runtime) {
    const rendered = typeof runtime === 'string'
      ? runtime
      : `<${typeof runtime}>`;
    super(`Unknown agent runtime '${rendered}'`);
    this.name = 'RuntimeSelectionError';
    this.code = 'RUNTIME_UNKNOWN';
    this.runtime = rendered;
  }
}

function codexConfigurationError(message, options) {
  return new CodexBackendNotConfiguredError(
    `Codex backend is not configured: ${message}`,
    options,
  );
}

function isBoundedOpaqueId(value) {
  return (
    typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= MAX_CODEX_ID_BYTES
    && !CONTROL_CHAR_RE.test(value)
  );
}

function isConstructor(value) {
  if (typeof value !== 'function') return false;
  try {
    Reflect.construct(Object, [], value);
    return true;
  } catch {
    return false;
  }
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  for (const entry of Object.values(value)) deepFreeze(entry);
  return Object.freeze(value);
}

function expectedStaticThreadPolicy(profile) {
  const config = profile.expectedConfig;
  const trusted = profile.permissionProfileId === 'polygram-trusted';
  const permissionProfiles = Array.isArray(config?.permissionProfiles)
    ? config.permissionProfiles
    : [];
  const selectedProfiles = permissionProfiles.filter(
    ({ id }) => id === profile.permissionProfileId,
  );
  if (
    !['openai', 'cliproxyapi'].includes(config?.modelProvider)
    || config?.approvalPolicy !== 'never'
    || config?.approvalsReviewer !== 'user'
    || config?.defaultPermissions !== profile.permissionProfileId
    || selectedProfiles.length !== 1
    || selectedProfiles[0].networkEnabled !== trusted
  ) {
    throw codexConfigurationError(
      'resolved profile does not encode the required thread policy',
    );
  }
  return deepFreeze({
    modelProvider: config.modelProvider,
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
    runtimeWorkspaceRoots: {
      count: 1,
      sha256: [
        createHash('sha256').update(profile.cwd).digest('hex'),
      ],
    },
    sandbox: trusted ? { type: 'dangerFullAccess' } : {
      type: 'workspaceWrite',
      networkAccess: false,
      excludeSlashTmp: true,
      excludeTmpdirEnvVar: true,
      writableRootCount: 0,
      writableRootSha256: [],
    },
    permissionProfile: {
      id: profile.permissionProfileId,
      extends: selectedProfiles[0].extends ?? null,
    },
  });
}

function resolveCodexProfile({
  resolver,
  sessionKey,
  ctx,
}) {
  if (typeof resolver !== 'function') {
    throw codexConfigurationError(
      'codexExpectedStaticProfile resolver is required',
    );
  }
  for (const key of FORBIDDEN_CODEX_CONTEXT_FIELDS) {
    if (Object.hasOwn(ctx ?? {}, key)) {
      throw codexConfigurationError(
        `raw Codex spawn context field '${key}' is forbidden`,
      );
    }
  }
  const resolverContext = Object.freeze({
    runtime: 'codex',
    spawnProfileId: ctx?.spawnProfileId,
  });
  let receipt;
  try {
    receipt = resolver(sessionKey, resolverContext);
  } catch (cause) {
    throw codexConfigurationError(
      'codexExpectedStaticProfile resolver failed',
      { cause },
    );
  }
  try {
    assertCodexSpawnProfile(receipt);
  } catch (cause) {
    throw codexConfigurationError(
      'codexExpectedStaticProfile must return a complete preflight receipt',
      { cause },
    );
  }
  if (
    !isBoundedOpaqueId(ctx?.spawnProfileId)
    || receipt.runtime !== 'codex'
    || receipt.spawnProfileId !== ctx.spawnProfileId
  ) {
    throw codexConfigurationError(
      'resolved Codex runtime/spawnProfileId does not match spawn context',
    );
  }
  const profile = receipt.expectedStaticProfile;
  if (
    typeof profile.cwd !== 'string'
    || profile.cwd.length === 0
    || profile.cwd.includes('\0')
    || !path.isAbsolute(profile.cwd)
    || path.normalize(profile.cwd) !== profile.cwd
  ) {
    throw codexConfigurationError(
      'resolved profile requires a normalized absolute cwd',
    );
  }
  for (const field of ['permissionProfileId', 'model', 'effort']) {
    if (!isBoundedOpaqueId(profile[field])) {
      throw codexConfigurationError(
        `resolved profile requires a bounded ${field}`,
      );
    }
  }
  return receipt;
}

function createCodexProcess({
  CodexProcess,
  sessionKey,
  ctx,
  receipt,
  clientFactory,
  checkpointSink,
  hostIdentity,
  bootSessionIdentity,
  logger,
  queueCap,
}) {
  const profile = receipt.expectedStaticProfile;
  const selectedSettings = ctx?.modelSettings;
  if (
    !selectedSettings
    || typeof selectedSettings !== 'object'
    || Array.isArray(selectedSettings)
    || JSON.stringify(Object.keys(selectedSettings).sort())
      !== JSON.stringify(['effort', 'model'])
    || !isBoundedOpaqueId(selectedSettings.model)
    || !isBoundedOpaqueId(selectedSettings.effort)
  ) {
    throw codexConfigurationError(
      'Codex modelSettings requires a bounded model and effort',
    );
  }
  const matchingModels = receipt.modelCatalog.filter(
    (entry) => entry?.model === selectedSettings.model,
  );
  if (
    matchingModels.length !== 1
    || !matchingModels[0].supportedReasoningEfforts
      .includes(selectedSettings.effort)
  ) {
    throw codexConfigurationError(
      'Codex modelSettings must match the authenticated catalog',
    );
  }
  const staticThreadPolicy = expectedStaticThreadPolicy(profile);
  if (!isConstructor(CodexProcess)) {
    throw codexConfigurationError('CodexProcess constructor is required');
  }
  if (typeof clientFactory !== 'function') {
    throw codexConfigurationError('codexClientFactory is required');
  }
  if (typeof checkpointSink !== 'function') {
    throw codexConfigurationError(
      'acknowledged codexCheckpointSink is required',
    );
  }
  if (!isBoundedOpaqueId(hostIdentity)) {
    throw codexConfigurationError('bounded codexHostIdentity is required');
  }
  if (!isBoundedOpaqueId(bootSessionIdentity)) {
    throw codexConfigurationError(
      'bounded codexBootSessionIdentity is required',
    );
  }

  const existingSessionId = ctx?.existingSessionId;
  if (existingSessionId != null && !isBoundedOpaqueId(existingSessionId)) {
    throw codexConfigurationError(
      'existingSessionId must be a bounded opaque identifier',
    );
  }
  const strictResume = ctx?.resumePolicy === 'require-interrupted-turn';
  if (
    ctx?.resumePolicy != null
    && !strictResume
  ) {
    throw codexConfigurationError('unsupported Codex resume policy');
  }
  if (!strictResume && ctx?.expectedInterruptedTurnId != null) {
    throw codexConfigurationError(
      'interrupted turn requires strict Codex resume policy',
    );
  }
  if (
    strictResume
    && (
      existingSessionId == null
      || !isBoundedOpaqueId(ctx?.expectedInterruptedTurnId)
    )
  ) {
    throw codexConfigurationError(
      'strict Codex resume requires an existing thread and interrupted turn',
    );
  }
  const developerInstructions = ctx?.developerInstructions;
  if (developerInstructions != null) {
    if (
      typeof developerInstructions !== 'string'
      || developerInstructions.length === 0
      || Buffer.byteLength(developerInstructions, 'utf8')
        > MAX_CODEX_DEVELOPER_INSTRUCTIONS_BYTES
      || DEVELOPER_INSTRUCTIONS_CONTROL_CHAR_RE.test(developerInstructions)
    ) {
      throw codexConfigurationError(
        'developerInstructions must be a bounded string without control characters',
      );
    }
  }
  const spawnOptions = Object.freeze({
    ...(existingSessionId == null ? {} : { existingSessionId }),
    ...(strictResume ? {
      resumePolicy: 'require-interrupted-turn',
      expectedInterruptedTurnId: ctx.expectedInterruptedTurnId,
    } : {}),
    ...(developerInstructions == null ? {} : { developerInstructions }),
    model: selectedSettings.model,
    effort: selectedSettings.effort,
  });
  const boundClientFactory = ({ onNotification, onFault }) => clientFactory(
    Object.freeze({
      sessionKey,
      expectedStaticProfile: profile,
      onNotification,
      onFault,
    }),
  );
  const proc = new CodexProcess({
    sessionKey,
    chatId: ctx?.chatId ?? null,
    threadId: ctx?.threadId ?? null,
    label: ctx?.label || sessionKey,
    cwd: profile.cwd,
    codexHome: profile.codexHome,
    clientFactory: boundClientFactory,
    staticPolicyAttestor: (client) => (
      reattestCodexStaticPolicy(profile, client)
    ),
    // Only a profile that carries hook material asks for verification; without
    // it the session runs the request sequence it always ran.
    ...(profile.hookManifest == null ? {} : {
      hookVerifier: (client, phase) => client.verifyHooks({ phase }),
    }),
    checkpointSink,
    hostIdentity,
    bootSessionIdentity,
    expectedStaticPolicy: staticThreadPolicy,
    modelCatalog: receipt.modelCatalog,
    queueCap,
    logger,
  });
  proc.runtime = 'codex';
  proc.spawnProfileId = receipt.spawnProfileId;
  proc.spawnOptions = spawnOptions;
  return proc;
}

// Aliases — config values that map to a different canonical backend.
// Each alias emits ONE deprecation warn per-bot-process lifetime
// (tracked in `_warnedAliases` below). Avoids per-spawn log flooding
// on multi-chat deploys.
const ALIASES = new Map([
  ['channels', 'cli'],
  ['tmux',     'cli'],   // 0.12 Phase 4: tmux backend deleted; existing configs alias to cli
]);

const _warnedAliases = new Set();
function _maybeWarnAlias(alias, canonical, logger) {
  if (_warnedAliases.has(alias)) return;
  _warnedAliases.add(alias);
  logger.warn?.(
    `[factory] pm:'${alias}' is deprecated and now aliases to pm:'${canonical}'. ` +
    `Update chat config to silence this warning. ` +
    `See docs/0.12.0-cli-driver-plan.md §"Open questions resolved here" / Q5.`,
  );
}

// 0.12 Phase 4.5.3 (R12 mitigation): chats migrating from pm:'tmux' (the
// 0.10 backend with implicit pane-scrape approval gating) to pm:'cli'
// silently lose approvals unless the operator explicitly sets
// permissionMode. Warn ONCE per (botName, chatId, threadId) tuple so
// the migration trade-off is deliberate, not a surprise regression.
// Fires at pickBackend time (factory.js is the choke point for backend
// resolution).
const _warnedR12Chats = new Set();
function _maybeWarnR12Migration({ rawPm, canonical, chatId, threadId, chatCfg, topicCfg, logger }) {
  if (rawPm !== 'tmux' || canonical !== 'cli') return;
  // Resolved permissionMode honors the same precedence cli-process.js
  // uses: topic > chat > opt-default. Check both topic and chat config
  // here; we don't know opt-default (set inside CliProcess.start), but
  // its default is 'bypassPermissions' so absence = bypass.
  const explicitMode = topicCfg?.permissionMode || chatCfg?.permissionMode;
  if (explicitMode && explicitMode !== 'bypassPermissions') return;
  const key = `${chatId}:${threadId ?? ''}`;
  if (_warnedR12Chats.has(key)) return;
  _warnedR12Chats.add(key);
  logger.warn?.(
    `[factory] R12 migration warning: chat=${chatId}${threadId ? ` thread=${threadId}` : ''} ` +
    `was configured as pm:'tmux' and now aliases to pm:'cli'. The 0.10 tmux backend gated ` +
    `Bash/Edit/etc tool calls via pane-scrape approval cards; the 0.12 CliProcess defaults to ` +
    `permissionMode:'bypassPermissions' (no approvals). To preserve approval gating on this ` +
    `chat, set permissionMode: 'default' (or 'acceptEdits' / 'plan') in chat or topic config. ` +
    `See docs/0.12.0-cli-driver-plan.md §"Security posture" + R12.`,
  );
}

/**
 * @param {object} opts
 * @param {object} opts.config            — runtime config object
 * @param {Function} opts.spawnFn          — buildSdkOptions (SDK backend only)
 * @param {object} [opts.db]               — for SdkProcess._logEvent + clearSessionId
 * @param {object} [opts.logger]
 * @param {number} [opts.queueCap]
 * @param {number} [opts.queryCloseTimeoutMs]
 * @param {object} [opts.tmuxRunner]       — required when ANY chat routes to 'cli'
 * @param {string} [opts.botName]          — required when ANY chat routes to 'cli'
 * @param {Function} [opts.toolDispatcher] — required when ANY chat routes to 'cli'.
 *   async ({sessionKey, chatId, threadId, toolName, text, files}) => {ok, error?}.
 *   Called when Claude's reply (or react/edit_message) tool fires inside a
 *   CliProcess. Polygram supplies the actual Telegram-send wiring.
 * @param {object|Function} [opts.toolDispatcherCapabilities] — optional bridge tools this
 *   consumer's dispatcher can honor, e.g. `{stream: true}` for a live-preview surface.
 *   Accepts an object (same for every session) OR a resolver
 *   `(chatId, threadId, config) => object` invoked once per spawn, so the capability can
 *   be rolled out per chat/topic. Unset → the optional tools are never registered and
 *   consumers that don't implement them are unaffected.
 * @param {string} [opts.channelsClaudeBin] — absolute path to pinned claude binary;
 *   required when ANY chat routes to 'cli'. (Name kept for back-compat with
 *   existing wiring; can be renamed to `claudeBin` in a future refactor.)
 * @param {string|null} [opts.sessionLauncher] — optional absolute executable
 *   wrapper that receives the pinned Claude binary as its first argument. Defaults to
 *   ORCHESTRA_SESSION_LAUNCHER when configured by the consumer.
 * @param {string|Function} [opts.displayHint] — surface-rendering hint prepended to
 *   the CliProcess system prompt. Accepts EITHER a static string (applied to every
 *   session) OR a resolver `(chatId, threadId, config) => string` invoked once per
 *   spawn, just before the CliProcess is constructed. The resolver receives the
 *   spawning chat/topic and the factory's config so the consumer can implement its
 *   own per-chat/topic precedence (e.g. a per-chat rich-text toggle) without the
 *   engine knowing anything about the consumer's config shape. Only the 'cli'
 *   backend uses this; the 'sdk' backend gets its per-chat hint via spawnFn instead.
 *
 *   A `spawnContext.displayHint` string OVERRIDES both forms, and a consumer whose
 *   hint can change must send one: the hint is spawn-time state, so a change reaches
 *   a warm session only through getOrSpawn's reload-on-drift, which compares the
 *   context's hint against the warm proc's. Passing the identical resolved string on
 *   the context makes the reload and the respawn one source — resolving independently
 *   here would make them two, and a one-character disagreement would respawn the
 *   session on every message forever. The resolver remains the fallback for consumers
 *   that send no hint on the context.
 * @param {number|null|Function} [opts.autoCompactWindow] — CLI auto-compact window in tokens.
 * @param {'5m'|'1h'|null|Function} [opts.promptCacheTtl] — CLI prompt cache lifetime.
 *   Both accept a static value or a (chatId, threadId, config) resolver. A defined
 *   spawn-context value overrides either form, including null to clear the variable.
 * @param {Function} [opts.codexClientFactory] — trusted Codex app-server client
 *   factory. Required only when spawnContext.runtime is exactly 'codex'.
 * @param {Function} [opts.codexCheckpointSink] — acknowledged durability sink.
 * @param {string} [opts.codexHostIdentity] — stable host identity.
 * @param {string} [opts.codexBootSessionIdentity] — stable host-boot identity.
 * @param {Function} [opts.codexExpectedStaticProfile] — trusted resolver
 *   `(sessionKey, identity) => receipt`, where `receipt` is the complete frozen
 *   value returned by `createCodexSpawnProfile`. Only runtime and spawn-profile
 *   identity reach the resolver; raw policy/launcher/environment context is rejected.
 * @returns {Function} processFactory(sessionKey, ctx) → Process
 */
function createProcessFactory({
  config,
  spawnFn,
  db = null,
  logger = console,
  queueCap,
  queryCloseTimeoutMs,
  tmuxRunner = null,
  botName = null,
  toolDispatcher = null,
  toolDispatcherCapabilities = null,
  channelsClaudeBin = null,
  sessionLauncher = process.env.ORCHESTRA_SESSION_LAUNCHER || null,
  displayHint = '',                             // orchestra: consumer surface-rendering hint
  autoCompactWindow,
  promptCacheTtl,
  maxOutboundFileBytes = 100 * 1024 * 1024,     // orchestra: consumer outbound file cap
  // orchestra identity — forwarded to every CliProcess so the engine is neutral.
  sessionPrefix = 'orchestra',
  bridgeServerName = 'orchestra-bridge',
  appDataDir,
  attachmentBase,
  productName = 'orchestra',
  surfaceName = 'the chat',
  pmDefault = 'cli',                            // default backend when a chat has no pm
  SdkProcess = DefaultSdkProcess,               // orchestra ships this; consumer may override
  CodexProcess = DefaultCodexProcess,
  AgyProcess = DefaultAgyProcess,
  agyClientFactory = null,
  codexClientFactory = null,
  codexCheckpointSink = null,
  codexHostIdentity = null,
  codexBootSessionIdentity = null,
  codexExpectedStaticProfile = null,
} = {}) {
  // spawnFn (buildSdkOptions) is only used by the deferred SDK backend; water v1 is
  // cli-only, so it is optional here (a missing SDK wiring surfaces as the SdkProcess
  // constructor's clear "not available" error, not a factory-construction failure).

  return function processFactory(sessionKey, ctx) {
    const chatId = ctx?.chatId ?? null;
    const threadId = ctx?.threadId ?? null;
    const label = ctx?.label || sessionKey;

    if (
      ctx?.runtime != null
      && ctx.runtime !== 'claude'
      && ctx.runtime !== 'codex'
      && ctx.runtime !== 'agy'
    ) {
      throw new RuntimeSelectionError(ctx.runtime);
    }
    if (ctx?.runtime === 'agy') {
      return createAgyProcess({
        AgyProcess,
        sessionKey,
        ctx,
        clientFactory: agyClientFactory,
        logger,
        queueCap,
      });
    }
    if (ctx?.runtime === 'codex') {
      const receipt = resolveCodexProfile({
        resolver: codexExpectedStaticProfile,
        sessionKey,
        ctx,
      });
      return createCodexProcess({
        CodexProcess,
        sessionKey,
        ctx,
        receipt,
        clientFactory: codexClientFactory,
        checkpointSink: codexCheckpointSink,
        hostIdentity: codexHostIdentity,
        bootSessionIdentity: codexBootSessionIdentity,
        logger,
        queueCap,
      });
    }

    if (ctx?.backend != null && ctx.backend !== 'cli' && ctx.backend !== 'sdk') {
      const err = new Error(`Invalid Claude backend override: ${String(ctx.backend)}`);
      err.code = 'RUNTIME_CONFIG_INVALID';
      throw err;
    }
    const choice = ctx?.backend != null
      ? ctx.backend
      : pickBackend({ config, chatId, threadId, logger, pmDefault });

    if (choice === 'cli') {
      const missing = [];
      if (!tmuxRunner) missing.push('tmuxRunner');
      if (!botName) missing.push('botName');
      if (typeof toolDispatcher !== 'function') missing.push('toolDispatcher');
      if (!channelsClaudeBin) missing.push('channelsClaudeBin');
      if (missing.length) {
        logger.warn?.(
          `[${label}] config requests pm:'cli' but ${missing.join(', ')} not wired; ` +
          `falling back to SdkProcess. Pass these to createProcessFactory.`,
        );
      } else {
        // The spawn context's hint wins whenever it carries one. getOrSpawn's
        // reload-on-drift compares THAT string against the warm proc's, so the
        // respawn must carry the same one — resolving independently here would
        // make apply-path and detect-path two sources, and a one-character
        // disagreement between them respawns the session on every message,
        // forever. The resolver stays the fallback for consumers that send no
        // hint on the context: a static string (same hint for every session) or
        // a function called per spawn with the current chat/topic and config, so
        // the consumer can vary the hint per chat (e.g. a rich-text toggle).
        const resolveOption = option => typeof option === 'function'
          ? option(chatId, threadId, config)
          : option;
        const resolvedDisplayHint = typeof ctx?.displayHint === 'string'
          ? ctx.displayHint
          : resolveOption(displayHint);
        // Same string-or-resolver shape as displayHint: the optional tools a
        // consumer can honor may vary per chat/topic (a live preview is a
        // per-chat rollout decision), and the prompt section that teaches them
        // is resolved at the same moment, so the two can never disagree.
        const resolvedCapabilities = resolveOption(toolDispatcherCapabilities);
        return new CliProcess({
          sessionKey, chatId, threadId, label,
          tmuxRunner,
          botName,
          claudeBin: channelsClaudeBin,
          sessionLauncher,
          toolDispatcher,
          toolDispatcherCapabilities: resolvedCapabilities,
          displayHint: resolvedDisplayHint,
          autoCompactWindow: ctx?.autoCompactWindow !== undefined
            ? ctx.autoCompactWindow : resolveOption(autoCompactWindow),
          promptCacheTtl: ctx?.promptCacheTtl !== undefined
            ? ctx.promptCacheTtl : resolveOption(promptCacheTtl),
          maxOutboundFileBytes,
          sessionPrefix, bridgeServerName, appDataDir, attachmentBase, productName, surfaceName,
          logger,
          db,                  // Parity P1: telemetry parity with sdk/tmux
        });
      }
    }

    return new SdkProcess({
      sessionKey, chatId, threadId, label,
      spawnFn,
      db,
      logger,
      queueCap,
      queryCloseTimeoutMs,
    });
  };
}

/**
 * Per-chat / per-topic backend choice.
 *
 * Honors topicConfig.pm / chatConfig.pm / config.bot.pm. Resolves aliases
 * (e.g., 'channels' → 'cli') and emits a once-per-process deprecation warn.
 *
 * Review AC3: unknown `pm` values (typos like `'channel'` singular) used to
 * silently fall through to 'sdk' with no warning — violates R2-F7 "never
 * silent-fail config". Now logs a warn and falls back to the default.
 */
const CANONICAL_BACKENDS = new Set(['sdk', 'cli']);

function pickBackend({ config, chatId, threadId, logger = console, pmDefault = 'cli' } = {}) {
  if (!chatId) return pmDefault;
  const chatCfg = config?.chats?.[chatId];
  const topicCfg = threadId && chatCfg?.topics?.[threadId];
  const raw = topicCfg?.pm || chatCfg?.pm || config?.bot?.pm || pmDefault;

  // Resolve alias (e.g., 'channels' → 'cli'). Warns once per process per
  // alias kind, NOT per spawn — multi-chat deploys shouldn't flood logs.
  let picked = raw;
  if (ALIASES.has(raw)) {
    picked = ALIASES.get(raw);
    _maybeWarnAlias(raw, picked, logger);
    // R12 — per-chat migration warning when pm:'tmux' aliases to 'cli'
    // without an explicit non-bypass permissionMode override.
    _maybeWarnR12Migration({
      rawPm: raw,
      canonical: picked,
      chatId, threadId,
      chatCfg, topicCfg,
      logger,
    });
  }

  if (!CANONICAL_BACKENDS.has(picked)) {
    logger.warn?.(
      `[factory] unknown pm value '${raw}' for chat=${chatId} thread=${threadId ?? ''}; ` +
      `falling back to 'sdk'. Valid: ${[...CANONICAL_BACKENDS].join(', ')} ` +
      `(aliases: ${[...ALIASES.keys()].join(', ')}).`,
    );
    return 'sdk';
  }
  return picked;
}

// _resetAliasWarnings — test-only helper. Resets the once-per-process warn
// tracking so unit tests can verify alias-warn + R12-migration-warn behavior
// across multiple pickBackend() invocations within a single test run.
function _resetAliasWarnings() {
  _warnedAliases.clear();
  _warnedR12Chats.clear();
}

module.exports = {
  createProcessFactory,
  pickBackend,
  _resetAliasWarnings,
  ALIASES,
  CANONICAL_BACKENDS,
  CodexBackendNotConfiguredError,
  AgyBackendNotConfiguredError,
  RuntimeSelectionError,
};
