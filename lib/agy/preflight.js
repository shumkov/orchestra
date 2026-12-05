'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  AgyAcpClient,
  AgyAcpError,
  assertAgyBinary,
  assertSubscriptionOnlySettings,
  validateAgyHome,
  validateAppDataDir,
  validateCommandPath,
} = require('./acp-client');

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_SET = new Set(EFFORT_ORDER);

const KEYRING_ERR_RE = /keyring|keychain|secret service|dbus|org\.freedesktop\.secrets|secret storage|failed to retrieve token/i;
const AUTH_ERR_RE = /authentication required|unauthenticated|not logged in|token expired|login required|oauth.*(expired|invalid|revoked)/i;
const QUOTA_ERR_RE = /resource_exhausted|\b429\b|rate[_ ]?limit|quota[_ ]?exceeded|usage[_ ]?limit|too many requests|credits? exhausted/i;
const TRANSIENT_ERR_RE = /\b5(00|02|03|04|29)\b|unavailable|overloaded|internal error|server error|service unavailable|econnreset|etimedout/i;
const CONTEXT_ERR_RE = /context[_ ](window|length)|prompt[_ ]too[_ ](long|large)|token limit|exceeds maximum context/i;
const RETRY_AFTER_RE = /retry[_ -]?after[:=\s]+(\d{1,6})\s*(ms|s|sec|seconds?)?/i;
const NON_SUBSCRIPTION_TIER_RE = /api[_ -]?key|payg|pay[_ -]?as[_ -]?you[_ -]?go|vertex|\badc\b|\bgcp\b|agent[_ -]?platform|gateway|byok/i;

class AgyPreflightError extends AgyAcpError {
  constructor(message, code, options = {}) {
    super(message, code, options);
    this.name = 'AgyPreflightError';
  }
}

function parseRetryAfterFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  const match = text.match(RETRY_AFTER_RE);
  if (!match) return null;
  const raw = Number(match[1]);
  if (!Number.isSafeInteger(raw) || raw < 0) return null;
  const unit = (match[2] || 's').toLowerCase();
  const ms = unit === 'ms' ? raw : raw * 1000;
  return Math.min(ms, 86_400_000);
}

function classifyAgyError(err, stderrTail = '') {
  const existingCode = typeof err?.code === 'string' ? err.code : null;
  const msg = String(err?.message || '');
  const combined = stderrTail ? `${msg}\n${stderrTail}` : msg;
  const rpcCode = typeof err?.rpcCode === 'number' ? err.rpcCode : null;

  if (existingCode && [
    'AGY_BINARY_NOT_FOUND',
    'AGY_BINARY_INVALID',
    'AGY_BACKEND_NOT_CONFIGURED',
    'AGY_NON_SUBSCRIPTION_AUTH',
    'AGY_AUTH_REQUIRED',
    'AGY_KEYRING_UNAVAILABLE',
    'AGY_QUOTA_EXHAUSTED',
    'AGY_PROVIDER_TRANSIENT',
    'AGY_CONTEXT_OVERFLOW',
    'AGY_PROTOCOL_ERROR',
    'AGY_TURN_TIMEOUT',
    'INTERRUPTED',
  ].includes(existingCode)) {
    return {
      code: existingCode,
      providerErrorCode: err.providerErrorCode || existingCode,
      retryAfterMs: err.retryAfterMs ?? parseRetryAfterFromText(combined),
    };
  }

  if (KEYRING_ERR_RE.test(combined)) {
    return {
      code: 'AGY_KEYRING_UNAVAILABLE',
      providerErrorCode: 'KEYRING_UNAVAILABLE',
      retryAfterMs: null,
    };
  }
  if (rpcCode === -32000 || AUTH_ERR_RE.test(combined)) {
    return {
      code: 'AGY_AUTH_REQUIRED',
      providerErrorCode: 'AUTH_REQUIRED',
      retryAfterMs: null,
    };
  }
  if (QUOTA_ERR_RE.test(combined)) {
    return {
      code: 'AGY_QUOTA_EXHAUSTED',
      providerErrorCode: 'RESOURCE_EXHAUSTED',
      retryAfterMs: parseRetryAfterFromText(combined),
    };
  }
  if (CONTEXT_ERR_RE.test(combined)) {
    return {
      code: 'AGY_CONTEXT_OVERFLOW',
      providerErrorCode: 'CONTEXT_OVERFLOW',
      retryAfterMs: null,
    };
  }
  if (TRANSIENT_ERR_RE.test(combined)) {
    return {
      code: 'AGY_PROVIDER_TRANSIENT',
      providerErrorCode: 'UNAVAILABLE',
      retryAfterMs: parseRetryAfterFromText(combined),
    };
  }
  if (existingCode === 'AGY_PROCESS_EXITED') {
    return {
      code: 'AGY_PROCESS_EXITED',
      providerErrorCode: 'PROCESS_EXITED',
      retryAfterMs: null,
    };
  }
  return {
    code: existingCode || 'AGY_RPC_ERROR',
    providerErrorCode: rpcCode != null ? `RPC_${rpcCode}` : (existingCode || 'UNKNOWN'),
    retryAfterMs: null,
  };
}

