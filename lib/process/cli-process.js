// provenance: polygram@0.17.11 lib/process/cli-process.js (git 746bca6) — adapt: env prefix WATER_, bridge name water-bridge, vendor path (SHARED-LIB.md).
/**
 * CliProcess — Claude session backed by `claude` CLI in tmux,
 * with IO over the official Channels MCP protocol via a stdio bridge
 * AND observability via hook ndjson (--settings injection, Phase 1.4).
 *
 * Cost profile: subscription-priced (claude CLI uses Pro/Max) AND structured
 * IO (no JSONL tailing, no pane scraping). The post-0.12 successor to
 * the 0.11 CliProcess + TmuxProcess pair — three layers, one mechanism
 * per concern: tmux=lifecycle, channels-bridge=IO, hooks=observability.
 *
 * Architecture:
 *   CliProcess.start() creates a per-session unix socket (mode 0600
 *   + per-socket secret), spawns claude in tmux with --channels pointing
 *   at lib/process/channels-bridge.mjs registered via inline --mcp-config.
 *   The bridge connects back over the socket, authenticates via the
 *   shared secret, and proxies MCP traffic in both directions.
 *
 *   Inbound user msgs:   daemon → CliProcess.send() → bridge socket →
 *                        bridge → mcp.notification(claude/channel)
 *   Outbound replies:    Claude calls mcp__water-bridge__reply →
 *                        bridge → socket → CliProcess.onBridgeMsg →
 *                        toolDispatcher(chatId, text, files) → daemon
 *
 *   Permission relay:    Claude needs Bash → Claude Code emits
 *                        permission_request → bridge → socket →
 *                        CliProcess emits 'approval-required' → polygram
 *                        renders inline-keyboard buttons → user taps →
 *                        CliProcess.respondToPermission(id, verdict)
 *
 * Phase 0 (2026-05-24) findings baked in:
 *   - In dev mode use --dangerously-load-development-channels server:NAME
 *     by itself; mixing with --channels makes claude reject the next arg.
 *   - --no-session-persistence is --print-mode only — do NOT pass.
 *   - --mcp-config is variadic; must come last.
 *   - Trust + dev-channel confirmation dialogs both need Enter at startup.
 *
 * See docs/0.11.0-channels-driver-plan.md for the full design.
 */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Process, UnsupportedOperationError } = require('./process');
const { ChannelsBridgeServer } = require('./channels-bridge-server');
const { writeHookFiles, removeHookFiles } = require('./hook-settings');
const {
  resolveConfiguredMcpServers,
  buildMcpConfig,
  authToolDenyList,
} = require('./cli-mcp-servers');
const { createHookTail } = require('./hook-event-tail');
// Single source of truth for the question wait: the daemon owns the question
// lifecycle (answer or {timedout} sweep), and we pass this to the bridge so its
// last-resort `ask` backstop sits ABOVE it instead of undercutting it.
const { DEFAULT_TIMEOUT_MS: QUESTION_TIMEOUT_MS } = require('../questions/store');
// The Claude CLI aborts a stdio MCP tool call that sends no response or
// progress for 30 minutes unless the server sets its own `timeout` (ms), which
// raises that idle limit and caps the whole call. An `ask` legitimately waits
// for a person for up to the question wait, and the bridge answers it itself a
// margin after that (channels-bridge.mjs), so the CLI's limit sits above both.
const BRIDGE_TOOL_TIMEOUT_MS = QUESTION_TIMEOUT_MS + 10 * 60 * 1000;
// File-send staging: reuse the dispatcher's allowlist root so the dir we
// create exactly matches the realpath the validator accepts (no /tmp vs
// /private/tmp drift — one of the original Music-topic failures).
const { DEFAULT_ATTACHMENT_BASE } = require('./attachment-base');
const { resolveCompactionWarnConfig } = require('../compaction-warn');
const { supportsClaudeFlag } = require('../claude-bin');
const { readContextTokens, contextPct } = require('../context-usage');
const { runStartupGate } = require('../tmux/startup-gate');
const {
  MAX_WORKFLOW_TRANSCRIPT_BYTES,
  correlateWorkflowCompletionSnapshot,
  hashDeliveryArguments,
  normalizeVisibleText,
} = require('./workflow-completion-correlation');

const BRIDGE_PATH = path.resolve(__dirname, 'channels-bridge.mjs');
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
// Claude-side MCP registration can lag well behind daemon-side bridge
// authentication on cold starts. Keep this below the wider TUI startup bound
// while leaving enough room for a healthy bridge to finish ListTools.
const DEFAULT_MCP_READY_TIMEOUT_MS = 30_000;
// 0.12 Phase 1.7 (Finding 0.1.A): Stop hook fires AFTER the channel result
// event. We wait this long after a channel result before finalizing the
// turn, so the Stop hook can land and we can use its last_assistant_message
// as a text fallback when the channel result delivered empty replies.
// Mirrors rc.41 H4 stopGraceMs from tmux backend. 2s default = same as tmux.
const DEFAULT_STOP_GRACE_MS = 2_000;
const WORKFLOW_TRANSCRIPT_SETTLE_MS = 1_000;
const WORKFLOW_TRANSCRIPT_POLL_MS = 25;
const DEFAULT_TURN_QUIET_MS = 2_000;     // after first reply, wait this long for more before resolving turn
// 0.13 D1 rung 2 (docs/0.13-channels-lifecycle-design.md §3 D1): once a turn has
// ≥1 delivered reply AND the hook stream is live, the turn finalizes when the
// session's whole ACTIVITY surface (hook events + the pane "esc to interrupt"
// thinking heartbeat + bridge tool calls + replies) goes quiet for this long.
// Calibrated against the busy-phase inter-activity gap: the pane heartbeat fires
// on the 5s pong tick while a turn is pending, so a live claude can never be
// "activity-quiet" — only a truly ended (or hook-and-pane-dead) tail is.
const DEFAULT_ACTIVITY_QUIET_MS = 18_000;
// 0.13 D2 (P3): InputLedger windows. dropConfirm = how long after the trigger
// cycle's end an unseen/unacked non-primary entry may still be picked up as a
// claude-side next cycle before it is declared dropped (late seen/ack cancels).
// deliveryWatchdog = the primary pickup window: a dispatched primary with no
// UPS and ZERO session activity gets one idempotent re-write, then (still
// nothing) a bridge teardown onto the existing recovery path.
const DEFAULT_DROP_CONFIRM_MS = 20_000;
const DEFAULT_DELIVERY_WATCHDOG_MS = 10_000;
const INPUT_LEDGER_CAP = 64;
// 0.13 D1 P1 seen-slice: parse the pickup turn_id out of the UserPromptSubmit
// prompt. Anchored on the RAW `<channel ` tag prefix — the bridge body-escape
// (channels-bridge.mjs escapeChannelBody) turns every user-authored `<` into
// `&lt;`, so a raw tag prefix is bridge-authored by construction and a pasted/
// spoofed `turn_id="…"` in message body text can never mark a pending seen.
// (Envelope shape verified from prod JSONL + the P0 spike — Q1.)
const UPS_ENVELOPE_TURN_ID_RE = /<channel\s[^>]*turn_id="([0-9a-f-]{36})"/g;
const DEFAULT_TURN_TIMEOUT_MS = 600_000; // 10 min idle cap (resets on each reply — Review F#13)
const DEFAULT_TURN_ABSOLUTE_MS = 1_800_000; // 30 min busy-aware checkpoint interval (0.16: re-arms while working)
const DEFAULT_TURN_HARD_MAX_MS = 5_400_000; // 90 min hard wall-clock backstop (0.16: extension can't exceed this)
const DEFAULT_INTERRUPT_GRACE_MS = 5_000; // after Ctrl-C, wait this long for Claude to ack before synthesizing 'interrupted'
const DEFAULT_MAX_REPLIES_PER_TURN = 20; // P1 #12: cap on quiet-window resets to prevent chatty-Claude hang
const PING_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 30_000;          // P1 #6: declare bridge dead if no pong in 30s
const PONG_CHECK_INTERVAL_MS = 5_000;
const RECENT_TOOL_CALL_LIMIT = 256;      // P1 #7: cap on idempotency cache
const DEFAULT_TOOL_RATE_LIMIT_PER_SEC = 5;   // P2 ADV-6: cap on reply tool calls per second
const DEFAULT_TOOL_RATE_BURST = 20;          // ADV-6: token bucket capacity
const DEFAULT_QUEUE_CAP = 50;                // Parity P2: match SDK/tmux pendingQueue cap

// Live-preview snapshots a single turn may push. Deliberately NOT part of the
// reply token bucket: the consumer's own edit throttle is the real rate limiter,
// and sharing a bucket would let a burst of snapshots starve the `reply` that
// ends the turn. This is only an anti-runaway bound.
const STREAM_CALLS_PER_TURN_CAP = 200;

// How many prompts whose query has not ended are remembered. Every Stop or
// StopFailure closes its prompt and all older ones, and a C-c closes them all,
// but every message queued during a long retry window opens one at once (a
// busy group chat), so the bound matches the input ledger's.
const OPEN_PROMPT_CAP = INPUT_LEDGER_CAP;

function validateSessionLauncher(sessionLauncher) {
  if (!sessionLauncher) return null;
  if (typeof sessionLauncher !== 'string' || !path.isAbsolute(sessionLauncher)) {
    throw Object.assign(new TypeError('CliProcess: sessionLauncher must be an absolute executable path'), {
      code: 'SESSION_LAUNCHER_INVALID',
    });
  }
  try {
    if (!fs.statSync(sessionLauncher).isFile()) {
      throw new Error('not a regular file');
    }
    fs.accessSync(sessionLauncher, fs.constants.X_OK);
  } catch {
    throw Object.assign(new TypeError(`CliProcess: sessionLauncher is not an executable file: ${sessionLauncher}`), {
      code: 'SESSION_LAUNCHER_INVALID',
    });
  }
  return sessionLauncher;
}

// Review F#17: mid-turn dialog watchdog. Even though channels uses MCP for IO,
// the underlying claude TUI can still pop interactive prompts mid-turn that
// don't surface as MCP notifications (session-age, future "approaching usage
// limit" menus, etc.). Without polling the pane we'd only catch them when the
// idle-ceiling fires (F#13, ~10 min). Reusing the pong watchdog's 5s tick:
// every check, if any pending turns exist AND the tmux session is live, we
// capture-pane and match against this catalog. Action 'enter' dismisses with
// sendControl(Enter); 'emit-only' surfaces telemetry without auto-action.
//
// Pattern matching is intentionally conservative — distinctive substrings
// only — to avoid false positives during normal turn output. Extend the
// catalog when new dialogs are observed in production.
const SESSION_AGE_PROMPT_RE = /Resuming the full session[\s\S]*Resume from summary/i;
const MID_TURN_PROMPTS = [
  // Review F2 (resume-dialog fix): bare Enter selects the pre-selected
  // "Resume from summary" — which literally runs /compact. Navigate to
  // "Resume full session as-is" instead, same as the startup-gate trigger.
  { name: 'session-age', regex: SESSION_AGE_PROMPT_RE, action: 'keys', keys: ['Down', 'Enter'] },
];

// 0.12 Phase 3.2 (Finding 0.1.A): rc.45 esc-to-interrupt liveness heartbeat.
// During pure-thinking turns (no tool calls), NO hook events fire between
// UserPromptSubmit (start) and Stop (end). Production thinking turns regularly
// exceed 45s on heavy prompts, which would trip STALL (🥱) before claude
// finishes. Claude's TUI prints "esc to interrupt" continuously throughout
// any busy phase — capture-pane sees it, we emit 'thinking', the reactor
// heartbeats, the cascade stays at THINKING_DEEPEST (🤓) instead of STALL.
// TODO(0.13): polish heartbeat strategy. Future replacement candidates:
// a richer hook event from Anthropic, or a periodic ping from a long-lived
// hook process.
const STREAMING_HINT_RE = /esc to interrupt/i;

// 0.12.0 background-work lifecycle: claude's TUI mode line shows a live
// background-shell COUNT while a `run_in_background:true` Bash outlives its turn,
// e.g. `⏵⏵ bypass permissions on · 1 shell · ← for agents · ↓ to manage`.
// Confirmed on claude 2.1.158 (P0 spike — docs/0.12.0-background-work-lifecycle-
// plan.md): the count is always-present in the viewport mode line while shells run
// and clears IN-PLACE within ~3s when they exit (no stale scrollback).
//
// MODE-INDEPENDENT (prod regression fix, 2026-06-04): the original regex anchored
// on "auto mode on", but EVERY shumorobot session runs "⏵⏵ bypass permissions on"
// — the spike happened to be captured in auto mode. So the detector never matched
// in prod and bg-work-status fired zero times. Anchor instead on the `⏵⏵` mode-
// line glyph (present in auto / bypass / accept-edits modes alike); only the mode
// label between it and `· N shell` varies. Still matched only against the captured
// TAIL so a scrolled-off history line never trips it. R1: re-validate on each
// pinned-claude bump (glyph + `N shell` wording).
const BACKGROUND_SHELL_RE = /⏵⏵[^\n]*·\s*(\d+)\s+shells?\b/i;
// How long a detached background shell may run AFTER its turn resolved (claude
// idle) before the stall-watchdog fires one read-only self-check. Override via
// the constructor (tests use a small value).
const DEFAULT_BG_WORK_STALL_MS = 600_000; // 10 min

// 0.12 Phase 3.3 (Q1 resolution): heuristic for "looks like an unknown
// interactive prompt." Match common prompt shapes that don't appear in
// MID_TURN_PROMPTS — operator gets a telemetry event so they can decide
// whether to add the prompt to the catalog or respond manually. Conservative
// — false positives surface as no-op telemetry, false negatives surface
// as the idle-ceiling timeout (~10min).
const UNKNOWN_PROMPT_HEURISTIC_RE = /(\?\s*$|\(y\/N\)|Yes\/No|❯\s|^\s*[12345]\.\s)/im;
// rc.14: a previous rc (rc.11) had a BRIDGE_DEAD_RE here that matched the pane
// line "server:water-bridge  no MCP server configured with that name" and
// treated it as a dead bridge to recover from. That was a MISDIAGNOSIS: this
// line is a BENIGN, persistent banner that `--dangerously-load-development-
// channels` + `--strict-mcp-config` prints on EVERY healthy session — the
// channel still delivers messages and the reply tool still works (reproduced
// 2026-06-01 with a test MCP server that demonstrably functions). The pane
// matcher therefore false-fired ~5s into every channels turn and KILLED
// healthy sessions (the Music-topic "mid-turn detach" regression). Real bridge
// loss is caught by the socket-close path (bridgeServer 'bridge-disconnected'
// → _handleBridgeDisconnected). There is no reliable pane signal — removed.
// Per-pattern rate limit so a dialog that lingers across multiple polls
// doesn't spam sendControl/event emissions. Aligned with the 5s poll cadence.
const MID_TURN_DEDUP_WINDOW_MS = 30_000;

// docs/AUTH_DISABLED_DETECTION_SPEC.md: when Anthropic disables Claude
// subscription access for an account (non-payment, org policy), the `claude`
// CLI renders a fixed notice INSIDE the TUI instead of exiting or surfacing
// an HTTP error orchestra's tmux wrapper can see — no reply-tool call, no
// Stop hook. Pre-fix, the turn just hangs to the 10-min idle ceiling
// (TURN_TIMEOUT). This is the only literal-text-match detector strong
// enough to warrant terminating pending turns outright (the others
// dismiss-and-continue or emit telemetry only), so unlike them it is
// bounded to a recent tail (not the full ~1000-line pane capture) and
// requires two consecutive polls before acting — see the spec for the
// false-positive analysis this defends against.
//
// Anchored on the distinctive middle clause of Anthropic's fixed product
// string (code.claude.com/docs/en/errors; confirmed against
// anthropics/claude-code issues #63886, #62722, #68212): "Your organization
// has disabled Claude subscription access for Claude Code · Use an
// Anthropic API key instead, or ask your admin to enable access". Deliberately
// drops the "use an Anthropic API key instead" clause — that's generic
// advice a legitimate reply could construct on its own; the disablement
// clause is not. \s+ (not literal spaces) tolerates any pane-rewrap
// artifact even though captureWide already passes tmux `-J` (join-wrapped).
const AUTH_DISABLED_RE = /organization\s+has\s+disabled\s+Claude\s+subscription\s+access\s+for\s+Claude\s+Code/i;
// Only the last N lines of the captured pane are tested against
// AUTH_DISABLED_RE. The shared pane capture defaults to 1000 lines of
// scrollback (right for dialogs that must survive scrollback); wrong here —
// a legitimate reply that ever quotes this exact error text (e.g. a user
// asking Claude to explain it) would otherwise stay "visible" to the
// detector for the rest of the session. 40 lines comfortably covers the
// wrapped notice + TUI chrome while aging the match out within roughly one
// screen of subsequent output.
const AUTH_DISABLED_TAIL_LINES = 40;

// Parity with TmuxProcess (R2-F1 / G5b) and SdkProcess: strip C0 control
// chars + DEL before injecting. Allows \t (0x09) and \n (0x0a) through.
// Same regex as `lib/tmux/tmux-runner.js` CONTROL_CHAR_RE — keep in sync.
const INJECT_CONTROL_CHAR_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;
function sanitizeInjectControlChars(text) {
  return typeof text === 'string' ? text.replace(INJECT_CONTROL_CHAR_RE, '') : text;
}

// Both account-disabled detectors (the pane notice and an org-disabled
// StopFailure) reject with this exact error, so consumers handle one shape.
function authDisabledError() {
  const err = new Error(
    'Claude subscription access has been disabled for this account — ' +
    'the operator needs to re-enable Claude Code access or switch to an API key',
  );
  err.code = 'AUTH_DISABLED';
  return err;
}

function attachReplaySafety(err, pending) {
  const replyCount = Array.isArray(pending?.replies) ? pending.replies.length : 0;
  const inFlightReplies = pending?._replyDeliveriesInFlight || 0;
  const consumedByText = Boolean(pending?._consumedByText);
  const hadToolCall = Boolean(pending?._hadToolCall);
  const foldedCount = pending?._foldedCount || 0;
  err.replyCount = replyCount;
  err.hadToolCall = hadToolCall;
  err.foldedCount = foldedCount;
  err.replaySafe = (
    replyCount === 0
    && inFlightReplies === 0
    && !consumedByText
    && !hadToolCall
    && foldedCount === 0
  );
  return err;
}

class CliProcess extends Process {
  /**
   * @param {object} opts
   * @param {string} opts.sessionKey
   * @param {string|null} [opts.chatId]
   * @param {string|null} [opts.threadId]
   * @param {string} [opts.label]
   * @param {object} opts.tmuxRunner       — polygram's existing tmuxRunner (for spawn/kill/send-keys)
   * @param {string} opts.botName          — for tmux session naming
   * @param {string} [opts.claudeBin]      — absolute path to pinned claude binary; defaults to env-resolved
   * @param {Function} opts.toolDispatcher — async ({sessionKey, chatId, text, files, toolName}) => {ok, error?}
   *                                         Called when Claude's reply (or react/edit_message) tool fires.
   * @param {object} [opts.logger]
   * @param {number} [opts.handshakeTimeoutMs]
   * @param {number} [opts.turnQuietMs]
   * @param {number} [opts.turnTimeoutMs]
   */
  constructor({
    sessionKey, chatId, threadId, label,
    tmuxRunner, botName,
    claudeBin = null,
    sessionLauncher = process.env.ORCHESTRA_SESSION_LAUNCHER || null,
    toolDispatcher,
    // Which optional bridge tools this consumer's dispatcher can honor.
    // `{stream: true}` registers the `stream` tool + its prompt section and
    // turns snapshots into `stream-chunk` events. A consumer with no live
    // preview surface leaves it unset and the tool never exists — the boundary
    // that can actually skew is this wiring, not bridge↔daemon (they ship in
    // one package), which is why the gate lives here and not in a handshake.
    toolDispatcherCapabilities = null,
    // Extraction-time API (orchestra): the consumer injects its surface-rendering
    // hint (appended to the system prompt) and outbound file-size cap, so the engine
    // is transport-agnostic. Were hard `require`s in the polygram/water copy.
    displayHint = '',
    autoCompactWindow,
    promptCacheTtl,
    maxOutboundFileBytes = 100 * 1024 * 1024,
    // orchestra identity options — the consumer's names, so the engine is neutral.
    // sessionPrefix: tmux session + socket + mcp-config file prefix (MUST match the
    //   tmuxRunner/orphan-sweep prefix or restarts leak sessions).
    // bridgeServerName: the MCP channels server name → mcp__<name>__reply tool.
    // appDataDir: base for per-session hook + log files.
    // attachmentBase: per-session file-staging root.
    sessionPrefix = 'orchestra',
    bridgeServerName = 'orchestra-bridge',
    appDataDir = require('node:path').join(require('node:os').homedir(), '.orchestra'),
    attachmentBase = DEFAULT_ATTACHMENT_BASE,
    // Consumer identity woven into the append-system-prompt HARD CONTRACT so the agent
    // is told the right product name, chat surface, and reply-tool name.
    productName = 'orchestra',
    surfaceName = 'the chat',
    logger = console,
    handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS,
    mcpReadyTimeoutMs = DEFAULT_MCP_READY_TIMEOUT_MS,
    stopGraceMs = DEFAULT_STOP_GRACE_MS,
    turnQuietMs = DEFAULT_TURN_QUIET_MS,
    activityQuietMs = DEFAULT_ACTIVITY_QUIET_MS,
    dropConfirmMs = DEFAULT_DROP_CONFIRM_MS,
    deliveryWatchdogMs = DEFAULT_DELIVERY_WATCHDOG_MS,
    turnTimeoutMs = DEFAULT_TURN_TIMEOUT_MS,
    turnAbsoluteMs = DEFAULT_TURN_ABSOLUTE_MS,
    turnHardMaxMs = DEFAULT_TURN_HARD_MAX_MS,
    bgWorkStallMs = DEFAULT_BG_WORK_STALL_MS,
    interruptGraceMs = DEFAULT_INTERRUPT_GRACE_MS,
    maxRepliesPerTurn = DEFAULT_MAX_REPLIES_PER_TURN,
    queueCap = DEFAULT_QUEUE_CAP,        // Parity P2
    db = null,                            // Parity P1: db for _logEvent
  } = {}) {
    super({ sessionKey, chatId, threadId, label });
    this.backend = 'cli';

    if (!tmuxRunner) throw new TypeError('CliProcess: tmuxRunner required');
    if (!botName) throw new TypeError('CliProcess: botName required');
    if (typeof toolDispatcher !== 'function') {
      throw new TypeError('CliProcess: toolDispatcher (function) required');
    }

    this.runner = tmuxRunner;
    this.botName = botName;
    // claudeBin MUST be supplied — factory enforces this. We don't lazy-resolve
    // because there's no sensible default and silent null would surface as a
    // far-from-cause tmuxRunner.spawn failure.
    if (!claudeBin && !process.env.ORCHESTRA_CLAUDE_BIN) {
      throw new TypeError('CliProcess: claudeBin required (or ORCHESTRA_CLAUDE_BIN env)');
    }
    this.claudeBin = claudeBin || process.env.ORCHESTRA_CLAUDE_BIN;
    this.sessionLauncher = validateSessionLauncher(sessionLauncher);
    this.toolDispatcher = toolDispatcher;
    this.streamToolEnabled = toolDispatcherCapabilities?.stream === true;
    // What claude calls the live-preview tool in its hook stream. The
    // PreToolUse/PostToolUse matcher is `.*`, so the agent's own stream calls
    // arrive here as work hooks — see _handleHookEvent for why that matters.
    this._streamToolHookName = `mcp__${bridgeServerName}__stream`;
    // Normalized to a string: the drift check compares with !== against the
    // spawn context's string hint, so a null (from a resolver that returned
    // one) would be drift no context could ever match — a permanent respawn.
    this.displayHint = typeof displayHint === 'string' ? displayHint : '';
    if (autoCompactWindow !== undefined && autoCompactWindow !== null && (
      !Number.isSafeInteger(autoCompactWindow) || autoCompactWindow < 100_000 || autoCompactWindow > 1_000_000
    )) {
      throw new TypeError('autoCompactWindow must be null or a safe integer from 100000 to 1000000');
    }
    if (promptCacheTtl !== undefined && promptCacheTtl !== null
        && promptCacheTtl !== '5m' && promptCacheTtl !== '1h') {
      throw new TypeError("promptCacheTtl must be null, '5m' or '1h'");
    }
    this.autoCompactWindow = autoCompactWindow;
    this.promptCacheTtl = promptCacheTtl;
    this._injectedMaxOutboundFileBytes = maxOutboundFileBytes;
    this.sessionPrefix = sessionPrefix;
    this.bridgeServerName = bridgeServerName;
    this.appDataDir = appDataDir;
    this.attachmentBase = attachmentBase;
    this.productName = productName;
    this.surfaceName = surfaceName;
    // Precompute the per-session hooks dir ONCE so writeHookFiles and both
    // removeHookFiles calls agree — otherwise remove falls back to the neutral
    // ~/.orchestra default and never reaps files written under appDataDir.
    this._hooksDir = require('node:path').join(this.appDataDir, String(this.botName).replace(/[^\w.-]/g, '_'), 'hooks');
    this.logger = logger;
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.mcpReadyTimeoutMs = mcpReadyTimeoutMs;
    this.stopGraceMs = stopGraceMs;
    this.turnQuietMs = turnQuietMs;
    this.activityQuietMs = activityQuietMs;
    this.dropConfirmMs = dropConfirmMs;
    this.deliveryWatchdogMs = deliveryWatchdogMs;
    this.turnTimeoutMs = turnTimeoutMs;
    this.turnAbsoluteMs = turnAbsoluteMs;
    this.turnHardMaxMs = turnHardMaxMs;
    this.bgWorkStallMs = bgWorkStallMs;
    this.interruptGraceMs = interruptGraceMs;
    this.maxRepliesPerTurn = maxRepliesPerTurn;
    this.queueCap = queueCap;
    this.db = db;

    // populated by start()
    this.sockPath = null;
    this.sockSecret = null;
    this.bridgeServer = null;        // M1: ChannelsBridgeServer instance (socket + auth + protocol validation)
    this.mcpConfigPath = null;       // P0 #1: 0o600 tmp file holding bridge env (no argv leak)
    this.tmuxSession = null;         // tmux session name
    this.bridgeReady = false;
    this._bridgeDisconnectErrorPromise = null;
    // 0.12 Phase 1.6: claude-side MCP-server registration completion flag.
    // Set true when bridge writes {kind:'mcp-ready'} after claude's first
    // ListToolsRequest (Finding 0.3.A — cold-spawn race fix).
    this.mcpReady = false;
    this._cancelBridgeHandshakeWait = null;
    this._bridgeHandshakeCancellationError = null;
    this.startupPingTimer = null;
    this.pingTimer = null;
    // Review P1 #6: daemon-side pong tracking. Without it, a half-open socket
    // (bridge frozen but TCP alive) is invisible to the daemon. We record the
    // last pong timestamp on each 'pong' bridge message and a separate watchdog
    // interval fires bridge-disconnected if too much time elapses.
    this.lastPongAt = 0;
    this.pongWatchdog = null;
    // 0.12.0 background-work stall-watchdog state. `_bgWorkSince` = when a live
    // background shell was first observed while idle (null = none); reset only
    // when the shell count returns to 0. `_bgWorkEscalations` caps the watchdog
    // at one read-only self-check per continuous background-work window.
    this._bgWorkSince = null;
    this._bgWorkEscalations = 0;
    // Visibility (Use 3): whether a "⏳ working in background" status message is
    // currently shown, so we emit exactly one running→cleared pair per window.
    this._bgWorkStatusShown = false;
    // Review P2 ADV-6: token-bucket rate limit on Claude's reply tool calls.
    // Without this, a prompt-injected or runaway Claude can fire reply() 1000×
    // in a tight loop, flooding TG + saturating the daemon event loop.
    this.toolRateTokens = DEFAULT_TOOL_RATE_BURST;
    this.toolRateLastRefillAt = Date.now();
    this.toolRatePerSec = DEFAULT_TOOL_RATE_LIMIT_PER_SEC;
    this.toolRateBurst = DEFAULT_TOOL_RATE_BURST;
    // Review P3 ADV-11: rate-limit the chat_id-mismatch log so a 1000×
    // mismatch storm doesn't fill stderr/logs at warn level.
    this._lastChatIdMismatchLogAt = 0;
    // Review P3 C8: track the most recent interrupt so the grace window can
    // resolve pending turns with subtype 'interrupted' if Claude doesn't
    // reply after Ctrl-C.
    this._interruptedAt = 0;
    this._interruptGraceTimer = null;
    // Review P3 C5/HeartbeatReactor stop race: monotonic token for
    // setReaction calls. Stale completions discarded by token mismatch.
    this._reactionToken = 0;
    // Review P1 #7: idempotency for tool_ack — track tool_call_ids we've
    // already ACK'd so a duplicate 'tool' message (Claude retry on isError)
    // doesn't re-invoke the dispatcher → duplicate TG send. Set is bounded
    // to RECENT_TOOL_CALL_LIMIT entries via FIFO eviction.
    this.recentToolCallIds = new Set();
    this.recentToolCallResults = new Map();   // tool_call_id → successful direct-dispatch receipt
    this.recentToolCallOrder = [];   // FIFO bound
    // Review F#17: per-pattern last-fired timestamp for the mid-turn dialog
    // watchdog. Dedups within MID_TURN_DEDUP_WINDOW_MS so a lingering dialog
    // doesn't trigger sendControl/emit on every 5s poll.
    this.midTurnDialogLastFiredAt = new Map();   // patternName → ts
    // AUTH_DISABLED two-consecutive-poll debounce (docs/AUTH_DISABLED_DETECTION_
    // SPEC.md): true once AUTH_DISABLED_RE matched on the immediately-prior poll.
    // Reset to false on any poll where it doesn't match — an accumulating
    // counter would let non-consecutive false-positive sightings add up.
    this._authDisabledArmed = false;
    // Review F#16: secondary content-hash dedup. The tool_call_id cache above
    // catches retries that reuse the same id, but Claude's bridge generates a
    // NEW tool_call_id per retry (channels-bridge.mjs:230). If the daemon's
    // first dispatch took longer than TOOL_ACK_TIMEOUT_MS (30s — slow TG, big
    // attachment), the bridge times out → isError → Claude retries with new
    // id → daemon dispatches the same (chat_id, text) again → duplicate user
    // message. Track (chat_id, sha256(text)) for 60s to catch this even when
    // the tool_call_id changes. TTL is tight enough that legitimate repeated
    // sends ("ok" twice in a row) eventually pass.
    this.recentContentHashes = new Map();   // key → { expiry, message_id, attempt_id }
    this.contentDedupWindowMs = 60_000;
    // Content-dedup key → Promise<dispatch result> for a reply dispatch that
    // is STILL AWAITING the dispatcher (e.g. a large file upload running past
    // the bridge's 30s ack timeout). Both success caches above populate only
    // AFTER the dispatch returns, so without this a retried reply (fresh
    // tool_call_id, same content) re-delivers text + file. A duplicate
    // arriving in that window joins the in-flight promise instead.
    this._inFlightDispatches = new Map();
    // Only unresolved dispatcher attempts and transcript decisions are
    // lifecycle state. Settled delivery authority lives in Claude's transcript;
    // the bounded outcome ledger exists solely to resolve a bridge timeout that
    // names the same opaque attempt id and immutable argument hash.
    this._deliveryAttempts = new Map();
    this._deliveryAttemptOrder = [];
    this._workflowDecisionKeys = new Map();
    this._activeWorkflowDecisions = new Set();
    this._deliveryGeneration = 0;

    // pending turn(s): turn_id → { resolve, reject, replies: [], seen, quietTimer,
    // hardTimer, absoluteTimer, _activityQuietTimer, startedAt }
    this.pendingTurns = new Map();
    // 0.13 D1: activity bookkeeping for the finalizer ladder. _lastHookEventAt
    // feeds the rung-2 telemetry (hook-stalled discrimination); _lastActivityAt
    // is the broader surface (hooks + pane heartbeat + bridge tool calls).
    this._lastHookEventAt = 0;
    this._lastActivityAt = 0;
    // Monotonic count of work hooks (all but the terminal Stop / StopFailure) — the rung-2
    // no-reply backstop snapshots it at Stop capture to detect a later resume.
    this._workHookSeq = 0;
    // Prompts (by prompt_id) whose query has not ended yet, in submission order:
    // promptId → { turnOwned, followUps: [{ msgId, turnId }] }. Opened at the
    // prompt's first UserPromptSubmit; the end of a prompt (Stop/StopFailure)
    // closes it and every older one, because claude runs prompts queued behind
    // a query as ONE query ended under the last prompt_id.
    //   - turnOwned: a pending turn of ours runs in it and is settled through
    //     that turn, so follow-ups it held when the turn claimed it are dropped.
    //   - followUps: the follow-up messages the prompt picked up that no
    //     pending turn answers: claude's own cycles (a follow-up autosteered
    //     into a turn that then failed runs later as its own cycle; a wakeup),
    //     or a fold into a turn's query after that turn settled. If its query
    //     ends in an API error, these are the messages to answer; a delivered
    //     final reply clears them.
    this._openPrompts = new Map();
    // In-flight sub-agent starts (pushed on Agent PreToolUse, spliced on SubagentStop).
    // Initialized here so a SubagentStop arriving before any Agent start (a lagged/orphan
    // teardown on a fresh proc) reads a length safely instead of throwing.
    this._pendingSubagentStarts = [];
    // 0.13 D2: the InputLedger — every user-shaped input written to the bridge
    // gets an observable lifecycle: written → seen → resolved | dropped |
    // superseded | fold-suspected. Pre-P3, injectUserMessage minted a turn_id
    // that never escaped the function (fold/new-turn/drop indistinguishable —
    // seam S4; the #14 msg-2385 drop was invisible by construction).
    // turn_id → { turnId, source, msgId, chatId, writtenAt, state, _dropTimer,
    //             _watchdogTimer, _rewritten }
    this.inputLedger = new Map();
    // Set whenever a reply carried the consumed_turn_ids contract field —
    // the Tier 2C "contract observed" discriminator (P0 spike: incidental
    // echo is trigger-only; without the contract a fold is indistinguishable
    // from a drop, and auto-redelivering folds double-answers the common case).
    this._lastAckFieldAt = 0;
    // 0.12 interactive questions: tool_call_ids of `ask` calls awaiting an answer.
    // While non-empty, the keep-alive interval resets the turn's idle ceiling (an
    // idle `ask` fires no tool hooks, so _extendQuietOnToolActivity wouldn't run).
    this._openQuestions = new Set();
    this._openApprovals = new Set();
    this._questionKeepAliveTimer = null;
    this._cleanRestartOutputFenced = false;
    this._cleanRestartEvidenceLost = false;
    this._resumeAttestation = null;
    Object.defineProperty(this, 'resumeAttestation', {
      enumerable: true,
      configurable: false,
      get: () => this._resumeAttestation,
    });

    // File-send outbound cap (bot → user). Safe cloud default; overwritten in
    // _spawnTmuxClaude with the backend/chat-resolved value before any turn.
    this.maxOutboundFileBytes = this._injectedMaxOutboundFileBytes;

    // P1 security (review #8): track resolved permission request_ids so a
    // double-fire of respond() can't write a second perm_verdict for the same
    // request. TmuxProcess gates on _pendingApprovalId; this is the channels
    // analog.
    this.respondedPermissions = new Set();
  }

  /**
   * TmuxProcess uses cost=3 because each pane holds the full claude binary.
   * CliProcess does the same (it's a tmux'd claude + a thin bridge subprocess).
   */
  get cost() {
    return 3;
  }

