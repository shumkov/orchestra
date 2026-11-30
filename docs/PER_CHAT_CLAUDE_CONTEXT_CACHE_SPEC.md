# Per-session Claude CLI context window and prompt cache

A consumer can choose the auto-compaction window and prompt-cache lifetime for
each chat or topic, even when sessions share a tmux server. Orchestra accepts
normalized values. The consumer owns configuration parsing and inheritance.

| Factory or spawn-context option | Accepted value | Claude CLI environment variable |
| --- | --- | --- |
| `autoCompactWindow` | Safe integer from 100,000 through 1,000,000 tokens | `CLAUDE_CODE_AUTO_COMPACT_WINDOW` |
| `promptCacheTtl` | `'5m'` or `'1h'` | `CLAUDE_CODE_PROMPT_CACHE_TTL` |

Both options also accept `undefined` and `null`. For each option independently,
a defined spawn-context value takes precedence over the factory option. The
factory accepts a static value or a synchronous `(chatId, threadId, config)`
resolver. Only the Claude CLI backend evaluates these resolvers.

| Resolved value | tmux session environment |
| --- | --- |
| Omitted or `undefined` | Inherit the variable from tmux as before |
| `null` | Set the variable to an empty string so Claude applies its normal defaults or settings |
| Concrete value | Set the variable to the exact token count or TTL |

An invalid value raises a `TypeError` during CLI process construction. The tmux
runner accepts environment names matching `^[A-Za-z_][A-Za-z0-9_]*$` and string
values free of NUL characters. Codex rejects either Claude-specific context key
on presence, including a key with an undefined value. Typed options keep
validation and reload detection local to the CLI backend. A generic environment
map would expose unrelated variables. Server-wide settings would affect every chat.

Consumers that support live changes supply the resolved values on each spawn
context. A changed, defined value triggers the existing idle reload and resume
path. An active turn finishes before its next idle dispatch can apply a change.
An omitted option requests no reload for that field. The reload event records
the old and new values for each changed option. Proactive compaction warnings
measure transcript usage against the configured window or the existing default.

Unit tests cover constructor bounds, exact spawn environment, tmux argument
validation, resolver precedence, Codex isolation, idle reload and reuse, reload
telemetry and the warning threshold. Provider cache usage and actual CLI
compaction timing can be measured after consumer rollout.