function extractAgyModelCatalog(sessionResult) {
  const configOptions = Array.isArray(sessionResult?.configOptions)
    ? sessionResult.configOptions
    : [];
  const availableModels = Array.isArray(sessionResult?.models?.availableModels)
    ? sessionResult.models.availableModels
    : [];
  const modelOption = configOptions.find(
    (opt) => opt && (opt.id === 'model' || opt.category === 'model') && Array.isArray(opt.options),
  );
  const thoughtOption = configOptions.find(
    (opt) => opt && (opt.id === 'thought_level' || opt.category === 'thought_level') && Array.isArray(opt.options),
  );

  const availableIds = new Set(
    availableModels
      .map((entry) => (typeof entry?.modelId === 'string' ? entry.modelId.trim() : ''))
      .filter(Boolean),
  );

  const baseEntries = [];
  const seen = new Set();

  if (modelOption && modelOption.options.length > 0) {
    for (const opt of modelOption.options) {
      const value = typeof opt?.value === 'string' ? opt.value.trim() : '';
      if (!value || seen.has(value)) continue;
      seen.add(value);
      baseEntries.push({
        model: value,
        name: typeof opt?.name === 'string' && opt.name.trim() ? opt.name.trim() : value,
      });
    }
  } else {
    // Fallback if a server omits configOptions.model: group availableModels by stripping known effort suffix
    for (const entry of availableModels) {
      const id = typeof entry?.modelId === 'string' ? entry.modelId.trim() : '';
      if (!id) continue;
      const lastDash = id.lastIndexOf('-');
      const suffix = lastDash > 0 ? id.slice(lastDash + 1) : '';
      const base = EFFORT_SET.has(suffix) ? id.slice(0, lastDash) : id;
      if (seen.has(base)) continue;
      seen.add(base);
      baseEntries.push({
        model: base,
        name: typeof entry?.name === 'string' && entry.name.trim() ? entry.name.trim() : base,
      });
    }
  }

  const catalog = baseEntries.map(({ model, name }) => {
    const matchedEfforts = [];
    for (const level of EFFORT_ORDER) {
      if (availableIds.has(`${model}-${level}`)) {
        matchedEfforts.push(level);
      }
    }
    // If availableModels didn't list suffixed variants at all, fall back to exact match or current thought_level
    let supportedEfforts = matchedEfforts;
    if (
      supportedEfforts.length === 0
      && !availableIds.has(model)
      && modelOption?.currentValue === model
      && thoughtOption?.options?.length > 0
    ) {
      supportedEfforts = thoughtOption.options
        .map((o) => (typeof o?.value === 'string' ? o.value.trim() : ''))
        .filter((v) => EFFORT_SET.has(v));
    }

    let defaultEffort = null;
    if (supportedEfforts.length > 0) {
      if (modelOption?.currentValue === model && supportedEfforts.includes(thoughtOption?.currentValue)) {
        defaultEffort = thoughtOption.currentValue;
      } else if (supportedEfforts.includes('high')) {
        defaultEffort = 'high';
      } else if (supportedEfforts.includes('medium')) {
        defaultEffort = 'medium';
      } else {
        defaultEffort = supportedEfforts[0];
      }
    }

    return Object.freeze({
      model,
      name,
      supportedEfforts: Object.freeze([...supportedEfforts]),
      defaultEffort,
    });
  });

  return Object.freeze(catalog);
}

function assertSubscriptionTier(sessionResult) {
  const tier = sessionResult?._meta?.antigravity?.tier;
  const id = typeof tier?.id === 'string' ? tier.id.trim() : '';
  const name = typeof tier?.name === 'string' && tier.name.trim() ? tier.name.trim() : id;
  if (!id || NON_SUBSCRIPTION_TIER_RE.test(id) || NON_SUBSCRIPTION_TIER_RE.test(name)) {
    throw new AgyPreflightError(
      'AGY session did not attest an active Google subscription tier (API-key/PAYGO auth is not allowed).',
      'AGY_NON_SUBSCRIPTION_AUTH',
    );
  }
  return Object.freeze({ id, name });
}

function defaultRemediation(code, platform = process.platform) {
  if (code === 'AGY_KEYRING_UNAVAILABLE') {
    return platform === 'linux'
      ? 'Start and unlock a dedicated D-Bus Secret Service keyring for the service user, export DBUS_SESSION_BUS_ADDRESS, then run `agy acp --login`.'
      : 'Unlock the macOS login keychain and allow `agy` access to its keychain item.';
  }
  if (code === 'AGY_AUTH_REQUIRED') {
    return platform === 'linux'
      ? 'Sign in as the service user with `agy acp --login` (with an unlocked D-Bus keyring).'
      : 'Sign in with an interactive `agy` session or `agy acp --login`.';
  }
  return null;
}

