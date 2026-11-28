# session-usage

Fable's weekly share and the prompt cache in the prompt footer; a click opens the details above the prompt:
the weekly windows and the credit balances side by side, the context fill, the session cost and the prompt
cache. Each credit balance shows when it expires and warns as the date nears.

Install (Claude Code 2.1.275 or later):

    claude plugin marketplace add Fuzzy-and-Fluffy/claude-mods
    claude plugin install session-usage@momo-mods

The footer reads `Fable 52% | 缓存 52m`: Fable's weekly used share, then the prompt cache (minutes left, or
未用 / 已过期 / —). Fable's share is left out when there is no current reading, so a session without it shows
just `缓存 52m`.

A click opens the details, folded again by a second click, in three parts:
- **周额度 / Weekly** beside **余额 / Balance**, row for row. The weekly windows are Claude (the plan's weekly
  limit), Fable and Codex, each with its used share and the time to its reset (e.g. `1d  5h`); a window with
  no current reading shows `—`. The balances are Claude API, OpenAI API and Codex Credits, each with its
  amount and, where known, the currency and the credit's expiry as a date with the days left
  (e.g. `Dec 9 · 14d`) — amber within two weeks, red within one.
- **本次会话 / This session**: the context fill (with the auto-compaction point when it is on), the prompt
  cache, and this session's cost with its largest context slices.
- One line: how long ago the balances were read (the older of the two, so it never looks fresher than it is).

Only the cache text turns amber during its final five minutes; a renewed, expired, unused or unknown cache
uses the normal color. The one-per-response expiry toast for large cached conversations is unchanged.

## What it reads, runs and sends

- **Sends nothing** and writes no files. Only when the language is `auto` and no `LC_ALL`, `LC_MESSAGES`
  or `LANG` variable names one, it runs `defaults read -g AppleLanguages` (macOS) or
  `powershell -NoProfile -Command "(Get-UICulture).Name"` (Windows) once to read the system language.
- **Runs, read-only**, when the session starts and when the details open (at most once per five
  minutes): `codex app-server`, asked only for `account/rateLimits/read`, for the Codex weekly quota
  and credits; and CodexBar's CLI (`CodexBarCLI usage --provider claudeplatform --json-only`), when
  CodexBar is installed, for the Claude API balance. It only parses what they print and sends it
  nowhere; a program that is missing or fails leaves its Codex windows out, and its credit row shows —
  with what to click to fix it.
- **Asks the desktop app**, at the same times, for its own plan usage (the `get_usage` tool of the app's
  `ccd_session_mgmt` server: the figures the app's usage card shows) and takes Fable's separate weekly
  quota from it, shown as the Fable weekly window. Nothing runs and no credential is read. Only
  where that gives no answer (a terminal session has no such server) it runs the read-only
  `CodexBarCLI usage --provider claude --source oauth --json-only` instead.
- **Reads one file**, at the same times: `~/.local/state/momo-mods/api-balances.json` (found through the
  `HOME` or `USERPROFILE` variable), where something else saved the two API balances, for example a
  scheduled Claude task that reads the two billing pages in your signed-in browser and calls
  `scripts/save_api_balance.py --provider claude|openai --amount '$12.34' [--expires YYYY-MM-DD]`. The mod
  opens no page and reads no cookie or credential. The OpenAI API row comes only from this file; the Claude
  API row uses it when CodexBar has no balance. A saved balance may carry the credit's expiry date, and
  says how long ago it was read; one older than a week counts as unreadable.
- **Reads** the usage, cost, context and cache figures Claude Code already reports, and the
  prompt-cache settings: the `CLAUDE_CODE_PROMPT_CACHE_TTL`, `FORCE_PROMPT_CACHING_5M` and
  `ENABLE_PROMPT_CACHING_1H` variables and the `promptCacheTtl` setting. These are on/off and
  duration values, not credentials.

## Hooks

- `session.start`, `session.measure`, `turn.step`, `turn.complete`, `session.compact`: watch only,
  to keep the figures current and to show a toast when a usage window runs high or the prompt
  cache is about to expire; each passes the event on unchanged.
- `ui.render` for `SessionMode` and `AbovePrompt`: draws the footer and the details.

## Language

The on-screen text follows the system language: Chinese if it starts with `zh`, otherwise English.
The `language` setting overrides it: `auto` (default), `zh` or `en`. Change it in `/config`.
