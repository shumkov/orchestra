'use strict';

const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_GRACE_MS = 3_000;
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const VERSION_PROBE_MAX_BYTES = 4096;

const APP_DATA_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DBUS_UNIX_PATH_RE = /^unix:path=(\/[A-Za-z0-9._/-]+)$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SEMVER_RE = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;

const NON_SUBSCRIPTION_PROVIDERS = new Set([
  'gemini',
  'gemini-api-key',
  'vertex',
  'vertexai',
  'vertex-ai',
  'gcp',
  'agent-platform',
  'gateway',
  'api-key',
  'local',
  'openai',
  'ollama',
]);

class AgyAcpError extends Error {
  constructor(message, code, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = 'AgyAcpError';
    this.code = code;
    if (options.rpcCode !== undefined) this.rpcCode = options.rpcCode;
    if (options.providerErrorCode !== undefined) this.providerErrorCode = options.providerErrorCode;
    if (options.replaySafe !== undefined) this.replaySafe = options.replaySafe;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

function isSafeString(value, maxBytes = 4096) {
  return (
    typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= maxBytes
    && !CONTROL_CHAR_RE.test(value)
  );
}

function validateAppDataDir(appDataDir = 'polygram-agy') {
  if (typeof appDataDir !== 'string' || !APP_DATA_DIR_RE.test(appDataDir)) {
    throw new AgyAcpError(
      'AGY appDataDir must match /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.',
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  if (appDataDir === 'antigravity-cli') {
    throw new AgyAcpError(
      'AGY appDataDir must not equal "antigravity-cli" (keep bot sessions isolated from personal CLI history).',
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  return appDataDir;
}

function validateCommandPath(commandPath) {
  if (!isSafeString(commandPath, 4096)) {
    throw new AgyAcpError(
      'AGY commandPath must be a non-empty colon-separated list of absolute directories.',
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  const segments = commandPath.split(':');
  for (const seg of segments) {
    if (!seg || seg === '.' || !path.isAbsolute(seg) || CONTROL_CHAR_RE.test(seg)) {
      throw new AgyAcpError(
        `AGY commandPath contains invalid segment "${seg}".`,
        'AGY_BACKEND_NOT_CONFIGURED',
      );
    }
  }
  return commandPath;
}

function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

function assertSafeAncestors(targetPath, { allowRootOsSymlinks = true } = {}) {
  const uid = currentUid();
  const parts = path.resolve(targetPath).split(path.sep).filter(Boolean);
  let cur = path.sep;
  for (const part of parts) {
    const next = path.join(cur, part);
    let lst;
    try {
      lst = fs.lstatSync(next);
    } catch (cause) {
      throw new AgyAcpError(
        `AGY path ancestor does not exist: ${next}`,
        'AGY_BACKEND_NOT_CONFIGURED',
        { cause },
      );
    }
    if (lst.isSymbolicLink()) {
      const target = fs.realpathSync(next);
      if (!allowRootOsSymlinks || lst.uid !== 0) {
        throw new AgyAcpError(
          `AGY path ancestor must not be a user-owned symlink: ${next}`,
          'AGY_BACKEND_NOT_CONFIGURED',
        );
      }
      const realStat = fs.statSync(target);
      if ((realStat.uid !== 0 && realStat.uid !== uid) || (realStat.mode & 0o022) !== 0) {
        throw new AgyAcpError(
          `AGY path ancestor target has unsafe ownership or permissions: ${target}`,
          'AGY_BACKEND_NOT_CONFIGURED',
        );
      }
    } else {
      if ((lst.uid !== 0 && lst.uid !== uid) || (lst.mode & 0o022) !== 0) {
        throw new AgyAcpError(
          `AGY path ancestor has unsafe ownership or permissions: ${next}`,
          'AGY_BACKEND_NOT_CONFIGURED',
        );
      }
    }
    cur = next;
  }
}

function assertAgyBinary(binaryPath, { probeVersion = true } = {}) {
  if (!isSafeString(binaryPath, 4096) || !path.isAbsolute(binaryPath)) {
    throw new AgyAcpError(
      'AGY binary must be a non-empty canonical absolute path.',
      'AGY_BINARY_NOT_FOUND',
    );
  }
  let lst;
  try {
    lst = fs.lstatSync(binaryPath);
  } catch (cause) {
    throw new AgyAcpError(
      `AGY binary not found at ${binaryPath}.`,
      'AGY_BINARY_NOT_FOUND',
      { cause },
    );
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new AgyAcpError(
      'AGY binary must be a regular non-symlink file.',
      'AGY_BINARY_INVALID',
    );
  }
  let real;
  try {
    real = fs.realpathSync(binaryPath);
  } catch (cause) {
    throw new AgyAcpError(
      'AGY binary path could not be canonicalized.',
      'AGY_BINARY_INVALID',
      { cause },
    );
  }
  if (real !== binaryPath) {
    throw new AgyAcpError(
      'AGY binary path must be canonical (no symlinked path components).',
      'AGY_BINARY_INVALID',
    );
  }
  const uid = currentUid();
  if (lst.nlink !== 1) {
    throw new AgyAcpError(
      'AGY binary must have link count 1.',
      'AGY_BINARY_INVALID',
    );
  }
  if (lst.uid !== 0 && lst.uid !== uid) {
    throw new AgyAcpError(
      'AGY binary must be owned by root or the service user.',
      'AGY_BINARY_INVALID',
    );
  }
  if ((lst.mode & 0o022) !== 0) {
    throw new AgyAcpError(
      'AGY binary must not be group- or world-writable.',
      'AGY_BINARY_INVALID',
    );
  }
  if ((lst.mode & 0o111) === 0) {
    throw new AgyAcpError(
      'AGY binary must be executable.',
      'AGY_BINARY_INVALID',
    );
  }
  assertSafeAncestors(path.dirname(binaryPath));

  let sha256 = null;
  try {
    const hash = createHash('sha256');
    const fd = fs.openSync(binaryPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      let bytesRead;
      while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, bytesRead));
      }
    } finally {
      fs.closeSync(fd);
    }
    sha256 = hash.digest('hex');
  } catch (cause) {
    throw new AgyAcpError(
      'Failed to read AGY binary for attestation.',
      'AGY_BINARY_INVALID',
      { cause },
    );
  }

  let version = null;
  if (probeVersion) {
    let output;
    try {
      output = execFileSync(binaryPath, ['--version'], {
        encoding: 'utf8',
        timeout: VERSION_PROBE_TIMEOUT_MS,
        maxBuffer: VERSION_PROBE_MAX_BYTES,
        env: { PATH: '/usr/bin:/bin' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (cause) {
      throw new AgyAcpError(
        `AGY binary --version probe failed: ${cause?.message || 'unknown error'}`,
        'AGY_BINARY_INVALID',
        { cause },
      );
    }
    const match = String(output || '').trim().match(SEMVER_RE);
    if (!match) {
      throw new AgyAcpError(
        'AGY binary --version did not return a valid semver string.',
        'AGY_BINARY_INVALID',
      );
    }
    version = match[1];
  }

  return Object.freeze({ binary: binaryPath, version, sha256 });
}

function pathsOverlapSimple(a, b) {
  if (!a || !b) return false;
  const ra = (() => { try { return fs.realpathSync(path.resolve(a)); } catch { return path.resolve(a); } })();
  const rb = (() => { try { return fs.realpathSync(path.resolve(b)); } catch { return path.resolve(b); } })();
  if (ra === rb) return true;
  const relA = path.relative(ra, rb);
  if (relA && !relA.startsWith('..') && !path.isAbsolute(relA)) return true;
  const relB = path.relative(rb, ra);
  if (relB && !relB.startsWith('..') && !path.isAbsolute(relB)) return true;
  return false;
}

function validateAgyHome(homeDir, { createIfMissing = false, sourceEnv = process.env } = {}) {
  if (!isSafeString(homeDir, 4096) || !path.isAbsolute(homeDir)) {
    throw new AgyAcpError(
      'AGY home (--gemini-dir) must be a non-empty canonical absolute directory path.',
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  const normalized = path.normalize(homeDir).replace(/\/+$/, '') || '/';
  if (normalized === '/') {
    throw new AgyAcpError(
      'AGY home must not be filesystem root.',
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  // Keep dedicated bot AGY home strictly separate from personal ~/.gemini
  // so host settings.json and GUI MCP servers are never loaded.
  const personalHomes = new Set([
    os.homedir(),
    ...(typeof sourceEnv?.HOME === 'string' && sourceEnv.HOME.trim() ? [sourceEnv.HOME.trim()] : []),
  ]);
  for (const h of personalHomes) {
    const personalGemini = path.join(h, '.gemini');
    if (pathsOverlapSimple(normalized, personalGemini)) {
      throw new AgyAcpError(
        `AGY home must not equal or overlap personal ${personalGemini}.`,
        'AGY_BACKEND_NOT_CONFIGURED',
      );
    }
  }
  const parentDir = path.dirname(normalized);
  assertSafeAncestors(parentDir);

  let lst;
  try {
    lst = fs.lstatSync(normalized);
  } catch (err) {
    if (err?.code === 'ENOENT' && createIfMissing) {
      fs.mkdirSync(normalized, { mode: 0o700 });
      fs.chmodSync(normalized, 0o700);
      lst = fs.lstatSync(normalized);
    } else {
      throw new AgyAcpError(
        `AGY home directory does not exist: ${normalized}`,
        'AGY_BACKEND_NOT_CONFIGURED',
        { cause: err },
      );
    }
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new AgyAcpError(
      `AGY home must be a real non-symlink directory: ${normalized}`,
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  const real = fs.realpathSync(normalized);
  if (real !== normalized) {
    throw new AgyAcpError(
      `AGY home path must be canonical: ${normalized}`,
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  const uid = currentUid();
  if (lst.uid !== uid) {
    throw new AgyAcpError(
      `AGY home must be owned by the service user: ${normalized}`,
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  if ((lst.mode & 0o077) !== 0) {
    throw new AgyAcpError(
      `AGY home must have mode 0700 (no group/other access): ${normalized}`,
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  return real;
}

function readJsonFileIfPresent(filePath) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw new AgyAcpError(
      `Unable to stat settings file ${filePath}.`,
      'AGY_NON_SUBSCRIPTION_AUTH',
      { cause: err },
    );
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new AgyAcpError(
      `AGY settings path must not be a symlink or non-file: ${filePath}`,
      'AGY_NON_SUBSCRIPTION_AUTH',
    );
  }
  if (lst.size > 256 * 1024) {
    throw new AgyAcpError(
      `AGY settings file exceeds 256 KiB limit: ${filePath}`,
      'AGY_NON_SUBSCRIPTION_AUTH',
    );
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (cause) {
    throw new AgyAcpError(
      `Malformed AGY settings JSON at ${filePath}.`,
      'AGY_NON_SUBSCRIPTION_AUTH',
      { cause },
    );
  }
}

function assertSubscriptionSettingsObject(obj, filePath) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
  const checkNode = (node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return;
    const provider = typeof node.modelProvider === 'string'
      ? node.modelProvider.trim().toLowerCase()
      : '';
    if (provider && NON_SUBSCRIPTION_PROVIDERS.has(provider)) {
      throw new AgyAcpError(
        `Non-subscription modelProvider "${provider}" is forbidden in ${filePath}.`,
        'AGY_NON_SUBSCRIPTION_AUTH',
      );
    }
    if (node.enableAdc === true) {
      throw new AgyAcpError(
        `ADC authentication (enableAdc) is forbidden in ${filePath}.`,
        'AGY_NON_SUBSCRIPTION_AUTH',
      );
    }
    if (node.gcp && typeof node.gcp === 'object' && Object.keys(node.gcp).length > 0) {
      throw new AgyAcpError(
        `GCP/Vertex configuration is forbidden in ${filePath}.`,
        'AGY_NON_SUBSCRIPTION_AUTH',
      );
    }
    for (const key of ['apiKey', 'geminiApiKey', 'googleApiKey']) {
      if (typeof node[key] === 'string' && node[key].trim()) {
        throw new AgyAcpError(
          `Static API key (${key}) is forbidden in ${filePath}.`,
          'AGY_NON_SUBSCRIPTION_AUTH',
        );
      }
    }
    const authTypes = [
      node.selectedType,
      node.selectedAuthType,
      node.auth?.type,
      node.auth?.selectedType,
      node.security?.auth?.selectedType,
      node.security?.auth?.type,
    ];
    for (const rawType of authTypes) {
      if (typeof rawType !== 'string') continue;
      const selectedType = rawType.trim().toLowerCase();
      if (selectedType && (NON_SUBSCRIPTION_PROVIDERS.has(selectedType) || selectedType === 'adc')) {
        throw new AgyAcpError(
          `Non-subscription auth type "${selectedType}" is forbidden in ${filePath}.`,
          'AGY_NON_SUBSCRIPTION_AUTH',
        );
      }
    }
    if (typeof node.baseUrl === 'string' && node.baseUrl.trim()) {
      throw new AgyAcpError(
        `Custom baseUrl override is forbidden in ${filePath}.`,
        'AGY_NON_SUBSCRIPTION_AUTH',
      );
    }
  };
  checkNode(obj);
  if (obj.userSettings && typeof obj.userSettings === 'object') {
    checkNode(obj.userSettings);
  }
  if (obj.security && typeof obj.security === 'object') {
    checkNode(obj.security);
    if (obj.security.auth && typeof obj.security.auth === 'object') {
      checkNode(obj.security.auth);
    }
  }
}

function assertSubscriptionOnlySettings({ home, appDataDir, cwd = null } = {}) {
  const candidates = [];
  if (home) {
    candidates.push(path.join(home, 'settings.json'));
    candidates.push(path.join(home, 'config', 'config.json'));
    if (appDataDir) {
      candidates.push(path.join(home, appDataDir, 'settings.json'));
      candidates.push(path.join(home, appDataDir, 'cli', 'settings.json'));
    }
  }
  if (cwd) {
    candidates.push(path.join(cwd, '.gemini', 'settings.json'));
  }
  for (const filePath of candidates) {
    const parsed = readJsonFileIfPresent(filePath);
    if (parsed !== null) {
      assertSubscriptionSettingsObject(parsed, filePath);
    }
  }
}

function isOwnedPrivateDir(dirPath) {
  if (!isSafeString(dirPath, 4096) || !path.isAbsolute(dirPath)) return false;
  try {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return false;
    if (fs.realpathSync(dirPath) !== path.normalize(dirPath).replace(/\/+$/, '')) return false;
    return lst.uid === currentUid() && (lst.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

function buildAgyAcpEnv({
  sourceEnv = process.env,
  commandPath,
  platform = process.platform,
} = {}) {
  const safePath = validateCommandPath(commandPath);
  const env = Object.create(null);
  const copySafe = (key) => {
    const val = sourceEnv?.[key];
    if (isSafeString(val, 4096)) {
      env[key] = val;
    }
  };
  copySafe('HOME');
  if (!env.HOME) {
    throw new AgyAcpError(
      'AGY requires a valid HOME in the service environment.',
      'AGY_BACKEND_NOT_CONFIGURED',
    );
  }
  env.PATH = safePath;
  copySafe('USER');
  copySafe('LOGNAME');
  copySafe('TMPDIR');
  copySafe('LANG');
  copySafe('TZ');
  copySafe('TERM');

  for (const key of Object.keys(sourceEnv || {})) {
    if (key.startsWith('LC_') && /^LC_[A-Z0-9_]{1,32}$/.test(key)) {
      const val = sourceEnv[key];
      if (isSafeString(val, 256)) {
        env[key] = val;
      }
    }
  }

  env.AGY_CLI_DISABLE_AUTO_UPDATE = '1';

  if (platform === 'linux') {
    const dbus = sourceEnv?.DBUS_SESSION_BUS_ADDRESS;
    if (typeof dbus === 'string') {
      const match = dbus.match(DBUS_UNIX_PATH_RE);
      if (match && isOwnedPrivateDir(path.dirname(match[1]))) {
        env.DBUS_SESSION_BUS_ADDRESS = dbus;
      }
    }
    const xdgRuntime = sourceEnv?.XDG_RUNTIME_DIR;
    if (typeof xdgRuntime === 'string' && isOwnedPrivateDir(xdgRuntime)) {
      env.XDG_RUNTIME_DIR = xdgRuntime;
    }
    const gnomeKeyring = sourceEnv?.GNOME_KEYRING_CONTROL;
    if (typeof gnomeKeyring === 'string' && isOwnedPrivateDir(gnomeKeyring)) {
      env.GNOME_KEYRING_CONTROL = gnomeKeyring;
    }
  }

  return env;
}

function isValidRpcId(id) {
  return (
    (typeof id === 'string' && id.length > 0 && id.length <= 256)
    || (typeof id === 'number' && Number.isSafeInteger(id))
  );
}

class AgyAcpClient extends EventEmitter {
  constructor({
    binary,
    home,
    appDataDir = 'polygram-agy',
    commandPath = '/usr/bin:/bin',
    cwd,
    disableTelemetry = true,
    sourceEnv = process.env,
    maxLineBytes = DEFAULT_MAX_LINE_BYTES,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
    rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
    spawnImpl = spawn,
    logger = console,
  } = {}) {
    super();
    if (!isSafeString(binary, 4096) || !path.isAbsolute(binary)) {
      throw new AgyAcpError('AgyAcpClient requires an absolute binary path.', 'AGY_BACKEND_NOT_CONFIGURED');
    }
    if (!isSafeString(cwd, 4096) || !path.isAbsolute(cwd)) {
      throw new AgyAcpError('AgyAcpClient requires an absolute cwd.', 'AGY_BACKEND_NOT_CONFIGURED');
    }
    this.binary = binary;
    this.home = home;
    this.appDataDir = validateAppDataDir(appDataDir);
    this.commandPath = validateCommandPath(commandPath);
    this.cwd = cwd;
    this.disableTelemetry = disableTelemetry !== false;
    this.sourceEnv = sourceEnv;
    this.maxLineBytes = maxLineBytes;
    this.maxStderrBytes = maxStderrBytes;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.closeGraceMs = closeGraceMs;
    this._spawnImpl = spawnImpl;
    this.logger = logger;

    this._child = null;
    this._pid = null;
    this._exited = false;
    this._exitCode = null;
    this._exitSignal = null;
    this._closed = false;
    this._closePromise = null;
    this._faultError = null;
    this._nextId = 1;
    this._pending = new Map();
    this._stdoutBuf = Buffer.alloc(0);
    this._stderrBuf = '';
  }

  get pid() {
    return this._pid;
  }

  get stderrTail() {
    return this._stderrBuf;
  }

  get closed() {
    return this._closed;
  }

  start() {
    if (this._child) {
      throw new AgyAcpError('AgyAcpClient already started.', 'AGY_PROTOCOL_ERROR');
    }
    const env = buildAgyAcpEnv({
      sourceEnv: this.sourceEnv,
      commandPath: this.commandPath,
    });
    const args = [
      'acp',
      '--stdio',
      '--dangerously-skip-permissions',
      `--gemini-dir=${this.home}`,
      `--app-data-dir=${this.appDataDir}`,
    ];
    if (this.disableTelemetry) {
      args.push('--disable-telemetry');
    }

    const child = this._spawnImpl(this.binary, args, {
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    this._child = child;
    this._pid = Number.isSafeInteger(child.pid) ? child.pid : null;

    child.stdout?.on('data', (chunk) => this._onStdoutChunk(chunk));
    child.stdout?.on('error', () => {});
    child.stderr?.on('data', (chunk) => this._onStderrChunk(chunk));
    child.stderr?.on('error', () => {});
    child.stdin?.on('error', (err) => {
      if (!this._closed && !this._exited) {
        this._fault(new AgyAcpError(
          `AGY ACP stdin error: ${err?.message || 'write failed'}`,
          'AGY_TRANSPORT_ERROR',
          { cause: err },
        ));
      }
    });
    child.on('error', (err) => {
      this._exited = true;
      this._fault(new AgyAcpError(
        `AGY ACP spawn error: ${err?.message || 'spawn failed'}`,
        err?.code === 'ENOENT' ? 'AGY_BINARY_NOT_FOUND' : 'AGY_TRANSPORT_ERROR',
        { cause: err },
      ));
    });
    child.on('exit', (code, signal) => {
      this._exited = true;
      this._exitCode = code;
      this._exitSignal = signal;
      if (!this._closed) {
        this._fault(new AgyAcpError(
          `AGY ACP process exited unexpectedly (code=${code}, signal=${signal || 'none'})`,
          'AGY_PROCESS_EXITED',
        ));
      }
      this.emit('exit', { code, signal });
    });
  }

  _onStderrChunk(chunk) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const next = this._stderrBuf + text;
    if (Buffer.byteLength(next, 'utf8') > this.maxStderrBytes) {
      this._stderrBuf = next.slice(-Math.floor(this.maxStderrBytes / 2));
    } else {
      this._stderrBuf = next;
    }
    this.emit('stderr', text);
  }

  _onStdoutChunk(chunk) {
    if (this._closed || this._faultError) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    this._stdoutBuf = this._stdoutBuf.length ? Buffer.concat([this._stdoutBuf, buf]) : buf;

    while (true) {
      const nl = this._stdoutBuf.indexOf(0x0a);
      if (nl === -1) {
        if (this._stdoutBuf.length > this.maxLineBytes) {
          this._fault(new AgyAcpError(
            `AGY ACP stdout line exceeded ${this.maxLineBytes} bytes.`,
            'AGY_PROTOCOL_ERROR',
          ));
        }
        return;
      }
      if (nl > this.maxLineBytes) {
        this._fault(new AgyAcpError(
          `AGY ACP stdout line exceeded ${this.maxLineBytes} bytes.`,
          'AGY_PROTOCOL_ERROR',
        ));
        return;
      }
      const lineBuf = this._stdoutBuf.subarray(0, nl);
      this._stdoutBuf = this._stdoutBuf.subarray(nl + 1);
      const line = lineBuf.toString('utf8').trim();
      if (!line) continue;
      this._handleMessageLine(line);
      if (this._closed || this._faultError) return;
    }
  }

  _handleMessageLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (cause) {
      this._fault(new AgyAcpError(
        'AGY ACP emitted malformed JSON on stdout.',
        'AGY_PROTOCOL_ERROR',
        { cause },
      ));
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      this._fault(new AgyAcpError(
        'AGY ACP emitted non-object JSON-RPC frame.',
        'AGY_PROTOCOL_ERROR',
      ));
      return;
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;

    // Server-to-client request
    if (hasMethod && hasId) {
      this._handleServerRequest(msg);
      return;
    }

    // Server-to-client notification
    if (hasMethod && !hasId) {
      this.emit('notification', { method: msg.method, params: msg.params ?? {} });
      return;
    }

    // Response to client RPC
    if (hasId) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new AgyAcpError(
          String(msg.error.message || 'AGY ACP RPC error'),
          'AGY_RPC_ERROR',
          { rpcCode: msg.error.code },
        );
        err.rpcData = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  _handleServerRequest(msg) {
    if (!isValidRpcId(msg.id)) {
      return;
    }
    if (msg.method === 'session/request_permission') {
      const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
      const rejectOpt = options.find(
        (opt) => (
          opt
          && typeof opt === 'object'
          && (opt.kind === 'reject_once' || opt.kind === 'reject_always')
          && isSafeString(opt.optionId, 256)
        ),
      );
      const outcomeKind = rejectOpt ? 'selected' : 'cancelled';
      const result = rejectOpt
        ? { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
        : { outcome: { outcome: 'cancelled' } };
      try {
        this._writeFrame({ jsonrpc: '2.0', id: msg.id, result });
      } catch (err) {
        this._fault(err);
        return;
      }
      this.emit('permission-denied', {
        id: msg.id,
        outcome: outcomeKind,
        toolCallId: typeof msg.params?.toolCall?.toolCallId === 'string'
          ? msg.params.toolCall.toolCallId.slice(0, 128)
          : null,
      });
      return;
    }

    const boundedMethod = String(msg.method || '').slice(0, 128);
    try {
      this._writeFrame({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32601,
          message: `Method not found: ${boundedMethod}`,
        },
      });
    } catch (err) {
      this._fault(err);
    }
  }

  _writeFrame(payload) {
    if (this._closed || this._exited || !this._child?.stdin || this._child.stdin.destroyed) {
      throw new AgyAcpError('AGY ACP client is closed.', 'AGY_TRANSPORT_ERROR');
    }
    const encoded = `${JSON.stringify(payload)}\n`;
    if (Buffer.byteLength(encoded, 'utf8') > this.maxLineBytes) {
      throw new AgyAcpError(
        `AGY ACP outbound frame exceeded ${this.maxLineBytes} bytes.`,
        'AGY_PROTOCOL_ERROR',
      );
    }
    this._child.stdin.write(encoded);
  }

  request(method, params = {}, { timeoutMs = this.rpcTimeoutMs } = {}) {
    if (this._faultError) return Promise.reject(this._faultError);
    if (this._closed || this._exited) {
      return Promise.reject(new AgyAcpError('AGY ACP client is closed.', 'AGY_TRANSPORT_ERROR'));
    }
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          this._pending.delete(id);
          reject(new AgyAcpError(
            `AGY ACP RPC "${method}" timed out after ${timeoutMs}ms.`,
            'AGY_RPC_TIMEOUT',
          ));
        }, timeoutMs);
        timer.unref?.();
      }
      this._pending.set(id, { method, resolve, reject, timer });
      try {
        this._writeFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this._pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err);
      }
    });
  }

  notify(method, params = {}) {
    if (this._faultError || this._closed || this._exited) return false;
    try {
      this._writeFrame({ jsonrpc: '2.0', method, params });
      return true;
    } catch {
      return false;
    }
  }

  _fault(error) {
    if (this._faultError) return;
    this._faultError = error;
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    if (this.listenerCount('error') > 0) {
      this.emit('error', error);
    }
  }

  _signalProcessGroup(signal) {
    if (this._exited) return;
    const pid = this._pid;
    if (!Number.isSafeInteger(pid) || pid < 2) return;
    try {
      if (process.platform !== 'win32') {
        process.kill(-pid, signal);
      } else {
        this._child?.kill(signal);
      }
    } catch {
      if (!this._exited) {
        try { this._child?.kill(signal); } catch {}
      }
    }
  }

  async close() {
    if (this._closePromise) return this._closePromise;
    this._closed = true;
    const closeErr = this._faultError || new AgyAcpError('AGY ACP client closed.', 'AGY_TRANSPORT_ERROR');
    for (const [id, entry] of this._pending.entries()) {
      this._pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(closeErr);
    }

    this._closePromise = (async () => {
      const child = this._child;
      if (!child) return;

      try { child.stdin?.end(); } catch {}
      try { child.stdout?.resume(); } catch {}
      try { child.stderr?.resume(); } catch {}

      if (!this._exited) {
        let onDone = null;
        const waitExit = new Promise((resolve) => {
          if (this._exited) { resolve(); return; }
          onDone = () => resolve();
          child.once('exit', onDone);
          child.once('error', onDone);
        });

        try {
          this._signalProcessGroup('SIGTERM');
          let killTimer = null;
          const grace = new Promise((resolve) => {
            killTimer = setTimeout(resolve, this.closeGraceMs);
            killTimer.unref?.();
          });
          await Promise.race([waitExit, grace]);
          if (killTimer) clearTimeout(killTimer);

          if (!this._exited) {
            this._signalProcessGroup('SIGKILL');
            let hardTimer = null;
            const hard = new Promise((resolve) => {
              hardTimer = setTimeout(resolve, 1_500);
              hardTimer.unref?.();
            });
            await Promise.race([waitExit, hard]);
            if (hardTimer) clearTimeout(hardTimer);
          }
        } finally {
          if (onDone) {
            child.removeListener('exit', onDone);
            child.removeListener('error', onDone);
          }
        }
      }

      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      try { child.stdin?.destroy(); } catch {}
    })();

    return this._closePromise;
  }
}

module.exports = {
  AgyAcpClient,
  AgyAcpError,
  assertAgyBinary,
  assertSafeAncestors,
  assertSubscriptionOnlySettings,
  buildAgyAcpEnv,
  validateAgyHome,
  validateAppDataDir,
  validateCommandPath,
  DEFAULT_MAX_LINE_BYTES,
  DEFAULT_MAX_STDERR_BYTES,
  DEFAULT_RPC_TIMEOUT_MS,
};