async function preflightAgyRuntime({
  binary,
  home,
  appDataDir = 'polygram-agy',
  commandPath = '/usr/bin:/bin',
  cwd = process.cwd(),
  disableTelemetry = true,
  timeoutMs = 30_000,
  sourceEnv = process.env,
  clientFactory = null,
  skipBinaryAttestation = false,
  logger = console,
} = {}) {
  const validatedAppDataDir = validateAppDataDir(appDataDir);
  const validatedCommandPath = validateCommandPath(commandPath);
  const validatedHome = validateAgyHome(home, { createIfMissing: true });
  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd)) {
    throw new AgyPreflightError(`AGY preflight cwd does not exist: ${resolvedCwd}`, 'AGY_BACKEND_NOT_CONFIGURED');
  }

  const binInfo = skipBinaryAttestation
    ? Object.freeze({ binary, version: null, sha256: null })
    : assertAgyBinary(binary, { probeVersion: true });

  assertSubscriptionOnlySettings({
    home: validatedHome,
    appDataDir: validatedAppDataDir,
    cwd: resolvedCwd,
  });

  const client = typeof clientFactory === 'function'
    ? clientFactory({
      binary: binInfo.binary,
      home: validatedHome,
      appDataDir: validatedAppDataDir,
      commandPath: validatedCommandPath,
      cwd: resolvedCwd,
      disableTelemetry,
      sourceEnv,
      rpcTimeoutMs: timeoutMs,
      logger,
    })
    : new AgyAcpClient({
      binary: binInfo.binary,
      home: validatedHome,
      appDataDir: validatedAppDataDir,
      commandPath: validatedCommandPath,
      cwd: resolvedCwd,
      disableTelemetry,
      sourceEnv,
      rpcTimeoutMs: timeoutMs,
      logger,
    });

  let sessionId = null;
  try {
    client.start();
    const init = await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'orchestra-agy', version: '0.17.0' },
    }, { timeoutMs });

    if (init?.protocolVersion !== 1) {
      throw new AgyPreflightError(
        `Unsupported AGY ACP protocolVersion: ${String(init?.protocolVersion)}`,
        'AGY_PROTOCOL_ERROR',
      );
    }
    const caps = init?.agentCapabilities || {};
    const sessionCaps = caps.sessionCapabilities || caps.session_capabilities || {};
    if (!sessionCaps.resume) {
      throw new AgyPreflightError(
        'AGY ACP server does not advertise sessionCapabilities.resume.',
        'AGY_PROTOCOL_ERROR',
      );
    }

    const session = await client.request('session/new', {
      cwd: resolvedCwd,
      mcpServers: [],
    }, { timeoutMs });

    sessionId = typeof session?.sessionId === 'string' && session.sessionId.trim()
      ? session.sessionId.trim()
      : null;
    if (!sessionId) {
      throw new AgyPreflightError(
        'AGY ACP session/new did not return a sessionId.',
        'AGY_PROTOCOL_ERROR',
      );
    }

    const tier = assertSubscriptionTier(session);
    const models = extractAgyModelCatalog(session);
    if (models.length === 0) {
      throw new AgyPreflightError(
        'AGY ACP returned an empty model catalog.',
        'AGY_PREFLIGHT_FAILED',
      );
    }

    const agentVersion = typeof init?.agentInfo?.version === 'string' && init.agentInfo.version.trim()
      ? init.agentInfo.version.trim()
      : binInfo.version;

    return Object.freeze({
      runtime: 'agy',
      binary: binInfo.binary,
      binarySha256: binInfo.sha256,
      version: agentVersion || binInfo.version,
      home: validatedHome,
      appDataDir: validatedAppDataDir,
      tier,
      supportsSystemPromptAppend: Boolean(caps._meta?.antigravity?.systemPrompt?.append),
      models,
      checkedAt: Date.now(),
    });
  } catch (err) {
    const classified = classifyAgyError(err, client.stderrTail || '');
    const remediation = defaultRemediation(classified.code);
    const replaySafe = classified.code === 'AGY_AUTH_REQUIRED'
      || classified.code === 'AGY_KEYRING_UNAVAILABLE'
      || classified.code === 'AGY_QUOTA_EXHAUSTED'
      || classified.code === 'AGY_PROVIDER_TRANSIENT';
    const message = remediation && !String(err?.message || '').includes(remediation)
      ? `${err?.message || classified.code} (${remediation})`
      : (err?.message || classified.code);
    throw new AgyPreflightError(message, classified.code, {
      cause: err,
      rpcCode: err?.rpcCode,
      providerErrorCode: classified.providerErrorCode,
      replaySafe,
      retryAfterMs: classified.retryAfterMs,
    });
  } finally {
    if (sessionId) {
      await client.request('session/close', { sessionId }, { timeoutMs: 2_000 }).catch(() => {});
    }
    await client.close().catch(() => {});
  }
}

module.exports = {
  AgyPreflightError,
  assertSubscriptionTier,
  classifyAgyError,
  extractAgyModelCatalog,
  preflightAgyRuntime,
  EFFORT_ORDER,
};