  /**
   * Parity P1: telemetry helper. Mirrors SdkProcess._logEvent so channels
   * chats produce the same cross-backend ops rows. No-ops when db is unset
   * (e.g. test fixtures). Defensive try/catch — telemetry must NEVER fail
   * a turn.
   */
  _logEvent(kind, detail = {}) {
    if (!this.db) return;
    try {
      this.db.logEvent?.(kind, {
        chat_id: this.chatId,
        thread_id: this.threadId,
        session_key: this.sessionKey,
        backend: this.backend,
        ...detail,
      });
    } catch (err) {
      this.logger.warn?.(`[${this.label}] channels: logEvent ${kind} failed: ${err.message}`);
    }
  }

  // ─── start ─────────────────────────────────────────────────────────

  async start(opts = {}) {
    if (this.closed) throw new Error('CliProcess: cannot start a closed instance');

    this._resumeAttestation = null;
    this._pendingResumeAttestation = null;
    this._strictExpectedSessionId = opts.resumePolicy === 'require-existing-session'
      ? opts.expectedSessionId
      : null;
    this.claudeSessionId = opts.existingSessionId || crypto.randomUUID();
    // Save cwd so the tool dispatcher's file-attachment allowlist (P0 #2) can
    // permit files under the agent's workspace.
    this.sessionCwd = opts.cwd || null;

    // File-send staging dir (2026-06 file-send feature). The dispatcher
    // allowlist always permits <DEFAULT_ATTACHMENT_BASE>/<sessionKey>/, but
    // nothing ever CREATED it — so claude's reply(files) attempts at
    // /tmp/polygram-attachments failed (dir absent / realpath mismatch) and
    // it flailed across other paths. Create it here and surface it to the
    // prompt so claude has one blessed, always-allowed place to stage a file
    // before sending. realpathSync so the stored path matches what the
    // validator resolves (the /tmp ↔ /private/tmp fix).
    try {
      const dir = path.join(this.attachmentBase || DEFAULT_ATTACHMENT_BASE, String(this.sessionKey));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      this.attachmentStagingDir = fs.realpathSync(dir);
    } catch (err) {
      this.attachmentStagingDir = null;
      this.logger.warn?.(`[${this.label}] channels: staging dir create failed: ${err.message}`);
    }

    // Opaque random token for socket filename — do NOT leak sessionKey to /tmp.
    const socketToken = crypto.randomBytes(16).toString('hex');
    this.sockPath = path.join(os.tmpdir(), `${this.sessionPrefix}-${socketToken}.sock`);
    this.sockSecret = crypto.randomBytes(32).toString('hex');

    // Review #11: tmux session name MUST share the `water-${botName}-` prefix (Part 0: was polygram-, mismatched orphan-sweep — orchestra internal-consistency fix)
    // used by lib/tmux/orphan-sweep.js + listPolygramSessions, otherwise daemon-
    // boot orphan-sweep won't see channels sessions and leaks claude+bridge
    // pairs on every restart.
    const tmuxName = `${this.sessionPrefix}-${this.botName}-channels-${socketToken.slice(0, 8)}`;
    this.tmuxSession = tmuxName;

    // Review R6+R7+R10: any throw after _createSocketServer leaks the socket
    // file + listener + (after _spawnTmuxClaude) the tmux session. Wrap in
    // try/catch that runs the same teardown kill() does.
    try {
      await this._createSocketServer();
      await this._spawnTmuxClaude({ tmuxName, opts });
      await this._waitForBridgeHandshake();
      if (this._strictExpectedSessionId != null) {
        if (this.claudeSessionId !== this._strictExpectedSessionId) {
          throw Object.assign(
            new Error('strict resume reported a different session identity'),
            { code: 'REQUIRED_SESSION_MISMATCH' },
          );
        }
        this._resumeAttestation = this._pendingResumeAttestation;
      }
      this._stopStartupPingLoop();
      // Phase 1.3: arm hook tail AFTER spawn so this._hookNdjsonPath is
      // populated (set inside _spawnTmuxClaude when writeHookFiles runs).
      // Mirrors tmux-process.js:_armHookTail timing.
      this._armHookTail();
      this._startPingLoop();
    } catch (err) {
      await this._teardownOnStartFailure();
      throw err;
    }

    // Parity P17: init payload matches TmuxProcess shape (snake_case key for
    // session_id) so polygram's onInit consumer doesn't need three-shape branching.
    this.emit('init', {
      session_id: this.claudeSessionId,
      label: this.label,
      backend: this.backend,
      tmux_name: this.tmuxSession,
    });
  }

  /**
   * Best-effort cleanup when start() fails partway through. Mirrors kill()
   * but doesn't mark the instance closed (caller may retry with a new
   * instance).
   *
   * Review F#4: pre-fix this referenced `this.sockClient` / `this.sockServer`,
   * neither of which is assigned anywhere post-M1 refactor (socket lifecycle
   * moved into ChannelsBridgeServer = `this.bridgeServer`). The dead checks
   * meant the net.Server listener was NEVER closed on start-failure → FD
   * leak compounding across every spawn retry. Now closes `this.bridgeServer`
   * the way `_doKill` already does (line ~1105). Defensive try/catch
   * preserves the calling pattern (teardown must not mask the start() error).
   */
  async _teardownOnStartFailure() {
    this._stopStartupPingLoop();
    if (this.bridgeServer) {
      try { await this.bridgeServer.close(); } catch {}
      this.bridgeServer = null;
    }
    if (this.sockPath) {
      try { fs.unlinkSync(this.sockPath); } catch {}
    }
    // P0 #1: unlink the secret-bearing mcp-config file on every teardown path
    if (this.mcpConfigPath) {
      try { fs.unlinkSync(this.mcpConfigPath); } catch {}
    }
    if (this.tmuxSession) {
      try { await this.runner.killSession(this.tmuxSession); } catch {}
    }
    // Phase 1.3: tear down hook tail + clean per-session hook files on
    // start-failure path. Tail may not be armed yet (start ordering puts
    // _armHookTail after _spawnTmuxClaude); guard with the field check.
    if (this._hookTail) {
      try { this._hookTail.close(); } catch {}
      this._hookTail = null;
    }
    if (this.botName && this.claudeSessionId) {
      try { removeHookFiles({ botName: this.botName, sessionId: this.claudeSessionId, hooksDir: this._hooksDir }); } catch {}
    }
  }

  /**
   * M1 refactor: socket-server lifecycle delegated to ChannelsBridgeServer.
   * This class wires the event surface (bridge-ready, bridge-message,
   * bridge-disconnected) and keeps protocol semantics in _handleBridgeMessage.
   */
  async _createSocketServer() {
    this.bridgeServer = new ChannelsBridgeServer({
      sockPath: this.sockPath,
      sessionKey: this.sessionKey,
      sockSecret: this.sockSecret,
      logger: this.logger,
      label: `${this.label}:bridge-server`,
    });

    this.bridgeServer.on('session-init', msg => {
      if (!this._acceptBridgeSessionId(msg.claude_session_id)) return;
      // Adopt the canonical claude session_id the bridge reports (claude may
      // have ignored our --session-id; the bridge tells us what claude is
      // actually running).
      if (msg.claude_session_id && msg.claude_session_id !== this.claudeSessionId) {
        this.claudeSessionId = msg.claude_session_id;
        this.emit('session-id-refreshed', this.claudeSessionId);
      }
    });

    this.bridgeServer.on('bridge-ready', () => {
      this.bridgeReady = true;
      this._startStartupPingLoop();
      this.emit('bridge-ready');
    });

    // 0.12 Phase 1.6: claude has finished registering water-bridge as
    // an MCP server (first ListToolsRequest landed at the bridge).
    // _waitForBridgeHandshake gates send() on this in addition to
    // bridge-ready — the cold-spawn race fix.
    this.bridgeServer.on('mcp-ready', () => {
      this.mcpReady = true;
      this.emit('mcp-ready');
    });

    this.bridgeServer.on('bridge-message', msg => this._handleBridgeMessage(msg));

    this.bridgeServer.on('bridge-disconnected', () => {
      this._handleBridgeDisconnected().catch(err => {
        this.logger.error?.(`[${this.label}] channels: bridge disconnect handling failed: ${err.message}`);
      });
    });

    await this.bridgeServer.listen();
  }

  _acceptBridgeSessionId(sessionId) {
    if (
      this._strictExpectedSessionId != null
      && sessionId !== this._strictExpectedSessionId
    ) {
      this._resumeAttestation = null;
      this._pendingResumeAttestation = null;
      this._cancelPendingBridgeHandshake(
        'REQUIRED_SESSION_MISMATCH',
        'strict resume reported a different session identity',
      );
      return false;
    }
    return true;
  }

  /**
   * Env for the spawned channels-bridge MCP subprocess. ORCHESTRA_QUESTION_TIMEOUT_MS
   * tells the bridge our question wait so its last-resort `ask` backstop sits ABOVE
   * it — without it the bridge fell back to a hardcoded 32min that fired long before
   * the daemon's 24h wait, so a question the user answered an hour later was already
   * resolved {timedout}. Extracted (pure) so the alignment is unit-testable.
   */
  _bridgeEnv() {
    return {
      ORCHESTRA_SESSION_KEY:        this.sessionKey,
      ORCHESTRA_SOCK:               this.sockPath,
      ORCHESTRA_SOCK_SECRET:        this.sockSecret,
      ORCHESTRA_CLAUDE_SESSION_ID:  this.claudeSessionId,
      ORCHESTRA_QUESTION_TIMEOUT_MS: String(QUESTION_TIMEOUT_MS),
      // Opt-in live-preview tool. Set at spawn time so the registered tool set
      // and the system prompt can never disagree about whether `stream` exists.
      //
      // ALWAYS written, never merely omitted: the bridge reads the ambient
      // environment, and this env travels daemon → tmux → claude → MCP child.
      // An ORCHESTRA_STREAM_TOOL=1 anywhere up that chain (an operator's shell,
      // a co-tenant daemon) would otherwise switch the tool on for a consumer
      // that never opted in. Omission is not a decision; '' is.
      ORCHESTRA_STREAM_TOOL: this.streamToolEnabled ? '1' : '',
    };
  }

  async _spawnTmuxClaude({ tmuxName, opts }) {
    const bridgeEnv = this._bridgeEnv();

    // Resolve the topic override FIRST: it selects the configured MCP servers
    // written below, and the cwd the --resume file-check uses.
    const topicConfig = opts.threadId && opts.chatConfig?.topics?.[opts.threadId];

    // Configured MCP servers (chat or topic `mcpServers`), next to the bridge.
    // A topic's non-null value replaces the chat's set as a whole, like agent
    // and cwd. Strict mode stays on, so these are the only servers besides
    // the bridge. See docs/CLI_MCP_SERVERS_SPEC.md.
    const { servers: configuredMcpServers, skipped: skippedMcpServers } = resolveConfiguredMcpServers({
      value: topicConfig?.mcpServers != null ? topicConfig.mcpServers : opts.chatConfig?.mcpServers,
      reservedName: this.bridgeServerName,
    });
    for (const { name, reason } of skippedMcpServers) {
      this.logger.warn?.(`[${this.label}] channels: configured MCP server ${name ?? '(mcpServers)'} skipped: ${reason}`);
    }
    const configuredNames = Object.keys(configuredMcpServers);
    if (configuredNames.length > 0 || skippedMcpServers.length > 0) {
      this._logEvent('cli-mcp-servers', {
        servers: configuredNames.map(name => ({ name, type: configuredMcpServers[name].type || 'stdio' })),
        skipped: skippedMcpServers,
      });
    }
    const mcpConfig = buildMcpConfig({
      bridgeName: this.bridgeServerName,
      bridgeDef: { command: 'node', args: [BRIDGE_PATH], env: bridgeEnv, timeout: BRIDGE_TOOL_TIMEOUT_MS },
      servers: configuredMcpServers,
    });

    // Review P0 #1: write mcp-config to a 0o600 tmp file and pass the FILE
    // PATH in argv. Inline JSON in argv would expose ORCHESTRA_SOCK_SECRET +
    // ORCHESTRA_SESSION_KEY in /proc/<pid>/cmdline + `ps -ef` to any local
    // process (defeats the 0o600 socket). The file path itself reveals
    // nothing. claude's `--mcp-config <configs...>` accepts JSON files or
    // strings (per `--help`).
    //
    // The path stays alongside the socket so cleanup is symmetric.
    const socketToken = path.basename(this.sockPath, '.sock').replace(new RegExp(`^${this.sessionPrefix}-`), '');
    this.mcpConfigPath = path.join(os.tmpdir(), `${this.sessionPrefix}-${socketToken}-mcp.json`);
    fs.writeFileSync(this.mcpConfigPath, JSON.stringify(mcpConfig), { mode: 0o600 });
    // Defensive re-chmod in case umask interfered with the open-mode flag.
    try { fs.chmodSync(this.mcpConfigPath, 0o600); } catch {}

    // ARG ORDER MATTERS (Phase 0 finding):
    //   --mcp-config is variadic <configs...> — must come LAST.
    //   In dev mode use --dangerously-load-development-channels server:NAME
    //   by itself; do NOT also pass --channels (it makes claude reject the
    //   next arg as a malformed channel entry).
    //   --no-session-persistence is --print-mode only.
    const claudeArgs = [
      '--strict-mcp-config',
      '--dangerously-load-development-channels', `server:${this.bridgeServerName}`,
    ];

    // Resolve the rest of the config before other flags so the --resume
    // file-check below has the correct cwd (topic precedence).
    const agent  = topicConfig?.agent  || opts.chatConfig?.agent  || opts.agent;
    const model  = this._resolveModel(opts);
    const effort = this._resolveEffort(opts);
    const resolvedCwd = topicConfig?.cwd || opts.chatConfig?.cwd || opts.cwd;
    // Record the spawn-time model/effort. cli has no live model/effort swap
    // (they are spawn-time --model / --effort flags), so getOrSpawn detects a
    // /model or /effort drift against these and reloads — --resume preserves
    // the conversation, the new flag takes effect. See wouldReloadFor.
    this.model = model;
    this.effort = effort;

    // File-send outbound cap (bot → user). Backend-derived (cloud 50MB vs
    // local Bot API server 2GB via opts.localApi) with the per-file override
    // (topic → chat → bot → default), clamped to the backend ceiling. Stored
    // for the dispatcher (live size-check) and the system prompt (so claude
    // states the right limit). opts.outboundCapOverride is pre-resolved by
    // buildSpawnContext via the shared resolver so this matches actual send()
    // enforcement; the inline fallback keeps legacy/test callers working.
    const _capOverride = opts.outboundCapOverride
      ?? topicConfig?.maxFileBytes ?? opts.chatConfig?.maxFileBytes ?? null;
    this.maxOutboundFileBytes = _capOverride != null ? _capOverride : this._injectedMaxOutboundFileBytes;

    // 0.12.0-rc.13: per-chat/topic compaction warning (default OFF). Same
    // topic→chat precedence as the file cap above. When enabled, the channels
    // backend warns the chat as context fills (propose /compact at a break)
    // and on auto-compaction (the event that detaches the bridge mid-turn).
    const _compactionWarnRaw = topicConfig?.compactionWarnings ?? opts.chatConfig?.compactionWarnings;
    this.compactionWarn = resolveCompactionWarnConfig({ compactionWarnings: _compactionWarnRaw });
    this._compactionWarned = false;  // proactive warn-once per climb; reset on PostCompact

    // Parity audit P8 + rc.8 fs-guard (2026-05-26 shumorobot Music topic):
    // `--session-id <id>` creates a NEW claude session with that id;
    // `--resume <id>` resumes the EXISTING conversation. Lazy-respawn after
    // bridge-disconnect must use --resume so conversation history is
    // preserved. Mirrors tmux-process.js:514-518.
    //
    // rc.8 ghost-session guard: polygram persists claude_session_id to its
    // DB as soon as the bridge handshakes (onInit), but claude only writes
    // the JSONL after a successful turn. If an early channels attempt fails
    // before claude completes any turn, polygram's DB ends up with a
    // claude_session_id that has NO corresponding file under claude's
    // projects dir. Subsequent `--resume <ghost-id>` makes claude exit
    // clean with "No conversation found" — exactly the Music topic stall
    // observed at 04:04:29 (session_id=567c72db never persisted; rc.4
    // pane snapshot proved it).
    //
    // Fix: before passing --resume, verify the session JSONL actually
    // exists under the launch cwd. If not, drop the ghost id and use
    // --session-id with the freshly-generated uuid — claude creates a
    // fresh session and onInit re-upserts the DB row.
    //
    // Resume cases preserved:
    //   - in-daemon lazy respawn (file written after first successful turn)
    //   - daemon restart on a chat that completed at least one turn
    // Resume cases correctly dropped:
    //   - cross-backend stale ids (different cwd → different projects dir)
    //   - ghost ids from failed-before-first-turn attempts
    let canResume = false;
    let resumePath = null;
    const strictResume = opts.resumePolicy === 'require-existing-session';
    if (
      strictResume
      && (
        typeof opts.expectedSessionId !== 'string'
        || !opts.expectedSessionId
        || opts.expectedSessionId !== opts.existingSessionId
      )
    ) {
      throw Object.assign(
        new Error('strict resume requires expectedSessionId to match existingSessionId'),
        { code: 'REQUIRED_SESSION_MISMATCH' },
      );
    }
    if (opts.existingSessionId && resolvedCwd) {
      // Claude replaces path separators and dots in project directory names.
      // Verified live at ~/.claude/projects/-Users-ivanshumkov-Music-rekordbox/
      const cwdMangled = resolvedCwd.replace(/[/.]/g, '-');
      resumePath = path.join(os.homedir(), '.claude', 'projects', cwdMangled, `${opts.existingSessionId}.jsonl`);
      try { canResume = fs.statSync(resumePath).isFile(); } catch { canResume = false; }
    }
    if (strictResume && !canResume) {
      throw Object.assign(
        new Error(
          `required session ${opts.expectedSessionId} is unavailable at ${resumePath || '<unknown cwd>'}`,
        ),
        { code: 'REQUIRED_SESSION_NOT_FOUND' },
      );
    }
    if (canResume) {
      claudeArgs.push('--resume', opts.existingSessionId);
      this._pendingResumeAttestation = Object.freeze({
        namespace: 'claude:channels',
        sessionId: opts.existingSessionId,
        resumed: true,
        freshFallback: false,
      });
    } else {
      claudeArgs.push('--session-id', this.claudeSessionId);
      this._resumeAttestation = null;
      this._pendingResumeAttestation = null;
      if (opts.existingSessionId) {
        this.logger.warn?.(
          `[${this.label}] channels: dropping DB session ${opts.existingSessionId} — ` +
          `no local file at ${resumePath || '<unknown cwd>'}. Starting fresh with ${this.claudeSessionId}.`,
        );
      }
    }
    // Finding 0.12-M2: record the resume decision so _armHookTail (run
    // after spawn) skips the prior session's still-on-disk hook ndjson.
    this._resumedSession = canResume;
    if (agent)  claudeArgs.push('--agent', agent);
    if (model)  claudeArgs.unshift('--model', model);
    if (effort) claudeArgs.push('--effort', effort);

    // rc.9 (2026-05-26 shumorobot first-turn-dead-zone diagnosis): channels
    // backend defaults to permissionMode='bypassPermissions'. Without it,
    // claude TUI shows the canonical interactive permission prompt for
    // every `mcp__water-bridge__reply` call:
    //
    //   water-bridge - reply(...) (MCP)
    //   Do you want to proceed?
    //   ❯ 1. Yes  2. Yes, and don't ask again  3. No
    //
    // Channels mode has no interactive surface — there's no human at the
    // tmux pane to press a number — so every first-turn hangs until the
    // 30-min turn timeout fires. Reproduced + fixed live via
    // `scripts/spikes/channels-first-turn.mjs`: without bypassPermissions
    // the spike times out at 60s with claude "Marinating" forever; with
    // bypassPermissions it replies in ~5s.
    //
    // The bridge DOES relay `notifications/claude/channel/permission_request`
    // (channels-bridge.mjs:258) for the EXPERIMENTAL channel-permission
    // API, but claude TUI doesn't route ordinary MCP tool calls through
    // that channel — it shows the regular TUI prompt. So the relay path
    // isn't reachable from a fresh-spawn channels turn.
    //
    // Config can still override (e.g., chats that genuinely want a
    // different mode set `permissionMode` in chat/topic config); the
    // default ensures bots actually reply out of the box.
    const permissionMode = topicConfig?.permissionMode
      || opts.chatConfig?.permissionMode
      || opts.permissionMode
      || 'bypassPermissions';
    // 0.12 Phase 4.5: stash for the hook Notification handler — it gates
    // approval-card emit on permissionMode !== 'bypassPermissions'. Under
    // bypass, claude doesn't fire Notification for permission requests
    // anyway (no UI prompt), so the gate is belt-and-braces.
    this.permissionMode = permissionMode;
    claudeArgs.push('--permission-mode', permissionMode);
    if (permissionMode === 'bypassPermissions') {
      claudeArgs.push('--dangerously-skip-permissions');
    }

    // Parity audit P3 + rc.7 (2026-05-26 shumorobot diagnosis): combined
    // system-prompt suffix carrying BOTH the Telegram display rules AND the
    // channels-mode reply-tool contract. Merged into a single
    // --append-system-prompt block — passing two separate
    // --append-system-prompt flags caused MCP server registration to fail
    // (live shumorobot tmux banner: "server:water-bridge · no MCP server
    // configured with that name"; claude received no channel messages).
    // Suspected: --append-system-prompt is variadic in claude's CLI and the
    // second flag was eating the subsequent --setting-sources / --mcp-config
    // arguments. Single combined block sidesteps the issue.
    const b = this.bridgeServerName;      // reply-tool name: mcp__<b>__reply
    const product = this.productName;     // consumer product name in the prose
    const surface = this.surfaceName;     // chat surface (Telegram / WhatsApp / …)
    claudeArgs.push('--append-system-prompt', [
      this.displayHint,
      '',
      `## ${product} channels mode — HARD CONTRACT`,
      '',
      `You are running inside ${product} with the channels backend. Your stdout/TUI`,
      `output is NOT seen by the user. The user is on ${surface}.`,
      '',
      'To deliver ANY message to the user, you MUST call the MCP tool',
      `\`mcp__${b}__reply\` with \`chat_id\` and \`text\` arguments.`,
      'Pass the chat_id verbatim from the channel message you received.',
      '',
      'Do NOT respond conversationally in-line. Do NOT assume any inline',
      'text will reach the user. If you have ANYTHING to say to the user —',
      'an answer, a question, a status update, an acknowledgement — it goes',
      `through \`mcp__${b}__reply\`. Period.`,
      '',
      'This applies to every turn, including the first message after',
      '`/new` or `/reset`. Even a single-line "Hi" must be sent via the tool.',
      '',
      'Internal tool calls (Bash, Edit, Write, Read, etc.) are fine to use',
      'as normal — only the FINAL user-visible message needs to go through',
      'the reply tool.',
      '',
      'When you call `reply`, ALWAYS set `consumed_turn_ids` to the turn_id of',
      'EVERY <channel> message this reply answers or folds in — every mid-turn',
      'follow-up you absorbed since your last reply. This applies to EVERY reply,',
      'including SHORT one-line ones: if two messages arrived and you answered both',
      'in one reply, list BOTH turn_ids (e.g. consumed_turn_ids: ["<original-id>",',
      `"<follow-up-id>"]). Omitting a folded follow-up makes ${product} read it as`,
      `DROPPED — it gets re-sent to you or flagged as a lost message. When unsure,`,
      'include the id.',
      '',
      'A <channel> message whose text is a slash command (`/name some args`) is a',
      'request to run that skill: call the Skill tool with `skill` set to `name` and',
      '`args` set to only the text after `/name` (here `some args`). Never include the',
      'command name or its leading slash in `args`.',
      '',
      '### Staying responsive on a long task — HARD CONTRACT',
      '',
      'The user sees NOTHING while you work — no inline text, no tool output reaches',
      'them. A turn that runs long with no visible progress looks BROKEN, and',
      'working in silence then dropping a finished result is a CONTRACT VIOLATION,',
      'not a style choice: the user sat staring at a dead chat the whole time.',
      '',
      'So for any MULTI-STEP task — several steps, research, more than a couple of',
      'tool calls — this is the sequence, every time:',
      '',
      '1. Your FIRST visible action MUST be a `reply` with `interim: true` whose',
      '   body is the PLAN as a checklist: one `- [ ] step` line per step, in plain',
      '   task language. It returns a `message_id` — keep it.',
      `2. Posting the plan is NOT a stopping point. Do not end the turn to wait`,
      '   for approval — the checklist is a progress display, not a proposal. Keep',
      '   executing in the SAME turn immediately (ask first only when a step is',
      '   destructive or the request is genuinely ambiguous).',
      `3. After EVERY step you complete — not at the end, after each one — you MUST`,
      `   call \`mcp__${b}__edit_message\` on that SAME \`message_id\` with the WHOLE`,
      '   list again — check items off as you complete them: finished items flip',
      '   to `- [x]`. Five steps means the bubble changes five times; the user',
      '   watches ONE message fill in, live.',
      '4. Always re-send the WHOLE list — an edit REPLACES the body, so a partial',
      '   re-send loses everything you left out.',
      '5. Mark the item you are working on RIGHT NOW by making its text BOLD:',
      '   `- [ ] **Проверяю конфиги…**` — the whole item text wrapped in `**`.',
      '   Exactly one item is bold at a time; when the item completes it becomes',
      '   plain `- [x]` and the bold moves to the next one. The user sees at a',
      '   glance what is happening right now.',
      '6. Delivering the final answer COMPLETES the last step, so CLOSE THE',
      '   CHECKLIST OUT: immediately after that final `reply`, edit that same',
      '   `message_id` one last time, ticking every remaining item and removing',
      '   the bold. Its final state is all `- [x]`, nothing bold. A turn that',
      '   ends with a lingering bold item on the checklist is a CONTRACT',
      '   VIOLATION — the user is',
      '   left looking at work that reads as abandoned one item from the end,',
      '   however good the answer was.',
      '   But NEVER tick an item you did not actually complete — a false `- [x]`',
      '   is worse than an unfinished list. When work stops early — a step fails,',
      '   is skipped, turns out to be blocked — the close-out edit still happens:',
      '   remove the bold, leave that item unticked, and name the reason ON its',
      '   line, e.g. `- [ ] Деплой — заблокировано: нет доступа к VPS`. The',
      '   lingering bold is the violation; an honestly labelled unfinished item',
      '   is not.',
      '',
      'HARD RULE — a checkbox is a COMMITMENT, not decoration, and this applies to',
      'EVERY message you send, the final answer included, not just the progress',
      'checklist. `- [ ]` is EXCLUSIVELY for your own work items: steps YOU will',
      'tick during this same task. Write one and you are committing to tick it',
      'yourself before the work ends. Anything addressed to the USER —',
      'recommendations, follow-ups, decisions for them to make, "you could install',
      'X" — MUST be a plain bullet (`-`), never a checkbox. A checkbox only the',
      'user could ever close is one you cannot tick, so it also makes the close-out',
      'above impossible. Putting a checkbox on something only the user can act on',
      'is a CONTRACT VIOLATION.',
      '',
      'An edit re-renders the bubble exactly as the original `reply` did — a chat',
      'that renders rich re-renders an edited checklist, table or heading rich, not',
      'flat. A short one-line status bubble is acceptable only when the work',
      'genuinely has no enumerable steps.',
      '',
      'An edit is TEXT-ONLY. Checklists, tables and headings re-render; image',
      'markdown degrades to its caption, and an edit can never ADD media to a',
      `bubble — send files with \`reply(files:)\`. An edit that is nothing but`,
      'media has nothing left to say and will come back as an error.',
      '',
      'Length: an edit is ONE bubble, never chunked. Plain text is capped around',
      '4,000 characters; a rich-rendered structure in a rich-enabled chat gets a',
      'much larger one (~32,000). You cannot see which applies — if you go over, the',
      'tool tells you the limit that applied, so shorten the edit or send the long',
      'content as a fresh `reply`.',
      '',
      'HARD RULE — a status bubble or progress checklist is a MID-TURN update, NOT',
      'the end of work, and `edit_message` NEVER delivers the final answer. After an',
      'interim reply you MUST keep working in the SAME turn and deliver the real',
      'result. NEVER end your turn on a status / "give me a couple min" / "looking',
      'into it" reply with no result behind it — that leaves the user staring at a',
      'promise with nothing delivered. Do the work, then answer.',
      '',
      'Deliver the FINAL answer as a fresh `reply` with interim omitted/false, never',
      'as an edit: a fresh reply notifies the user and carries `consumed_turn_ids`; an',
      'edit does neither. If you no longer have the status bubble\'s message_id, just',
      'send a fresh `reply` — never guess an id.',
      '',
      'If you will finish in one or two tool calls, just answer — no status bubble.',
      'Status is for work that takes time, not for quick answers (do not spam it).',
      '',
      'Write status in PLAIN language about what you are doing FOR THE USER — never',
      'tool names. Say "Checking your config now…", not "Running Bash".',
      '',
      // Present ONLY when the consumer registered the tool (same spawn-time flag
      // that puts `stream` in the bridge's tool list), so the contract below can
      // never coach the agent toward a tool that isn't there.
      ...(this.streamToolEnabled ? [
        '### Showing your answer as you write it — HARD CONTRACT',
        '',
        'The user is watching a LIVE bubble the whole time you compose, and',
        `\`mcp__${b}__stream\` is the ONLY thing that fills it in. Writing a long`,
        'answer in silence and dropping it at the end is a CONTRACT VIOLATION, not a',
        'style choice: the user sat watching an empty bubble for the entire time you',
        'were writing.',
        '',
        'So if your answer will run longer than about two paragraphs, this is the',
        'cadence: after EVERY section you finish — or after every paragraph, when',
        'the answer has no sections — and BEFORE you start writing the next one,',
        `you MUST call \`mcp__${b}__stream\` with the FULL answer-so-far.`,
        'Not once at the end, not "at a natural checkpoint" — after each one,',
        'every time. Four sections means four stream calls, and then the reply.',
        '',
        'Each call REPLACES the preview, so always send the whole answer up to that',
        'point — never just the part you added.',
        '',
        'HARD RULE — `stream` is a PREVIEW, not a delivery. It never ends a turn and',
        `it is not the answer. ALWAYS finish with a normal \`mcp__${b}__reply\``,
        'carrying the complete answer; NEVER end a turn on a stream call.',
        '',
        'A couple of sentences is short — just reply, no stream. And never retry a',
        'stream call: it cannot fail in a way that matters.',
        '',
        'Media never enters a streamed message. A streamed bubble finalizes by',
        'editing, and an edited bubble can never gain media — photos degrade to',
        'their caption text. When your answer includes media (inline images, a',
        'collage, a slideshow), SKIP streaming for that answer entirely: compose',
        'it and send ONE normal reply, where the media renders inline in the',
        'rich document, pictures in place. Do NOT stream the prose first and do',
        'NOT split the media into a separate message.',
        '',
      ] : []),
      // TEMPORARY mitigation (2026-06-08 Shumabit@UMI wedge): AskUserQuestion opens
      // a blocking TUI selection widget the channel can't answer → the session
      // parks until manually Esc'd. REMOVE this whole rule when the rich
      // question→Telegram-keyboard feature ships (see docs design); claude should
      // then use the native question tool again. Tracked so it isn't forgotten.
      '### Asking the user a question / offering choices — HARD RULE',
      '',
      'NEVER use the AskUserQuestion tool or any interactive menu / selection',
      `widget. They open a blocking terminal prompt the user on ${surface} CANNOT`,
      'see or navigate — it silently wedges the entire session until it is manually',
      'cleared. (Rich tap-to-answer choices are coming; until then this is a hard rule.)',
      '',
      'To ask a multiple-choice question, a confirmation, or yes/no, call the',
      `\`mcp__${b}__ask\` tool — it renders tap-to-answer inline buttons`,
      '(supports multiSelect via `multiSelect:true` and a free-text answer via',
      '`allowOther:true`) and returns the user\'s selection(s) as the tool result.',
      'A question may carry `photo` (absolute local path) to ask about an image:',
      'it is shown as that photo with the buttons under it and deleted once answered.',
      'Prefer `ask` over a typed numbered list whenever you are offering choices.',
      '',
      '### Sending FILES (tracks, images, docs) to the user',
      '',
      `The \`mcp__${b}__reply\` tool takes an optional \`files\` array of`,
      'absolute paths. This is the ONLY correct way to send a file: reply delivers',
      "it to the user's CURRENT topic/thread automatically. Do NOT use Bash, curl,",
      `the ${surface} Bot API, or ${product}-ipc to send files: they do NOT know your`,
      'current thread, so they deliver to the WRONG topic (and skip size/safety',
      'checks). A raw Bot API call may LOOK like it worked — the upload returns 200 —',
      "but it lands in the wrong topic the user isn't looking at. Always use reply(files).",
      '',
      ...(this.attachmentStagingDir ? [
        `To send a file: COPY it into the staging dir \`${this.attachmentStagingDir}\`,`,
        'then call reply with its absolute path, e.g.:',
        `  reply(chat_id="<id>", text="Here's the track", files=["${this.attachmentStagingDir}/track.flac"])`,
        'polygram auto-deletes staged files after the turn — you do not need to clean up.',
        'You may also send directly from the agent workspace (cwd); other paths are rejected.',
      ] : [
        'Copy the file somewhere under your workspace (cwd) and pass its absolute',
        'path in `files`. Paths outside the workspace are rejected for safety.',
      ]),
      '',
      `Max file size for sending: ${Math.round(this.maxOutboundFileBytes / (1024 * 1024))} MB. ` +
        'For larger lossless audio, convert to FLAC/MP3 under the limit first, ' +
        'or tell the user it exceeds the limit. Images go as photos; everything ' +
        'else as documents.',
    ].join('\n'));

    // Claude Code records the appended system prompt once per conversation
    // and replays that record on every --resume until compaction. This block
    // is rebuilt on every spawn (display rules, richText, reply contract), so
    // turn the recording off to make changes reach resumed chats. Older
    // binaries reject the option at startup, hence the --help check. Kept
    // before the variadic --settings / --mcp-config / --add-dir flags.
    if (supportsClaudeFlag(this.claudeBin, '--system-prompt-snapshot', { logger: this.logger })) {
      claudeArgs.push('--system-prompt-snapshot', 'off');
    }

    // Parity audit P6: honor isolateUserConfig — mirrors tmux pattern at
    // lib/process/tmux-process.js:502-505,543-546. Channels ALWAYS uses
    // --strict-mcp-config (the bridge requires it), so the MCP half is
    // already isolated. The settings half (--setting-sources project,local)
    // drops ~/.claude/settings.json — only useful when explicitly requested.
    const isolateUserConfig = topicConfig?.isolateUserConfig
      || opts.chatConfig?.isolateUserConfig
      || opts.isolateUserConfig;
    if (isolateUserConfig) {
      claudeArgs.push('--setting-sources', 'project,local');
    }

    // 0.12 Phase 1.2: hook ndjson injection via --settings. writeHookFiles
    // returns paths under ~/.polygram/<bot>/hooks/<sessionId>.{settings.json,ndjson}.
    // Both files created with mode 0o600 (SEC-04). The command string in
    // settings.json shell-quotes both paths (SEC-03 — handles HOME with spaces).
    // _hookNdjsonPath stored for _armHookTail (Phase 1.3) and removeHookFiles
    // on kill.
    const { settingsPath: hookSettingsPath, ndjsonPath: hookNdjsonPath } = writeHookFiles({
      botName: this.botName,
      sessionId: this.claudeSessionId,
      hooksDir: this._hooksDir,
    });
    this._hookNdjsonPath = hookNdjsonPath;
    this._hookSettingsPath = hookSettingsPath;

    // A configured server without a usable OAuth token exposes
    // authenticate/complete_authentication tools; a bot session must never
    // start an OAuth flow. One comma-joined value, ahead of the variadic
    // --settings / --mcp-config tail.
    const deniedAuthTools = authToolDenyList(configuredMcpServers);
    if (deniedAuthTools) claudeArgs.push('--disallowedTools', deniedAuthTools);

    claudeArgs.push('--settings', hookSettingsPath);

    // --mcp-config MUST be last (variadic flag)
    claudeArgs.push('--mcp-config', this.mcpConfigPath);   // P0 #1: file path, not inline JSON

    // resolvedCwd was computed above (line ~375) for the --resume file-check.
    if (resolvedCwd) claudeArgs.unshift('--add-dir', resolvedCwd);

    // rc.5 (2026-05-25 shumorobot diagnosis): the launch cwd MUST be the
    // resolved topic/chat cwd, not just opts.cwd. claude's TUI indexes
    // session storage by current working directory — its session files
    // live under ~/.claude/projects/<cwd-with-dashes>/<session-id>.jsonl.
    // When polygram launched claude with cwd=process.cwd() (the daemon's
    // own working dir, e.g. ~/.polygram), `--resume <id>` looked in the
    // wrong projects dir and printed "No conversation found with session
    // ID: <id>" then exited clean — surfacing as "Process exited (code 0)"
    // immediately after the bridge briefly connected.
    //
    // Mirrors lib/process/tmux-process.js:488 + :659 — same resolution,
    // same fallback chain. The `--add-dir` flag is independent: it
    // declares an additional trusted-roots entry, NOT the launch dir.
    //
    // Suppress Claude's resume-age dialog, whose default action compacts the session.
    const envExtras = { CLAUDE_CODE_RESUME_THRESHOLD_MINUTES: '525600' };
    if (this.autoCompactWindow !== undefined) {
      envExtras.CLAUDE_CODE_AUTO_COMPACT_WINDOW = this.autoCompactWindow === null ? '' : String(this.autoCompactWindow);
    }
    if (this.promptCacheTtl !== undefined) {
      envExtras.CLAUDE_CODE_PROMPT_CACHE_TTL = this.promptCacheTtl === null ? '' : this.promptCacheTtl;
    }
    await this.runner.spawn({
      name: tmuxName,
      cwd: resolvedCwd || opts.cwd || process.cwd(),
      command: this.sessionLauncher || this.claudeBin,
      args: this.sessionLauncher ? [this.claudeBin, ...claudeArgs] : claudeArgs,
      envExtras,
    });

    // Dialog handling (Phase 0 finding) — poll capture-pane and Enter through:
    //   1. workspace trust prompt (first-time cwd)
    //   2. dev-channel confirmation ("WARNING: Loading development channels")
    // Both fire before the channel is actually listening. We loop with a
    // bounded timeout, send Enter when we see the trigger string.
    await this._handleStartupDialogs(tmuxName);
  }

  /**
   * Dialog-handling extracted to lib/tmux/startup-gate.js (M1 follow-on).
   * Channels-specific triggers + ready signal are declared here; the loop
   * lives in the shared helper.
   */
  async _handleStartupDialogs(tmuxName) {
    const gateResult = await runStartupGate({
      runner: this.runner,
      tmuxName,
      triggers: [
        // Dev-channels confirmation — always fires under
        // --dangerously-load-development-channels.
        { name: 'dev-channels', regex: /WARNING: Loading development channels/i, key: 'Enter' },
        // Workspace trust prompt — fires on first-time cwd or untrusted. Enter
        // confirms whatever the ❯ cursor is on, so it is only sent once the
        // pane shows "Yes, I trust this folder" selected:
        //   - 2.1.283 lists "❯ No, exit" first and pre-selects it. Press Down
        //     until the cursor visibly moves (the dialog can render before it
        //     accepts input and drop the first key), then the Yes-selected
        //     trigger below confirms.
        //   - 2.1.158–2.1.220 pre-select "❯ 1. Yes, I trust this folder" → Enter.
        //   - older builds ask "Do you trust the files in this folder?" with
        //     "Yes" pre-selected → Enter.
        // The menu wraps, so each key waits for two identical-state captures:
        // a lagging Down must not be followed by a second Down (back to "No")
        // or by an Enter while its redraw is pending. Both regexes only match
        // the newest dialog frame; the capture includes scrollback. The
        // confirming variants share one name, so only one ever fires.
        { name: 'trust-select', regex: /❯\s*(?:\d+\.\s*)?No, exit[^\n]*\n\s*(?:\d+\.\s*)?Yes, I trust this folder(?![\s\S]*I trust this folder)/i, key: 'Down', repeat: true, stablePolls: 2 },
        { name: 'trust', regex: /❯\s*(?:\d+\.\s*)?Yes, I trust this folder(?![\s\S]*I trust this folder)/i, key: 'Enter', stablePolls: 2 },
        { name: 'trust', regex: /trust the files in this folder/i, key: 'Enter' },
        // Review F#12 + 2026-06-11 resume-dialog fix: session-age
        // "resume-return" prompt on aged sessions. Bare Enter selects the
        // pre-selected "Resume from summary" — which literally runs /compact
        // on the resumed session (silent context degradation; the original
        // F#12 dismissal compacted every aged resume). Navigate to option 2
        // "Resume full session as-is" instead. This is the FALLBACK path:
        // spawn env (CLAUDE_CODE_RESUME_THRESHOLD_MINUTES above) suppresses
        // the dialog entirely; this trigger firing at all means suppression
        // failed (upstream renamed the env var?) — surfaced via the
        // session-age-dialog-fallback event below.
        { name: 'session-age',  regex: SESSION_AGE_PROMPT_RE, keys: ['Down', 'Enter'] },
      ],
      // 2.1.173 reworked the channels UI banner (live-captured 2026-06-11):
      // "Channels (experimental) messages from server:water-bridge inject
      // directly in this session · …". Keep the 2.1.158 text too so a
      // ORCHESTRA_CLAUDE_BIN override to an older binary still gates correctly.
      //
      // 2026-06-12 (caught by the cancel-cheap E2E before prod): in 2.1.173
      // the banner lives in a COLLAPSIBLE notice list — with ≥3 notices the
      // pane shows "+N more · /status" and the banner is hidden, stalling a
      // banner-only gate into a false CHANNELS_DIALOG_TIMEOUT. An interactive
      // prompt footer ("(shift+tab to cycle)" / "? for shortcuts") with no
      // pending dialog is equally READY: the gate's job is dialog navigation;
      // channel liveness is separately guaranteed by mcp-ready (send() gate)
      // + the delivery watchdog. Dialog panes render "Enter to confirm"
      // instead of the footer, so the footer can't match mid-dialog.
      readySignal: new RegExp(`(?:Listening for channel messages from:|Channels \\(experimental\\) messages from) server:${this.bridgeServerName}|shift\\+tab to cycle|\\? for shortcuts`, 'i'),
      timeoutCode: 'CHANNELS_DIALOG_TIMEOUT',
      // Progress-aware gate (shumorobot General incident 2026-05-30): a
      // cold spawn that's mid-download (runtime fetch, "24%" progress bar)
      // is genuinely working and must NOT be killed by the blind 30s
      // wall-clock. stallMs fails fast only when the pane is FROZEN; an
      // actively-changing pane (download bar, dialog nav) keeps resetting
      // the stall clock and rides out to the ready signal. deadlineMs stays
      // the absolute backstop. 30s of zero pane activity = genuinely wedged.
      // Stall = pane rendered then went static (genuinely wedged). 60s, not
      // 30s: some topics' TUIs cold-render slowly (Music ~45s, slow MCP
      // startup) — 30s was too tight and false-aborted them. Blank panes
      // don't arm the stall timer at all now (see runStartupGate), so this
      // only bounds a TUI that rendered and then truly hung.
      stallMs: this.startupGateStallMs ?? 60_000,
      deadlineMs: this.startupGateDeadlineMs ?? 180_000,
      // Review F4: fire-time, NOT gate-resolution — the 2026-06-10 incident
      // matched session-age and THEN died (TMUX_SESSION_GONE), which a
      // success-path check would miss. The dialog appearing AT ALL means the
      // env suppression (CLAUDE_CODE_RESUME_THRESHOLD_MINUTES in
      // _spawnTmuxClaude) stopped working — almost certainly an upstream
      // rename on a binary bump. The gate handles it (full resume picked);
      // this makes the regression visible.
      onTrigger: (name) => {
        if (name !== 'session-age') return;
        this.logger.warn?.(
          `[${this.label}] channels: session-age resume dialog appeared despite env suppression — ` +
          'check CLAUDE_CODE_RESUME_THRESHOLD_MINUTES against the pinned claude binary',
        );
        this._logEvent('session-age-dialog-fallback', { tmux_name: tmuxName, phase: 'startup-gate' });
      },
      logger: this.logger,
      label: `${this.label}:startup-gate`,
    });
    return gateResult;
  }

  // 0.12 Phase 1.6: TWO-handshake gate. The original implementation only
  // waited for `bridge-ready` (daemon-side: bridge subprocess connected to
  // daemon unix socket + sent hello + session_init). That left a ~50ms
  // window where the bridge was ready but claude hadn't finished
  // registering it as an MCP server, so push notifications (user_msg)
  // could be silently dropped by claude. Phase 0 cold-spawn probe measured
  // a 33% first-turn flake. Fix: also wait for `mcp-ready`, which the
  // bridge emits when claude sends its first ListToolsRequest — the
  // first signal claude has fully registered the bridge as an MCP server.
  //
  // Both waits resolve race-safe via state flags set in _createSocketServer
  // listeners (bridgeReady, mcpReady).
  _waitForBridgeHandshake() {
    return new Promise((resolve, reject) => {
      if (this._bridgeHandshakeCancellationError) {
        reject(this._bridgeHandshakeCancellationError);
        return;
      }
      if (this._bridgeDisconnecting || this._bridgeDisconnectErrorPromise) {
        const err = new Error('bridge disconnected before MCP registration completed');
        err.code = 'BRIDGE_DISCONNECTED';
        reject(err);
        return;
      }
      const bridgeServer = this.bridgeServer;
      let settled = false;
      let bridgeTimer = null;
      let mcpTimer = null;
      const maybeResolve = () => {
        if (this.bridgeReady && this.mcpReady) settle(resolve);
      };
      const onBridgeReady = () => {
        this.bridgeReady = true;
        maybeResolve();
      };
      const onMcpReady = () => {
        this.mcpReady = true;
        maybeResolve();
      };
      const onBridgeDisconnected = () => {
        const err = new Error('bridge disconnected before MCP registration completed');
        err.code = 'BRIDGE_DISCONNECTED';
        settle(reject, err);
      };
      const cleanup = () => {
        if (bridgeTimer) clearTimeout(bridgeTimer);
        if (mcpTimer) clearTimeout(mcpTimer);
        this.off('bridge-ready', onBridgeReady);
        this.off('mcp-ready', onMcpReady);
        bridgeServer?.off?.('bridge-disconnected', onBridgeDisconnected);
        if (this._cancelBridgeHandshakeWait === cancelWait) {
          this._cancelBridgeHandshakeWait = null;
        }
      };
      const settle = (callback, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        callback(value);
      };
      const cancelWait = (error) => settle(reject, error);
      this._cancelBridgeHandshakeWait = cancelWait;
      if (!this.bridgeReady) {
        this.on('bridge-ready', onBridgeReady);
        bridgeTimer = setTimeout(() => {
          const err = new Error(`bridge handshake timeout (${this.handshakeTimeoutMs}ms)`);
          err.code = 'CHANNELS_HANDSHAKE_TIMEOUT';
          settle(reject, err);
        }, this.handshakeTimeoutMs);
      }
      if (!this.mcpReady) {
        this.on('mcp-ready', onMcpReady);
        mcpTimer = setTimeout(() => {
          const err = new Error(`mcp-ready timeout (${this.mcpReadyTimeoutMs}ms) — bridge connected but claude never sent first ListToolsRequest`);
          err.code = 'CHANNELS_MCP_READY_TIMEOUT';
          settle(reject, err);
        }, this.mcpReadyTimeoutMs);
      }
      bridgeServer?.once?.('bridge-disconnected', onBridgeDisconnected);
      maybeResolve();
    });
  }

  _cancelPendingBridgeHandshake(code, message) {
    const error = new Error(message);
    error.code = code;
    this._bridgeHandshakeCancellationError = error;
    this._cancelBridgeHandshakeWait?.(error);
  }

  // ─── bridge protocol semantics ─────────────────────────────────────
  // Socket lifecycle + auth + schema validation are owned by ChannelsBridgeServer
  // (M1 refactor). This method handles ONLY the validated, post-auth messages
  // that the server emits as 'bridge-message'. session_init + bridge-ready are
  // handled by the server-event subscribers wired in _createSocketServer().

  _handleBridgeMessage(msg) {
    switch (msg.kind) {
      case 'tool':
        // Phase 1.5: hook PreToolUse is now the canonical 'tool-use' event
        // source (covers ALL tools, not just bridge-exposed ones). Previously
        // this emit fired for bridge tools (reply / react / edit_message)
        // ONLY, leaving internal tools (Bash / Read / Edit / Agent) invisible
        // to the reactor on the channels path — that's why HeartbeatReactor
        // existed. With hooks in place, drop this emit; the reactor sees
        // the bridge reply tool via PreToolUse(mcp__water-bridge__reply)
        // and treats it uniformly with other tool calls. The dispatch path
        // below still runs — it's how the reply actually reaches Telegram.
        this._dispatchToolCall(msg).catch(err => {
          this.logger.error?.(`[${this.label}] channels: tool dispatch failed: ${err.message}`);
        });
        break;

      case 'perm_req':
        this._openApprovals.add(msg.request_id);
        // Canonical 'approval-required' shape — matches TmuxProcess emit signature
        // (lib/process/tmux-process.js:2877). polygram.js's existing onApprovalRequired
        // handler (lib/sdk/callbacks.js wired in polygram.js:2217) consumes this
        // shape unchanged and gets canUseTool + admin-card flow for free.
        //
        // Review P1 #13: toolInput MUST be a string for compatibility with
        // lib/tmux/tui-tool-input.js#normalizeTuiToolInput — that function coerces
        // non-string input to '' which produces a silently empty approval card.
        // We pass input_preview (the tool args as JSON truncated to 200 chars by
        // Claude Code) since it's the most useful single-line representation.
        // The `description` from the perm_req notification is folded into the
        // toolInput when distinct from the preview, so operators see both.
        this.emit('approval-required', {
          id: msg.request_id,
          toolName: msg.tool_name,
          toolInput: this._formatToolInputForApproval(msg.description, msg.input_preview),
          sessionId: this.claudeSessionId,
          backend: this.backend,
          // respond closure adapts the canonical 'allow'/'deny' verdict back to
          // the Channels protocol's permission notification. The `message` arg
          // (used by tmux's "deny with feedback") is dropped — Channels protocol
          // verdicts carry no feedback string.
          respond: (decision, _message) => {
            const behavior = decision === 'allow' ? 'allow' : 'deny';
            return this.respondToPermission(msg.request_id, behavior);
          },
        });
        break;

      case 'pong':
        // Review P1 #6: record pong timestamp; the watchdog (started in
        // _startPingLoop) checks this every 5s and declares the bridge dead
        // if 30s have passed without one.
        this.lastPongAt = Date.now();
        break;

      default:
        this.logger.warn?.(`[${this.label}] channels: unknown bridge msg.kind=${msg.kind}`);
    }
  }

  /**
   * Produce a STRING toolInput for the canonical 'approval-required' payload.
   * normalizeTuiToolInput (consumed by polygram.js's canUseTool plumbing)
   * expects a string and coerces objects to '' — which makes the admin-card
   * empty. We prefer `input_preview` (Claude's truncated tool-args JSON), and
   * if `description` adds information not already in the preview, append it
   * after a separator for the operator's benefit.
   *
   * @param {string} description
   * @param {string} inputPreview
   * @returns {string}
   */
  _formatToolInputForApproval(description, inputPreview) {
    const desc = typeof description === 'string' ? description.trim() : '';
    const prev = typeof inputPreview === 'string' ? inputPreview.trim() : '';
    if (desc && prev && desc !== prev && !prev.includes(desc) && !desc.includes(prev)) {
      return `${prev}\n— ${desc}`;
    }
    return prev || desc || '';
  }

  /**
   * Stable dedup key for immutable reply delivery arguments. Including the
   * destination prevents identical content sent to different chats from
   * colliding.
   */
  _buildContentDedupKey(args) {
    return hashDeliveryArguments('reply', args);
  }

  _pruneDeliveryAttempts(now = Date.now()) {
    for (const [attemptId, entry] of this._deliveryAttempts) {
      if (entry.outcome !== 'pending' && entry.expiry <= now) {
        this._deliveryAttempts.delete(attemptId);
      }
    }
    while (this._deliveryAttemptOrder.length > RECENT_TOOL_CALL_LIMIT) {
      const attemptId = this._deliveryAttemptOrder.shift();
      const entry = this._deliveryAttempts.get(attemptId);
      if (entry?.outcome !== 'pending') this._deliveryAttempts.delete(attemptId);
    }
  }

  _registerDeliveryAttempt(attemptId, argumentHash) {
    const generation = this._deliveryGeneration;
    let settle;
    const promise = new Promise(resolve => { settle = resolve; });
    const entry = {
      attemptId,
      argumentHash,
      generation,
      outcome: 'pending',
      expiry: Infinity,
      promise,
      settle,
    };
    this._deliveryAttempts.set(attemptId, entry);
    return entry;
  }

  _settleDeliveryAttempt(entry, outcome) {
    if (
      entry.generation !== this._deliveryGeneration
      || this._deliveryAttempts.get(entry.attemptId) !== entry
    ) {
      entry.settle();
      return;
    }
    entry.outcome = outcome;
    entry.expiry = Date.now() + this.contentDedupWindowMs;
    entry.settle();
    this._deliveryAttemptOrder.push(entry.attemptId);
    this._pruneDeliveryAttempts();
    this.emit('delivery-work-settled');
  }

  async _readDeliveryAttempt(attemptId, argumentHash, generation) {
    const entry = this._deliveryAttempts.get(attemptId);
    if (!entry || entry.generation !== generation) return { outcome: 'missing' };
    if (entry.argumentHash !== argumentHash) return { outcome: 'mismatch' };
    if (entry.outcome === 'pending') await entry.promise;
    if (generation !== this._deliveryGeneration) return { outcome: 'invalidated' };
    const current = this._deliveryAttempts.get(attemptId);
    if (!current || current.argumentHash !== argumentHash) return { outcome: 'missing' };
    return { outcome: current.outcome };
  }

  _invalidatePendingDeliveryWork() {
    const hadPending = this.hasPendingDeliveryWork();
    this._deliveryGeneration++;
    for (const entry of this._deliveryAttempts.values()) {
      if (entry.outcome === 'pending') entry.settle();
    }
    this._deliveryAttempts.clear();
    this._deliveryAttemptOrder.length = 0;
    this._activeWorkflowDecisions.clear();
    this._workflowDecisionKeys.clear();
    if (hadPending) this.emit('delivery-work-settled');
  }

  _captureWorkflowCompletionSnapshot(ev) {
    if (
      typeof ev.transcriptPath !== 'string'
      || !ev.transcriptPath
      || typeof ev.lastAssistantMessage !== 'string'
      || !normalizeVisibleText(ev.lastAssistantMessage)
    ) return null;
    let fd;
    try {
      fd = fs.openSync(ev.transcriptPath, 'r');
      const before = fs.fstatSync(fd, { bigint: true });
      if (
        !before.isFile()
        || before.size <= 0n
        || before.size > BigInt(MAX_WORKFLOW_TRANSCRIPT_BYTES)
      ) return null;
      const byteSize = Number(before.size);
      const buffer = Buffer.allocUnsafe(byteSize);
      let offset = 0;
      while (offset < byteSize) {
        const bytesRead = fs.readSync(fd, buffer, offset, byteSize - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== byteSize) return null;
      const after = fs.fstatSync(fd, { bigint: true });
      if (
        !after.isFile()
        || after.dev !== before.dev
        || after.ino !== before.ino
        || after.size < before.size
      ) return null;
      if (
        after.size === before.size
        && (after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs)
      ) return null;
      return {
        transcriptPath: ev.transcriptPath,
        byteSize,
        prefixByteSize: byteSize,
        prefixHash: crypto.createHash('sha256').update(buffer).digest('hex'),
        fileDevice: before.dev.toString(),
        fileInode: before.ino.toString(),
        sessionId: ev.sessionId || this.claudeSessionId,
        finalText: ev.lastAssistantMessage,
        workHookSeq: this._workHookSeq || 0,
      };
    } catch {
      return null;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
    }
  }

  async _correlateSettledWorkflowSnapshot(snapshot, generation) {
    const ineligible = reason => ({
      eligible: false,
      reason,
      deliveredFinal: false,
      visibleHashes: [],
      unresolvedAttempts: [],
    });
    const invalidated = () => (
      generation !== this._deliveryGeneration || this.closed
    );
    const identityChanged = stat => (
      stat.dev.toString() !== snapshot.fileDevice
      || stat.ino.toString() !== snapshot.fileInode
    );
    const verifyEligible = async correlation => {
      if (
        !Number.isSafeInteger(correlation.snapshotByteSize)
        || typeof correlation.snapshotHash !== 'string'
      ) {
        return ineligible('snapshot-proof-missing');
      }
      const verified = await correlateWorkflowCompletionSnapshot({
        ...snapshot,
        byteSize: correlation.snapshotByteSize,
        prefixByteSize: correlation.snapshotByteSize,
        prefixHash: correlation.snapshotHash,
      });
      if (invalidated()) return null;
      if (
        !verified.eligible
        || verified.snapshotHash !== correlation.snapshotHash
      ) {
        return ineligible('snapshot-changed-before-decision');
      }
      return verified;
    };

    let correlation = await correlateWorkflowCompletionSnapshot(snapshot);
    if (invalidated()) return null;
    if (correlation.eligible) return verifyEligible(correlation);
    if (correlation.reason !== 'terminal-not-last-mainline') return correlation;
    if (typeof correlation.snapshotHash !== 'string') {
      return ineligible('snapshot-prefix-missing');
    }

    const prefixHash = snapshot.prefixHash;
    const deadline = Date.now() + WORKFLOW_TRANSCRIPT_SETTLE_MS;
    let observedSize = snapshot.byteSize;
    while (Date.now() < deadline) {
      if (invalidated()) return null;
      if ((this._workHookSeq || 0) !== snapshot.workHookSeq) {
        return ineligible('intervening-work');
      }

      let stat;
      try {
        stat = await fs.promises.stat(snapshot.transcriptPath);
      } catch {
        return ineligible('snapshot-unreadable');
      }
      if (invalidated()) return null;
      if (!stat.isFile() || identityChanged(stat)) {
        return ineligible('snapshot-replaced');
      }
      if (stat.size < observedSize) return ineligible('snapshot-shrunk');
      if (stat.size === observedSize) {
        await new Promise(resolve => setTimeout(resolve, WORKFLOW_TRANSCRIPT_POLL_MS));
        continue;
      }

      const candidateSize = stat.size;
      correlation = await correlateWorkflowCompletionSnapshot({
        ...snapshot,
        byteSize: candidateSize,
        prefixByteSize: snapshot.byteSize,
        prefixHash,
      });
      if (invalidated()) return null;

      let after;
      try {
        after = await fs.promises.stat(snapshot.transcriptPath);
      } catch {
        return ineligible('snapshot-unreadable');
      }
      if (invalidated()) return null;
      if (!after.isFile() || identityChanged(after)) {
        return ineligible('snapshot-replaced');
      }
      if (after.size < candidateSize) return ineligible('snapshot-shrunk');
      observedSize = candidateSize;
      if (after.size > candidateSize) continue;
      if (correlation.eligible) return verifyEligible(correlation);
      if (
        correlation.reason !== 'terminal-not-last-mainline'
        && correlation.reason !== 'partial-line'
      ) {
        return correlation;
      }
    }
    return ineligible('transcript-settle-timeout');
  }

  _beginWorkflowCompletionDecision(snapshot) {
    if (!snapshot) {
      this._logEvent('workflow-completion-ineligible', { reason: 'snapshot-missing' });
      return;
    }
    const generation = this._deliveryGeneration;
    const decisionKey = crypto.createHash('sha256')
      .update(
        `${snapshot.transcriptPath}\0${snapshot.sessionId || ''}\0`
        + `${snapshot.workHookSeq}\0${normalizeVisibleText(snapshot.finalText)}`,
        'utf8',
      )
      .digest('hex');
    const now = Date.now();
    for (const [key, expiry] of this._workflowDecisionKeys) {
      if (expiry <= now) this._workflowDecisionKeys.delete(key);
    }
    if (this._activeWorkflowDecisions.has(decisionKey) || this._workflowDecisionKeys.has(decisionKey)) return;

    this._activeWorkflowDecisions.add(decisionKey);
    this._logEvent('workflow-completion-decision-started', {
      transcript_bytes: snapshot.byteSize,
      final_len: snapshot.finalText.length,
    });

    Promise.resolve()
      .then(() => this._correlateSettledWorkflowSnapshot(snapshot, generation))
      .then(async correlation => {
        if (!correlation || generation !== this._deliveryGeneration || this.closed) return;
        if ((this._workHookSeq || 0) !== snapshot.workHookSeq) {
          this._logEvent('workflow-completion-ineligible', { reason: 'intervening-work' });
          return;
        }
        if (!correlation.eligible) {
          this._logEvent('workflow-completion-ineligible', { reason: correlation.reason });
          return;
        }
        if (correlation.deliveredFinal) {
          this._logEvent('workflow-completion-suppressed', { reason: 'direct-final' });
          return;
        }
        if (correlation.visibleHashes.includes(correlation.finalHash)) {
          this._logEvent('workflow-completion-suppressed', { reason: 'visible-text-match' });
          return;
        }

        for (const pending of correlation.unresolvedAttempts) {
          this._logEvent('workflow-completion-deferred', {
            attempt_id_hash: crypto.createHash('sha256').update(pending.attemptId, 'utf8').digest('hex'),
          });
          const outcome = await this._readDeliveryAttempt(
            pending.attemptId,
            pending.argumentHash,
            generation,
          );
          if (generation !== this._deliveryGeneration || this.closed) return;
          if ((this._workHookSeq || 0) !== snapshot.workHookSeq) {
            this._logEvent('workflow-completion-ineligible', { reason: 'intervening-work' });
            return;
          }
          if (outcome.outcome === 'missing' || outcome.outcome === 'mismatch' || outcome.outcome === 'invalidated') {
            this._logEvent('workflow-completion-ineligible', { reason: `attempt-${outcome.outcome}` });
            return;
          }
          if (
            outcome.outcome === 'sent'
            && (pending.finalReply || pending.visibleHash === correlation.finalHash)
          ) {
            this._logEvent('workflow-completion-suppressed', { reason: 'late-direct-success' });
            return;
          }
        }

        // A new consumer turn makes Stop ownership ambiguous. The fallback
        // covers only the non-overlapping autonomous cycle.
        if (this.pendingTurns.size !== 0) {
          this._logEvent('workflow-completion-ineligible', { reason: 'overlapping-turn' });
          return;
        }
        if ((this._workHookSeq || 0) !== snapshot.workHookSeq) {
          this._logEvent('workflow-completion-ineligible', { reason: 'intervening-work' });
          return;
        }
        this.emit('autonomous-assistant-message', {
          text: snapshot.finalText,
          sessionId: this.claudeSessionId,
          backend: this.backend,
          alreadyDelivered: false,
        });
        this._logEvent('workflow-completion-fallback', {
          final_len: snapshot.finalText.length,
          receipt_count: correlation.visibleHashes.length + correlation.unresolvedAttempts.length,
        });
      })
      .catch(err => {
        this._logEvent('workflow-completion-ineligible', {
          reason: 'decision-error',
          error_name: err?.name || 'Error',
        });
      })
      .finally(() => {
        if (generation !== this._deliveryGeneration) return;
        this._activeWorkflowDecisions.delete(decisionKey);
        this._workflowDecisionKeys.set(decisionKey, Date.now() + this.contentDedupWindowMs);
        while (this._workflowDecisionKeys.size > RECENT_TOOL_CALL_LIMIT) {
          this._workflowDecisionKeys.delete(this._workflowDecisionKeys.keys().next().value);
        }
        this.emit('delivery-work-settled');
      });
  }

  async _dispatchToolCall(msg) {
    const args = msg.args || {};
    const correlatedPending = args.turn_id
      ? this.pendingTurns.get(args.turn_id)
      : (this.pendingTurns.size === 1
        ? this.pendingTurns.values().next().value
        : null);
    if (msg.name === 'reply' || msg.name === 'stream' || msg.name === 'edit_message') {
      if (correlatedPending) correlatedPending.outputAttempted = true;
      else this._cleanRestartEvidenceLost = true;
    }
    if (this._cleanRestartOutputFenced) {
      this._cleanRestartEvidenceLost = true;
      if (msg.name === 'ask') {
        this._writeToBridge({
          kind: 'question_answer',
          tool_call_id: msg.tool_call_id,
          result: { cancelled: true, error: 'process retiring' },
        });
      } else {
        this._writeToBridge({
          kind: 'tool_ack',
          tool_call_id: msg.tool_call_id,
          ok: false,
          error: 'process retiring',
          attempt_id: msg.tool_call_id,
        });
      }
      return;
    }

    // rc.10 diagnostic: surface every inbound tool call BEFORE any dedup /
    // rate-limit / chat-id-mismatch path. Live shumorobot 2026-05-26 23:44
    // observed 3+ "Called water-bridge" entries in the TUI pane with
    // ZERO OUT messages delivered to TG and zero warn-level diagnostics —
    // need to see args.chat_id / args.turn_id to know whether claude is
    // calling reply with empty text, wrong chat_id, or something else.
    // L13: root-caused — demoted to debug and DROPPED text_head. Logging
    // the first 80 chars of every reply at warn level leaked private chat
    // content / file excerpts / secrets into the default log sink,
    // unconditionally. name/chat_id/turn_id/text_len diagnose dispatch
    // without exposing message content.
    this.logger.debug?.(
      `[${this.label}] channels: tool-call name=${msg.name} ` +
      `chat_id=${JSON.stringify(args.chat_id)} ` +
      `turn_id=${JSON.stringify(args.turn_id)} ` +
      `text_len=${typeof args.text === 'string' ? args.text.length : 'non-string'}`,
    );

    // A live-preview snapshot. Handled BEFORE everything below because it must
    // not participate in any of it: not the delivery caches (a preview is not a
    // delivery), not the reply token bucket (a snapshot burst must not starve
    // the reply that ends the turn), and above all not `_noteActivity` — that
    // cancels an in-flight stop-grace, so a trailing snapshot would de-finalize
    // a turn that is already resolving.
    if (msg.name === 'stream') {
      this._handleStreamCall(msg, args);
      return;
    }

    // Review P1 #7: idempotency. If we've already ACK'd this tool_call_id,
    // re-ACK with the cached result rather than re-dispatching to Telegram.
    // Without this, Claude's reply-retry on isError (which can fire after a
    // slow ack timeout) → double-send of the same TG message.
    if (msg.tool_call_id && this.recentToolCallIds.has(msg.tool_call_id)) {
      const prior = this.recentToolCallResults.get(msg.tool_call_id);
      const argumentHash = hashDeliveryArguments(msg.name, args);
      if (!prior || !argumentHash || prior.argumentHash !== argumentHash) {
        this._writeToBridge({
          kind: 'tool_ack',
          tool_call_id: msg.tool_call_id,
          ok: false,
          error: 'duplicate attempt arguments mismatch',
          attempt_id: msg.tool_call_id,
        });
        return;
      }
      this.logger.warn?.(
        `[${this.label}] channels: duplicate tool_call_id=${msg.tool_call_id} — re-ACKing without dispatch`,
      );
      // 0.13: replay the cached message_id so a retried reply keeps its edit handle
      // (re-ACKing without it would null the handle → progressive status silently breaks).
      this._writeToBridge({
        kind: 'tool_ack',
        tool_call_id: msg.tool_call_id,
        ok: true,
        message_id: prior.message_id,
        attempt_id: msg.tool_call_id,
        delivery: 'replayed',
        replay_of: prior.attempt_id,
      });
      return;
    }

    // 0.13 D1: any bridge tool call is same-session activity (the reply tool's
    // own delivery additionally notes activity via _recordReplyForPendingTurn,
    // but Pre/PostToolUse hook lag is 250ms–5s — the socket message is the
    // earliest truthful signal claude is working).
    this._noteActivity('bridge-tool');

    // 0.13 D2 Tier 2C: the consumed_turn_ids contract field — claude
    // acknowledges every <channel> message this reply covers (incl. folds the
    // incidental turn_id echo can't express; the reply schema carries ONE
    // turn_id). Acked entries can never be declared dropped.
    //
    // SECURITY (review 2026-06-12): gate the ack on chat_id matching this
    // session. The chat_id check lives further down (after dedup/rate-limit);
    // without this guard a reply carrying a FOREIGN chat_id but naming the live
    // turn here would mark it resolved/_consumedAcked + arm the finalizer —
    // "delivered" though nothing reached this chat. The actual reject still
    // happens at the chat_id guard below.
    const chatIdMatches = this.chatId == null || String(args.chat_id) === String(this.chatId);
    if (chatIdMatches && Array.isArray(args.consumed_turn_ids) && args.consumed_turn_ids.length) {
      this._ledgerAckConsumed(
        args.consumed_turn_ids.filter((x) => typeof x === 'string'),
      );
    } else if (chatIdMatches && msg.name === 'reply' && 'consumed_turn_ids' in args) {
      this._lastAckFieldAt = Date.now();   // field present but empty — contract observed
    }

    // 0.12 interactive questions: `ask` is a BLOCKING tool whose answer rides back
    // on a `question_answer` message (NOT tool_ack). Skip the reply-only paths
    // (content-dedup, rate-limit, the reply dispatcher) — just guard chat_id and
    // emit so polygram renders the keyboard; the answer is written later via
    // writeQuestionAnswer(). claude is now idle waiting on the result, so start a
    // keep-alive that resets the turn's idle ceiling (no tool hooks fire meanwhile).
    if (msg.name === 'ask') {
      if (this.chatId != null && args.chat_id != null && String(args.chat_id) !== String(this.chatId)) {
        this._writeToBridge({ kind: 'question_answer', tool_call_id: msg.tool_call_id, result: { cancelled: true, error: 'chat_id mismatch' } });
        return;
      }
      this._markPendingToolCall([args.turn_id]);
      this._openQuestions.add(msg.tool_call_id);
      this._startQuestionKeepAlive();
      // 0.13 D1: waiting-on-user — claude is legitimately silent, so the
      // activity-quiet finalize must not run down while the keyboard is up.
      this._suspendActivityQuiet();
      this.emit('question-asked', {
        sessionKey: this.sessionKey,
        chatId: this.chatId,
        threadId: this.threadId,
        turnId: args.turn_id || null,
        toolCallId: msg.tool_call_id,
        questions: Array.isArray(args.questions) ? args.questions : [],
        backend: this.backend,
      });
      return;
    }

    // Review F#16: secondary content-hash dedup catches retries that come in
    // with a NEW tool_call_id (Claude regenerates the id on each retry after
    // an isError ack). Window-based so legit repeat sends eventually pass.
    let replyDedupKey = null;
    if (msg.name === 'reply' && typeof args.text === 'string' && args.chat_id != null) {
      replyDedupKey = this._buildContentDedupKey(args);
      const dedupKey = replyDedupKey;
      const entry = this.recentContentHashes.get(dedupKey);   // { expiry, message_id }
      const nowDedup = Date.now();
      // Evict stale entries opportunistically (avoids unbounded growth).
      if (this.recentContentHashes.size > 64) {
        for (const [k, e] of this.recentContentHashes) {
          if (e.expiry < nowDedup) this.recentContentHashes.delete(k);
        }
      }
      if (entry && entry.expiry > nowDedup) {
        this.logger.warn?.(
          `[${this.label}] channels: duplicate content within ${this.contentDedupWindowMs}ms ` +
          `(new tool_call_id=${msg.tool_call_id}, hash=${dedupKey.slice(-12)}) — re-ACKing without dispatch`,
        );
        this._logEvent('channels-content-dedup-hit', {
          tool_call_id: msg.tool_call_id,
          chat_id: args.chat_id,
          window_ms: this.contentDedupWindowMs,
        });
        // 0.13: replay the ORIGINAL bubble's message_id so a retried identical reply
        // keeps its edit handle (the slow-ack-retry case progressive status targets).
        this._writeToBridge({
          kind: 'tool_ack',
          tool_call_id: msg.tool_call_id,
          ok: true,
          message_id: entry.message_id ?? null,
          attempt_id: msg.tool_call_id,
          delivery: 'replayed',
          replay_of: entry.attempt_id,
        });
        return;
      }
      // The same content may be dispatching RIGHT NOW (slow upload past the
      // bridge ack timeout → claude already retried). Join the in-flight
      // dispatch and re-ACK its eventual result — a second dispatch here is
      // exactly the text+file double-delivery the caches can't catch yet.
      const inflight = this._inFlightDispatches.get(dedupKey);
      if (inflight) {
        this.logger.warn?.(
          `[${this.label}] channels: duplicate of an IN-FLIGHT dispatch ` +
          `(new tool_call_id=${msg.tool_call_id}, hash=${dedupKey.slice(-12)}) — joining, no re-dispatch`,
        );
        this._logEvent('channels-inflight-dedup-join', {
          tool_call_id: msg.tool_call_id,
          chat_id: args.chat_id,
        });
        const joinedAttempt = this._registerDeliveryAttempt(msg.tool_call_id, dedupKey);
        let prior;
        try {
          prior = await inflight.promise;
          this._settleDeliveryAttempt(joinedAttempt, prior?.ok ? 'sent' : 'failed');
        } catch (err) {
          this._settleDeliveryAttempt(joinedAttempt, 'failed');
          prior = { ok: false, error: err?.message || 'in-flight dispatch failed' };
        }
        this._writeToBridge({
          kind: 'tool_ack', tool_call_id: msg.tool_call_id,
          ok: !!prior?.ok,
          error: prior?.ok ? undefined : (prior?.error || 'in-flight dispatch failed'),
          message_id: prior?.message_id ?? null,
          attempt_id: msg.tool_call_id,
          delivery: prior?.ok ? 'replayed' : undefined,
          replay_of: inflight.attemptId,
        });
        return;
      }
    }

    // Review P2 ADV-6: token-bucket rate limit. Refill tokens based on time
    // since last refill (1 token per (1000/rate) ms, capped at burst size).
    // If no token available, NACK the tool call so Claude sees the failure
    // and (hopefully) backs off.
    const now = Date.now();
    const refill = ((now - this.toolRateLastRefillAt) / 1000) * this.toolRatePerSec;
    if (refill >= 1) {
      this.toolRateTokens = Math.min(this.toolRateBurst, this.toolRateTokens + Math.floor(refill));
      this.toolRateLastRefillAt = now;
    }
    if (this.toolRateTokens < 1) {
      this.logger.warn?.(
        `[${this.label}] channels: tool rate limit exceeded (${this.toolRatePerSec}/s burst=${this.toolRateBurst}) — NACKing`,
      );
      this._writeToBridge({
        kind: 'tool_ack', tool_call_id: msg.tool_call_id, ok: false,
        error: `rate limit exceeded (${this.toolRatePerSec}/s)`,
        attempt_id: msg.tool_call_id,
      });
      return;
    }
    this.toolRateTokens -= 1;

    // P1 security: chat_id MUST match the session's registered chatId.
    if (this.chatId != null && String(args.chat_id) !== String(this.chatId)) {
      // Review P3 ADV-11: rate-limit the log (1 line per second per session)
      // so a 1000× mismatch storm doesn't fill warn logs. The NACK still fires
      // on every mismatched call — only the log is throttled.
      const now = Date.now();
      if (now - this._lastChatIdMismatchLogAt > 1000) {
        this._lastChatIdMismatchLogAt = now;
        this.logger.warn?.(
          `[${this.label}] channels: tool chat_id mismatch (got ${args.chat_id}, expected ${this.chatId}) — dropping`,
        );
      }
      this._writeToBridge({
        kind: 'tool_ack',
        tool_call_id: msg.tool_call_id,
        ok: false,
        error: 'chat_id mismatch',
        attempt_id: msg.tool_call_id,
      });
      return;
    }

    // Resolve ownership once so dispatch, quoting, and pending-turn bookkeeping
    // cannot disagree. A folded input can own the model's echoed turn_id while
    // the one live primary owns the combined answer; consumed_turn_ids is the
    // explicit proof that connects those two identities.
    const replyAttribution = this._resolveReplyAttribution(
      args.turn_id,
      args.consumed_turn_ids,
    );

    // Resolve the reply's originating message so the dispatcher has a target
    // for reactions and reply-quoting. Anything unattributable stays null; it
    // must never react to or quote an unrelated message.
    //
    // Review F1: quote only the FIRST delivered reply per turn. On SDK,
    // deliverReplies fires once per turn → one quote; the channels dispatcher
    // fires per reply tool call, and an N-reply turn must not produce N
    // bubbles all quoting the same user message.
    let sourceMsgId = null;
    const sourceEntry = replyAttribution.sourceEntry;
    if (sourceEntry && !sourceEntry._quoteUsed) {
      // Message ids may be numeric (Telegram) OR opaque strings (WhatsApp stanza ids).
      // A purely-numeric id coerces to Number so number-based quote/reaction call sites
      // match (Telegram); an opaque string id (WhatsApp) stays a string. A blind Number()
      // dropped WhatsApp targets to null; blindly keeping strings broke Telegram's
      // numeric reaction path — this handles both.
      const raw = sourceEntry.msgId;
      if (typeof raw === 'string' && raw.length > 0) {
        const n = Number(raw);
        sourceMsgId = Number.isFinite(n) && n > 0 && String(n) === raw ? n : raw;
      } else if (raw != null) {
        const n = Number(raw);
        sourceMsgId = Number.isFinite(n) && n > 0 ? n : null;
      }
    }

    const argumentHash = replyDedupKey || hashDeliveryArguments(msg.name, args);
    if ((msg.name === 'reply' || msg.name === 'edit_message') && !argumentHash) {
      this._writeToBridge({
        kind: 'tool_ack',
        tool_call_id: msg.tool_call_id,
        ok: false,
        error: 'invalid delivery arguments',
        attempt_id: msg.tool_call_id,
      });
      return;
    }
    const attempt = argumentHash
      ? this._registerDeliveryAttempt(msg.tool_call_id, argumentHash)
      : null;
    const trackedReplyDeliveries = msg.name === 'reply'
      ? this._beginReplyDeliveries([
          replyAttribution.effectiveTurnId,
          ...(Array.isArray(args.consumed_turn_ids) ? args.consumed_turn_ids : []),
        ])
      : [];
    this._markPendingToolCall([
      replyAttribution.effectiveTurnId,
      ...(Array.isArray(args.consumed_turn_ids) ? args.consumed_turn_ids : []),
      args.turn_id,
    ]);
    const dispatchPromise = Promise.resolve().then(() => this.toolDispatcher({
        sessionKey: this.sessionKey,
        chatId: this.chatId,
        threadId: this.threadId,
        toolName: msg.name,
        text: args.text,
        // The turn this call names. A consumer holding per-turn state needs it
        // to refuse a late reply from an earlier turn — without it, a delayed
        // reply lands on whatever turn the session is holding NOW.
        turnId: replyAttribution.effectiveTurnId,
        interim: args.interim === true,     // status/progress reply — not the turn's answer
        files: args.files,
        messageId: args.message_id,         // 0.13: edit_message target bubble
        sourceMsgId,                        // reaction/quote target (A2)
        // Quote participant rides the SAME ledger entry as sourceMsgId, so the quote's
        // author can never disagree with its target. Present only when there's a resolved
        // quote target; null otherwise so the dispatcher omits the quote (never a
        // half-built quote — WhatsApp needs both fields).
        participantJid: sourceMsgId != null ? (sourceEntry?.participantJid ?? null) : null,
        sessionCwd: this.sessionCwd,        // P0 #2: dispatcher uses this to allowlist file roots
        maxOutboundFileBytes: this.maxOutboundFileBytes, // backend/chat-derived upload cap
      }));

    // Mark this reply's immutable delivery arguments in-flight before awaiting
    // the dispatcher so a retry can join the exact original attempt.
    let inflightKey = null;
    if (replyDedupKey) {
      inflightKey = replyDedupKey;
      this._inFlightDispatches.set(inflightKey, {
        promise: dispatchPromise,
        attemptId: msg.tool_call_id,
      });
    }

    let result;
    try {
      result = await dispatchPromise;
      if (attempt) this._settleDeliveryAttempt(attempt, result?.ok ? 'sent' : 'failed');
    } catch (err) {
      if (attempt) this._settleDeliveryAttempt(attempt, 'failed');
      this._finishReplyDeliveries(trackedReplyDeliveries);
      this._writeToBridge({
        kind: 'tool_ack',
        tool_call_id: msg.tool_call_id,
        ok: false,
        error: err.message,
        attempt_id: msg.tool_call_id,
      });
      return;
    } finally {
      if (
        inflightKey
        && this._inFlightDispatches.get(inflightKey)?.attemptId === msg.tool_call_id
      ) {
        this._inFlightDispatches.delete(inflightKey);
      }
    }

    // Review F1: the quote target is spent once a reply actually delivered
    // with it. A FAILED delivery doesn't consume it — the retry still quotes.
    if (msg.name === 'reply' && result?.ok && sourceMsgId != null && sourceEntry) {
      sourceEntry._quoteUsed = true;
    }

    // 0.13: carry the delivered message_id back so the bridge hands it to claude
    // (reply → edit_message progressive status).
    this._writeToBridge({
      kind: 'tool_ack',
      tool_call_id: msg.tool_call_id,
      ok: !!result?.ok,
      error: result?.error,
      message_id: result?.message_id,
      attempt_id: msg.tool_call_id,
      delivery: result?.ok ? 'sent' : undefined,
    });

    // P1 #7: remember the tool_call_id so duplicates re-ACK without dispatch.
    // Only cache on SUCCESS — failed calls should be retryable (transient TG
    // outage etc).
    if (result?.ok && msg.tool_call_id) {
      this.recentToolCallIds.add(msg.tool_call_id);
      this.recentToolCallResults.set(msg.tool_call_id, {
        message_id: result.message_id ?? null,
        attempt_id: msg.tool_call_id,
        argumentHash,
      });
      this.recentToolCallOrder.push(msg.tool_call_id);
      // FIFO eviction at cap
      while (this.recentToolCallOrder.length > RECENT_TOOL_CALL_LIMIT) {
        const evicted = this.recentToolCallOrder.shift();
        this.recentToolCallIds.delete(evicted);
        this.recentToolCallResults.delete(evicted);
      }
    }

    // Review F#16: also record the (chat_id, content-hash) so a retry with a
    // NEW tool_call_id still dedups. TTL-based via expiry timestamp.
    if (result?.ok && msg.name === 'reply' && typeof args.text === 'string' && args.chat_id != null) {
      const dedupKey = replyDedupKey;
      // 0.13: store the delivered message_id alongside the expiry so a deduped retry
      // can replay it (keeps claude's edit handle for progressive status).
      this.recentContentHashes.set(dedupKey, {
        expiry: Date.now() + this.contentDedupWindowMs,
        message_id: result.message_id ?? null,
        attempt_id: msg.tool_call_id,
      });
    }

    if (result?.ok && msg.name === 'reply') {
      this._recordConsumedReplyDelivery(args.consumed_turn_ids, args.text, args.interim === true);
    }

    // Review #16 + C9: only record the reply for pending-turn resolution when
    // the dispatcher actually delivered AND the text is a non-empty string.
    // Review P1 #4: route by turn_id (echoed from inbound <channel> meta) so
    // concurrent turns don't cross-attribute their replies. If Claude echoed a
    // turn_id, target that turn specifically; if not (older Claude / forgot),
    // fall back to the SINGLE pending turn if exactly one exists, else the
    // oldest pending — log a warning either way so we can audit drift.
    if (msg.name === 'reply' && result?.ok && typeof args.text === 'string' && args.text.length > 0) {
      const recorded = this._recordReplyForPendingTurn(
        args.text,
        replyAttribution.effectiveTurnId,
        args.interim === true,
      );
      if (recorded && replyAttribution.foldSource) {
        this._logEvent('cli-fold-reply-attributed', {
          echoed_turn_id: replyAttribution.echoedTurnId,
          effective_turn_id: replyAttribution.effectiveTurnId,
          source: replyAttribution.foldSource,
          interim: args.interim === true,
        });
      }
    }
    this._finishReplyDeliveries(trackedReplyDeliveries);
  }

  /**
   * A `stream` tool call: a snapshot of the answer the agent is still writing.
   * Forwarded to the consumer as `stream-chunk` — the same event the SDK
   * backend emits per token batch — so the consumer's existing live-preview
   * wiring picks it up unchanged.
   *
   * Ack policy: EVERY outcome acks {ok:true}, including refusals. A false ack
   * becomes an MCP isError, and claude retries on isError — so a rejected
   * snapshot is both free and infinitely repeatable, and the retry loop would
   * cost the turn its real answer. The reason a snapshot was refused is the
   * operator's business, not the agent's: it goes to telemetry only, never to
   * the log (a loop would flood it) and never back over the wire.
   */
  _handleStreamCall(msg, args) {
    const ack = () => this._writeToBridge({
      kind: 'tool_ack',
      tool_call_id: msg.tool_call_id,
      ok: true,
      attempt_id: msg.tool_call_id,
    });
    const refuse = (reason) => {
      this._logEvent('stream-refused', { reason, turn_id: args?.turn_id ?? null });
      ack();
    };

    // Defense in depth against the env gate. The bridge decides what to
    // REGISTER from its environment, which is not fully ours to control; the
    // daemon decides what to HONOR, which is. A stream call arriving at a
    // process whose consumer never opted in means the bridge was enabled by
    // something other than us — drop it rather than emit stream-chunk at a
    // consumer with nothing wired to receive it.
    if (!this.streamToolEnabled) {
      refuse('tool-not-enabled');
      return;
    }

    // Same chat_id gate every tool call gets — no cross-chat preview injection.
    if (this.chatId != null && String(args.chat_id) !== String(this.chatId)) {
      refuse('chat-id-mismatch');
      return;
    }
    // A blank snapshot would wipe the preview bubble for no reason.
    if (typeof args.text !== 'string' || args.text.trim().length === 0) {
      refuse('empty-text');
      return;
    }
    const turnId = typeof args.turn_id === 'string' ? args.turn_id : '';
    if (!turnId) {
      refuse('missing-turn-id');
      return;
    }

    // Attribution: only the turn that owns this turn_id may drive its preview.
    // A foreign cycle (/compact, wakeup, a steered injection) or an already-
    // closed turn has no queue entry; drop it. Falling back to the head would
    // paint one user's preview with another cycle's text. The head check is the
    // same rule from the other side: the consumer routes `stream-chunk` to the
    // head turn's preview, so a snapshot for a queued (non-head) turn would
    // land on the wrong bubble.
    const entry = this.pendingQueue.find(e => e.turnId === turnId);
    if (!entry || this.pendingQueue[0] !== entry) {
      // `reason` matters to the operator: 'not-head' means a queued follow-up
      // turn streamed while an earlier turn held the preview — correct (its
      // snapshots would paint the wrong bubble) but it silently means NO live
      // preview for that turn, and only this field makes that visible.
      this._logEvent('stream-unattributed', {
        turn_id: turnId,
        len: args.text.length,
        reason: entry ? 'not-head' : 'no-pending-turn',
      });
      ack();
      return;
    }

    // Anti-runaway bound, counted ONLY for the attributed turn and stored on
    // its queue entry. Counting before attribution — or in any structure keyed
    // by the caller-supplied turn_id — hands the runaway its own escape: a
    // burst of invented turn_ids drives the live turn's count out of a bounded
    // map and the cap resets forever. The entry is created at dispatch and
    // dropped at settlement, so the count lives exactly as long as the turn it
    // bounds, and nothing outside that turn can touch it.
    entry._streamCalls = (entry._streamCalls || 0) + 1;
    if (entry._streamCalls > STREAM_CALLS_PER_TURN_CAP) {
      // Two events per turn, not one per dropped call: a runaway would write
      // thousands of rows describing the same runaway, but a single event can't
      // tell a chatty turn that brushed the cap from one looping without end.
      // The second, at twice the cap, is what distinguishes them in the soak.
      if (entry._streamCalls === STREAM_CALLS_PER_TURN_CAP + 1
        || entry._streamCalls === STREAM_CALLS_PER_TURN_CAP * 2) {
        this._logEvent('stream-cap-exceeded', {
          turn_id: turnId,
          cap: STREAM_CALLS_PER_TURN_CAP,
          calls: entry._streamCalls,
        });
      }
      ack();
      return;
    }

    // Composing IS work, so push the idle ceiling out — but only that (the full
    // activity ladder would cancel a stop-grace; see the branch comment above).
    // Placed AFTER attribution and the cap: the idle ceiling is the backstop for
    // a wedged turn, so a snapshot that was dropped — foreign, or past the cap —
    // must not be able to hold that backstop open indefinitely.
    this._resetIdleCeilings();

    // Segmented fresh-spawn vs resumed: a resumed conversation carries
    // in-context evidence of the habit, so adoption there says nothing about
    // whether the prompt alone teaches it. The soak needs the two apart.
    this._logEvent('stream-seen', {
      turn_id: turnId,
      len: args.text.length,
      resumed: this._resumedSession === true,
    });
    this.emit('stream-chunk', args.text);
    ack();
  }

  /**
   * Resolve the turn and ledger entry that own a reply without changing the
   * model-supplied arguments. Fold remapping requires both an echoed fold id
   * and exactly one live pending id in consumed_turn_ids; every other shape
   * preserves the existing late/unknown reply behavior.
   */
  _resolveReplyAttribution(replyTurnId, consumedTurnIds) {
    const echoedTurnId = typeof replyTurnId === 'string' ? replyTurnId : null;
    let effectiveTurnId = echoedTurnId;
    let sourceEntry = echoedTurnId ? (this.inputLedger.get(echoedTurnId) || null) : null;
    let foldSource = null;

    if (sourceEntry
        && !this.pendingTurns.has(echoedTurnId)
        && (sourceEntry.source === 'autosteer' || sourceEntry.source === 'edit-fold')
        && Array.isArray(consumedTurnIds)
        && consumedTurnIds.includes(echoedTurnId)) {
      const pendingIds = new Set(
        consumedTurnIds.filter(id => typeof id === 'string' && this.pendingTurns.has(id)),
      );
      if (pendingIds.size === 1) {
        [effectiveTurnId] = pendingIds;
        foldSource = sourceEntry.source;
        sourceEntry = this.inputLedger.get(effectiveTurnId) || null;
      }
    }

    if (!sourceEntry && this.pendingTurns.size === 1) {
      const [[onlyTurnId]] = this.pendingTurns;
      sourceEntry = this.inputLedger.get(onlyTurnId) || null;
    }

    return { echoedTurnId, effectiveTurnId, sourceEntry, foldSource };
  }

  /**
   * Route a reply text to the pending turn it belongs to.
   *
   * @param {string} text
   * @param {string|undefined} replyTurnId — echoed from Claude's reply tool args
   * @param {boolean} interim — true for a status/progress reply (`interim:true`),
   *        which is NOT the turn's answer. A reply is FINAL by default (fail-safe).
   */
  _recordReplyForPendingTurn(text, replyTurnId, interim = false) {
    // 0.13 D2 (S5 tightening): a reply echoing a KNOWN ledgered turn_id that is
    // NOT the current pending is a LATE reply from an earlier cycle (post-
    // finalize tails, fireUserMessage cycles, ask wrap-ups). Pre-P3 the
    // ==1 fallback below bound it into whatever pending exists now — the live
    // misattribution path the design's §1.4 corollary names. Correlate it,
    // resolve its entry, and route it as already-delivered instead.
    if (replyTurnId && !this.pendingTurns.has(replyTurnId) && this.inputLedger.has(replyTurnId)) {
      const lEntry = this.inputLedger.get(replyTurnId);
      if (!interim) this._followUpAnswered(replyTurnId);
      this._ledgerTransition(replyTurnId, 'resolved');
      this._logEvent('cli-late-reply-correlated', { turn_id: replyTurnId, source: lEntry.source });
      if (!interim) this._creditFoldHost(replyTurnId, lEntry);
      this.emit('autonomous-assistant-message', {
        text,
        sessionId: this.claudeSessionId,
        backend: this.backend,
        alreadyDelivered: true,
      });
      return false;
    }
    let target = null;
    if (replyTurnId && this.pendingTurns.has(replyTurnId)) {
      // Canonical path: Claude echoed the turn_id we sent.
      target = this.pendingTurns.get(replyTurnId);
      target._turnId = replyTurnId;
    } else if (this.pendingTurns.size === 1) {
      // Single in-flight turn — unambiguous fallback.
      const [[onlyId, only]] = this.pendingTurns;
      target = only;
      target._turnId = onlyId;
      if (replyTurnId) {
        this.logger.warn?.(
          `[${this.label}] channels: reply turn_id=${replyTurnId} unknown but exactly 1 pending turn; routing to ${onlyId}`,
        );
      }
    } else if (this.pendingTurns.size > 1) {
      // Review F#3: multi-turn misattribution. Pre-fix this fell back to the
      // OLDEST pending turn, which cross-attributes Q2's answer to Q1's
      // source-msg whenever Claude omits turn_id (legitimate per the
      // inputSchema — `turn_id` is NOT in `required: [...]`). Q2 then hangs
      // until hardTimer (10 min) with no reply ever bound to it.
      //
      // Post-fix: DROP the orphan reply at the binding layer. The dispatcher
      // has ALREADY delivered the text to Telegram (the user sees it), so
      // dropping just means neither pending turn absorbs it spuriously.
      // Both pending turns then time out at their own quiet/hard timers with
      // no cross-attribution. Log + event so the orphan is visible in
      // forensics (we want to know if Claude is reliably echoing turn_id).
      const pendingIds = Array.from(this.pendingTurns.keys());
      this.logger.warn?.(
        `[${this.label}] channels: orphan reply has no/unknown turn_id ` +
        `(got ${JSON.stringify(replyTurnId)}); ${pendingIds.length} pending turns ` +
        `[${pendingIds.join(',')}]; dropping rather than misattributing (was: route to oldest)`,
      );
      this._logEvent('channels-orphan-reply-dropped', {
        reply_turn_id: replyTurnId || null,
        pending_count: pendingIds.length,
        pending_turn_ids: pendingIds,
        reply_len: text.length,
      });
      return false;
    }
    // No pending turns at all → emit canonical 'autonomous-assistant-message'
    // event so polygram's autonomous-msg path (sdk/callbacks.js
    // onAutonomousAssistantMessage handler) routes it correctly. This is what
    // ScheduleWakeup / unsolicited replies look like on channels. Matches
    // SdkProcess emit shape (lib/process/sdk-process.js:304).
    //
    // Review F#22: the dispatcher has ALREADY delivered this text to Telegram
    // (the reply tool call ran in _dispatchToolCall before this fired).
    // polygram's onAutonomousAssistantMessage handler is backend-agnostic and
    // would re-deliver via tg(sendMessage). Flag it so the handler skips the
    // second send. Mirrors F#2's in-turn `result.alreadyDelivered` pattern;
    // missing the autonomous path was a regression caught in production
    // (OUT 1148 + 1149 identical-text double-delivery, same timestamp).
    if (!target) {
      // No pending turn: the reply belongs to claude's current own cycle, so
      // a later API-error end of that cycle must not claim it went unanswered.
      if (!interim) this._followUpAnswered(null);
      this.emit('autonomous-assistant-message', {
        text,
        sessionId: this.claudeSessionId,
        backend: this.backend,
        alreadyDelivered: true,
      });
      return false;
    }

    target.replies.push(text);
    target.replyCount = (target.replyCount || 0) + 1;
    // A final answer in a query that also ran older prompts (claude merges
    // queued ones) answers their follow-ups too.
    if (!interim) this._clearFollowUpsThrough(target._promptId);
    // A status/progress reply (`interim:true`) is delivered but is NOT the turn's
    // answer — track it so the finalizer can tell an interim-only turn (a promise
    // like "give me a couple min") from a delivered result, and so the ceilings
    // keep extending it as still-working rather than resolving it as done.
    // docs/progress-is-not-turn-end-spec.md
    if (interim) target._interimReplyCount = (target._interimReplyCount || 0) + 1;

    if (this._sawHookStream) {
      // 0.13 D1: a delivered reply is ACTIVITY — rung 2 (activity-quiet) owns
      // the finalize; the reply-quiet window never arms on hooks-live sessions.
      // The chatty-claude cap (Review P1 #12) no longer instant-resolves a turn
      // claude may still be working (that was seam S1's third premature-finalize
      // trigger); past the cap, rung 2 + the ceilings govern — and a ceiling on
      // a replied turn now RESOLVES with its replies (see fireTimeout).
      if (target.replyCount === this.maxRepliesPerTurn) {
        this.logger.warn?.(
          `[${this.label}] cli: ${target.replyCount} replies in single turn — deferring to activity-quiet (cap=${this.maxRepliesPerTurn})`,
        );
        this._logEvent('cli-reply-cap-noted', { reply_count: target.replyCount });
      }
      this._noteActivity('reply');
      return true;
    }

    // ── Legacy (rung 3, hook stream never came up): pre-D1 path, byte-identical ──
    // Review F#13: each reply is "activity" — reset the idle ceiling so a
    // 15-min legit turn (PDF analysis, multi-file refactor) replying every
    // minute doesn't get killed at the 10-min wall-clock. The absoluteTimer
    // still bounds runaways at 30 min.
    if (target.hardTimer) {
      clearTimeout(target.hardTimer);
      target.hardTimer = setTimeout(
        () => target._fireTimeout?.('idle'),
        target._idleCeilingMs || this.turnTimeoutMs,
      );
    }
    // Review P1 #12: quiet-window resets forever when Claude streams chatty
    // progress replies (`reading…`, `analyzing…`) every ~1s → user sees 10min
    // hang. After N reply tool calls in a single turn, resolve immediately on
    // the NEXT reply without waiting for the quiet window. N defaults to 20
    // which is plenty for normal multi-message replies but caps runaway chains.
    if (target.quietTimer) clearTimeout(target.quietTimer);
    if (target.replyCount >= this.maxRepliesPerTurn) {
      // Skip the quiet-window — resolve right away with whatever we've got.
      this.logger.warn?.(
        `[${this.label}] channels: ${target.replyCount} replies in single turn — resolving immediately (cap=${this.maxRepliesPerTurn})`,
      );
      this._resolveTurn(target._turnId);
    } else {
      target.quietTimer = setTimeout(() => this._resolveTurn(target._turnId), this.turnQuietMs);
    }
    return true;
  }

  _markPendingToolCall(turnIds = []) {
    let matched = false;
    for (const tid of turnIds) {
      if (typeof tid !== 'string' || !tid) continue;
      const pending = this.pendingTurns.get(tid);
      if (pending) {
        pending._hadToolCall = true;
        matched = true;
      }
    }
    if (!matched && this.pendingTurns.size > 0) {
      // Unattributed tool dispatch: mark the sole live turn, or fail closed across all live turns.
      for (const pending of this.pendingTurns.values()) {
        pending._hadToolCall = true;
      }
    }
  }

  /**
   * A follow-up picked up inside a pending turn's query (its UserPromptSubmit
   * carries that turn's prompt_id) was folded into that turn. Remember the
   * turn so a final reply to the follow-up can be credited to it. A follow-up
   * claude runs as its own query gets a new prompt_id and no host.
   */
  _noteFoldHost(lEntry, promptId) {
    if (!promptId) return;
    const hosts = [];
    for (const [turnId, pending] of this.pendingTurns) {
      if (pending._promptId !== promptId) continue;
      hosts.push([turnId, pending]);
    }
    if (hosts.length === 0) return;
    for (const [turnId, host] of hosts) {
      if (!lEntry._foldCountedTurnIds?.has(turnId)) {
        host._foldedCount = (host._foldedCount || 0) + 1;
        (lEntry._foldCountedTurnIds ||= new Set()).add(turnId);
      }
    }
    if (
      hosts.length === 1
      && !lEntry.foldHostTurnId
      && (lEntry.source === 'autosteer' || lEntry.source === 'edit-fold')
    ) {
      lEntry.foldHostTurnId = hosts[0][0];
    }
  }

  /**
   * A final reply to a folded follow-up was delivered while its host turn is
   * still running. Claude often names only the follow-up in
   * consumed_turn_ids, so the reply stays attributed (and quoted) to the
   * follow-up, but the host must know its query already put a final answer
   * in the chat: otherwise Stop's closing text, usually a recap of that
   * answer, is sent again as a second message. Only delivery is affected;
   * the host still ends on its own Stop, and an API error still reports.
   */
  _creditFoldHost(replyTurnId, lEntry) {
    const hostId = lEntry.foldHostTurnId;
    const host = hostId ? this.pendingTurns.get(hostId) : null;
    if (!host || host._interruptRequested) return;
    host._foldReplyCredited = true;
    this._logEvent('cli-fold-reply-credited', {
      turn_id: hostId, reply_turn_id: replyTurnId, source: lEntry.source,
    });
  }

  // ─── 0.13 D2: InputLedger ──────────────────────────────────────────

  _ledgerAdd(turnId, { source, msgId = null, participantJid = null } = {}) {
    this.inputLedger.set(turnId, {
      turnId,
      source,
      msgId: msgId != null ? String(msgId) : null,
      // The source message's author JID, carried so a reply can quote it (WhatsApp
      // threading needs both the stanza id AND the participant). Null for backends /
      // callers that don't supply one — the quote is then simply omitted downstream.
      participantJid: participantJid != null ? String(participantJid) : null,
      chatId: this.chatId,
      writtenAt: Date.now(),
      state: 'written',
      _dropTimer: null,
      _watchdogTimer: null,
      _rewritten: false,
    });
    // Bounded: prune terminal entries first, then the oldest.
    if (this.inputLedger.size > INPUT_LEDGER_CAP) {
      let victim = null;
      for (const [id, e] of this.inputLedger) {
        if (e.state !== 'written' && e.state !== 'seen') { victim = id; break; }
        if (!victim) victim = id;
      }
      if (victim) this._ledgerDelete(victim);
    }
  }

  _ledgerDelete(turnId) {
    const e = this.inputLedger.get(turnId);
    if (!e) return;
    if (e._dropTimer) clearTimeout(e._dropTimer);
    if (e._watchdogTimer) clearTimeout(e._watchdogTimer);
    this.inputLedger.delete(turnId);
  }

  /** Transition + cancel the entry's timers (a seen/resolved entry can never drop or re-write). */
  _ledgerTransition(turnId, state) {
    const e = this.inputLedger.get(turnId);
    if (!e) return;
    e.state = state;
    if (e._dropTimer) { clearTimeout(e._dropTimer); e._dropTimer = null; }
    if (e._watchdogTimer) { clearTimeout(e._watchdogTimer); e._watchdogTimer = null; }
  }

  /** A reply carried consumed_turn_ids — acknowledge every known input id. */
  _ledgerAckConsumed(ids) {
    this._lastAckFieldAt = Date.now();
    for (const id of ids) {
      const e = this.inputLedger.get(id);
      if (e && e.state !== 'resolved') {
        this._ledgerTransition(id, 'resolved');
        this._logEvent('cli-input-acked', { turn_id: id, source: e.source });
      }
      // Consumption prevents drop recovery even when a sibling turn owns the
      // reply. Successful final-answer delivery is recorded separately because
      // an interim status or an unsuccessful send can also acknowledge input.
      const pending = this.pendingTurns.get(id);
      if (pending) {
        pending._consumedAcked = true;
        // The consuming answer may already have delivered; recheck eligibility.
        this._armActivityQuiet(id, pending);
      }
    }
  }

  /** Record text only after the dispatcher confirms that the consuming reply arrived. */
  _recordConsumedReplyDelivery(ids, consumingText, interim = false) {
    if (!Array.isArray(ids) || typeof consumingText !== 'string') return;
    if (!interim && consumingText.trim().length > 0) {
      for (const id of new Set(ids)) this._followUpAnswered(id);
    }
    for (const id of new Set(ids)) {
      const pending = this.pendingTurns.get(id);
      if (pending && consumingText.length > (pending._consumedByText?.length || 0)) {
        pending._consumedByText = consumingText;
      }
      if (pending && !interim && consumingText.trim().length > 0) {
        pending._consumedFinalReplyDelivered = true;
        this._armActivityQuiet(id, pending);
      }
    }
  }

  /** Keep turn finalization behind the outcome of a consuming reply dispatch. */
  _beginReplyDeliveries(ids) {
    if (!Array.isArray(ids)) return [];
    const tracked = [];
    for (const turnId of new Set(ids)) {
      const pending = this.pendingTurns.get(turnId);
      if (!pending) continue;
      pending._replyDeliveriesInFlight = (pending._replyDeliveriesInFlight || 0) + 1;
      tracked.push({ turnId, pending });
    }
    return tracked;
  }

  _finishReplyDeliveries(tracked) {
    for (const { turnId, pending } of tracked) {
      pending._replyDeliveriesInFlight = Math.max(
        0,
        (pending._replyDeliveriesInFlight || 0) - 1,
      );
      if (pending._replyDeliveriesInFlight > 0 || this.pendingTurns.get(turnId) !== pending) {
        continue;
      }
      // The turn's query already ended in an API error: that, not a finalize
      // or timeout queued while the reply was in flight, decides the outcome.
      if (pending._apiError) {
        const apiError = pending._apiError;
        const unlisted = pending._apiErrorUnlisted;
        pending._apiError = null;
        pending._finalizeAfterReplyDelivery = false;
        pending._timeoutAfterReplyDelivery = null;
        this._settleTurnApiError(turnId, pending, apiError, unlisted);
        continue;
      }
      if (pending._finalizeAfterReplyDelivery) {
        pending._finalizeAfterReplyDelivery = false;
        pending._timeoutAfterReplyDelivery = null;
        this._finalizeTurn(turnId);
      } else if (pending._timeoutAfterReplyDelivery) {
        const deferred = pending._timeoutAfterReplyDelivery;
        pending._timeoutAfterReplyDelivery = null;
        pending._fireTimeout?.(deferred.reason, deferred.probeResult);
      }
    }
  }

  _clearLedgerTimers() {
    for (const e of this.inputLedger.values()) {
      if (e._dropTimer) { clearTimeout(e._dropTimer); e._dropTimer = null; }
      if (e._watchdogTimer) { clearTimeout(e._watchdogTimer); e._watchdogTimer = null; }
    }
  }

  /**
   * D2 drop detection, armed at every cycle end for non-primary entries still
   * 'written'. The confirm window exists because a non-folded inject legally
   * queues claude-side and is picked up as the NEXT cycle (its UPS then
   * cancels this); only entries nobody ever picked up or acknowledged drop.
   */
  _armDropConfirmSweep() {
    for (const [id, entry] of this.inputLedger) {
      if (entry.state !== 'written') continue;
      if (entry.source === 'primary') continue;   // pending lifecycle + delivery watchdog govern primaries
      if (entry._dropTimer) continue;
      entry._dropTimer = setTimeout(() => this._dropConfirmFire(id), this.dropConfirmMs);
      entry._dropTimer.unref?.();
    }
  }

  _dropConfirmFire(turnId) {
    const entry = this.inputLedger.get(turnId);
    if (!entry || entry.state !== 'written') return;
    entry._dropTimer = null;
    // System/anonymous pushes are never auto-redelivered — resolve quietly.
    if (entry.source === 'system' || entry.source === 'inject') {
      this._ledgerTransition(turnId, 'resolved');
      this._logEvent('cli-input-unconfirmed', { turn_id: turnId, source: entry.source });
      return;
    }
    // Supersession: the user re-sent / moved on — a newer primary was picked
    // up after this entry was written. Redelivering the stale one would
    // double-answer the same intent.
    for (const e of this.inputLedger.values()) {
      if (e.source === 'primary' && e.writtenAt > entry.writtenAt
          && (e.state === 'seen' || e.state === 'resolved')) {
        this._ledgerTransition(turnId, 'superseded');
        this._logEvent('input-superseded', { turn_id: turnId, msg_id: entry.msgId });
        return;
      }
    }
    // Contract discriminator: if NO reply since this entry carried the
    // consumed_turn_ids field, the model ignored the contract this cycle — a
    // fold is then indistinguishable from a drop, and redelivering folds
    // double-answers the COMMON case (the inversion that killed the A1 spec).
    // Park as fold-suspected (telemetry; the soak's anomaly signal).
    if (!(this._lastAckFieldAt >= entry.writtenAt)) {   // >= : same-ms ack still proves the contract mode
      this._ledgerTransition(turnId, 'fold-suspected');
      this._logEvent('input-fold-suspected', { turn_id: turnId, msg_id: entry.msgId, source: entry.source });
      return;
    }
    this._ledgerTransition(turnId, 'dropped');
    this._logEvent('input-dropped', { turn_id: turnId, msg_id: entry.msgId, source: entry.source });
    this.emit('input-dropped', {
      turnId, msgId: entry.msgId, chatId: entry.chatId, source: entry.source,
    });
  }

  /**
   * D2 primary-delivery watchdog (KI-drop's missing half — the channel-bind
   * race drops a user_msg before claude's subscription is live). Fire logic:
   *   - entry seen / turn settled → done (timer was already cancelled).
   *   - ANY session activity since dispatch (hooks, pane heartbeat, bridge
   *     tool calls) → claude is busy (likely a foreign cycle; the queued
   *     pickup is legitimately deferred) → extend, NEVER re-write (round-2
   *     panel: re-writes against a busy session double-prompt it).
   *   - total silence → ONE re-write of the SAME envelope (idempotent:
   *     never seen + zero activity ⇒ claude never had it — the rc.25
   *     argument, properly scoped); still silence after that → bridge
   *     teardown onto the existing bridge-disconnected recovery path.
   */
  _armDeliveryWatchdog(turnId, pending) {
    const entry = this.inputLedger.get(turnId);
    if (!entry) return;
    entry._watchdogTimer = setTimeout(() => this._deliveryWatchdogFire(turnId, pending), this.deliveryWatchdogMs);
    entry._watchdogTimer.unref?.();
  }

  _deliveryWatchdogFire(turnId, pending) {
    const entry = this.inputLedger.get(turnId);
    if (!entry || entry.state !== 'written') return;
    if (!this.pendingTurns.has(turnId)) return;       // settled some other way
    entry._watchdogTimer = null;
    const activitySince = Math.max(this._lastActivityAt, this._lastHookEventAt) >= entry.writtenAt
      && Math.max(this._lastActivityAt, this._lastHookEventAt) > 0;
    if (activitySince) {
      this._armDeliveryWatchdog(turnId, pending);     // busy — extend the window
      return;
    }
    if (!entry._rewritten) {
      entry._rewritten = true;
      this._logEvent('cli-delivery-rewrite', { turn_id: turnId });
      if (pending._userMsgPayload) this._writeToBridge(pending._userMsgPayload);
      this._armDeliveryWatchdog(turnId, pending);
      return;
    }
    this._logEvent('cli-delivery-watchdog-escalate', { turn_id: turnId });
    if (this.bridgeServer?.destroyConnection) this.bridgeServer.destroyConnection();
  }

  /**
   * 0.13 D1: note same-session activity — the heartbeat of the finalizer ladder
   * (docs/0.13-channels-lifecycle-design.md §3 D1). Supersedes the 0.12
   * `_extendQuietOnToolActivity` (the WA-topic point fix): instead of pushing a
   * 2s reply-quiet window around, activity now drives three things per pending:
   *
   *   1. The idle ceiling resets (pre-D1 semantics preserved — a long
   *      tool-heavy turn isn't idle-killed).
   *   2. HOOKS-LIVE sessions: an attributed-Stop grace in flight is CANCELLED —
   *      Stop arrives via the ndjson tail with 250ms–5s lag, so a foreign
   *      cycle's lagged Stop can land after this turn's fast first pickup;
   *      activity proves claude is still working and the Stop was stale. The
   *      legacy reply-quiet timer (rung 3) is likewise superseded the moment
   *      hooks go live mid-turn. The activity-quiet window (rung 2) re-arms.
   *   3. HOOK-NEVER-ALIVE sessions (rung 3): the pre-D1 reply-quiet re-arm,
   *      byte-identical.
   *
   * Callers: every hook event except Stop and StopFailure, the pane "esc to interrupt"
   * thinking heartbeat, bridge tool calls, delivered replies, the question
   * keep-alive, and question answers.
   */
  _noteActivity(source = 'activity') {
    this._lastActivityAt = Date.now();
    // Idle ceiling: activity IS activity.
    this._resetIdleCeilings();
    for (const [turnId, pending] of this.pendingTurns) {
      if (this._sawHookStream) {
        if (pending._stopGracePending) this._cancelStopGrace(turnId, pending, source);
        if (pending.quietTimer) { clearTimeout(pending.quietTimer); pending.quietTimer = null; }
        this._armActivityQuiet(turnId, pending);
      } else if (pending._stopGracePending) {
        // Legacy grace (resolveTurn's wait-for-Stop) — never revived/cancelled
        // by activity; identical to pre-D1.
        continue;
      } else if (pending.quietTimer) {
        clearTimeout(pending.quietTimer);
        pending.quietTimer = setTimeout(() => this._resolveTurn(turnId), this.turnQuietMs);
      }
    }
  }

  /**
   * Push every pending turn's idle ceiling out. The narrow half of
   * `_noteActivity` — proof the agent is working, with none of the finalizer
   * consequences (stop-grace cancellation, quiet-window re-arm). Callers that
   * only know "still working" and must not touch turn resolution use this.
   */
  _resetIdleCeilings() {
    for (const [, pending] of this.pendingTurns) {
      if (!pending.hardTimer) continue;
      clearTimeout(pending.hardTimer);
      pending.hardTimer = setTimeout(
        () => pending._fireTimeout?.('idle'),
        pending._idleCeilingMs || this.turnTimeoutMs,
      );
    }
  }

  /**
   * Is this turn eligible for the rung-2 activity-quiet finalize? Eligible when the
   * answer is already captured where a finalize can deliver it:
   *   - a delivered FINAL reply (it went out incrementally), OR
   *   - seen + consumed-acked with a successfully delivered final consuming reply
   *     (the answer rode a sibling turn_id), OR
   *   - an attributed Stop captured the answer AND no work hook has fired since
   *     (_workHookSeq unchanged from the capture) — i.e. claude is genuinely done,
   *     not resumed into more work. A reply-less turn's only finalizer is its Stop grace;
   *     when a pane-thinking heartbeat cancels that grace (the turn's own residual
   *     "esc to interrupt"), this is the backstop that still delivers the captured
   *     last_assistant_message instead of orphaning to the idle ceiling. The
   *     hook-recency check withdraws eligibility the moment claude resumes (a resume
   *     emits PreToolUse/etc. that increments _workHookSeq past the capture), so a
   *     stale early Stop can't finalize over a still-working turn — that also covers
   *     an in-flight sub-agent, which emits work hooks after any boundary Stop.
   * An interim-only turn with no captured answer stays ineligible (it must keep working).
   */
  _activityQuietEligible(pending) {
    if (this._turnHasFinalReply(pending)) return true;
    if (this._turnHasConsumedFinalReply(pending)) return true;
    if (pending._stopHookData
        && (this._workHookSeq || 0) === (pending._stopHookDataSeq || 0)) return true;
    return false;
  }

  /**
   * D1 rung 2: arm/refresh the activity-quiet finalize for one pending.
   * Preconditions: hooks live, the answer is captured (see _activityQuietEligible),
   * no open question (waiting-on-user suspends the clock — claude is legitimately
   * silent), and no rung-1 grace in flight.
   */
  _armActivityQuiet(turnId, pending) {
    if (!this._sawHookStream) return;
    if (!this._activityQuietEligible(pending)) return;
    if (this._openQuestions.size > 0) return;
    if (pending._stopGracePending) return;
    if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);
    pending._activityQuietTimer = setTimeout(() => this._activityQuietFinalize(turnId), this.activityQuietMs);
    pending._activityQuietTimer.unref?.();
  }

  /** D1: suspend rung 2 for all pendings (an `ask` just opened — waiting on the user). */
  _suspendActivityQuiet() {
    for (const [, pending] of this.pendingTurns) {
      if (pending._activityQuietTimer) {
        clearTimeout(pending._activityQuietTimer);
        pending._activityQuietTimer = null;
      }
    }
  }

  /**
   * D1 rung 2 fire: the whole activity surface (hooks + pane heartbeat + bridge
   * tool calls) has been quiet for activityQuietMs and the answer is captured (a
   * delivered reply, a consumed-ack, or an attributed Stop — see
   * _activityQuietEligible). The tail is over (Stop was lost, foreign, the hook
   * stream died mid-session, or — the no-reply case — the Stop grace was cancelled
   * by a pane-thinking heartbeat racing the Stop's own residual streaming hint).
   */
  _activityQuietFinalize(turnId) {
    const pending = this.pendingTurns.get(turnId);
    if (!pending) return;
    if (pending._stopGracePending) return;
    if (this._openQuestions.size > 0) return;          // re-check at fire time
    if (!this._activityQuietEligible(pending)) return;
    const consumedAcked = pending.seen === true && pending._consumedAcked === true;
    const lastHookAgeMs = this._lastHookEventAt ? Date.now() - this._lastHookEventAt : null;
    this._logEvent('cli-activity-quiet-finalize', {
      turn_id: turnId,
      reply_count: pending.replies.length,
      consumed_acked: consumedAcked,
      last_hook_age_ms: lastHookAgeMs,
      had_stop: !!pending._stopHookData,
    });
    // The no-reply rescue: a reply-less, not-consumed-acked turn finalizing here
    // qualified ONLY via its captured Stop — i.e. it would have orphaned to the idle
    // ceiling before this backstop existed. Distinct event so the soak can count it.
    if (!this._turnHasFinalReply(pending) && !consumedAcked) {
      this._logEvent('cli-noreply-stop-rescued', {
        turn_id: turnId,
        last_hook_age_ms: lastHookAgeMs,
        text_len: (pending._stopHookData?.lastAssistantMessage || '').length,
      });
    }
    if (lastHookAgeMs != null && lastHookAgeMs >= this.activityQuietMs) {
      // A previously-live hook stream went quiet enough that rung 2 (not an
      // attributed Stop) ended the turn — the soak's mid-session-death signal.
      this._logEvent('cli-hook-stream-stalled', { turn_id: turnId, last_hook_age_ms: lastHookAgeMs });
    }
    this._finalizeTurn(turnId);
  }

  /**
   * Capture a Stop hook's data on a pending, recording the work-hook count AT capture.
   * The rung-2 no-reply backstop (_activityQuietEligible) compares the live _workHookSeq
   * against this snapshot to tell "claude is done" (no work hook since the Stop) from
   * "claude resumed" (a later work hook bumped the count). A monotonic counter — not a
   * timestamp — so a Stop and a resume hook landing in the same millisecond still differ.
   */
  _captureStopHookData(pending, info) {
    pending._stopHookData = info;
    pending._stopHookDataSeq = this._workHookSeq || 0;
  }

  /**
   * D1 rung 1: an attributed Stop (the pending was `seen` at pickup, or has
   * ≥1 turn_id-bound reply) finalizes through a short grace that any
   * subsequent same-session activity cancels (see _noteActivity #2).
   */
  _beginAttributedStopGrace(turnId, pending, info) {
    this._captureStopHookData(pending, info);
    pending._stopGracePending = true;
    if (pending._activityQuietTimer) {
      clearTimeout(pending._activityQuietTimer);
      pending._activityQuietTimer = null;
    }
    const fire = () => {
      pending._stopGraceTimer = null;
      // Don't finalize a turn while a sub-agent is provably still in flight — a Stop
      // that fired at a sub-agent boundary (or during a quiet sub-agent stretch)
      // would otherwise CLEAR THE REACTION and end the turn mid-work, with the result
      // arriving later as a detached cycle. Defer: keep the turn (and its 👾 reaction,
      // held by B3) alive and re-check. Single-pending only — _pendingSubagentStarts
      // is proc-wide, so don't cross-attribute. The idle/absolute ceilings are
      // untouched (we don't reset them), so a lost SubagentStop can't hang — the
      // ceiling backstops it. docs/progress-is-not-turn-end-spec.md
      if (this.pendingTurns.has(turnId)
          && this.pendingTurns.size === 1
          && (this._pendingSubagentStarts?.length || 0) > 0) {
        if (!pending._stopGraceDeferred) {
          pending._stopGraceDeferred = true;
          this._logEvent('cli-stop-grace-deferred-subagent', {
            turn_id: turnId, in_flight: this._pendingSubagentStarts.length,
            session_id: this.claudeSessionId,
          });
        }
        pending._stopGracePending = true;
        pending._stopGraceTimer = setTimeout(fire, this.stopGraceMs);
        pending._stopGraceTimer.unref?.();
        return;
      }
      pending._stopGracePending = false;
      this._logEvent('cli-turn-resolved-by-stop', {
        turn_id: turnId,
        reply_count: pending.replies?.length || 0,
        via_text_fallback: (pending.replies?.length || 0) === 0,
        attributed: pending.seen === true ? 'seen' : 'reply-bound',
        deferred_for_subagent: pending._stopGraceDeferred === true,
        session_id: this.claudeSessionId,
      });
      this._finalizeTurn(turnId);
    };
    pending._stopGraceTimer = setTimeout(fire, this.stopGraceMs);
    pending._stopGraceTimer.unref?.();
  }

  /** D1: cancel a stop-grace (rung 1 stale-Stop, or a superseded legacy grace). */
  _cancelStopGrace(turnId, pending, source) {
    if (pending._stopGraceTimer) { clearTimeout(pending._stopGraceTimer); pending._stopGraceTimer = null; }
    if (pending._onStop) { this.off('stop-hook', pending._onStop); pending._onStop = null; }
    pending._stopGracePending = false;
    this._logEvent('cli-stop-grace-cancelled', { turn_id: turnId, source });
  }

  // 0.12 Phase 1.7 (Finding 0.1.A): two-step turn resolution.
  //   _resolveTurn — entry point called by channel-result OR quiet-window
  //                  expiry. Schedules a stopGraceMs window during which
  //                  we wait for the Stop hook to land, then calls
  //                  _finalizeTurn. If Stop's last_assistant_message is
  //                  non-empty AND the turn has no reply-tool text, we
  //                  use it as fallback (rc.41 H4 pattern from tmux).
  //   _finalizeTurn — synchronous finalize. Same body the old
  //                   _resolveTurn had; no behavior change.
  _resolveTurn(turnId) {
    const pending = this.pendingTurns.get(turnId);
    if (!pending) return;
    // Re-entrancy guard: a quiet-window expiry can fire alongside a Stop
    // hook; both call _resolveTurn. The second call no-ops.
    if (pending._stopGracePending) return;
    pending._stopGracePending = true;

    // 0.12 Phase 1.7: the turn is conceptually DONE — we're just waiting
    // for Stop hook to land for the text-fallback rescue. Cancel the
    // turn-timeout / quiet / absolute timers so they can't reject the
    // pending while we're in grace. The grace timer itself caps the
    // wait at stopGraceMs.
    if (pending.quietTimer)    { clearTimeout(pending.quietTimer);    pending.quietTimer = null; }
    if (pending.hardTimer)     { clearTimeout(pending.hardTimer);     pending.hardTimer = null; }
    if (pending.absoluteTimer) { clearTimeout(pending.absoluteTimer); pending.absoluteTimer = null; }

    const finalize = () => {
      this.off('stop-hook', onStop);
      pending._stopGracePending = false;
      this._finalizeTurn(turnId);
    };
    const onStop = (info) => {
      // Finding 0.12-M1: the Stop hook carries NO turn_id, and a single
      // global 'stop-hook' emission fires EVERY per-turn onStop listener.
      // When more than one turn is in stop-grace we cannot attribute this
      // Stop (or its last_assistant_message) to a specific turn — the
      // pre-fix code let one Stop finalize all grace-pending turns and
      // cross-attribute one turn's text to another (the exact class the
      // F#3 reply routing prevents). Mirror that drop-rather-than-
      // misattribute discipline: only consume the Stop when exactly ONE
      // turn is in grace; otherwise ignore it and let each turn finalize
      // on its own grace timer (each keeps its own reply text).
      let graceCount = 0;
      for (const p of this.pendingTurns.values()) if (p._stopGracePending) graceCount++;
      if (graceCount !== 1) return;
      this._captureStopHookData(pending, info);
      clearTimeout(pending._stopGraceTimer);
      pending._stopGraceTimer = null;
      finalize();
    };
    // L5: stash the closure so teardown paths that bypass Process.kill()'s
    // removeAllListeners (bridge-disconnect drain, resetSession) can off it.
    pending._onStop = onStop;
    pending._stopGraceTimer = setTimeout(finalize, this.stopGraceMs);
    // unref so a never-fired grace doesn't pin the event loop. In tests
    // where a CliProcess is created, send() is called, then the test
    // exits without explicitly killing the proc, the grace timer's
    // 2s wait would otherwise keep the node:test runner alive and
    // surface as "Promise resolution is still pending but the event
    // loop has already resolved" at the file-suite level. Production
    // never reaches this code path without a corresponding kill or
    // turn completion, so unref is safe.
    pending._stopGraceTimer.unref?.();
    this.on('stop-hook', onStop);
  }

  /**
   * Has this turn delivered a FINAL (non-interim) reply? A reply is final by
   * default; only `interim:true` status replies don't count. A turn whose only
   * output is a status promise has NOT delivered its answer. Used by the
   * finalizer and the absolute checkpoint so an interim-only turn is treated as
   * still-working (keep extending / deliver the produced result), not as done.
   */
  _turnHasFinalReply(pending) {
    return (pending?.replies?.length || 0) > (pending?._interimReplyCount || 0);
  }

  /** Consumption prevents dropped-input recovery; only a delivered answer permits completion. */
  _turnHasConsumedFinalReply(pending) {
    return pending.seen === true && pending._consumedAcked === true
      && pending._consumedFinalReplyDelivered === true;
  }

  /**
   * Compute the {text, alreadyDelivered} a resolving turn delivers, honoring the
   * interim-reply rules. Shared by BOTH resolve paths — `_finalizeTurn` (Stop /
   * activity-quiet) AND the `fireTimeout` ceiling-resolve — so neither drops the
   * produced answer of an interim-only turn. docs/progress-is-not-turn-end-spec.md
   *
   *   - a FINAL reply landed → its text was already delivered incrementally
   *     (polygram.js short-circuits) → alreadyDelivered.
   *   - zero replies → 0.12/0.13 Stop-fallback: deliver last_assistant_message
   *     unless a consuming sibling already carried it (consumed-ack).
   *   - interim-only (status promise, no final) → deliver the produced final answer
   *     (last_assistant_message) if it exists and is distinct from the status / a
   *     sibling's text; otherwise leave the status (nothing more to send).
   */
  _resolveTurnDelivery(pending, turnId) {
    const out = this._computeTurnDelivery(pending, turnId);
    // 0.17.8 characterize-first: the channels double-delivery (shumorobot Music,
    // 2026-06-28 — reply tool sent #2147, then the daemon re-sent result.text as
    // #2149) is a turn that resolved with alreadyDelivered=false despite a reply tool
    // delivery. Log the chosen branch + counts so the next occurrence pins WHY (the
    // leading hypothesis: an interrupted turn loses its recorded reply → the
    // zero-reply Stop-fallback re-delivers last_assistant_message).
    this._logEvent('cli-resolve-delivery', {
      turn_id: turnId, session_key: this.sessionKey, backend: this.backend,
      branch: out.branch,
      already_delivered: out.alreadyDelivered,
      reply_count: pending.replies.length,
      interim_count: pending._interimReplyCount || 0,
      has_stop_data: !!pending._stopHookData,
      text_len: (out.text || '').length,
    });
    return { text: out.text, alreadyDelivered: out.alreadyDelivered };
  }

  _computeTurnDelivery(pending, turnId) {
    const norm = (s) => (s || '').trim();
    const interimText = pending.replies.join('\n\n');
    const fallbackText = pending._stopHookData?.lastAssistantMessage || '';

    if (this._turnHasFinalReply(pending)) {
      return { text: interimText, alreadyDelivered: true, branch: 'final-reply' };
    }
    if (pending._foldReplyCredited === true && fallbackText) {
      // A folded follow-up's final reply already answered in this query; the
      // Stop text is its closing recap, not a missing answer.
      return { text: fallbackText, alreadyDelivered: true, branch: 'fold-reply-credited' };
    }
    if (pending.replies.length === 0) {
      // 0.12 Phase 1.7 fallback: no reply tool call landed — use the Stop hook's
      // last_assistant_message so the user isn't left with silence (rc.41 H4).
      const usedStopFallback = !!fallbackText;
      const text = usedStopFallback ? fallbackText : '';
      if (usedStopFallback) {
        this.logger.warn?.(`[${this.label}] cli: turn finalized via stop-hook fallback (no reply tool call); text_len=${text.length}`);
      }
      // A _consumedAcked turn is "already delivered" ONLY when the consuming sibling
      // reply actually carried THIS text — not merely an ack (prod 2026-06-13: a
      // "Researching now…" ack then the real answer as Stop-fallback was suppressed
      // and dropped for 5h20m). docs/0.13-consumed-ack-stop-fallback-drop-spec.md
      const consumedCoversFallback = !usedStopFallback || norm(text) === norm(pending._consumedByText);
      const alreadyDelivered = pending._consumedAcked === true && consumedCoversFallback;
      if (usedStopFallback && pending._consumedAcked === true && !consumedCoversFallback) {
        this.logger.warn?.(`[${this.label}] cli: consumed-ack did NOT cover the Stop-fallback answer — delivering rescued text (len=${text.length})`);
        this._logEvent('cli-consumed-ack-fallback-rescued', {
          turn_id: turnId, session_key: this.sessionKey, backend: this.backend,
          rescued_len: text.length, ack_len: norm(pending._consumedByText).length,
        });
      }
      return { text, alreadyDelivered, branch: 'zero-reply' };
    }
    // Interim-only: the turn delivered ONLY status/progress promises ("give me a
    // couple min") and never a final reply. If claude produced a substantive final
    // answer as its last assistant message — distinct from the status, and not text a
    // consuming sibling already delivered — DELIVER it (the status bubbles are already
    // on screen, so send the FINAL only). Else leave the status; don't re-deliver it.
    const interimRescue = !!fallbackText
      && norm(fallbackText) !== norm(interimText)
      && norm(fallbackText) !== norm(pending._consumedByText);
    if (interimRescue) {
      this.logger.warn?.(`[${this.label}] cli: interim-only turn — delivering the produced final answer the status promise didn't (len=${fallbackText.length})`);
      this._logEvent('cli-interim-only-final-rescued', {
        turn_id: turnId, session_key: this.sessionKey, backend: this.backend,
        rescued_len: fallbackText.length, interim_count: pending.replies.length,
      });
      return { text: fallbackText, alreadyDelivered: false, branch: 'interim-rescue' };
    }
    return { text: interimText, alreadyDelivered: true, branch: 'interim-noop' };
  }

  _finalizeTurn(turnId) {
    const pending = this.pendingTurns.get(turnId);
    if (!pending) return;
    if ((pending._replyDeliveriesInFlight || 0) > 0) {
      pending._finalizeAfterReplyDelivery = true;
      return;
    }
    this.pendingTurns.delete(turnId);
    // Review P1 #14: pop the matching pendingQueue entry too so downstream
    // pm callbacks (sdk/callbacks.js context lookup) see a clean queue.
    const qIdx = this.pendingQueue.findIndex(e => e.turnId === turnId);
    if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);
    if (pending.quietTimer) clearTimeout(pending.quietTimer);
    if (pending.hardTimer) clearTimeout(pending.hardTimer);
    if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
    if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer);
    if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);   // 0.13 D1
    if (pending._onStop) { this.off('stop-hook', pending._onStop); pending._onStop = null; }
    const { text, alreadyDelivered } = this._resolveTurnDelivery(pending, turnId);
    const duration = Date.now() - pending.startedAt;
    // Review AC4: cost=null + metrics-tokens=null signal "unmeasured-subscription"
    // (channels protocol doesn't expose per-turn cost or token breakdowns).
    // Downstream billing aggregations should SKIP null entries rather than
    // averaging them as $0. The plain 0 we used before caused channels traffic
    // to appear free in dashboards.
    const result = {
      text,
      // Review F#2: when claude used reply tool calls, the dispatcher ALREADY
      // delivered that text to Telegram incrementally — polygram.js must
      // short-circuit its deliverReplies branch or every turn delivers twice.
      // BUT a turn finalized via the Stop fallback (no reply tool calls — the
      // stuck-turn case) has delivered NOTHING; marking it alreadyDelivered
      // would resolve the turn silently and the user still sees nothing. So
      // only claim already-delivered when reply tool calls actually fired —
      // or when claude ACKED consuming this turn in a sibling reply
      // (consumed_turn_ids; the fold-id-echo case) AND that sibling actually
      // delivered this text — re-sending the Stop fallback there would
      // duplicate. A consumed-ack whose ack did NOT carry the Stop-fallback
      // answer must still deliver (see consumedCoversFallback above).
      alreadyDelivered,
      sessionId: this.claudeSessionId,
      cost: null,             // Channels protocol doesn't expose per-turn cost
      duration,
      error: null,
      metrics: {
        inputTokens: null,
        outputTokens: null,
        cacheCreationTokens: null,
        cacheReadTokens: null,
        numAssistantMessages: pending.replies.length,
        numToolUses: null,
        resultSubtype: 'success',
      },
    };
    this.inFlight = this.pendingTurns.size > 0;
    // 0.13 D2: the finalized cycle resolves its own ledger entry; any
    // non-primary entries still 'written' enter the drop-confirm window
    // (a late next-cycle pickup or ack cancels; otherwise dropped /
    // fold-suspected / superseded — see _dropConfirmFire).
    this._ledgerTransition(turnId, 'resolved');
    this._armDropConfirmSweep();
    pending.resolve(result);
    this.emit('result', { subtype: 'success' }, { streamText: text });
    this.emit('idle');
    // File-send staging auto-purge (your choice — no "claude must delete").
    // Once the LAST turn settles, wipe the staging dir's contents so files
    // claude copied in to send don't accumulate on disk across turns. Only
    // when fully idle, so a file staged for a still-pending concurrent turn
    // isn't yanked mid-send.
    if (this.pendingTurns.size === 0) {
      this._purgeStagingDir();
      // B3: fully idle — drop any in-flight sub-agent bookkeeping so a lost
      // SubagentStop can't leak a stale count (a stuck "working" hold) into the
      // next turn. Safe only when no turn is pending (it's proc-wide state).
      this._pendingSubagentStarts = [];
    }
  }

  /**
   * A final answer was delivered in a query that is still running: its
   * follow-ups are no longer waiting, though the query may still end in an
   * API error. Keep the prompts open (the consumer still ends the cycle's
   * visuals) and drop their messages to answer. claude answers a merged query
   * as a whole, so this clears the answered follow-up's prompt and every older
   * open one. `turnId` names the follow-up the reply was bound to; null means a
   * reply with no turn of ours to bind to, which belongs to claude's current
   * query — every open prompt. A delivered reply is recorded before claude's
   * reply tool returns, so the next query's prompts are not open yet.
   */
  _followUpAnswered(turnId) {
    let through = null;
    for (const [id, entry] of this._openPrompts) {
      if (turnId == null || entry.followUps.some((f) => f.turnId === turnId)) through = id;
    }
    this._clearFollowUpsThrough(through);
  }

  /** Clear the follow-ups of `promptId` and of every older open prompt. */
  _clearFollowUpsThrough(promptId) {
    if (promptId == null || !this._openPrompts.has(promptId)) return;
    for (const [id, entry] of this._openPrompts) {
      entry.followUps = [];
      if (id === promptId) break;
    }
  }

  /**
   * The query of `promptId` ended: close that prompt and every older open
   * one (prompts queued behind a query run as one query, ended under the last
   * prompt_id only). Returns the closed [promptId, entry] pairs, oldest first;
   * nothing is closed when `promptId` is not open.
   */
  _closePromptsThrough(promptId) {
    if (!promptId || !this._openPrompts.has(promptId)) return [];
    const closed = [];
    for (const [id, entry] of this._openPrompts) {
      closed.push([id, entry]);
      if (id === promptId) break;
    }
    for (const [id] of closed) this._openPrompts.delete(id);
    return closed;
  }

  /**
   * A main-thread StopFailure: the query identified by `ev.promptId` ended in
   * an API error after claude's own retries. That query ran its own prompt
   * and every older prompt still open (claude runs prompts queued behind a
   * query as one query, ended under the last prompt_id). Settle the pending
   * turns that ran in it; if it also ran cycles of claude's own (a follow-up
   * that runs after a failed turn, a wakeup), tell the consumer once, naming
   * every follow-up message those cycles still owe an answer.
   *
   * Attribution is by prompt_id only, and only ever reaches back (older
   * prompts), never forward: Stop's looser rule (the single seen pending)
   * would let a lagged failure of an earlier query fail a turn that is
   * running fine; without a prompt_id the ceilings stay the backstop.
   */
  _handleStopFailure(ev) {
    const apiError = ev.apiError || 'unknown';
    // A class the pinned CLI does not define arrives as 'unknown'; flag it so a
    // CLI bump that adds classes is visible in telemetry.
    const unlisted = ev.apiErrorUnlisted === true || undefined;
    if (this.closed || this._bridgeDisconnecting) {
      this._logEvent('cli-stop-failure-ignored', {
        reason: this.closed ? 'closed' : 'bridge-disconnecting',
        api_error_code: apiError,
      });
      return;
    }
    const promptId = ev.promptId;
    if (!promptId) {
      this._logEvent('cli-stop-failure-unattributed', {
        reason: 'no-prompt-id',
        api_error_code: apiError,
        api_error_unlisted: unlisted,
        pending_count: this.pendingTurns.size,
      });
      return;
    }

    // Closing first makes a duplicated or late line for these prompts a no-op.
    const closed = this._closePromptsThrough(promptId);
    const prompts = new Set([promptId, ...closed.map(([id]) => id)]);
    const matched = [];
    for (const [turnId, pending] of this.pendingTurns) {
      if (pending._promptId != null && prompts.has(pending._promptId)) matched.push([turnId, pending]);
    }
    for (const [turnId, pending] of matched) {
      // An earlier settle's synchronous listeners may have torn things down.
      if (this.pendingTurns.get(turnId) !== pending) continue;
      // A /stop is already resolving this turn; its resolution stands.
      if (pending._interruptRequested) {
        this._logEvent('cli-stop-failure-during-interrupt', {
          turn_id: turnId,
          api_error_code: apiError,
        });
        continue;
      }
      this._settleTurnApiError(turnId, pending, apiError, unlisted);
    }

    // Prompts no settled-through turn answers: claude's own cycles, and turn
    // prompts that picked up a follow-up after their turn settled.
    const ownCycles = closed.filter(([, entry]) => !entry.turnOwned || entry.followUps.length > 0);
    if (ownCycles.length === 0) {
      // Only turns of ours ran in this query (settled above, or already
      // settled earlier: a late failure of a turn that timed out), or its
      // prompt is no longer open (a duplicated line).
      if (matched.length === 0) {
        this._logEvent('cli-stop-failure-unattributed', {
          reason: 'no-matching-pending',
          api_error_code: apiError,
          api_error_unlisted: unlisted,
          pending_count: this.pendingTurns.size,
          closed_prompt_count: closed.length,
        });
      }
      return;
    }
    const anchorMsgIds = [...new Set(ownCycles.flatMap(([, entry]) => entry.followUps.map((f) => f.msgId)))];
    this._logEvent('cli-stop-failure-unattributed', {
      reason: 'own-cycle',
      api_error_code: apiError,
      api_error_unlisted: unlisted,
      pending_count: this.pendingTurns.size,
      closed_prompt_count: closed.length,
      anchor_msg_ids: anchorMsgIds.length > 0 ? anchorMsgIds : undefined,
    });
    this.emit('api-error', {
      apiError,
      anchorMsgIds,
      sessionId: this.claudeSessionId,
      backend: this.backend,
    });
  }

  /**
   * Settle one pending turn whose query ended in an API error.
   *
   *   - a reply is still being delivered → decide once it settles (the reply
   *     may be the answer); the API error then takes precedence over any
   *     finalize or timeout that queued up meanwhile.
   *   - a final answer was delivered → the user has it: resolve as answered,
   *     as a ceiling resolves a turn with a delivered final answer.
   *   - otherwise (nothing, or only interim status replies) → reject now with
   *     CLAUDE_API_ERROR, or AUTH_DISABLED for an org that disabled
   *     subscription access (the same error the pane detector raises, so the
   *     operator-only handling of that case is kept).
   */
  _settleTurnApiError(turnId, pending, apiError, unlisted = undefined) {
    if ((pending._replyDeliveriesInFlight || 0) > 0) {
      pending._apiError = apiError;
      pending._apiErrorUnlisted = unlisted;
      if (pending._stopGraceTimer) { clearTimeout(pending._stopGraceTimer); pending._stopGraceTimer = null; }
      if (pending._onStop) { this.off('stop-hook', pending._onStop); pending._onStop = null; }
      pending._stopGracePending = false;
      if (pending._activityQuietTimer) { clearTimeout(pending._activityQuietTimer); pending._activityQuietTimer = null; }
      this._logEvent('cli-turn-api-error', {
        turn_id: turnId, api_error_code: apiError, deferred: true,
      });
      return;
    }

    if (this._turnHasFinalReply(pending) || this._turnHasConsumedFinalReply(pending)) {
      this._logEvent('cli-turn-api-error', {
        turn_id: turnId, api_error_code: apiError, api_error_unlisted: unlisted, delivered: true,
        reply_count: pending.replies.length,
      });
      // This query ended without a Stop, so any captured Stop text belongs to
      // another cycle and must not be delivered as this turn's answer.
      pending._stopHookData = null;
      this._finalizeTurn(turnId);
      return;
    }

    this.pendingTurns.delete(turnId);
    const qIdx = this.pendingQueue.findIndex(e => e.turnId === turnId);
    if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);
    if (pending.quietTimer) clearTimeout(pending.quietTimer);
    if (pending.hardTimer) clearTimeout(pending.hardTimer);
    if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
    if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer);
    if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);
    if (pending._onStop) { this.off('stop-hook', pending._onStop); pending._onStop = null; }
    pending._stopGracePending = false;
    this.inFlight = this.pendingTurns.size > 0;
    this._ledgerTransition(turnId, 'resolved');
    // As at any cycle end: follow-ups still 'written' enter the drop-confirm
    // window, so one claude never picks up is redelivered instead of lost.
    this._armDropConfirmSweep();
    const authDisabled = apiError === 'oauth_org_not_allowed';
    this._logEvent('cli-turn-api-error', {
      turn_id: turnId, api_error_code: apiError, api_error_unlisted: unlisted, delivered: false,
      reply_count: pending.replies.length,
      duration_ms: Date.now() - pending.startedAt,
    });
    if (this.pendingTurns.size === 0) {
      this._purgeStagingDir();
      this._pendingSubagentStarts = [];
    }
    let err;
    if (authDisabled) {
      err = authDisabledError();
    } else {
      // The class rides on err.apiError only: a consumer that classifies by
      // message text must not read 'server_error' or 'rate_limit' in it.
      err = new Error('Claude ended this turn with an API error');
      err.code = 'CLAUDE_API_ERROR';
      err.apiError = apiError;
    }
    attachReplaySafety(err, pending);
    // Reject BEFORE emitting: the turn's ceilings are already cleared, so a
    // throwing listener must not be able to leave it pending forever.
    try { pending.reject(err); } catch {}
    this.emit('idle');
    if (authDisabled) {
      this._logEvent('cli-auth-disabled-detected', { drained_pendings: 1, source: 'stop-failure' });
      this.emit('auth-disabled-detected', {
        sessionId: this.claudeSessionId,
        backend: this.backend,
        drainedPendings: 1,
      });
    }
  }

  /**
   * Empty the per-session file-send staging dir (keep the dir itself).
   * Best-effort; never throws. Called when the session goes idle and on kill.
   */
  _purgeStagingDir() {
    if (!this.attachmentStagingDir) return;
    let entries;
    try { entries = fs.readdirSync(this.attachmentStagingDir); }
    catch { return; }
    for (const name of entries) {
      try { fs.rmSync(path.join(this.attachmentStagingDir, name), { recursive: true, force: true }); }
      catch { /* best-effort */ }
    }
  }

  // ─── public Process API ──────────────────────────────────────────

  async send(prompt, opts = {}) {
    if (this._bridgeDisconnecting) {
      throw await this._bridgeDisconnectErrorPromise;
    }
    if (this.closed) {
      // Parity P21: PROCESS_CLOSED code for cross-backend symmetry.
      const err = new Error('CliProcess: send on closed instance');
      err.code = 'PROCESS_CLOSED';
      throw err;
    }
    if (!this.bridgeReady) throw new Error('CliProcess: bridge not ready');
    if (typeof prompt !== 'string') throw new TypeError('CliProcess.send: prompt must be string');

    // Parity P2 + P14: queueCap enforcement. Same cap as SDK/tmux (50).
    // Drop oldest pending and emit 'queue-drop' so observers see overflow,
    // mirroring sdk-process.js:594 + tmux-process.js:3176.
    if (this.pendingTurns.size >= this.queueCap) {
      const [oldestId, oldest] = this.pendingTurns.entries().next().value;
      this.pendingTurns.delete(oldestId);
      const qIdx = this.pendingQueue.findIndex(e => e.turnId === oldestId);
      if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);
      if (oldest.quietTimer) clearTimeout(oldest.quietTimer);
      if (oldest.hardTimer) clearTimeout(oldest.hardTimer);
      if (oldest.absoluteTimer) clearTimeout(oldest.absoluteTimer);
      if (oldest._stopGraceTimer) clearTimeout(oldest._stopGraceTimer);
      if (oldest._activityQuietTimer) clearTimeout(oldest._activityQuietTimer);   // 0.13 D1
      if (oldest._onStop) this.off('stop-hook', oldest._onStop);
      const dropErr = new Error('queue overflow — oldest pending evicted');
      dropErr.code = 'QUEUE_OVERFLOW';
      try { oldest.reject(dropErr); } catch {}
      this.emit('queue-drop', { reason: 'overflow', queueCap: this.queueCap, sessionId: this.claudeSessionId, backend: this.backend });
      this._logEvent('queue-overflow-drop', { queueCap: this.queueCap });
    }

    const turnId = crypto.randomUUID();
    this.inFlight = true;

    // Review P1 #14: populate pendingQueue with the per-turn context so
    // polygram's SDK callback path (lib/sdk/callbacks.js:145+) can find the
    // streamer/reactor/sourceMsgId via `entry.pendingQueue[0].context`. Without
    // this, channels chats have no Telegram live-edit, no per-msg reactor
    // chains, no subagent announce — silent UX regression vs SDK/tmux.
    //
    // pendingQueue is the Process base-class array (lib/process/process.js:70).
    // SdkProcess reads context.{streamer,reactor,sourceMsgId} per-turn from
    // this array, then shifts it on turn-end. We mirror that lifecycle.
    const queueEntry = {
      turnId,                 // ours — for matching on _resolveTurn
      context: opts.context || {},
      // pm-interface PmSpawnContext shape — defensive defaults; the only
      // consumers (sdk/callbacks.js) read .context.* so the rest is fine.
    };
    // Hand the turn's id to the caller. A consumer holding per-turn state (a
    // live preview, say) otherwise has no way to tell whether a tool call that
    // names a turn_id belongs to the turn it is holding — and the alternative,
    // reading pendingQueue, is reaching into our internals. A callback rather
    // than a property write on the caller's object: the consumer decides where
    // the id lands, and we never mutate something we were merely handed.
    // Fired before the first await, so it is set by the time any tool call can
    // arrive. A throwing consumer must not take the turn down with it.
    if (typeof queueEntry.context.onTurnId === 'function') {
      try { queueEntry.context.onTurnId(turnId); } catch (err) {
        this.logger.warn?.(`[${this.label}] cli: onTurnId consumer threw: ${err.message}`);
      }
    }
    this.pendingQueue.push(queueEntry);

    this.emit('thinking');

    return new Promise((resolve, reject) => {
      // Review F#13: hardTimer is now idle-resetting (resets on each reply
      // in _recordReplyForPendingTurn — was: fixed 10-min wall-clock).
      // Added absoluteTimer as the true wall-clock ceiling at 30 min so a
      // legitimate 15-min "replies every 60s" turn isn't killed mid-stream
      // while still bounding runaways.
      // 0.16: `reason` ∈ {'idle','absolute','hard-max'}. The absolute checkpoint
      // (_checkpointAbsolute) passes its already-captured `probeResult` so we
      // don't double capture-pane on the give-up path. err.code is mapped from
      // reason: 'hard-max' → TURN_MAX_EXCEEDED (ran long while working), else
      // → TURN_TIMEOUT (went quiet / idle).
      const fireTimeout = (reason, probeResult = null) => {
        if (!this.pendingTurns.has(turnId)) return;
        const pending = this.pendingTurns.get(turnId);
        if ((pending._replyDeliveriesInFlight || 0) > 0) {
          pending._timeoutAfterReplyDelivery = { reason, probeResult };
          return;
        }
        // A question waits for the user: while an `ask` is open the turn must NOT
        // time out and die mid-question. Defer — re-arm the absolute checkpoint and
        // keep waiting; the question store's long safety backstop is the only bound
        // (a truly-abandoned question eventually expires {timedout}). Pre-0.17.4 this
        // force-answered {timedout} at the ~30-min ceiling and killed the turn.
        // docs/progress-is-not-turn-end-spec.md
        if (this._openQuestions.size > 0) {
          this._logEvent('cli-question-wait-extended', { reason, open_count: this._openQuestions.size });
          // Reached via the idle hardTimer too — clear any still-armed absoluteTimer
          // before re-arming so we don't orphan a ref-holding handle teardown can't see.
          if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
          pending.absoluteTimer = setTimeout(() => this._checkpointAbsolute(turnId), this.turnAbsoluteMs);
          pending.absoluteTimer.unref?.();
          return;
        }
        this.pendingTurns.delete(turnId);
        const idx = this.pendingQueue.findIndex(e => e.turnId === turnId);
        if (idx >= 0) this.pendingQueue.splice(idx, 1);
        if (pending.quietTimer) clearTimeout(pending.quietTimer);
        if (pending.hardTimer) clearTimeout(pending.hardTimer);
        if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
        if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer);
        if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);
        if (pending._onStop) this.off('stop-hook', pending._onStop);
        this.inFlight = this.pendingTurns.size > 0;
        const turnTimeoutMs = reason === 'hard-max'
          ? (pending._turnHardMaxMs || this.turnHardMaxMs)
          : reason === 'absolute'
            ? this.turnAbsoluteMs
            : (opts.maxTurnMs || this.turnTimeoutMs);

        // 0.13 D1 ceiling-resolve: a ceiling expiring on a turn with delivered
        // replies RESOLVES it — the user already has their answer; rejecting
        // would send a scary timeout error AFTER a successful reply (round-2
        // panel finding: the v2 soak gate contradicted the design's own
        // ask-timeout-then-ceiling path). TURN_TIMEOUT rejection is reserved
        // for turns with ZERO delivered replies and no captured answer. A final
        // consuming reply or a current Stop can also supply the answer.
        if ((pending.replies?.length || 0) > 0
            || this._activityQuietEligible(pending)) {
          // Interim-aware: an interim-only turn delivers its PRODUCED final answer
          // here too (not the status promise) — the same rescue as _finalizeTurn, so
          // the answer isn't dropped when the turn resolves at a ceiling rather than
          // via Stop. docs/progress-is-not-turn-end-spec.md
          const { text, alreadyDelivered } = this._resolveTurnDelivery(pending, turnId);
          this._logEvent('cli-turn-ceiling-resolved', {
            reason, turnTimeoutMs, reply_count: pending.replies?.length || 0,
            consumed_acked: pending._consumedAcked === true,
            interim_only: !this._turnHasFinalReply(pending),
          });
          this.emit('idle');
          resolve({
            text,
            alreadyDelivered,
            sessionId: this.claudeSessionId,
            cost: null,
            duration: Date.now() - pending.startedAt,
            error: null,
            metrics: {
              inputTokens: null, outputTokens: null,
              cacheCreationTokens: null, cacheReadTokens: null,
              numAssistantMessages: pending.replies.length,
              numToolUses: null,
              resultSubtype: 'success',
            },
          });
          return;
        }

        this.emit('turn-timeout', {
          reason,
          turnTimeoutMs,
          sessionId: this.claudeSessionId,
          backend: this.backend,
        });
        this._logEvent('turn-timeout', { turnTimeoutMs, reason });
        // 0.12.3 wedge characterization (docs/0.13-turn-wedge-autorecovery-spec.md):
        // a zero-reply turn hit the ceiling = claude wedged (no hooks AND no
        // "esc to interrupt" the whole window). Capture the TUI pane tail + busy
        // flags to learn WHAT state claude is stuck in. 0.16: reuse the probe the
        // absolute checkpoint already captured (probeResult) to avoid a second
        // capture-pane; only probe fresh on the idle-timer path (no prior probe).
        const logProbe = (probe) => {
          this._logEvent('turn-timeout-pane', {
            reason,
            streaming: probe.streaming,
            background_shell: probe.backgroundShell,
            shell_count: probe.shellCount,
            captured: probe.captured,
            pane_tail: probe.paneTail,
          });
        };
        if (probeResult) { try { logProbe(probeResult); } catch { /* best-effort */ } }
        else this.probeBusyState().then(logProbe).catch(() => { /* telemetry best-effort */ });
        // A turn that went quiet: follow-ups autosteered into it that claude
        // never picked up enter the drop-confirm window, as at any cycle end.
        // Not at the hard cap: claude is still working there and still holds
        // its queued follow-ups, so a resend would answer them twice.
        if (reason !== 'hard-max') this._armDropConfirmSweep();
        this.emit('idle');
        const err = new Error(`turn timeout (${turnTimeoutMs}ms, reason=${reason})`);
        err.code = reason === 'hard-max' ? 'TURN_MAX_EXCEEDED' : 'TURN_TIMEOUT';
        reject(err);
      };
      const pending = {
        resolve, reject,
        replies: [],
        // 0.13 D1: pickup marker — set when a UserPromptSubmit prompt carries
        // this turn's envelope (the seen-slice). Rung 1's Stop attribution.
        seen: false,
        _hadToolCall: false,
        _foldedCount: 0,
        quietTimer: null,
        _activityQuietTimer: null,
        // hardTimer = idle ceiling. Resets on any activity (_noteActivity)
        // so a chatty or tool-heavy turn isn't killed at 10 min wall-clock.
        hardTimer: setTimeout(() => fireTimeout('idle'), opts.maxTurnMs || this.turnTimeoutMs),
        // Per-turn idle ceiling — every reset (activity, reply) must re-arm
        // with THIS, not the instance default, or the chat's maxTurn config
        // holds only until the first activity.
        _idleCeilingMs: opts.maxTurnMs || this.turnTimeoutMs,
        // absoluteTimer = busy-aware checkpoint (0.16). Fires every
        // turnAbsoluteMs (30min) as a LIVENESS CHECK: if the turn is provably
        // working (streaming/active shell + progress since last checkpoint) and
        // under the hard backstop, re-arm; else give up. Replaces the old
        // one-shot 30-min guillotine that cut actively-working turns.
        absoluteTimer: setTimeout(() => this._checkpointAbsolute(turnId), this.turnAbsoluteMs),
        // Review F#13: attach fireTimeout so activity can reset the idle
        // timer (creates a fresh setTimeout with the same closure).
        _fireTimeout: fireTimeout,
        startedAt: Date.now(),
        // 0.16: hard wall-clock backstop for this turn (per-send override →
        // instance default). The checkpoint never extends past this.
        _turnHardMaxMs: opts.maxTurnHardMs || this.turnHardMaxMs,
        // 0.16: checkpoint progress-tracking (MF-A) — extend only if activity
        // advanced since the previous checkpoint, not just "a shell exists".
        _lastCheckpointActivityAt: Date.now(),
        _lastCheckpointPaneTail: null,
        _extended: false,
      };
      this.pendingTurns.set(turnId, pending);

      // 0.13 D1 (§1.4): the single-active-cycle invariant is enforced by the
      // daemon's stdinLock (held across the full turn) — CliProcess can't see
      // the lock, so a second concurrent pending means a caller bypassed the
      // contract. Loud assertion telemetry; the drop-rather-than-misattribute
      // defenses (reply routing, Stop attribution) remain the failure mode.
      if (this.pendingTurns.size > 1) {
        this.logger.warn?.(
          `[${this.label}] cli: ${this.pendingTurns.size} concurrent pending turns — stdinLock contract violated upstream`,
        );
        this._logEvent('cli-multi-pending-assert', { pending_count: this.pendingTurns.size });
      }

      // 0.13 D2: ledger the primary + keep the exact envelope for the delivery
      // watchdog's idempotent re-write (the pending owns it — no text in the
      // ledger, events stay content-free per L13).
      this._ledgerAdd(turnId, {
        source: 'primary',
        msgId: opts.context?.sourceMsgId,
        participantJid: opts.context?.participantJid,
      });

      // Review F#18: bridge-disconnect TOCTOU. The bridgeReady check at
      // top of send() can race the bridge socket close. If the bridge
      // dies between check and write, _writeToBridge silently no-ops (it
      // returns early on !this.bridgeServer). Without this guard, the
      // pending entry sits with no live bridge until hardTimer (10 min).
      // Pass the actual write result back and reject immediately on
      // failure so the caller sees a fast, code-tagged error.
      pending._userMsgPayload = {
        kind: 'user_msg',
        turn_id: turnId,
        text: prompt,
        chat_id: this.chatId,
        user: opts.context?.user || '',
        msg_id: opts.context?.sourceMsgId || '',
      };
      const wrote = this._writeToBridge(pending._userMsgPayload);
      if (wrote) this._armDeliveryWatchdog(turnId, pending);
      if (!wrote) {
        this.pendingTurns.delete(turnId);
        const qIdx = this.pendingQueue.findIndex(e => e.turnId === turnId);
        if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);
        if (pending.hardTimer) clearTimeout(pending.hardTimer);
      if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
        this.inFlight = this.pendingTurns.size > 0;
        const err = new Error('bridge disconnected during send');
        err.code = 'BRIDGE_DISCONNECTED';
        this._logEvent('channels-send-toctou-disconnect', { turnId });
        reject(err);
      }
    });
  }

  async interrupt() {
    if (this.closed) return;
    if (!this.tmuxSession) return;
    // Cancel-cheap C2 (spec Finding 7): a cancel is already in flight — a
    // SECOND C-c would land at the now-idle prompt, which is claude's exit
    // chord ("press ctrl+c again to exit") and would convert the cheap cancel
    // into an accidental process exit. Also: resetting the grace timer would
    // DELAY the synthetic resolution for a user double-tapping "stop".
    // Idempotent no-op instead.
    if (this._interruptGraceTimer) return;
    // tmux SIGINT — hard interrupt for the running turn.
    try {
      await this.runner.sendControl(this.tmuxSession, 'C-c');
    } catch (err) {
      this.logger.warn?.(`[${this.label}] channels: interrupt sendControl failed: ${err.message}`);
    }
    this._interruptedAt = Date.now();
    this.emit('interrupt-applied', { backend: this.backend });
    this._logEvent('interrupt-applied', {});

    // Cancel-cheap C1 — the spec's O2 BLOCKER: the cancelled work's inputs
    // must never re-deliver. The grace below synthesizes the resolution
    // WITHOUT _finalizeTurn, so without this, an autosteer/fold entry stays
    // 'written' and a LATER cycle-end sweep declares it dropped →
    // drop-redeliver re-injects the user's CANCELLED message minutes later.
    // 'cancelled' is terminal: the sweep only targets 'written', and
    // _ledgerTransition clears the entry's drop/watchdog timers.
    for (const [id, e] of this.inputLedger) {
      if (e.state === 'written' || e.state === 'seen') {
        this._ledgerTransition(id, 'cancelled');
        this._logEvent('cli-input-cancelled', { turn_id: id, source: e.source });
      }
    }

    // Review P3 C8: after Ctrl-C, Claude may or may not call reply with an
    // "I was interrupted" message. If it doesn't (5s grace), resolve pending
    // turns with subtype 'interrupted' instead of letting them wait the full
    // 10-min hardTimer.
    //
    // C4 BLOCKER (review 2026-06-12): SNAPSHOT the turns that were in flight at
    // C-c time and resolve ONLY those. The cancelled turn often finalizes
    // cleanly DURING the grace (claude acks the C-c) and the user then starts a
    // NEW turn — the "stop, then redirect" flow cheap-cancel exists for. Without
    // the snapshot the stale grace iterated pendingTurns LIVE and silently
    // resolved that fresh turn as 'interrupted' (lost). send() doesn't clear the
    // grace, so the snapshot is the fix.
    const interruptedTurnIds = new Set(this.pendingTurns.keys());
    // The same snapshot tells a racing StopFailure which turns the interrupt
    // owns; a turn started after this C-c is not one of them.
    for (const pending of this.pendingTurns.values()) pending._interruptRequested = true;
    // The C-c ends the running query without a Stop or StopFailure, so its
    // prompts would otherwise stay open and be swept into a later query's end:
    // a cancelled follow-up told it failed, a stopped wakeup reported. A
    // prompt submitted after the C-c opens afresh.
    this._openPrompts.clear();
    this._interruptGraceTimer = setTimeout(() => {
      let resolvedAny = false;
      for (const [turnId, pending] of this.pendingTurns) {
        if (!interruptedTurnIds.has(turnId)) continue;   // only the turns in flight at C-c
        // Synthesize an interrupted resolution: empty text, 'interrupted' subtype.
        // Cancel-cheap C3: clear ALL per-pending machinery (mirrors
        // _finalizeTurn) — stray timers/listeners on the kept-warm proc are
        // exactly what the cheap-cancel design must not leak.
        if (pending.quietTimer) clearTimeout(pending.quietTimer);
        if (pending.hardTimer) clearTimeout(pending.hardTimer);
        if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
        if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer);
        if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);
        if (pending._onStop) { this.off('stop-hook', pending._onStop); pending._onStop = null; }
        this.pendingTurns.delete(turnId);
        const qIdx = this.pendingQueue.findIndex(e => e.turnId === turnId);
        if (qIdx >= 0) this.pendingQueue.splice(qIdx, 1);
        // Every entry in pending.replies was already delivered to Telegram by
        // the reply tool during the turn — without alreadyDelivered the daemon's
        // success path falls through the channels short-circuit and re-delivers
        // the same text after a /stop (the 0.17.8-characterized double-delivery).
        const interruptAlreadyDelivered = pending.replies.length > 0;
        this._logEvent('cli-resolve-delivery', {
          turn_id: turnId, session_key: this.sessionKey, backend: this.backend,
          branch: 'interrupt-grace',
          already_delivered: interruptAlreadyDelivered,
          reply_count: pending.replies.length,
          interim_count: pending._interimReplyCount || 0,
          has_stop_data: !!pending._stopHookData,
          text_len: pending.replies.join('\n\n').length,
        });
        try {
          pending.resolve({
            text: pending.replies.join('\n\n'),
            sessionId: this.claudeSessionId,
            cost: null,
            duration: Date.now() - pending.startedAt,
            error: null,
            alreadyDelivered: interruptAlreadyDelivered,
            metrics: {
              inputTokens: null, outputTokens: null,
              cacheCreationTokens: null, cacheReadTokens: null,
              numAssistantMessages: pending.replies.length,
              numToolUses: null,
              resultSubtype: 'interrupted',
            },
          });
          resolvedAny = true;
        } catch {}
      }
      this.inFlight = this.pendingTurns.size > 0;
      this._interruptGraceTimer = null;
      // Step E: emit 'idle' so reaction-cyclers stop. The synthetic resolve
      // above doesn't take the _resolveTurn path, so without this emit a
      // HeartbeatReactor would keep cycling after the interrupt completed.
      if (resolvedAny) this.emit('idle');
    }, this.interruptGraceMs);
    this._interruptGraceTimer.unref?.();
  }

  /**
   * 0.16 busy-aware ceiling checkpoint. Armed by the per-turn absoluteTimer
   * every `turnAbsoluteMs` (30min). Decides whether to EXTEND a still-working
   * turn or give up:
   *
   *   - replied turn → resolve gracefully (delegate to fireTimeout, which takes
   *     the line-2118 ceiling-resolve branch).
   *   - probe says working AND progress advanced since last checkpoint AND
   *     elapsed < hard backstop → re-arm (turn stays pending, /stop keeps
   *     working, the live reply lands in the same bubble). Ping once.
   *   - not working / no progress → give up as 'idle' → TURN_TIMEOUT (went quiet).
   *   - elapsed ≥ hard backstop → give up as 'hard-max' → TURN_MAX_EXCEEDED.
   *
   * MF-A: "working" requires evidence of PROGRESS (streaming now, or activity /
   * pane changed since the last checkpoint), not merely a shell's existence — a
   * hung/zombie background shell would otherwise extend to the hard max.
   * MF-C: re-check pendingTurns AFTER the async probe (the turn can resolve /
   * abort / kill during the capture-pane round-trip — TOCTOU), and reassign
   * pending.absoluteTimer so teardown sites clear the live handle.
   */
  async _checkpointAbsolute(turnId) {
    if (!this.pendingTurns.has(turnId)) return;
    let pending = this.pendingTurns.get(turnId);
    // A question is open → the turn is waiting on the USER, not stalled. Don't probe
    // or time out: re-arm and keep waiting (the question store's long backstop is the
    // bound). docs/progress-is-not-turn-end-spec.md
    if (this._openQuestions.size > 0) {
      this._logEvent('cli-question-wait-extended', { reason: 'absolute-checkpoint', open_count: this._openQuestions.size });
      pending.absoluteTimer = setTimeout(() => this._checkpointAbsolute(turnId), this.turnAbsoluteMs);
      pending.absoluteTimer.unref?.();
      return;
    }
    // Turn with a FINAL reply (direct or consumed): the ceiling RESOLVES it, never
    // extends. An interim-only turn (status promise, no final reply) is still
    // working — fall through to the busy-aware probe so it extends, not resolves.
    // docs/progress-is-not-turn-end-spec.md
    if (this._turnHasFinalReply(pending)
        || this._turnHasConsumedFinalReply(pending)) {
      pending._fireTimeout('absolute');
      return;
    }
    let probe = null;
    try { probe = await this.probeBusyState(); } catch { probe = null; }
    // MF-C TOCTOU: the turn may have settled during the capture-pane await.
    if (!this.pendingTurns.has(turnId)) return;
    pending = this.pendingTurns.get(turnId);
    // Also bail if the turn entered finalization DURING the probe — a reply
    // landed, or it's in stop-grace, or a final consuming reply delivered.
    // Re-arming or pinging now would resurrect a settling turn (spurious "still
    // working" right as the real answer lands). It will finalize through its own
    // quiet/grace path.
    if (pending._stopGracePending
        || this._turnHasFinalReply(pending)
        || this._turnHasConsumedFinalReply(pending)) return;
    const now = Date.now();
    const elapsed = now - pending.startedAt;
    const maxMs = pending._turnHardMaxMs || this.turnHardMaxMs;
    const streaming = !!(probe && probe.streaming);
    const hasShell = !!(probe && (probe.backgroundShell || probe.shellCount > 0));
    const lastAct = Math.max(this._lastActivityAt || 0, this._lastHookEventAt || 0);
    // MF-A progress delta: streaming NOW is live proof; otherwise require that
    // activity advanced OR the pane changed since the previous checkpoint.
    const progressed = streaming
      || (lastAct > (pending._lastCheckpointActivityAt || pending.startedAt))
      || (!!probe && probe.paneTail != null && probe.paneTail !== pending._lastCheckpointPaneTail);
    const working = (streaming || hasShell) && progressed;

    if (working && elapsed < maxMs) {
      pending._lastCheckpointActivityAt = lastAct || pending._lastCheckpointActivityAt;
      pending._lastCheckpointPaneTail = (probe && probe.paneTail) || pending._lastCheckpointPaneTail;
      // MF-C: reassign the live handle so cleanup sites clear THIS timer.
      pending.absoluteTimer = setTimeout(() => this._checkpointAbsolute(turnId), this.turnAbsoluteMs);
      this._logEvent('turn-extended', {
        turn_id: turnId, elapsed_ms: elapsed, streaming, shell_count: probe ? probe.shellCount : 0,
      });
      // Progress ping ONCE per turn (first extension) — emits an event polygram
      // turns into a single "still working" message (honest: probe-confirmed).
      if (!pending._extended) {
        pending._extended = true;
        this.emit('turn-extended', { sessionKey: this.sessionKey, turnId, elapsedMs: elapsed });
      }
      return;
    }
    // Give up: hard-max (was working but ran too long) vs idle (went quiet).
    const reason = elapsed >= maxMs ? 'hard-max' : 'idle';
    pending._fireTimeout(reason, probe);
  }

  /**
   * Is claude actually still working, regardless of the resolved-turn flag?
   *
   * "Stop" incident (shumorobot Music, 2026-05-31 13:08): the channels
   * backend resolves a turn on the quiet-window after claude's last reply
   * tool call (inFlight → false), but claude can keep working afterwards
   * (a subagent, a long Bash). The abort handler keyed its ack on inFlight
   * alone, so "Stop" said "Nothing to stop" one second after the bot said
   * "On it — downloading…" while a subagent churned.
   *
   * The TUI prints "esc to interrupt" (STREAMING_HINT_RE) continuously
   * whenever claude is busy — capture-pane is the truthful signal, the
   * channels analog of the (deleted) tmux hasBackgroundShell() probe.
   *
   * Returns a STRUCTURED probe (not just a boolean) so the abort path can
   * log the raw signals — pane tail + flags — to the events DB. That lets
   * us later characterize which states the heuristic gets right/wrong and
   * refine it (e.g. add signals beyond the esc-hint) without guessing.
   *
   * Never throws — a failed capture returns captured:false, busy:false.
   *
   * @returns {Promise<{busy:boolean, streaming:boolean, inFlight:boolean,
   *   pendingTurns:number, captured:boolean, paneTail:(string|null)}>}
   */
  async probeBusyState() {
    const base = {
      busy: false, streaming: false, backgroundShell: false, shellCount: 0,
      inFlight: this.inFlight, pendingTurns: this.pendingTurns.size,
      captured: false, paneTail: null,
    };
    if (this.closed || !this.tmuxSession || typeof this.runner?.captureWide !== 'function') {
      return base;
    }
    let pane;
    try {
      pane = await this.runner.captureWide(this.tmuxSession);
    } catch (err) {
      this.logger.warn?.(`[${this.label}] channels: probeBusyState captureWide failed: ${err.message}`);
      return base;
    }
    if (!pane) return base;
    const streaming = STREAMING_HINT_RE.test(pane);
    // Background-shell count from the TUI mode line. Match only the captured
    // TAIL (the mode line lives at the bottom of the viewport) so a `· N shell ·`
    // string scrolled off into history can't trip a stale false-positive — see
    // BACKGROUND_SHELL_RE. A detached `run_in_background` Bash that outlived its
    // turn shows here even while claude is idle and not streaming.
    const m = pane.slice(-400).match(BACKGROUND_SHELL_RE);
    const shellCount = m ? parseInt(m[1], 10) : 0;
    const backgroundShell = shellCount > 0;
    return {
      ...base,
      // `busy` stays streaming-only — it is the abort path's "is claude working a
      // turn" signal and must not change behaviour. Background-shell liveness is a
      // separate axis the stall-watchdog reads via `backgroundShell`/`shellCount`.
      busy: streaming,
      streaming,
      backgroundShell,
      shellCount,
      captured: true,
      paneTail: pane.slice(-200),
    };
  }

  /** Boolean shorthand for probeBusyState().busy (abort-path convenience). */
  async isBusy() {
    const { busy } = await this.probeBusyState();
    return busy;
  }

  /**
   * Does this session have a detached background shell running RIGHT NOW — a
   * `run_in_background` Bash that may have outlived its turn? Thin probe over
   * probeBusyState's background-shell signal; the stall-watchdog's input.
   * @returns {Promise<{live:boolean, count:number}>}
   */
  async hasLiveBackgroundWork() {
    const { backgroundShell, shellCount } = await this.probeBusyState();
    return { live: backgroundShell, count: shellCount };
  }

  /**
   * LRU eviction pin (0.12.0 spec). Cached read of `_bgWorkSince` — the idle bg-work
   * watchdog state maintained by `_pollBackgroundWork` on the ≤5s pong tick. Non-null ⟺ a
   * detached background shell has been observed while idle. No time cap: a job that runs for
   * hours stays pinned (elapsed time can't tell "slow-but-progressing" from "stuck"). Cheap,
   * sync — safe to call from `_evictLRU`.
   * @returns {boolean}
   */
  hasActiveBackgroundWork() {
    return this._bgWorkSince !== null;
  }

  hasPendingDeliveryWork() {
    if (this._activeWorkflowDecisions.size > 0) return true;
    for (const entry of this._deliveryAttempts.values()) {
      if (entry.outcome === 'pending') return true;
    }
    return false;
  }

  /**
   * 0.16 (MF-B): does any in-flight turn have a busy-aware ceiling EXTENSION
   * active? Such a turn can hold its slot up to the hard backstop, so the LRU
   * treats it as a durable pin (soft-overflow) rather than a transient turn.
   */
  hasExtendedTurn() {
    for (const p of this.pendingTurns.values()) if (p._extended) return true;
    return false;
  }

  /**
   * Resolve the model / effort for a spawn context using the topic→chat→
   * fallback precedence (mirrors the spawn path). Single source of truth shared
   * by start() (which records this.model / this.effort) and wouldReloadFor()
   * (which compares the current config to those spawn-time values).
   */
  _resolveModel(opts) {
    const topicConfig = opts.threadId && opts.chatConfig?.topics?.[opts.threadId];
    return topicConfig?.model || opts.chatConfig?.model || opts.model;
  }

  _resolveEffort(opts) {
    const topicConfig = opts.threadId && opts.chatConfig?.topics?.[opts.threadId];
    return topicConfig?.effort || opts.chatConfig?.effort || opts.effort;
  }

  /**
   * getOrSpawn calls this before reusing a warm proc. cli can't hot-swap model
   * or effort (spawn-time flags), so when the resolved config has drifted from
   * what we spawned with AND we are idle, the proc must be killed + cold-
   * respawned (--resume keeps the conversation; the new --model / --effort takes
   * effect). In-flight → false: fold the message into the running turn; the
   * drift reloads on the next idle dispatch. SDK procs apply model live and do
   * NOT implement this method, so process-manager only reloads when it exists.
   * @returns {boolean}
   */
  wouldReloadFor(spawnContext) {
    return this.reloadReasonsFor(spawnContext).length > 0;
  }

  /**
   * Which spawn-time dimensions have drifted — the drift check itself, with the
   * answer named so telemetry can tell a rendering toggle from a /model change.
   * The display hint is spawn-time too (it is woven into the appended system
   * prompt), so a consumer that varies it per chat needs the same treatment as
   * model/effort. A spawn context that carries no hint at all is a consumer on
   * an older build: `undefined` must not read as "drifted to empty", which would
   * respawn every session on every message.
   * @returns {string[]} empty when nothing drifted or a reload is not possible
   */
  reloadReasonsFor(spawnContext) {
    if (this.inFlight || this.closed) return [];
    const reasons = [];
    if (this._resolveModel(spawnContext) !== this.model) reasons.push('model');
    if (this._resolveEffort(spawnContext) !== this.effort) reasons.push('effort');
    if (
      typeof spawnContext?.displayHint === 'string'
      && spawnContext.displayHint !== this.displayHint
    ) reasons.push('display-hint');
    if (spawnContext?.autoCompactWindow !== undefined && spawnContext.autoCompactWindow !== this.autoCompactWindow) {
      reasons.push('auto-compact-window');
    }
    if (spawnContext?.promptCacheTtl !== undefined && spawnContext.promptCacheTtl !== this.promptCacheTtl) {
      reasons.push('prompt-cache-ttl');
    }
    return reasons;
  }

  /**
   * 0.13 D1 (S9): LRU eviction pin — a session blocked on an open `ask` must
   * not be evicted (the question, and claude's blocked cycle, would die with
   * it). Belt-and-braces: with D1 the turn stays inFlight through the wait.
   */
  hasOpenQuestions() {
    return this._openQuestions.size > 0;
  }

  /**
   * Stall-watchdog for detached background work (0.12.0 background-work
   * lifecycle, shumorobot Music 7h frozen-Chrome download). Runs on the
   * pongWatchdog 5s tick but ONLY while the session is IDLE (pendingTurns===0) —
   * the mirror of _pollMidTurnDialogs, which only runs DURING turns. When a
   * `run_in_background` Bash outlives its turn and keeps running while claude is
   * idle for > bgWorkStallMs, nothing tells the agent or user whether it's
   * progressing or stuck. One read-only self-check re-invokes the agent to
   * diagnose — via `fireUserMessage`, NOT `injectUserMessage` (which no-ops when
   * !inFlight, the exact idle state here). Read-only framing matters: the agent
   * runs bypassPermissions, so an open-ended "fix it" could background another
   * hung shell unattended.
   *
   * Exactly one self-check per continuous background-work window (capped by
   * `_bgWorkEscalations`); the window resets only when the shell count returns to
   * 0. Never throws — swallows its own errors so the pong watchdog stays clean.
   */
  async _pollBackgroundWork() {
    if (this.closed || !this.bridgeReady) return;
    // Only watch while idle. An active turn means the agent is engaged
    // (_pollMidTurnDialogs owns that path). Crucially we do NOT reset the clock
    // here — the same shell is still running, so the window persists across a
    // brief self-check turn rather than restarting and re-pinging every window.
    if (this.pendingTurns.size > 0) return;
    let live = false;
    let count = 0;
    try {
      ({ live, count } = await this.hasLiveBackgroundWork());
    } catch (err) {
      this.logger.warn?.(`[${this.label}] channels: bg-work probe failed: ${err.message}`);
      return;
    }
    if (!live) {
      if (this._bgWorkSince !== null) {
        this._logEvent('cli-bg-work-cleared', { idle_ms: Date.now() - this._bgWorkSince });
        // Visibility: tear down the status indicator once work clears.
        if (this._bgWorkStatusShown) {
          this.emit('bg-work-status', { state: 'cleared' });
          this._bgWorkStatusShown = false;
        }
      }
      this._bgWorkSince = null;
      this._bgWorkEscalations = 0;
      return;
    }
    if (this._bgWorkSince === null) {
      // First idle observation of a live background shell — start the clock AND
      // raise the visibility indicator so a long job reads as working, not stuck.
      this._bgWorkSince = Date.now();
      this._bgWorkEscalations = 0;
      this._logEvent('cli-bg-work-detected', { shell_count: count });
      this.emit('bg-work-status', { state: 'running', count });
      this._bgWorkStatusShown = true;
      return;
    }
    const idleMs = Date.now() - this._bgWorkSince;
    if (idleMs < this.bgWorkStallMs || this._bgWorkEscalations >= 1) return;
    const mins = Math.max(1, Math.round(idleMs / 60000));
    const prompt =
      `⏳ A background job has been running ~${mins} min with no update. `
      + `Check its status and report whether it's progressing or stuck. `
      + `Do NOT start new work, re-run it, or kill anything — report only.`;
    const fired = this.fireUserMessage(prompt);
    this._bgWorkEscalations = 1;
    this._logEvent('cli-bg-work-stall-selfcheck', { idle_ms: idleMs, shell_count: count, fired });
  }

  _classifyCleanRestart(deliveryEvidence) {
    if (this.pendingTurns.size === 0) return ['no-active-turn', null];
    if (this.pendingTurns.size !== 1) return ['multiple-active-turns', null];
    const [[turnId, pending]] = this.pendingTurns;
    const queueEntries = this.pendingQueue.filter(entry => entry.turnId === turnId);
    const ledger = this.inputLedger.get(turnId);
    const sourceMsgId = queueEntries[0]?.context?.sourceMsgId ?? ledger?.msgId ?? null;
    if (
      queueEntries.length !== 1
      || ledger?.source !== 'primary'
      || sourceMsgId == null
      || ledger.msgId == null
      || String(sourceMsgId) !== String(ledger.msgId)
    ) {
      return ['uncorrelated-source', null];
    }
    if (
      !deliveryEvidence
      || typeof deliveryEvidence !== 'object'
      || Array.isArray(deliveryEvidence)
      || typeof deliveryEvidence.outputAttempted !== 'boolean'
      || typeof deliveryEvidence.pending !== 'number'
      || !Number.isInteger(deliveryEvidence.pending)
      || deliveryEvidence.pending < 0
      || deliveryEvidence.fenced !== true
    ) {
      return ['delivery-ambiguous', sourceMsgId];
    }
    if (pending.outputAttempted === true || pending.replies?.length > 0) {
      return ['prior-output', sourceMsgId];
    }
    if (deliveryEvidence.outputAttempted) {
      return ['prior-output', sourceMsgId];
    }
    if (
      deliveryEvidence.pending > 0
      || deliveryEvidence.ambiguous === true
      || deliveryEvidence.safe === false
    ) {
      return ['delivery-ambiguous', sourceMsgId];
    }
    if (pending.activeToolIds?.size > 0) return ['unresolved-tool', sourceMsgId];
    if (this._openQuestions.size > 0) return ['unresolved-question', sourceMsgId];
    if (this._openApprovals.size > 0) return ['unresolved-approval', sourceMsgId];
    if (this._pendingSubagentStarts.length > 0) return ['active-subagent', sourceMsgId];
    if (ledger.state !== 'seen') return ['hook-correlation-missing', sourceMsgId];
    if (this.hasPendingDeliveryWork()) return ['delivery-ambiguous', sourceMsgId];
    const nonterminal = [...this.inputLedger.entries()].filter(([, entry]) => (
      entry.state === 'written'
      || entry.state === 'seen'
      || entry.state === 'fold-suspected'
    ));
    if (
      nonterminal.length !== 1
      || nonterminal[0][0] !== turnId
      || this.pendingQueue.length !== 1
    ) {
      return ['other-action-owner', sourceMsgId];
    }
    if (this._cleanRestartEvidenceLost) return ['bridge-loss', sourceMsgId];
    return ['eligible', sourceMsgId];
  }

  _cleanRestartSourceMsgId() {
    if (this.pendingTurns.size !== 1) return null;
    const [[turnId]] = this.pendingTurns;
    const queueEntries = this.pendingQueue.filter(entry => entry.turnId === turnId);
    const ledger = this.inputLedger.get(turnId);
    const sourceMsgId = queueEntries[0]?.context?.sourceMsgId ?? ledger?.msgId ?? null;
    if (
      queueEntries.length !== 1
      || ledger?.source !== 'primary'
      || sourceMsgId == null
      || ledger.msgId == null
      || String(sourceMsgId) !== String(ledger.msgId)
    ) {
      return null;
    }
    return sourceMsgId;
  }

  async retireForCleanRestart({ getDeliveryEvidence } = {}) {
    if (typeof getDeliveryEvidence !== 'function') {
      throw new TypeError(
        'CliProcess.retireForCleanRestart: getDeliveryEvidence function required',
      );
    }
    if (this._cleanRestartRetirement) return this._cleanRestartRetirement;
    this._cleanRestartOutputFenced = true;
    this._cleanRestartRetiring = true;
    this._cleanRestartRetirement = (async () => {
      const failures = [];
      let deliveryEvidence = null;
      try {
        deliveryEvidence = await getDeliveryEvidence(
          this.sessionKey,
          this._cleanRestartSourceMsgId(),
        );
      } catch (error) {
        failures.push(error);
      }
      if (this.tmuxSession) {
        try {
          await this.runner.killSession(this.tmuxSession, { strict: true });
          this.tmuxSession = null;
        } catch (error) {
          failures.push(error);
        }
      }
      if (this.bridgeServer) {
        try {
          await this.bridgeServer.close();
          this.bridgeServer = null;
        } catch (error) {
          failures.push(error);
        }
      }
      if (!this._hookTail || typeof this._hookTail.drain !== 'function') {
        failures.push(new Error('hook tail unavailable'));
      } else {
        try {
          await this._hookTail.drain();
        } catch (error) {
          failures.push(error);
        }
        try { this._hookTail.close(); } catch (error) { failures.push(error); }
        this._hookTail = null;
      }

      const [reason, sourceMsgId] = this._classifyCleanRestart(deliveryEvidence);
      try {
        await this._doKill('clean-restart');
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        this._cleanRestartEvidenceLost = true;
        const cause = failures[0];
        throw Object.assign(
          new Error(`clean restart retirement failed: ${cause.message}`, { cause }),
          {
            code: 'CLEAN_RESTART_RETIREMENT_FAILED',
            failures: Object.freeze([...failures]),
          },
        );
      }
      return Object.freeze({
        sessionKey: this.sessionKey,
        sourceMsgId,
        eligible: reason === 'eligible',
        reason,
      });
    })();
    return this._cleanRestartRetirement;
  }

  async kill(reason = 'kill') {
    if (this.closed) return;
    // Parity P19: re-entry guard for concurrent kill() calls. Mirrors
    // tmux-process.js `_killing` Promise — second caller awaits the first's
    // teardown instead of early-returning into a half-cleaned state.
    if (this._killing) return this._killing;
    this._killing = this._doKill(reason);
    return this._killing;
  }

  // ─── Phase 1.3: hook ndjson tail wiring ────────────────────────────
  //
  // Hook events fire from claude (per --settings injection from Phase 1.2)
  // into ~/.polygram/<bot>/hooks/<sessionId>.ndjson via the
  // hook-append helper. We tail that file with LogTail's 50ms
  // poll + fs.watch hybrid (see lib/tmux/log-tail.js), parse each line via
  // hook-event-tail's normalizeHookEvent, and route to _handleHookEvent
  // which translates hook events into the Process EventEmitter surface
  // (tool-use / tool-result / subagent-start / subagent-done / result).
  //
  // Hook-tail is the canonical source of tool observability in CliProcess.
  // The bridge's tool-call message path (Phase 1.5) NO LONGER emits
  // 'tool-use' — hook PreToolUse is the sole source.

  _armHookTail() {
    if (!this._hookNdjsonPath) {
      this.logger.warn?.(`[${this.label}] _armHookTail: _hookNdjsonPath unset; hooks disabled. Phase 1.2 may have failed.`);
      return;
    }
    // Finding 0.12-M2: writeHookFiles opens the ndjson in APPEND mode
    // ('a') and never truncates, so on a --resume respawn the prior
    // session's hook lines are still on disk under the same path. Replaying
    // them re-drives the turn state machine from stale Stop/PreToolUse
    // events (a stale Stop can finalize the fresh turn). So skip existing
    // content when (and only when) this is a resumed session — the same
    // discipline the JSONL tail uses on --resume. A fresh spawn's ndjson is
    // empty, so skipExisting:false is correct there.
    this._hookTail = createHookTail({
      path: this._hookNdjsonPath,
      logger: this.logger,
      skipExisting: this._resumedSession === true,
    });
    this._hookTail.on('event', (ev) => {
      try {
        this._handleHookEvent(ev);
      } catch (err) {
        // rc.42 #2 mirror: never let a hook-event throw cascade into the
        // LogTail's line dispatcher and drop the rest of the batch.
        this.logger.error?.(`[${this.label}] _handleHookEvent threw: ${err.message}`);
      }
    });
    this._hookTail.on('error', (err) => {
      this._cleanRestartEvidenceLost = true;
      this.logger.warn?.(`[${this.label}] hook tail error: ${err.message}`);
      this.emit('hook-tail-error', { err: err.message });
    });
    this._hookTail.start();
  }

  /**
   * Hook event → Process event translation. See the plan's Reaction model
   * section for the canonical mapping.
   *
   * Subagent identity: PreToolUse with name='Agent' is synthesized into a
   * 'subagent-start' event carrying agent_type from tool_input. Paired
   * with SubagentStop → 'subagent-done' for full lifecycle.
   *
   * Unknown hook types pass through unchanged — reactor wiring (Phase 2)
   * decides what to do with them. Anchor 50 finding from 0.12 design
   * review: never silent-drop on schema drift.
   */
  _handleHookEvent(ev) {
    if (!ev || typeof ev !== 'object') return;

    // rc.16 observability: emit once when the FIRST hook event arrives for
    // this session, confirming the claude→ndjson→tail pipeline is actually
    // flowing. The 2026-06-02 stuck turn had a session whose hook ndjson was
    // 0 bytes — claude emitted no hooks polygram could see, so no Stop ever
    // arrived to finalize the turn. Without this signal that's invisible: a
    // turn that hangs with NO `cli-hook-stream-live` for its session means the
    // hook pipeline is dead for it (distinct from "Stop fired but wasn't
    // acted on", which `cli-turn-resolved-by-stop` now covers).
    if (!this._sawHookStream) {
      this._sawHookStream = true;
      this._logEvent('cli-hook-stream-live', {
        session_id: this.claudeSessionId,
        first_event: ev.type,
      });
    }

    // 0.12 Phase 1.8 (Finding 0.4.A): per-event lag measurement.
    // polygram_received_at_ms is stamped by the helper subprocess at write
    // time; subtracting from Date.now() gives the helper-write → tail-emit
    // round-trip we couldn't isolate from a single spike. Soak Phase 5
    // gates tag-out on median < 2s and p99 < 5s across the events DB.
    if (Number.isFinite(ev.receivedAtMs)) {
      const lagMs = Date.now() - ev.receivedAtMs;
      // L10: emit ONLY — the onHookLagSample callback owns the DB write
      // (CALLBACK_TO_EVENT → callbacks.js). Previously this ALSO wrote
      // directly via this.db.logEvent, double-persisting every sample and
      // inflating the Phase 1.8 soak-gate row count. Consistent with how
      // tool-result / subagent-start / subagent-done are handled (emit,
      // don't double-write).
      this.emit('hook-lag-sample', {
        hookEventName: ev.type,
        lagMs,
        toolName: ev.toolName || null,
        backend: this.backend,
      });
    }

    // A sub-agent whose model request fails ends with StopFailure (carrying its
    // agent_id) and fires NO SubagentStop. Treat it as that sub-agent's
    // SubagentStop so its in-flight start is released — otherwise the leaked
    // start defers the parent's Stop until a ceiling. A sub-agent's failure is
    // never the parent turn's end; the parent's own failure carries no agent_id.
    if (ev.type === 'StopFailure' && typeof ev.agentId === 'string' && ev.agentId) {
      this._logEvent('cli-stop-failure-subagent', {
        agent_id: ev.agentId,
        api_error_code: ev.apiError,
      });
      ev = { ...ev, type: 'SubagentStop' };
    }

    // 0.13 D1: every hook event is same-session ACTIVITY for the finalizer
    // ladder (generalizes the 2026-06-08 WA-topic fix, which only extended on
    // Pre/PostToolUse) — EXCEPT terminal signals, which are not work: noting them
    // as activity would cancel a live attribution grace. parse-error and unknown
    // are excluded too (stream noise is not evidence of work).
    //
    // Stop and a main-thread StopFailure are always terminal. SubagentStop is
    // terminal ONLY when it's an ORPHAN — a late/lagged/foreign teardown hook
    // with no matching in-flight sub-agent start.
    // Such an orphan trails the main Stop (or arrives from a prior cycle) and must not
    // bump the work-hook counter (the rung-2 no-reply backstop reads a bump as "claude
    // resumed", withdrawing the captured Stop's delivery) nor count as activity. A
    // MATCHED SubagentStop (a sub-agent this cycle actually started is finishing) IS
    // work-relevant — it keeps withdrawing rung-2 eligibility on a boundary Stop, incl.
    // a tool-less sub-agent whose only post-boundary signal is its SubagentStop.
    const orphanSubagentStop = ev.type === 'SubagentStop'
      && !(this._pendingSubagentStarts && this._pendingSubagentStarts.length);
    const isStreamToolHook = (ev.type === 'PreToolUse' || ev.type === 'PostToolUse')
      && ev.toolName === this._streamToolHookName;
    if (ev.type === 'Stop' || ev.type === 'StopFailure' || orphanSubagentStop) {
      this._lastHookEventAt = Date.now();
    } else if (ev.type && ev.type !== 'parse-error' && ev.type !== 'unknown') {
      this._lastHookEventAt = Date.now();
      // Monotonic count of WORK hooks (all but terminal Stop / StopFailure / orphan SubagentStop). The
      // rung-2 no-reply backstop snapshots this at Stop capture; a later increment means
      // claude resumed work, withdrawing the stale Stop's finalize eligibility.
      this._workHookSeq = (this._workHookSeq || 0) + 1;
      // The live-preview tool is the ONE tool call that must not run the full
      // activity ladder. The Pre/PostToolUse matcher is `.*`, so the agent's own
      // `stream` calls arrive here like any other tool — and _noteActivity
      // CANCELS an in-flight stop-grace once hooks are live. A trailing snapshot
      // would then de-finalize a turn that was already resolving, which is
      // exactly what the socket-side handler refuses to do. Its idle-ceiling
      // reset happens there instead, after attribution.
      // (_lastHookEventAt and _workHookSeq above are deliberately left alone:
      // neither touches stop-grace, and suppressing them would quietly change
      // the other finalizer rungs.)
      if (!isStreamToolHook) this._noteActivity(`hook:${ev.type}`);
    }

    switch (ev.type) {
      case 'UserPromptSubmit':
        // 0.13 D1 seen-slice: the UPS prompt carries the bridge-authored
        // <channel turn_id="…"> envelope (P0 spike Q1) — parse it (anchored on
        // the raw tag prefix, see UPS_ENVELOPE_TURN_ID_RE) and mark the
        // matching pending as picked-up. `seen` is what lets rung 1 tell this
        // cycle's Stop from a foreign cycle's. Never log prompt content (L13).
        let anchorMsgId = null;
        // The follow-ups (non-primary inputs with a message id) this prompt
        // picked up — the messages to answer if this prompt, owning no
        // pending turn, later ends in an API error.
        const followUps = [];
        // Ledgered inputs this prompt picked up that are not pending turns
        // themselves; matched to their host after every envelope is marked
        // seen, so a host listed later in the same prompt still counts.
        const foldCandidates = [];
        if (typeof ev.prompt === 'string' && ev.prompt) {
          for (const m of ev.prompt.matchAll(UPS_ENVELOPE_TURN_ID_RE)) {
            const seenPending = this.pendingTurns.get(m[1]);
            if (seenPending && seenPending.seen !== true) {
              seenPending.seen = true;
              // The query this turn runs in. Its StopFailure carries the same
              // prompt_id, which is how an API-error end is attributed exactly.
              if (ev.promptId && !seenPending._promptId) seenPending._promptId = ev.promptId;
              this._logEvent('cli-ups-seen', { turn_id: m[1] });
            }
            // 0.13 D2: pickup transitions the ledger entry too — for injected
            // (no-pending) inputs this is THE fold/next-cycle signal that
            // cancels drop detection; for primaries it cancels the delivery
            // watchdog. A late pickup (queued inject becoming the next cycle)
            // landing inside the drop-confirm window cancels it here.
            const lEntry = this.inputLedger.get(m[1]);
            if (lEntry) {
              if (lEntry.state === 'written' || lEntry.state === 'fold-suspected') {
                this._ledgerTransition(m[1], 'seen');
                if (!seenPending) this._logEvent('cli-ups-seen', { turn_id: m[1] });
              }
              // 0.13 D3: the picked-up message anchors the cycle's visuals.
              if (anchorMsgId == null && lEntry.msgId != null) anchorMsgId = lEntry.msgId;
              if (!seenPending) foldCandidates.push(lEntry);
              // A follow-up the user cancelled with /stop is not waiting for an
              // answer, even if claude still runs it.
              if (lEntry.source !== 'primary' && lEntry.msgId != null && lEntry.state !== 'cancelled') {
                followUps.push({ msgId: lEntry.msgId, turnId: m[1] });
              }
            }
          }
        }
        for (const lEntry of foldCandidates) this._noteFoldHost(lEntry, ev.promptId);
        // Track the prompt until its query ends (see _openPrompts). A prompt a
        // pending turn runs in is settled through that turn, so it answers no
        // follow-ups of its own: a late failure of an already-settled turn can
        // then never send a second reply. Any other prompt (a follow-up that
        // runs as its own cycle, a wakeup, a self-check) keeps the follow-ups
        // it picked up, including ones a fold's repeat UserPromptSubmit adds.
        if (ev.promptId) {
          let ownedByPending = false;
          for (const p of this.pendingTurns.values()) {
            if (p._promptId === ev.promptId) { ownedByPending = true; break; }
          }
          const open = this._openPrompts.get(ev.promptId);
          if (!open) {
            this._openPrompts.set(ev.promptId, { turnOwned: ownedByPending, followUps: ownedByPending ? [] : followUps });
            if (this._openPrompts.size > OPEN_PROMPT_CAP) {
              const [evictedId, evicted] = this._openPrompts.entries().next().value;
              this._openPrompts.delete(evictedId);
              this._logEvent('cli-open-prompt-evicted', {
                turn_owned: evicted.turnOwned,
                follow_up_count: evicted.followUps.length,
              });
            }
          } else if (ownedByPending) {
            // A pending turn folded into a prompt that began as claude's own
            // cycle takes it over: the turn's settlement answers it, so the
            // follow-ups it held get no error notice of their own later.
            open.turnOwned = true;
            open.followUps = [];
          } else {
            for (const f of followUps) {
              if (!open.followUps.some((known) => known.turnId === f.turnId)) open.followUps.push(f);
            }
          }
        }
        this.emit('turn-start', {
          backend: this.backend,
          sessionId: this.claudeSessionId,
          // 0.13 D3: lets the session feedback controller distinguish a
          // normal turn (has pending — per-turn visuals own it) from an
          // autonomous/injected cycle (no pending — the controller's job).
          hasPending: this.pendingTurns.size > 0,
          anchorMsgId,
        });
        return;

      case 'PreToolUse': {
        if (!isStreamToolHook) {
          for (const pending of this.pendingTurns.values()) {
            if (pending.seen === true) pending._hadToolCall = true;
          }
        }
        const activePending = this.pendingTurns.size === 1
          ? this.pendingTurns.values().next().value
          : null;
        if (activePending && ev.toolUseId) {
          (activePending.activeToolIds ||= new Set()).add(ev.toolUseId);
        } else if (this.pendingTurns.size > 0) {
          this._cleanRestartEvidenceLost = true;
        }
        // Phase 1.3: synthesize subagent-start from Agent PreToolUse so the
        // reactor can show a distinct subagent-specific reaction during long
        // subagent runs. agent_type lives in tool_input.subagent_type per
        // claude's Task-tool schema.
        if (ev.toolName === 'Agent') {
          const subagentType = ev.toolInput?.subagent_type
            || ev.toolInput?.agent_type
            || 'general-purpose';
          // Finding 0.12-M4: SubagentStop carries agent_id/agent_type but
          // NOT the originating Agent tool_use_id, so without help the
          // subagent-start/subagent-done rows share no JOIN key (the
          // documented soak query on $.tool_use_id returns zero rows).
          // Track the in-flight Agent tool_use_id keyed by subagent type so
          // the paired SubagentStop below can stamp it onto subagent-done.
          (this._pendingSubagentStarts ||= []).push({
            agentType: subagentType,
            toolUseId: ev.toolUseId,
          });
          this.emit('subagent-start', {
            agentType: subagentType,
            // PreToolUse for Agent carries no agent_id (set later on
            // SubagentStop). We still emit the start event so the reactor
            // can transition into SUBAGENT state immediately.
            toolUseId: ev.toolUseId,
            // B3: in-flight sub-agent count so the reactor holds a "working" face
            // (suppresses the 🥱/😨 decay) until the LAST sub-agent finishes.
            inFlight: this._pendingSubagentStarts.length,
            backend: this.backend,
          });
          return;
        }
        // Process-contract emit shape: (toolName) only — matches TmuxProcess
        // and the SDK callback signature (sessionKey, toolName, entry). A
        // separate 'tool-use-detail' event carries the richer payload for
        // downstream consumers that want input/agentId/etc.
        this.emit('tool-use', ev.toolName);
        this.emit('tool-use-detail', {
          name: ev.toolName,
          input: ev.toolInput,
          agentId: ev.agentId,
          agentType: ev.agentType,
          toolUseId: ev.toolUseId,
          backend: this.backend,
        });
        return;
      }

      case 'PostToolUse':
        for (const pending of this.pendingTurns.values()) {
          if (!isStreamToolHook && pending.seen === true) {
            pending._hadToolCall = true;
          }
          pending.activeToolIds?.delete(ev.toolUseId);
        }
        this.emit('tool-result', {
          name: ev.toolName,
          durationMs: ev.durationMs,
          agentId: ev.agentId,
          agentType: ev.agentType,
          toolUseId: ev.toolUseId,
          isError: ev.toolResponse?.isError === true,
          backend: this.backend,
        });
        return;

      case 'SubagentStop': {
        // Finding 0.12-M4: recover the originating Agent tool_use_id so the
        // subagent-start/subagent-done pair is JOINable. Prefer a match on
        // agent type (correct for parallel subagents of different types);
        // fall back to the oldest pending start when types don't line up.
        let subagentToolUseId = null;
        const pendingStarts = this._pendingSubagentStarts;
        if (pendingStarts && pendingStarts.length) {
          let idx = pendingStarts.findIndex(s => s.agentType === ev.agentType);
          if (idx < 0) idx = 0;
          subagentToolUseId = pendingStarts.splice(idx, 1)[0]?.toolUseId ?? null;
        }
        this.emit('subagent-done', {
          agentType: ev.agentType,
          agentId: ev.agentId,
          durationMs: ev.durationMs,
          toolUseId: subagentToolUseId,
          // B3: remaining in-flight sub-agents (post-decrement). 0 ⇒ the reactor
          // resumes the normal stall/freeze cascade.
          inFlight: this._pendingSubagentStarts.length,
          backend: this.backend,
        });
        return;
      }

      case 'Stop': {
        // 0.13 D1 rung 1: Stop ends the turn ONLY when the ending cycle is
        // attributable to it. Stop carries no turn_id, and claude-side cycles
        // polygram never registered a pending for are routine (/compact +
        // bg-work self-checks via fireUserMessage, ScheduleWakeup cycles, a
        // non-folded inject running as its own cycle — the P0 spike confirmed
        // such cycles DO fire Stop). Pre-D1 the rc.16 branch finalized the
        // single pending on ANY Stop — a foreign cycle's Stop could close a
        // queued, never-picked-up user turn and deliver the FOREIGN cycle's
        // last_assistant_message as its answer (seam S5's Stop-identity gap).
        //
        // A Stop means this prompt's query (and every older prompt merged into
        // it) ended normally, so a StopFailure that shows up later must not
        // report their follow-ups as unanswered.
        if (ev.promptId) this._closePromptsThrough(ev.promptId);
        const preStopPendingCount = this.pendingTurns.size;
        const workflowSnapshot = preStopPendingCount === 0 && ev.stopHookActive !== true
          ? this._captureWorkflowCompletionSnapshot(ev)
          : null;
        const info = {
          stopHookActive: ev.stopHookActive,
          lastAssistantMessage: ev.lastAssistantMessage,
          backend: this.backend,
        };
        // Legacy (rung 3) turns already resolving via a reply quiet-window
        // consume this via their per-turn onStop listener (the text-fallback
        // rescue inside _resolveTurn). Emit first so that path runs
        // synchronously before the attribution branch below.
        this.emit('stop-hook', info);

        // A stop-hook-forced continuation means the cycle is, by definition,
        // NOT over — never finalize on it. (Unobserved in 30d of prod data;
        // cheap insurance per the design's round-2 review.)
        if (ev.stopHookActive === true) {
          this._logEvent('cli-stop-hook-active-ignored', { pending_count: this.pendingTurns.size });
          return;
        }

        if (this.pendingTurns.size === 1) {
          const [turnId, p] = [...this.pendingTurns.entries()][0];
          if (!p._stopGracePending) {
            const attributed = p.seen === true || (p.replies?.length || 0) > 0;
            if (attributed) {
              // Finalize through a short grace; any same-session activity
              // inside it proves this Stop was stale/foreign (lagged ndjson
              // delivery) and cancels — the turn falls back to rung 2.
              this._beginAttributedStopGrace(turnId, p, info);
            } else {
              // Never picked up (no UPS-seen) and never replied — this Stop
              // belongs to a foreign cycle. Ignore it loudly; the pending
              // ends via its own pickup→Stop, rung 2, or the ceilings.
              this._logEvent('cli-stop-foreign', {
                turn_id: turnId,
                session_id: this.claudeSessionId,
              });
            }
          } else if (p._stopGraceDeferred === true) {
            // A Stop landed while we're deferring finalize for an in-flight
            // sub-agent: refresh the captured last_assistant_message so the
            // eventual finalize delivers the LATEST produced answer (claude's real
            // end-of-work text), not the boundary Stop's stale/partial text.
            this._captureStopHookData(p, info);
          }
        } else if (this.pendingTurns.size > 1) {
          // Can't attribute Stop to one of several concurrent turns — surface
          // it so a turn that waited for its grace timer (instead of resolving
          // on Stop) is explained in the events DB.
          this._logEvent('cli-stop-unattributed', { pending_count: this.pendingTurns.size });
        }

        if (preStopPendingCount === 0 && this.pendingTurns.size === 0) {
          this._beginWorkflowCompletionDecision(workflowSnapshot);
        }

        // 0.12.0-rc.13 proactive compaction warning: on turn-end, if enabled
        // for this chat and not already warned this climb, sample context
        // occupancy from the transcript and warn (propose /compact) BEFORE
        // claude auto-compacts mid-turn and detaches the bridge. Fire-and-
        // forget — transcript IO must never block the stop path.
        if (this.compactionWarn?.enabled && !this._compactionWarned && ev.transcriptPath) {
          this._maybeProactiveCompactionWarn(ev.transcriptPath);
        }
        return;
      }

      case 'StopFailure':
        // A main-thread query ended in an API error (claude's own retries are
        // exhausted). Deliberately NOT routed through the Stop machinery: its
        // last_assistant_message is the rendered provider error (with the
        // gateway host), which the Stop fallback or the workflow-completion
        // path would deliver to the user as the answer.
        this._handleStopFailure(ev);
        return;

      case 'PreCompact':
        // 0.12.0-rc.13: auto-compaction is the event that detaches the
        // channels MCP bridge mid-turn. Record it; and on the dangerous AUTO
        // case (manual /compact is the user's own deliberate action — never
        // nag), emit a reactive warning the chat layer posts. The proactive
        // warning (on Stop) tries to PREVENT this; this is the backstop.
        this._logEvent('cli-compaction-imminent', { trigger: ev.trigger });
        if (this.compactionWarn?.enabled && ev.trigger === 'auto') {
          this.emit('compaction-warn', {
            kind: 'reactive',
            trigger: 'auto',
            sessionId: this.claudeSessionId,
            backend: this.backend,
          });
        }
        return;

      case 'PostCompact':
        // Context just dropped — re-arm the proactive warn-once so the next
        // climb can warn again.
        this._compactionWarned = false;
        this._logEvent('cli-compaction-done', { trigger: ev.trigger });
        return;

      case 'Notification':
        // 0.12 Phase 4.5: hook Notification → admin approval card on
        // chats with non-bypass permissionMode. Anthropic documents
        // Notification as firing for two cases:
        //   (a) a tool needs operator permission, OR
        //   (b) claude has been idle long enough that the user has
        //       stopped paying attention.
        // We can only respond to (a). The Notification hook payload
        // carries `tool_name`/`tool_input` when it's a permission
        // request; both are null for (b). Gate on toolName presence.
        //
        // Under bypassPermissions (the default), claude doesn't fire
        // Notification for tool permissions at all — so this branch
        // is effectively unreachable for default chats. We add the
        // permissionMode guard belt-and-braces in case claude ever
        // changes that behavior. R11 (the send-keys response race
        // window) is documented in the risk register; soak metric
        // `permission-response-mismatch` tracks it.
        if (this.permissionMode === 'bypassPermissions') {
          this.emit('notification', { raw: ev.raw, backend: this.backend });
          return;
        }
        if (!ev.toolName) {
          // Idle-attention Notification; nothing for polygram to do.
          this.emit('notification', { raw: ev.raw, backend: this.backend });
          return;
        }
        // Hook Notification for permission has no native request_id — use
        // tool_use_id when present, else synthesize. The respond callback
        // sends "1" then Enter (approve) or "2" then Enter (deny) into
        // the tmux pane. tmux-runner's input lock guarantees atomicity
        // per session, but the race between hook fire and operator click
        // is documented R11 — best-effort.
        {
          const requestId = ev.toolUseId || `hook-notification-${Date.now()}`;
          const toolName = ev.toolName;
          // Finding #11 fix: pass the STRUCTURED tool_input through. makeCanUseTool
          // matches gated patterns via matchesAnyPattern, which reads
          // input.command (Bash) / input.url (WebFetch) — a formatted STRING
          // makes those undefined so a gated `Bash(rm *)` never matches and the
          // tool is allowed with NO approval card (silent gating bypass). The
          // hook Notification payload carries structured tool_input, so forward
          // it as-is; the approval card (approvalCardText) renders a structured
          // object fine — same shape the SDK canUseTool path already uses. Fall
          // back to the formatted-string preview only if claude sent no
          // structured tool_input (degenerate — tool needs perm but no input).
          const toolInput = (ev.toolInput && typeof ev.toolInput === 'object')
            ? ev.toolInput
            : this._formatToolInputForApproval(
                ev.prompt || null,
                typeof ev.toolInput === 'string' ? ev.toolInput : JSON.stringify(ev.toolInput || {}),
              );
          this.emit('approval-required', {
            id: requestId,
            toolName,
            toolInput,
            sessionId: this.claudeSessionId,
            backend: this.backend,
            // respond closure pipes the verdict back to claude via
            // tmux send-keys. claude's TUI permission prompt uses
            // "1" for accept, "2" for accept-always, "3" for deny.
            // We map verdicts: 'allow' → "1", 'deny' → "3".
            // Skipping "2" (always-allow) is deliberate — polygram
            // never wants per-session always-approve since that would
            // bypass future approval cards within the same session.
            respond: async (decision, _message) => {
              const key = decision === 'allow' ? '1' : '3';
              if (!this.tmuxSession || !this.runner?.sendControl) {
                this.logger.warn?.(
                  `[${this.label}] cli: respond cannot send-keys — tmuxSession=${!!this.tmuxSession} sendControl=${!!this.runner?.sendControl}`,
                );
                return;
              }
              try {
                await this.runner.sendControl(this.tmuxSession, key);
                await this.runner.sendControl(this.tmuxSession, 'Enter');
              } catch (err) {
                this.logger.warn?.(
                  `[${this.label}] cli: respond send-keys failed (${key}+Enter): ${err.message}`,
                );
                this._logEvent('cli-permission-respond-failed', {
                  request_id: requestId,
                  decision,
                  error: err.message,
                });
              }
            },
          });
        }
        return;

      case 'parse-error':
        // rc.42 #8 mirror: surface persistent hook-stream parse failures
        // so the soak can count them. Channel-protocol equivalent of the
        // tmux backend's hook-tail-error.
        this.emit('hook-parse-error', { error: ev.error, raw: ev.raw });
        return;

      case 'unknown':
        // 2.1.143-style schema drift would land here. Log + continue.
        this.logger.warn?.(`[${this.label}] unknown hook event: ${ev.raw?.hook_event_name}`);
        return;

      default:
        // Future event types added to KNOWN_EVENT_NAMES but not yet wired
        // here. Forward generically so callers can subscribe.
        this.emit('hook-event', ev);
        return;
    }
  }

  /**
   * Drain on unexpected bridge socket loss (claude crash, bridge crash,
   * EOF). Extracted from the inline 'bridge-disconnected' handler so the
   * teardown is testable and consistent with _doKill.
   *
   * Findings 0.12-L5 + L6: in addition to clearing the per-turn timers
   * and rejecting pendings (the original P1 #5 behavior), this now also
   * (L5) removes each turn's stop-hook listener — this drain does NOT go
   * through Process.kill()'s blanket removeAllListeners, so a turn torn
   * down mid-stop-grace would otherwise leak its onStop closure — and
   * (L6) clears _interruptGraceTimer, matching _doKill (a /stop verdict
   * landing just before the disconnect would otherwise leave a stray
   * timer on the dead instance).
   */
  async _handleBridgeDisconnected(reason = 'socket-close') {
    if (this._cleanRestartRetiring) {
      this.bridgeReady = false;
      this.mcpReady = false;
      return;
    }
    this._cleanRestartEvidenceLost = true;
    this.bridgeReady = false;
    this.mcpReady = false;
    this._stopStartupPingLoop();
    if (this.closed || this._bridgeDisconnecting) return;
    this._bridgeDisconnecting = true;
    this._bridgeDisconnectErrorPromise = this._bridgeDisconnectError();
    const disconnectError = await this._bridgeDisconnectErrorPromise;
    this._invalidatePendingDeliveryWork();
    this.logger.warn?.(`[${this.label}] channels: bridge disconnected unexpectedly (${reason})`);
    // L6: clear the interrupt grace timer alongside the rest of the lifecycle.
    if (this._interruptGraceTimer) {
      clearTimeout(this._interruptGraceTimer);
      this._interruptGraceTimer = null;
    }
    // P1 #5: drain pendingTurns immediately so hardTimers don't run 10min.
    for (const [, pending] of this.pendingTurns) {
      if (pending.quietTimer) clearTimeout(pending.quietTimer);
      if (pending.hardTimer) clearTimeout(pending.hardTimer);
      if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
      if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer);
      if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);   // 0.13 D1
      // L5: remove the per-turn stop-hook listener (this path bypasses
      // Process.kill()'s removeAllListeners).
      if (pending._onStop) this.off('stop-hook', pending._onStop);
      try { pending.reject(disconnectError); } catch {}
    }
    this.pendingTurns.clear();
    this.pendingQueue.length = 0;
    this.inFlight = false;
    // 0.12: drop the interactive-question keep-alive here too, for parity with
    // _doKill — pm reacts to 'bridge-disconnected' by killing us anyway, but don't
    // depend on that ordering to stop the 60s interval / clear the open set.
    this._stopQuestionKeepAlive();
    this._openQuestions.clear();
    this._clearLedgerTimers();       // 0.13 D2
    this.emit('bridge-disconnected', { code: disconnectError.code });
    this._logEvent('bridge-disconnected', { reason, code: disconnectError.code });
  }

  async _bridgeDisconnectError() {
    if (!this.sessionLauncher) {
      return Object.assign(new Error('bridge disconnected'), { code: 'BRIDGE_DISCONNECTED' });
    }

    let processAlive = false;
    if (this.tmuxSession && typeof this.runner?.sessionProcessAlive === 'function') {
      let timeout;
      try {
        processAlive = await Promise.race([
          this.runner.sessionProcessAlive(this.tmuxSession),
          new Promise(resolve => {
            timeout = setTimeout(() => resolve(false), 250);
            timeout.unref?.();
          }),
        ]);
      } catch (err) {
        this.logger.warn?.(`[${this.label}] channels: could not verify contained process after bridge disconnect: ${err.message}`);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    }
    if (processAlive) {
      return Object.assign(new Error('bridge disconnected'), { code: 'BRIDGE_DISCONNECTED' });
    }
    return Object.assign(new Error('contained session process was lost'), { code: 'SESSION_PROCESS_LOST' });
  }

  async _doKill(reason) {
    this.closed = true;
    this.inFlight = false;
    this._cancelPendingBridgeHandshake('KILLED', `session killed: ${reason}`);
    this._invalidatePendingDeliveryWork();
    this._stopStartupPingLoop();

    this._stopQuestionKeepAlive();   // 0.12: drop the interactive-question keep-alive
    this._openQuestions.clear();
    this._clearLedgerTimers();       // 0.13 D2

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongWatchdog) {
      clearInterval(this.pongWatchdog);
      this.pongWatchdog = null;
    }
    if (this._interruptGraceTimer) {
      clearTimeout(this._interruptGraceTimer);
      this._interruptGraceTimer = null;
    }

    // Drain pending turns — error code 'KILLED' matches the SDK/tmux contract
    for (const [, pending] of this.pendingTurns) {
      if (pending.quietTimer) clearTimeout(pending.quietTimer);
      if (pending.hardTimer) clearTimeout(pending.hardTimer);
      if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
      if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer);
      if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);   // 0.13 D1
      if (pending._onStop) this.off('stop-hook', pending._onStop); // L5
      const err = new Error(`session killed: ${reason}`);
      err.code = 'KILLED';
      pending.reject(err);
    }
    this.pendingTurns.clear();

    // Also drain anything sitting in the inherited pendingQueue (Process base class
    // surface — Process contract C5 requires this even though channels normally
    // routes through pendingTurns).
    while (this.pendingQueue.length) {
      const item = this.pendingQueue.shift();
      try { item.clearTimers?.(); } catch {}
      try {
        const err = new Error(`session killed: ${reason}`);
        err.code = 'KILLED';
        item.reject?.(err);
      } catch {}
    }

    // Tear down tmux (graceful via runner).
    if (this.tmuxSession) {
      try {
        await this.runner.killSession(this.tmuxSession);
      } catch (err) {
        this.logger.warn?.(`[${this.label}] channels: tmux kill failed: ${err.message}`);
      }
    }

    // M1: bridge server owns socket + bridge connection teardown
    if (this.bridgeServer) {
      try { await this.bridgeServer.close(); } catch {}
      this.bridgeServer = null;
    }
    // P0 #1: unlink the secret-bearing mcp-config file too
    if (this.mcpConfigPath) {
      try { fs.unlinkSync(this.mcpConfigPath); } catch {}
    }

    // Phase 1.3: tear down hook tail + clean per-session hook files.
    if (this._hookTail) {
      try { this._hookTail.close(); } catch {}
      this._hookTail = null;
    }
    if (this.botName && this.claudeSessionId) {
      try { removeHookFiles({ botName: this.botName, sessionId: this.claudeSessionId, hooksDir: this._hooksDir }); } catch {}
    }
    // File-send staging: remove the whole per-session dir on kill (purge only
    // empties it between turns; kill is end-of-life so drop it entirely).
    if (this.attachmentStagingDir) {
      try { fs.rmSync(this.attachmentStagingDir, { recursive: true, force: true }); } catch {}
      this.attachmentStagingDir = null;
    }

    this.emit('close', 0);
  }

  /**
   * F#24: implement injectUserMessage for the autosteer / mid-turn fold UX.
   * Polygram's autosteer flow (lib/handlers/autosteer.js) calls
   * pm.injectUserMessage when a follow-up message arrives while a turn is
   * in flight. Pre-fix the channels backend inherited the base-class
   * default (returns false) → caller's tryAutosteer reported false → no
   * AUTOSTEERED (✍) reaction was set → the follow-up msg sat with no
   * visible reactor state until the stdin-lock released. Now: write the
   * follow-up as a fresh user_msg to the bridge. claude receives it as
   * the next channel notification, typically absorbing it into the
   * current turn's context (OpenClaw-style "merge into active" UX
   * preserved on channels).
   *
   * Note on the channels semantic vs SDK/tmux:
   *  - SDK pushes onto an inputController stream that claude reads
   *    interleaved with model output (true mid-stream merge).
   *  - Tmux pastes into the TUI prompt buffer (TUI fold mechanic).
   *  - Channels: each user_msg notification queues in claude's input
   *    list. With a turn in flight, the second notification queues
   *    behind the active one. claude usually processes it in the same
   *    response cycle (the canonical "fold") but may treat it as a
   *    distinct next turn — the bridge protocol doesn't expose a
   *    true mid-stream merge primitive. Best available with current
   *    Channels protocol; UX-equivalent for most cases.
   *
   * Contract (matches SDK/tmux):
   *  - Returns false when: !inFlight, closed, !bridgeReady, empty
   *    content, sanitizes-to-empty.
   *  - Returns true on successful queue.
   *  - Emits 'inject-user-message' on success, 'inject-fail' on
   *    transport failure.
   *  - Sanitizes C0 control chars + DEL (parity with SDK/tmux); emits
   *    'prompt-sanitized' if any stripped.
   *  - NEVER throws (hot path; matches the cross-backend contract).
   *
   * @param {object} opts
   * @param {string} opts.content        — follow-up user text
   * @param {string} [opts.priority]     — 'next' | 'later' (advisory; channels can't enforce per-message scheduling)
   * @param {boolean} [opts.shouldQuery] — advisory; channels ignores (no inputController)
   * @param {string|number} [opts.msgId] — inbound Telegram msg_id, passed through to the bridge so claude's next reply can echo it via turn_id
   * @returns {boolean}
   */
  injectUserMessage({ content, priority = 'next', shouldQuery, msgId, source = 'inject' } = {}) {
    if (this.closed) return false;
    if (!this.inFlight) return false;                // base contract: no live turn → caller falls through
    // C5 (review 2026-06-12): a cancel is in flight (interrupt grace armed) —
    // inFlight is still true until the grace fires, but merging a follow-up into
    // work the user just stopped is wrong AND leaks a fresh 'written' ledger
    // entry the cancel-loop already passed (later re-delivery). Refuse so the
    // caller queues it as a fresh primary turn instead.
    if (this._interruptGraceTimer) return false;
    if (!this.bridgeReady) return false;
    if (typeof content !== 'string' || !content) return false;

    const safeContent = sanitizeInjectControlChars(content);
    if (!safeContent) return false;
    if (safeContent.length !== content.length) {
      this.emit('prompt-sanitized', {
        stripped: content.length - safeContent.length,
        source: 'inject',
      });
    }

    const turnId = crypto.randomUUID();
    const wrote = this._writeToBridge({
      kind: 'user_msg',
      turn_id: turnId,
      text: safeContent,
      chat_id: this.chatId,
      user: '',
      msg_id: msgId != null ? String(msgId) : '',
    });
    if (!wrote) {
      // Mirrors the tmux event shape (TmuxProcess.emit('inject-fail',
      // {err, source}) when pasteText rejects). C23 contract test depends
      // on err being a non-empty string.
      this.emit('inject-fail', { err: 'bridge write failed', source: 'inject' });
      return false;
    }
    // 0.13 D2: the injected turn_id is LEDGERED — pre-P3 it never escaped this
    // function, making fold/new-turn/drop indistinguishable (seam S4).
    this._ledgerAdd(turnId, { source, msgId });
    const lEntry = this.inputLedger.get(turnId);
    for (const [hostTurnId, pending] of this.pendingTurns) {
      pending._foldedCount = (pending._foldedCount || 0) + 1;
      if (lEntry) (lEntry._foldCountedTurnIds ||= new Set()).add(hostTurnId);
    }
    this._logEvent('inject-user-message', {
      session_key: this.sessionKey,
      chat_id: this.chatId,
      turn_id: turnId,
      source,
      priority: priority ?? null,
      should_query: shouldQuery ?? null,
      text_len: safeContent.length,
      msg_id: msgId != null ? String(msgId) : null,
    });
    this.emit('inject-user-message', {
      text_len: safeContent.length,
      priority: priority ?? null,
      shouldQuery: shouldQuery ?? null,
      msgId: msgId != null ? String(msgId) : null,
    });
    return true;
  }

  /**
   * Review AC7: fire-and-forget user-message into the bridge. Polygram's
   * /compact path, the boot-time compact-replay, and the bg-work stall
   * self-check use this to push a user-shaped
   * prompt without registering a pending turn. SDK/tmux implement this
   * differently per backend; channels just writes a user_msg to the bridge
   * with a fresh turn_id (which has no listener — so any reply Claude sends
   * falls into the autonomous-assistant-message path via
   * _recordReplyForPendingTurn's no-pending fallback).
   *
   * @param {string} text
   * @returns {boolean} true if queued, false on invalid input / no bridge
   */
  fireUserMessage(text) {
    if (typeof text !== 'string' || text.length === 0) return false;
    if (this.closed || !this.bridgeReady) return false;
    const turnId = crypto.randomUUID();
    this._ledgerAdd(turnId, { source: 'system' });   // 0.13 D2: visible, never redelivered
    this._writeToBridge({
      kind: 'user_msg',
      turn_id: turnId,
      text,
      chat_id: this.chatId,
      user: '',
      msg_id: '',
    });
    return true;
  }

  /**
   * Review AC8: clear session state so the NEXT send() starts fresh. Used
   * by /new and /reset slash commands. Does NOT kill the underlying claude
   * (would require a heavier teardown + respawn); only drops pending turns
   * + clears the claudeSessionId so the next send() starts a new claude
   * conversation (via the bridge's session_init flow on next user_msg).
   *
   * @returns {Promise<{closed: boolean, drainedPendings: number}>}
   */
  async resetSession({ reason = 'reset' } = {}) {
    this._cancelPendingBridgeHandshake('RESET', `session reset: ${reason}`);
    this._invalidatePendingDeliveryWork();
    let drained = 0;
    // First drain pendingTurns (channels-native bookkeeping). Each entry
    // ALSO has a matching pendingQueue row pushed at send(); we remove the
    // matched queue rows here so the queue drain below doesn't double-count.
    const channelsTurnIds = new Set();
    for (const [turnId, pending] of this.pendingTurns) {
      channelsTurnIds.add(turnId);
      drained++;
      if (pending.quietTimer) clearTimeout(pending.quietTimer);
      if (pending.hardTimer) clearTimeout(pending.hardTimer);
      if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
      if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer); // L5
      if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);   // 0.13 D1
      if (pending._onStop) this.off('stop-hook', pending._onStop);        // L5
      const err = new Error(`session reset: ${reason}`);
      err.code = 'RESET';
      try { pending.reject(err); } catch {}
    }
    this.pendingTurns.clear();
    // Drop interactive-question state too (parity with _doKill /
    // _handleBridgeDisconnected) — else the 60s keep-alive interval leaks and
    // _openQuestions is left stale on the reset session.
    this._stopQuestionKeepAlive();
    this._openQuestions.clear();
    // Now drain pendingQueue. Skip matching turnIds (already counted), reject
    // the rest (entries pushed by callers other than this.send — contract
    // test, tmux/sdk pm callback path).
    const remaining = [];
    for (const item of this.pendingQueue) {
      if (item.turnId && channelsTurnIds.has(item.turnId)) continue;
      remaining.push(item);
    }
    this.pendingQueue.length = 0;
    for (const item of remaining) {
      drained++;
      try { item.clearTimers?.(); } catch {}
      try {
        const err = new Error(`session reset: ${reason}`);
        err.code = 'RESET';
        item.reject?.(err);
      } catch {}
    }
    this.inFlight = false;
    // Clear claudeSessionId so getClaudeSessionId() in polygram doesn't
    // resume the same conversation on next send. The bridge will surface a
    // fresh id via session_init when claude re-initializes.
    this.claudeSessionId = null;
    // Step E: emit 'idle' BEFORE 'session-reset' so reaction-cyclers stop.
    // resetSession rejects pending turns with code=RESET without taking the
    // _resolveTurn path; without this emit, a HeartbeatReactor wired to this
    // CliProcess would keep cycling until the next 'thinking' (next send)
    // overwrote the state. Subscribers that care about the distinction can
    // still listen to 'session-reset' for the reason payload.
    if (drained > 0) this.emit('idle');
    this.emit('session-reset', { reason });
    this._logEvent('session-reset', { reason, drainedPendings: drained });

    // Review F#9: pm.resetSession removes this proc from procs map regardless
    // of the returned `closed` field, so leaving the underlying tmux session,
    // bridge socket server, and secret-bearing mcp-config tmp file alive is a
    // straight resource leak that compounds over /new /reset usage. Tear
    // those down here and return closed:true so the contract is honest.
    // (SDK/tmux backends can keep the underlying process alive across
    // resetSession; channels cannot because there's no in-place re-init
    // path — claude needs a fresh spawn to reset its conversation state.)
    this.closed = true;
    this._stopStartupPingLoop();
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongWatchdog) {
      clearInterval(this.pongWatchdog);
      this.pongWatchdog = null;
    }
    if (this._interruptGraceTimer) {
      clearTimeout(this._interruptGraceTimer);
      this._interruptGraceTimer = null;
    }
    if (this.tmuxSession) {
      try { await this.runner.killSession(this.tmuxSession); }
      catch (err) { this.logger.warn?.(`[${this.label}] channels: tmux kill on reset failed: ${err.message}`); }
      this.tmuxSession = null;
    }
    if (this.bridgeServer) {
      try { await this.bridgeServer.close(); } catch {}
      this.bridgeServer = null;
    }
    if (this.mcpConfigPath) {
      try { fs.unlinkSync(this.mcpConfigPath); } catch {}
      this.mcpConfigPath = null;
    }
    this.emit('close', 0);
    return { closed: true, drainedPendings: drained };
  }

  /**
   * Drain pendingQueue (Process base class surface — C6 contract).
   * Channels normally routes through pendingTurns; pendingQueue exists
   * for cross-backend symmetry on /stop, daemon shutdown, /new.
   */
  drainQueue(_code = 'INTERRUPTED') {
    let n = 0;
    while (this.pendingQueue.length) {
      const item = this.pendingQueue.shift();
      n++;
      try { item.clearTimers?.(); } catch {}
      try {
        // Review C6: error must carry the supplied code for parity with kill()'s
        // err.code='KILLED' (see kill() above). Callers branch on err.code.
        const err = new Error('drained');
        err.code = _code;
        item.reject?.(err);
      } catch {}
    }
    return n;
  }

  // ─── permission relay ─────────────────────────────────────────────

  /**
   * Called by polygram after the user taps an approve/deny button.
   * Sender allowlist + per-session binding MUST be enforced UPSTREAM
   * (in the daemon's TG button handler) — CliProcess assumes
   * any verdict reaching here is already authorized.
   */
  async respondToPermission(requestId, behavior) {
    if (behavior !== 'allow' && behavior !== 'deny') {
      throw new TypeError(`respondToPermission: behavior must be 'allow' or 'deny' (got ${behavior})`);
    }
    // Review F#8: stale-instance guard. The respond() closure captured at
    // 'approval-required' emit time is bound to THIS CliProcess. If the
    // user taps Approve/Deny 11+ min later, the original turn may have timed
    // out, the proc killed, and a new CliProcess spawned for the same
    // sessionKey. The closure still points to the dead instance; _writeToBridge
    // would silently no-op because bridgeServer is null post-kill. Without
    // this guard, the user sees nothing. Now we log + emit forensics + return
    // false so the caller (polygram's onApprovalRequired) can surface "your
    // approval came too late" to the operator if desired.
    if (this.closed) {
      this.logger.warn?.(
        `[${this.label}] channels: late perm verdict for request_id=${requestId} ` +
        `behavior=${behavior} — instance closed, dropping (was: silent no-op)`,
      );
      this._logEvent('channels-late-perm-verdict-dropped', {
        request_id: requestId,
        behavior,
      });
      return false;
    }
    // Review #8 (P1 security): idempotency. Double-fire writes two perm_verdict
    // messages for the same request_id, undefined Claude behavior. Tracking
    // resolved ids in a Set prevents the second write. Mirrors TmuxProcess's
    // _pendingApprovalId single-shot gate.
    if (this.respondedPermissions.has(requestId)) {
      this.logger.warn?.(
        `[${this.label}] channels: respondToPermission duplicate for request_id=${requestId} — dropped`,
      );
      return;
    }
    this.respondedPermissions.add(requestId);
    this._openApprovals.delete(requestId);
    this._writeToBridge({ kind: 'perm_verdict', request_id: requestId, behavior });
  }

  // ─── interactive questions (0.12 ask) ─────────────────────────────

  /**
   * Hand a question's answer back to the blocking `ask` tool call. `result` is
   * {answers:[...]} | {cancelled:true} | {timedout:true}. Stops the keep-alive
   * once no questions remain open. Called by pm.answerQuestion (from the handler).
   */
  writeQuestionAnswer(toolCallId, result) {
    this._openQuestions.delete(toolCallId);
    const noneLeft = this._openQuestions.size === 0;
    if (noneLeft) this._stopQuestionKeepAlive();
    const wrote = this._writeToBridge({ kind: 'question_answer', tool_call_id: toolCallId, result: result ?? {} });
    // Re-light progress: claude is about to resume working on the answer. The per-turn reactor
    // cleared when claude posted its reply + asked, and no tool hooks fired during the wait, so
    // it stayed cleared — the post-answer work was invisible ("why don't I see it working after
    // submit?", hire topic 2026-06-09). On a REAL answer (cancelled/timeout END the turn → let
    // the normal teardown clear), signal polygram to re-arm the turn's working reaction.
    if (noneLeft && result && !result.cancelled && !result.timedout) {
      this.emit('question-resumed');
    }
    // 0.13 D1: the wait is over either way — restart the activity clock so a
    // replied turn's rung-2 finalize resumes (real answer: claude works on;
    // cancelled/timedout: claude wraps up — rung 2 then ends the tail cleanly).
    if (noneLeft) this._noteActivity('question-answered');
    return wrote;
  }

  _startQuestionKeepAlive() {
    if (this._questionKeepAliveTimer) return;
    this._questionKeepAliveTimer = setInterval(() => {
      if (this._openQuestions.size === 0) { this._stopQuestionKeepAlive(); return; }
      // claude is idle waiting on the answer → no tool hooks → reset the idle
      // ceiling so the turn isn't killed mid-question. (Rung 2 is suspended
      // while a question is open, so this only feeds the hardTimer.)
      this._noteActivity('question-keepalive');
    }, 60_000);
    this._questionKeepAliveTimer.unref?.();
  }

  _stopQuestionKeepAlive() {
    if (this._questionKeepAliveTimer) { clearInterval(this._questionKeepAliveTimer); this._questionKeepAliveTimer = null; }
  }

  // ─── socket plumbing ──────────────────────────────────────────────

  _writeToBridge(obj) {
    // M1: delegate to ChannelsBridgeServer.writeMessage which handles
    // "no live connection" warn + write try/catch uniformly.
    // Review F#18: return boolean so callers (notably send()) can detect
    // a no-bridge condition and reject the pending immediately instead
    // of waiting for hardTimer.
    if (!this.bridgeServer) return false;
    try {
      this.bridgeServer.writeMessage(obj);
      return true;
    } catch (err) {
      this.logger.warn?.(`[${this.label}] channels: _writeToBridge failed: ${err.message}`);
      return false;
    }
  }

  _startStartupPingLoop() {
    if (this.startupPingTimer) return;
    this._writeToBridge({ kind: 'ping' });
    this.startupPingTimer = setInterval(() => {
      this._writeToBridge({ kind: 'ping' });
    }, PING_INTERVAL_MS);
    this.startupPingTimer.unref?.();
  }

  _stopStartupPingLoop() {
    if (!this.startupPingTimer) return;
    clearInterval(this.startupPingTimer);
    this.startupPingTimer = null;
  }

  _startPingLoop() {
    // P1 #6: seed lastPongAt so the watchdog has a fresh baseline.
    this.lastPongAt = Date.now();
    this.pingTimer = setInterval(() => {
      this._writeToBridge({ kind: 'ping' });
    }, PING_INTERVAL_MS);
    this.pingTimer.unref?.();
    this.pongWatchdog = setInterval(() => {
      if (this.closed || !this.bridgeReady) return;
      const elapsed = Date.now() - this.lastPongAt;
      if (elapsed > PONG_TIMEOUT_MS) {
        this.logger.warn?.(
          `[${this.label}] channels: pong watchdog tripped after ${elapsed}ms — declaring bridge dead`,
        );
        // Trigger the same recovery path as a socket-close: forcibly destroy
        // the bridge connection so 'bridge-disconnected' fires (drains
        // pendingTurns, ProcessManager kills dead instance for lazy respawn).
        if (this.bridgeServer) this.bridgeServer.destroyConnection();
      }
      // Review F#17: piggyback mid-turn dialog detection on the same 5s tick.
      // Fire-and-forget — _pollMidTurnDialogs swallows its own errors so the
      // pong watchdog stays clean.
      this._pollMidTurnDialogs().catch((err) => {
        this.logger.warn?.(`[${this.label}] channels: mid-turn poll failed: ${err.message}`);
      });
      // 0.12.0 background-work lifecycle: idle-side stall-watchdog, the mirror of
      // _pollMidTurnDialogs (which only runs during turns). Fire-and-forget.
      this._pollBackgroundWork().catch((err) => {
        this.logger.warn?.(`[${this.label}] channels: bg-work poll failed: ${err.message}`);
      });
    }, PONG_CHECK_INTERVAL_MS);
    this.pongWatchdog.unref?.();
  }

  /**
   * Review F#17: capture-pane scan for known interactive prompts that can
   * fire mid-turn without surfacing as MCP notifications. Examples:
   *   - Session-age "Resume from summary?" menu (if claude renders it
   *     after the turn started, post-startup-gate)
   *   - Future usage-limit / context-overflow menus that Anthropic might
   *     add to the TUI
   *
   * Action per pattern is declared in MID_TURN_PROMPTS. Defaults to 'enter'
   * (dismiss with sendControl(Enter)); 'emit-only' surfaces telemetry
   * without auto-action — use when the right response depends on operator
   * judgment.
   *
   * Gated on `pendingTurns.size > 0` so we don't poll during idle —
   * matches the rationale "only check during turns, not all the time."
   * Rate-limited per-pattern so a dialog lingering across polls doesn't
   * spam telemetry / Enter keystrokes.
   *
   * Extracted as a separate async method so unit tests can drive it
   * directly without waiting for the setInterval tick.
   */
  /**
   * 0.12.0-rc.13: proactive compaction warning. Read the transcript's current
   * context occupancy and, if past the per-chat threshold, emit a
   * 'compaction-warn' the chat layer turns into "you're ~N% full, run
   * /compact" — giving the user a window to compact on their terms BEFORE
   * claude auto-compacts mid-turn (which detaches the channels bridge). Warns
   * once per climb (this._compactionWarned), re-armed on PostCompact.
   * Fire-and-forget: swallows its own errors so transcript IO never breaks
   * the turn-end path.
   */
  async _maybeProactiveCompactionWarn(transcriptPath) {
    try {
      if (!this.compactionWarn?.enabled || this._compactionWarned) return;
      const usage = await readContextTokens(transcriptPath);
      if (!usage) return;
      const pct = contextPct(usage.total, this.autoCompactWindow ?? undefined) * 100;
      if (pct < this.compactionWarn.thresholdPct) return;
      if (this._compactionWarned) return;   // re-check after the async gap
      this._compactionWarned = true;
      this.emit('compaction-warn', {
        kind: 'proactive',
        pct: Math.round(pct),
        totalTokens: usage.total,
        sessionId: this.claudeSessionId,
        backend: this.backend,
      });
    } catch (err) {
      this.logger.warn?.(`[${this.label}] compaction-warn sample failed: ${err.message}`);
    }
  }

  /**
   * docs/AUTH_DISABLED_DETECTION_SPEC.md: reject every currently-pending
   * turn with err.code = 'AUTH_DISABLED' once the pane watchdog confirms
   * Anthropic has disabled Claude subscription access for this account.
   * Mirrors resetSession's drain shape (cli-process.js resetSession,
   * ~line 3697) — match-and-reject pendingQueue entries by turnId rather
   * than _handleBridgeDisconnected's blunt `pendingQueue.length = 0`
   * truncation, which would leak orphaned promises. Does NOT kill the tmux
   * session or clear claudeSessionId (mirrors TURN_TIMEOUT, not
   * resetSession) — whether to notify an operator, pause the chat, or wait
   * for the org to re-enable access is a downstream-consumer policy
   * decision, not this shared engine's to make.
   */
  _rejectPendingTurnsAuthDisabled() {
    const makeErr = authDisabledError;
    const channelsTurnIds = new Set();
    let drained = 0;
    for (const [turnId, pending] of this.pendingTurns) {
      channelsTurnIds.add(turnId);
      drained++;
      if (pending.quietTimer) clearTimeout(pending.quietTimer);
      if (pending.hardTimer) clearTimeout(pending.hardTimer);
      if (pending.absoluteTimer) clearTimeout(pending.absoluteTimer);
      if (pending._stopGraceTimer) clearTimeout(pending._stopGraceTimer);
      if (pending._activityQuietTimer) clearTimeout(pending._activityQuietTimer);
      if (pending._onStop) this.off('stop-hook', pending._onStop);
      try { pending.reject(attachReplaySafety(makeErr(), pending)); } catch {}
    }
    this.pendingTurns.clear();

    const remaining = [];
    for (const item of this.pendingQueue) {
      if (item.turnId && channelsTurnIds.has(item.turnId)) continue;
      remaining.push(item);
    }
    this.pendingQueue.length = 0;
    for (const item of remaining) {
      drained++;
      try { item.clearTimers?.(); } catch {}
      try { item.reject?.(attachReplaySafety(makeErr(), item)); } catch {}
    }

    this.inFlight = false;
    // Step E parity (resetSession/fireTimeout/_finalizeTurn): emit 'idle'
    // BEFORE the detection event so a wired HeartbeatReactor stops cycling.
    if (drained > 0) this.emit('idle');
    this.emit('auth-disabled-detected', {
      sessionId: this.claudeSessionId,
      backend: this.backend,
      drainedPendings: drained,
    });
    this._logEvent('cli-auth-disabled-detected', { drained_pendings: drained });
    return drained;
  }

  async _pollMidTurnDialogs() {
    // AUTH_DISABLED_TAIL_LINES/_authDisabledArmed note: every early-return
    // guard below resets the arm flag. The two-consecutive-poll debounce
    // (docs/AUTH_DISABLED_DETECTION_SPEC.md) only means anything if "armed"
    // reflects the IMMEDIATELY PRECEDING poll actually re-observing the same
    // still-pending turn's pane. Without these resets, a turn that armed the
    // flag and then resolved normally (pendingTurns.size hits 0, this method
    // starts early-returning) would leave the flag stuck true — a later,
    // unrelated turn's very first poll could then falsely "confirm" against
    // that stale arm instead of its own second observation.
    if (this.closed) { this._authDisabledArmed = false; return; }
    if (this.pendingTurns.size === 0) { this._authDisabledArmed = false; return; }        // no work to do when idle
    // 0.12 interactive questions: while an `ask` is open claude sits idle at the
    // prompt waiting on the tool result — so the pane shows no "esc to interrupt"
    // and the question's own echoed text (a "?"/numbered list/"Yes/No") would
    // false-trip the unknown-prompt heuristic + starve the STALL heartbeat. The
    // keyboard lives on Telegram; suppress the pane watchdog while a question is open.
    if (this._openQuestions.size > 0) { this._authDisabledArmed = false; return; }
    if (!this.tmuxSession) { this._authDisabledArmed = false; return; }                   // pre-spawn / post-kill
    if (typeof this.runner?.captureWide !== 'function') { this._authDisabledArmed = false; return; }

    let pane;
    try {
      pane = await this.runner.captureWide(this.tmuxSession);
    } catch (err) {
      // captureWide can fail if tmux died, session got renamed, etc. Log
      // once at warn (rate-limited by the outer pong loop's cadence) and
      // return — pong watchdog will eventually trip on the real symptom.
      // A failed capture didn't actually re-observe the pane, so it can't
      // count as a consecutive confirmation either way.
      this.logger.warn?.(`[${this.label}] channels: mid-turn captureWide failed: ${err.message}`);
      this._authDisabledArmed = false;
      return;
    }
    if (!pane) { this._authDisabledArmed = false; return; }

    // docs/AUTH_DISABLED_DETECTION_SPEC.md: checked first (most severe
    // signal) and against a BOUNDED TAIL, not the full ~1000-line pane —
    // see AUTH_DISABLED_TAIL_LINES for why. Two consecutive matching polls
    // required before acting; a single match only arms.
    const authDisabledTail = pane.split('\n').slice(-AUTH_DISABLED_TAIL_LINES).join('\n');
    if (AUTH_DISABLED_RE.test(authDisabledTail)) {
      if (this._authDisabledArmed) {
        this._authDisabledArmed = false;
        this.logger.warn?.(
          `[${this.label}] cli: AUTH_DISABLED detected (confirmed on 2 consecutive polls) — ` +
          `rejecting ${this.pendingTurns.size} pending turn(s)`,
        );
        this._rejectPendingTurnsAuthDisabled();
        return;   // skip the rest of this poll — pendingTurns is now empty
      }
      this._authDisabledArmed = true;
    } else if (this._authDisabledArmed) {
      this._authDisabledArmed = false;
    }

    // rc.14: removed the rc.11 pane-based "dead bridge" detection here. It
    // matched the BENIGN banner "server:water-bridge  no MCP server
    // configured with that name" — a cosmetic line that
    // `--dangerously-load-development-channels` + `--strict-mcp-config` prints
    // on EVERY healthy session (channel still delivers; reply tool still
    // works). The matcher false-fired ~5s into every channels turn and killed
    // healthy sessions. Real bridge loss is the socket-close path
    // (_handleBridgeDisconnected), not anything observable in the pane.

    const now = Date.now();

    // 0.12 Phase 3.2: liveness heartbeat. The TUI prints "esc to interrupt"
    // throughout any busy phase, including pure-thinking turns where no
    // hook events fire. Emit 'thinking' so sdkCallbacks.onThinking calls
    // reactor.heartbeat() — keeps the cascade at THINKING_DEEPEST (🤓)
    // instead of escalating to STALL (🥱). Idempotent — heartbeat just
    // resets a timer; safe to fire on every poll while claude is busy.
    if (STREAMING_HINT_RE.test(pane)) {
      this.emit('thinking');
      // 0.13 D1: the pane heartbeat is ACTIVITY for the finalizer ladder —
      // pure-thinking stretches fire ZERO hooks for 45s+ (that is this
      // heartbeat's whole reason to exist), so a hook-only quiet clock would
      // finalize a replied turn mid-thought (round-2 panel finding).
      this._noteActivity('pane-thinking');
    }

    let matchedKnownPrompt = false;
    for (const prompt of MID_TURN_PROMPTS) {
      if (!prompt.regex.test(pane)) continue;
      matchedKnownPrompt = true;
      const lastFiredAt = this.midTurnDialogLastFiredAt.get(prompt.name) || 0;
      if ((now - lastFiredAt) < MID_TURN_DEDUP_WINDOW_MS) continue;   // dedup
      this.midTurnDialogLastFiredAt.set(prompt.name, now);

      this.logger.warn?.(
        `[${this.label}] cli: mid-turn dialog detected name=${prompt.name} ` +
        `action=${prompt.action} pendingTurns=${this.pendingTurns.size}`,
      );
      this.emit('mid-turn-dialog-detected', {
        name: prompt.name,
        action: prompt.action,
        sessionId: this.claudeSessionId,
        backend: this.backend,
      });
      this._logEvent('cli-mid-turn-dialog-detected', {
        name: prompt.name,
        action: prompt.action,
        pending_count: this.pendingTurns.size,
      });

      if (prompt.action === 'enter' || prompt.action === 'keys') {
        // 'keys' sends a navigation sequence (e.g. Down,Enter to pick a
        // non-default dialog option); 'enter' stays the single-key dismissal.
        const keySeq = prompt.action === 'keys' ? prompt.keys : ['Enter'];
        for (let ki = 0; ki < keySeq.length; ki++) {
          if (ki > 0) await new Promise(r => setTimeout(r, 120));   // Ink can swallow same-batch keys
          try {
            await this.runner.sendControl(this.tmuxSession, keySeq[ki]);
          } catch (err) {
            this.logger.warn?.(
              `[${this.label}] cli: mid-turn ${keySeq[ki]} failed for ${prompt.name}: ${err.message}`,
            );
          }
        }
      }
      // 'emit-only': telemetry-only; operator decides next step.
      // Resume-dialog fix: the session-age dialog escaping to MID-TURN means
      // env suppression failed AND the startup gate didn't see it — same
      // soak-queryable event kind as the startup-gate fallback.
      if (prompt.name === 'session-age') {
        this._logEvent('session-age-dialog-fallback', { tmux_name: this.tmuxSession, phase: 'mid-turn' });
      }
    }

    // 0.12 Phase 3.3 (Q1 resolution): unknown-prompt heuristic. If the pane
    // doesn't match any known catalog entry but DOES look like a prompt
    // ("?" trailing, "(y/N)", "Yes/No", numeric option markers, "❯" cursor),
    // emit a telemetry event with the pane excerpt so polygram.js can surface
    // an admin card. We don't auto-dismiss — operator decides. Dedup window
    // applies the same as for known prompts to avoid spamming during a
    // lingering unknown dialog.
    if (!matchedKnownPrompt
        && !STREAMING_HINT_RE.test(pane)
        && UNKNOWN_PROMPT_HEURISTIC_RE.test(pane)) {
      const lastFiredAt = this.midTurnDialogLastFiredAt.get('__unknown__') || 0;
      if ((now - lastFiredAt) >= MID_TURN_DEDUP_WINDOW_MS) {
        this.midTurnDialogLastFiredAt.set('__unknown__', now);
        // Last ~10 lines as the excerpt — enough context for the operator.
        const excerpt = pane.split('\n').slice(-12).join('\n');
        this.emit('mid-turn-unknown-prompt', {
          excerpt,
          sessionId: this.claudeSessionId,
          backend: this.backend,
        });
        this._logEvent('cli-mid-turn-unknown-prompt', {
          pending_count: this.pendingTurns.size,
          excerpt_head: excerpt.slice(0, 200),
        });
      }
    }
  }
}

module.exports = { CliProcess };
