// Session usage: a small "Fable 52% | 缓存 52m" label in the prompt footer. A click on it opens the
//   details above the prompt (usage windows, session cost, prompt cache, context fill); another
//   click folds them again. Every session starts folded. A toast warns once per window past WARN_AT.
//   The cache countdown is estimated: the API keeps the main conversation's cache for one TTL
//   after its last request, and the mod has no reading of it, so it counts from the last
//   main-loop response that reported cache tokens, with the TTL Claude Code would request.
import { atom, read, update } from 'claude-code'
import type { ElementTable, EngineInterface, Register, RenderElement, RenderNode, Timer, TurnUsage } from 'claude-code'

import type { CacheState, CodexWindow, ContextReading, ExtrasReading, PaceBase, UsageSnapshot, UsageWindow } from '../types'
import { detectLang, sliceLabel, t, windowLabel } from './i18n'
import type { Lang } from './i18n'

const BIG_CONTEXT = 100_000 // from here an expiring cache is worth a toast
const FIVE_MIN = 5 * 60_000
const HOUR = 60 * 60_000
const TICK_MS = 30_000
const WARN_AT = 90
const TOP_SLICES = 4
const EXPIRY_WARN_MS = 5 * 60_000 // how long before the cache expires the toast warns
const PACE_MIN_MS = 10 * 60_000 // the shortest stretch a pace estimate is drawn from
const VALUE_CELLS = 9 // its number column, left-aligned like the others so each column starts on one line; fits $1000.00
// Held by the host, so they survive a hot reload of this file.
const usage = atom({ plugin: 'session-usage', key: 'usage' } as const, null as UsageSnapshot | null)
const ctx = atom({ plugin: 'session-usage', key: 'ctx' } as const, null as ContextReading | null)
const cache = atom({ plugin: 'session-usage', key: 'cache' } as const, null as CacheState | null)
const tick = atom({ plugin: 'session-usage', key: 'tick' } as const, 0)
const isOpen = atom({ plugin: 'session-usage', key: 'isOpen' } as const, false)
const warned = atom({ plugin: 'session-usage', key: 'warned' } as const, {} as Record<string, number>)
const pace = atom({ plugin: 'session-usage', key: 'pace' } as const, {} as Record<string, PaceBase>)
const expiryWarned = atom({ plugin: 'session-usage', key: 'expiryWarned' } as const, 0)
const extras = atom({ plugin: 'session-usage', key: 'extras' } as const, null as ExtrasReading | null)
const extrasAt = atom({ plugin: 'session-usage', key: 'extrasAt' } as const, 0) // when the last reading started

// The fixed, read-only commands the extra rows come from. app-server exits on stdin's end
// before it answers, so its input stays open three seconds.
const CODEX_CMD = [
  'sh',
  '-c',
  '(printf "%s\\n" "{\\"id\\":1,\\"method\\":\\"initialize\\",\\"params\\":{\\"clientInfo\\":{\\"name\\":\\"session-usage\\",\\"title\\":\\"session-usage\\",\\"version\\":\\"1\\"}}}" "{\\"method\\":\\"initialized\\"}" "{\\"id\\":2,\\"method\\":\\"account/rateLimits/read\\"}"; sleep 3) | codex app-server 2>/dev/null',
]
const CODEXBAR_CMD = ['/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI', 'usage', '--provider', 'claudeplatform', '--json-only']
const FABLE_CMD = ['/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI', 'usage', '--provider', 'claude', '--source', 'oauth', '--json-only']
const APP_USAGE = ['ccd_session_mgmt', 'get_usage'] as const
const EXTRAS_TIMEOUT_MS = 15_000
const SAVED_BALANCES = '.local/state/momo-mods/api-balances.json'
const SAVED_MAX_AGE = 7 * 24 * 60 * 60_000

// The language is detected once per load, on first use.
let setting: unknown
// The context reading has one source of truth here, and every write copies it at the moment it lands, so
// writes finishing in any order end on the newest figures. Only the latest refresh started may change it,
// and a measurement made while a refresh ran wins over that refresh's answer.
let refreshes = 0
let measured = 0
let measuredFill: ContextFill | null = null
let fill: ContextFill | null = null
let shape: Pick<ContextReading, 'slices' | 'compactsAt'> | null = null
type ContextFill = Pick<ContextReading, 'total' | 'percent' | 'window'>

function publish($: EngineInterface) {
  return update($, ctx, old => (fill && shape ? { ...shape, ...fill } : fill && old ? { ...old, ...fill } : old))
}

let detected: Promise<Lang> | undefined
function langOf($: EngineInterface) {
  return (detected ??= detectLang($, setting))
}

export const register: Register = (on, options) => {
  setting = options.language
  detected = undefined
  fill = measuredFill = shape = null // the reading in the session's state stands until a new one
  let timer: Timer | undefined // one countdown timer, even if session.start fires again
  let steppedTurn: string | undefined // the main-loop turn whose steps already moved the countdown

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    $.ui.status(undefined) // clears the test line an earlier version pinned
    // Moves the cache countdown on while it runs.
    timer?.cancel()
    timer = $.clock.every(TICK_MS, () => {
      void (async () => {
        const c = await read($, cache)
        const now = await $.clock.now()
        if (c && c.tokens > 0 && c.at + c.ttlMs + TICK_MS > now) await update($, tick, n => n + 1)
        await warnExpiry($, c, now, await langOf($))
      })().catch(() => {})
    })
    const u = await $.session.usage().catch(() => null)
    if (u) await take($, u.rateLimits, u.cost?.usd, await langOf($)).catch(() => {})
    void refresh($).catch(() => {})
    void refreshExtras($).catch(() => {})
    return r
  })

  on('session.measure', async ($, e, next) => {
    const r = await next(e)
    await take($, e.rateLimits, e.cost?.usd, await langOf($)).catch(() => {})
    await noteMeasure($, e.context).catch(() => {})
    return r
  })

  // Every main-loop request renews the cache, so a long turn moves the countdown at each step,
  // not only when its reply ends.
  on('turn.step', async function* ($, e, next) {
    const r = yield* next(e)
    if (!e.agentId && r.usage) {
      // Only a stamp that landed stands in for the turn's end; a failed one leaves the fallback.
      const stamped = await stampCache($, r.usage).then(() => true, () => false)
      if (stamped) steppedTurn = e.turnId
    }
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId) return r // a subagent's turn fills its own window and cache, not this one's
    await refresh($).catch(() => {})
    void refreshExtras($).catch(() => {}) // the footer shows the quotas, so they refresh without a click (at most every five minutes)
    // A turn whose steps stamped already holds its last request; the turn's usage is a sum.
    if (e.usage && steppedTurn !== e.turnId) await stampCache($, e.usage).catch(() => {})
    return r
  })

  on('session.compact', async ($, e, next) => {
    const r = await next(e)
    if (!e.agentId && 'messages' in r) void refresh($).catch(() => {}) // a /compact empties the window without a turn ending
    return r
  })

  // The footer label, right of the prompt footer, beside the engine's own mode labels.
  on('ui.render', { component: 'SessionMode' }, async ($, e) => {
    const snap = await read($, usage)
    const open = await read($, isOpen)
    await read($, tick) // redraws on each tick of the cache countdown
    const c = await read($, cache)
    const now = await $.clock.now()
    const lang = await langOf($)
    const L = t(lang)
    const { Box, Button, Text } = $.ui.resolve(e)
    // One short plain label: the footer slot is narrow, and separate pills cut it off sooner.
    // Fable's weekly share, then the cache: the slot cuts the end off when narrow, and hovering shows the
    // whole label. A click opens the details above the prompt, with every quota and balance; another folds them.
    const head = footerQuotas(snap, await read($, extras), now)
    const cacheText = `${L.cache} ${cacheShort(c, now, lang)}`
    const label = [head, cacheText].filter(Boolean).join(' | ')
    const expiring = !!c && c.tokens > 0 && c.at + c.ttlMs - now > 0 && c.at + c.ttlMs - now <= EXPIRY_WARN_MS
    return (
      <Box flexDirection="row" gap="md">
        {e.props.modes.length > 0 && <Text dimColor>{e.props.modes.join(' & ')}</Text>}
        <Button key="usage" plain label={label} onPress={() => toggle($)}>{head && <Text>{`${head} | `}</Text>}<Text color={expiring ? 'warning' : undefined}>{cacheText}</Text></Button>
      </Box>
    )
  })

  // Above the prompt: the details, while the footer label holds them open.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rest = await next(e) // what other mods and Claude Code draw here stays
    if (e.props.hasSurvey || !(await read($, isOpen))) return rest
    const snap = await read($, usage)
    const reading = await read($, ctx)
    await read($, tick) // redraws on each tick of the cache countdown
    const c = await read($, cache)
    const now = await $.clock.now()
    const { Box, Text } = $.ui.resolve(e)
    const lang = await langOf($)
    const L = t(lang)
    const card = detailCard(snap, c, reading, now, await read($, pace), lang, await read($, extras))
    // Each field sits in its own fixed-width box, so the weekly column on the left and the balances on the
    // right line up row for row, and the amounts and dates share one column down the card.
    const GAP = 3 // between the fields of a column
    const COLGAP = 4 // between the weekly column and the balances, so the two read as separate
    const pctText = (w: WeeklyCell) => (w.pct === null ? '—' : `${Math.round(w.pct)}%`)
    const wLabel = Math.max(1, ...card.weekly.map(w => cells(w.label)))
    const wPct = Math.max(1, ...card.weekly.map(w => cells(pctText(w))))
    const wReset = Math.max(1, ...card.weekly.map(w => cells(w.reset)))
    const bLabel = Math.max(1, ...card.balances.map(b => cells(b.label)))
    const bAmount = Math.max(VALUE_CELLS, ...card.balances.map(b => cells(b.amount)))
    const sLabel = Math.max(1, ...card.session.map(r => cells(r.label)))
    const weeklySpan = wLabel + GAP + wPct + GAP + wReset + COLGAP
    const rowCount = Math.max(card.weekly.length, card.balances.length)
    const line = (i: number) => {
      const w = card.weekly[i]
      const b = card.balances[i]
      return (
        <Box key={`row-${i}`} flexDirection="row">
          <Box width={1} flexShrink={0} />
          <Box width={wLabel} flexShrink={0}><Text dimColor>{w ? w.label : ''}</Text></Box>
          <Box width={GAP} flexShrink={0} />
          <Box width={wPct} flexShrink={0}><Text color={w && w.pct !== null && w.pct >= WARN_AT ? 'warning' : undefined}>{w ? pctText(w) : ''}</Text></Box>
          <Box width={GAP} flexShrink={0} />
          <Box width={wReset} flexShrink={0}><Text dimColor>{w ? w.reset : ''}</Text></Box>
          <Box width={COLGAP} flexShrink={0} />
          <Box width={bLabel} flexShrink={0}><Text dimColor>{b ? b.label : ''}</Text></Box>
          <Box width={GAP} flexShrink={0} />
          <Box width={bAmount} flexShrink={0}><Text wrap="truncate">{b ? b.amount : ''}</Text></Box>
          <Box width={GAP} flexShrink={0} />
          <Box flexShrink={1}><Text color={b?.urgency} dimColor={!b?.urgency} wrap="truncate">{b ? b.trail : ''}</Text></Box>
        </Box>
      )
    }
    const mine = (
      <Box key="momo-band-3-usage" flexDirection="column">
        <Box key="heads" flexDirection="row">
          <Box width={1} flexShrink={0} />
          <Box width={weeklySpan} flexShrink={0}><Text bold>{L.weeklyHead}</Text></Box>
          <Box flexShrink={0}><Text bold>{L.balanceHead}</Text></Box>
        </Box>
        {Array.from({ length: rowCount }, (_, i) => line(i))}
        <Box key="session-head" flexDirection="row">
          <Box width={1} flexShrink={0} />
          <Text bold>{L.sessionHead}</Text>
        </Box>
        {card.session.map(row => (
          <Box key={row.label} flexDirection="row">
            <Box width={1} flexShrink={0} />
            <Box width={sLabel} flexShrink={0}><Text dimColor>{row.label}</Text></Box>
            <Box width={GAP} flexShrink={0} />
            <Box width={VALUE_CELLS} flexShrink={0}><Text wrap="truncate">{row.value}</Text></Box>
            <Box width={GAP} flexShrink={0} />
            <Box flexShrink={1}><Text dimColor wrap="truncate">{row.note}</Text></Box>
          </Box>
        ))}
        {card.caption ? (
          <Box key="caption" flexDirection="row">
            <Box width={1} flexShrink={0} />
            <Text dimColor>{card.caption}</Text>
          </Box>
        ) : null}
      </Box>
    )
    return stack(rest, mine, Box)
  })
}

async function toggle($: EngineInterface) {
  const now = await update($, isOpen, o => !o)
  if (now) {
    void refreshExtras($).catch(() => {})
    await refresh($).catch(() => {})
  }
}

// Runs the commands at most once per five minutes; a command that fails or prints nothing usable
// leaves its rows out.
export async function refreshExtras($: EngineInterface) {
  const now = await $.clock.now()
  // Claims the slot in one update, so a start and an open that overlap run the commands once.
  let claimed = false
  await update($, extrasAt, last => {
    claimed = now - last >= FIVE_MIN
    return claimed ? now : last
  })
  if (!claimed) return
  const [codexOut, barOut, fable, savedText] = await Promise.all([
    $.process.run(CODEX_CMD, { timeoutMs: EXTRAS_TIMEOUT_MS }).then(o => o.stdout, () => ''),
    $.process.run(CODEXBAR_CMD, { timeoutMs: EXTRAS_TIMEOUT_MS }).then(o => (o.exitCode === 0 ? o.stdout : ''), () => ''),
    readFable($),
    readSaved($),
  ])
  const saved = parseSavedBalances(savedText, now)
  const liveApi = parseApiBalance(barOut)
  // CodexBar's balance is live, so it wins; its expiry comes from the saved reading (CodexBar has none).
  const api = liveApi ? { ...liveApi, ...(saved.claude?.expires ? { expires: saved.claude.expires } : {}) } : saved.claude
  await update($, extras, () => ({ ...parseCodex(codexOut), api, openaiApi: saved.openai, fable }))
}

// The balances a scheduled read of the two billing pages saved (scripts/save_api_balance.py writes the
// file). The mod only reads that file: it opens no page and reads no credential.
async function readSaved($: EngineInterface): Promise<string> {
  return (async () => {
    const home = (await $.env.get('HOME').catch(() => undefined)) || (await $.env.get('USERPROFILE').catch(() => undefined))
    if (!home) return ''
    // A read that never answers counts as no file once the commands' own time limit has passed.
    const text = await Promise.race([$.fs.read(`${home}/${SAVED_BALANCES}`), $.clock.sleep(EXTRAS_TIMEOUT_MS).then(() => '')])
    return typeof text === 'string' ? text : ''
  })().catch(() => '') // no file yet, or a host without these calls: no saved reading
}

// A reading older than a week, or dated in the future, counts as none: a stale balance misleads.
export function parseSavedBalances(text: string, now: number): { claude?: ExtrasReading['api']; openai?: ExtrasReading['openaiApi'] } {
  try {
    const all = JSON.parse(text)
    const one = (v: any) => {
      if (!(typeof v?.balance === 'number' && Number.isFinite(v.balance) && typeof v.currency === 'string' && typeof v.at === 'number' && v.at <= now + FIVE_MIN && now - v.at < SAVED_MAX_AGE)) return undefined
      const expires = typeof v.expires === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.expires) ? v.expires : undefined
      return { balance: v.balance, currency: v.currency, at: v.at, ...(expires ? { expires } : {}) }
    }
    return { claude: one(all?.claude), openai: one(all?.openai) }
  } catch {
    return {}
  }
}

// Fable's weekly share: first the desktop app's own plan usage (what its usage card shows), asked of the
// app's session server, so nothing runs and no credential is read; CodexBar only where that has no answer
// (a terminal session has no such server).
async function readFable($: EngineInterface): Promise<ExtrasReading['fable']> {
  // An app that never answers counts as no answer once the commands' own time limit has passed.
  const own = await (async () => parseAppFable(await Promise.race([$.mcp.call(APP_USAGE[0], APP_USAGE[1]), $.clock.sleep(EXTRAS_TIMEOUT_MS).then(() => null)])))().catch(() => undefined)
  if (own) return own
  return parseFable(await $.process.run(FABLE_CMD, { timeoutMs: EXTRAS_TIMEOUT_MS }).then(o => (o.exitCode === 0 ? o.stdout : ''), () => ''))
}

// The app's answer: JSON in a text block (or structured), with plan.windows[] of { label, percentUsed, resetsAt }.
export function parseAppFable(result: { content?: readonly unknown[]; isError?: boolean; structuredContent?: unknown } | null | undefined): ExtrasReading['fable'] {
  try {
    if (!result || result.isError) return undefined
    const text = (result.content as any[] | undefined)?.find(b => b?.type === 'text' && typeof b.text === 'string')?.text
    const body: any = result.structuredContent ?? JSON.parse(text)
    const window = body?.plan?.windows?.find((w: any) => typeof w?.label === 'string' && /fable/i.test(w.label))
    const resetsAt = typeof window?.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN
    if (typeof window?.percentUsed !== 'number' || !Number.isFinite(window.percentUsed) || !Number.isFinite(resetsAt)) return undefined
    return { percentUsed: window.percentUsed, resetsAt }
  } catch {
    return undefined
  }
}

// The app-server's answer to request 2: rateLimits.primary and .secondary, and rateLimits.credits.
export function parseCodex(stdout: string): ExtrasReading {
  for (const line of stdout.split('\n')) {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      continue
    }
    if (msg?.id !== 2) continue
    const limits = msg.result?.rateLimits
    const codex: CodexWindow[] = [limits?.primary, limits?.secondary]
      .filter(w => w && Number.isFinite(w.usedPercent))
      .map(w => ({ percentUsed: w.usedPercent, windowMins: w.windowDurationMins ?? undefined, resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt * 1000 : undefined }))
    const c = limits?.credits
    const balance = c?.balance === null || c?.balance === undefined || c?.balance === '' ? NaN : Number(c.balance) // Number(null) would be 0
    const credits = c && c.hasCredits === false ? { unlimited: false, balance: 0 } // an account without credits: a known zero
      : c?.hasCredits && (c.unlimited || Number.isFinite(balance)) ? { unlimited: !!c.unlimited, balance: Number.isFinite(balance) ? balance : 0 } : undefined
    return { codex, credits }
  }
  return { codex: [] }
}

// CodexBar prints an array; its first element holds usage.providerCost, or `error` when it could not read.
export function parseApiBalance(stdout: string): ExtrasReading['api'] {
  try {
    const first = JSON.parse(stdout)?.[0]
    const cost = first?.usage?.providerCost
    if (first?.error || typeof cost?.balance !== 'number' || typeof cost.currencyCode !== 'string') return undefined
    return { balance: cost.balance, currency: cost.currencyCode }
  } catch {
    return undefined
  }
}

export function parseFable(stdout: string): ExtrasReading['fable'] {
  try {
    const first = JSON.parse(stdout)?.[0]
    const window = first?.usage?.extraRateWindows?.find((w: any) => w?.id === 'claude-weekly-scoped-fable')?.window
    const resetsAt = typeof window?.resetsAt === 'string' ? Date.parse(window.resetsAt) : NaN
    if (first?.error || !Number.isFinite(window?.usedPercent) || !Number.isFinite(resetsAt)) return undefined
    return { percentUsed: window.usedPercent, resetsAt }
  } catch {
    return undefined
  }
}

async function take($: EngineInterface, rateLimits: readonly UsageWindow[], costUsd: number | undefined, lang: Lang) {
  const windows = rateLimits
    .filter(w => Number.isFinite(w.percentUsed))
    .map(w => ({ kind: w.kind, percentUsed: w.percentUsed, resetsAt: w.resetsAt }))
  const now = await $.clock.now()
  await update($, usage, () => ({ rateLimits: windows, costUsd, at: now }))
  await update($, pace, old => nextBases(old, windows, now))
  await warn($, windows, lang)
}

// Asks the engine for /context's breakdown, estimated locally (no token-count calls).
export async function refresh($: EngineInterface) {
  const mine = ++refreshes
  const before = measured
  const u = await $.session.usage({ breakdown: 'summary' })
  if (mine !== refreshes) return // a newer refresh is on its way, or has landed
  const b = u.context.breakdown
  if (!b || !(b.rawMaxTokens > 0)) return // no window to measure against
  const slices = b.categories
    .filter(c => c.kind === 'used' && c.tokens > 0)
    .map(c => ({ name: c.name.toLowerCase(), tokens: c.tokens }))
    .sort((x, y) => y.tokens - x.tokens)
  // The fill is the last response's real figure, as the app's own Context shows; the breakdown only
  // estimates, and stands in until a response of this window has reported one.
  const { tokens, percent } = u.context
  const real = tokens !== undefined && percent !== undefined
  const own = { total: real ? tokens : b.totalTokens, window: real ? u.context.window : b.rawMaxTokens, percent: real ? percent : b.percentage }
  fill = measured !== before && measuredFill ? measuredFill : own
  shape = { slices, compactsAt: b.isAutoCompactEnabled ? b.autoCompactThreshold : undefined }
  await publish($)
}

// A measurement without figures (just after a compaction) leaves the fill to the refresh that follows.
export async function noteMeasure($: EngineInterface, context: { tokens?: number; percent?: number; window: number }) {
  measured++
  const { tokens, percent, window } = context
  measuredFill = tokens !== undefined && percent !== undefined ? { total: tokens, percent, window } : null
  if (!measuredFill) return
  fill = measuredFill
  await publish($)
}

// One toast per window per reset period, once it passes WARN_AT.
async function warn($: EngineInterface, windows: UsageWindow[], lang: Lang) {
  const done = await read($, warned)
  const now = await $.clock.now()
  const fresh: Record<string, number> = {}
  for (const w of windows) {
    if (w.percentUsed < WARN_AT) continue
    const resetMs = resetTime(w)
    const last = done[w.kind]
    if (last !== undefined && resetMs <= last + 30 * 60_000) continue // a reset time that moved on by more than half an hour is a new period
    fresh[w.kind] = resetMs
    $.ui.toast(t(lang).quotaToast(quotaName(w.kind, lang), Math.round(w.percentUsed), resetMs > 0 ? t(lang).resetsIn(countdown(resetMs - now)) : ''))
  }
  if (Object.keys(fresh).length > 0) await update($, warned, old => ({ ...old, ...fresh }))
}

// The TTL Claude Code requests for the main conversation, in its order of precedence:
// FORCE_PROMPT_CACHING_5M, CLAUDE_CODE_PROMPT_CACHE_TTL, the promptCacheTtl setting,
// ENABLE_PROMPT_CACHING_1H, then one hour on a subscription within its plan usage, else five minutes.
async function cacheTtl($: EngineInterface) {
  if ((await $.env.get('FORCE_PROMPT_CACHING_5M').catch(() => undefined)) === '1') return FIVE_MIN
  const fromEnv = ttlOf(await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL').catch(() => undefined))
  if (fromEnv) return fromEnv
  for (const source of ['policy', 'flag', 'local', 'project', 'user'] as const) {
    const settings = (await $.settings.read({ source }).catch(() => ({}))) as Record<string, unknown>
    const fromSettings = ttlOf(settings.promptCacheTtl)
    if (fromSettings) return fromSettings
  }
  if ((await $.env.get('ENABLE_PROMPT_CACHING_1H').catch(() => undefined)) === '1') return HOUR
  // A subscription reports rate-limit windows; one at 100% means usage credits, which drop to five minutes.
  const windows = (await read($, usage))?.rateLimits ?? []
  return windows.length > 0 && windows.every(w => w.percentUsed < 100) ? HOUR : FIVE_MIN
}

function ttlOf(value: unknown) {
  return value === '1h' ? HOUR : value === '5m' ? FIVE_MIN : undefined
}

function windowPct(snap: UsageSnapshot | null, kind: string) {
  return snap?.rateLimits.find(w => w.kind === kind)?.percentUsed
}

// The footer's quota: "Fable 52%", Fable's weekly share, left out without a current reading. The rest of the
// quotas, the balances and the context sit in the details a click opens.
export function footerQuotas(_snap: UsageSnapshot | null, more: ExtrasReading | null, now: number) {
  const fable = more?.fable && more.fable.resetsAt > now ? more.fable : null
  return fable ? `Fable ${Math.round(fable.percentUsed)}%` : ''
}

// The footer's word for the cache: minutes left, 已过期, or — before the first reply.
export function cacheShort(c: CacheState | null, now: number, lang: Lang = 'zh') {
  if (!c) return '—'
  if (c.tokens === 0) return t(lang).cacheUnused
  const left = c.at + c.ttlMs - now
  return left > 0 ? `${Math.max(1, Math.ceil(left / 60_000))}m` : t(lang).cacheExpired
}

// One row — a short label, a number and a note — for the session section (context, cache, this session).
export type DetailRow = { label: string; value: string; note: string }
// The two columns the card draws. A weekly cell: the brand, its used share (null when unread) and the time
// to its reset. A balance cell: the label, the amount (or —), a trail (currency, expiry date and days left,
// or the hint that fixes an unread balance) and, when the expiry is close, an urgency tone.
export type WeeklyCell = { label: string; pct: number | null; reset: string }
export type BalanceCell = { label: string; amount: string; trail: string; urgency?: 'error' | 'warning' }
export type DetailCard = { weekly: WeeklyCell[]; balances: BalanceCell[]; session: DetailRow[]; caption: string }

export function detailCard(snap: UsageSnapshot | null, c: CacheState | null, reading: ContextReading | null, now: number, bases: Record<string, PaceBase> = {}, lang: Lang = 'zh', more: ExtrasReading | null = null): DetailCard {
  const L = t(lang)
  const claudeW = (snap?.rateLimits ?? []).find(w => w.kind === 'seven_day' && !(resetTime(w) > 0 && resetTime(w) <= now))
  const fableW = more?.fable && more.fable.resetsAt > now ? more.fable : null
  const liveCodex = (more?.codex ?? []).filter(w => w.resetsAt === undefined || w.resetsAt > now)
  // Only the true weekly window (10080 min) belongs under the weekly heading; a shorter live window
  // (the 5h one) must not stand in for it, or it would read as a weekly share it is not.
  const codexW = liveCodex.find(w => w.windowMins === 10080)
  const weeklyReset0 = (resetAt: number | undefined) => (resetAt !== undefined && resetAt > now ? weeklyReset(resetAt - now) : '')
  const weekly: WeeklyCell[] = [
    { label: 'Claude', pct: claudeW ? claudeW.percentUsed : null, reset: claudeW ? weeklyReset0(resetTime(claudeW) || undefined) : '' },
    { label: 'Fable', pct: fableW ? fableW.percentUsed : null, reset: fableW ? weeklyReset0(fableW.resetsAt) : '' },
    { label: 'Codex', pct: codexW ? codexW.percentUsed : null, reset: codexW ? weeklyReset0(codexW.resetsAt) : '' },
  ]
  const shown = (m?: { balance: number; at?: number }) => !!m && Number.isFinite(m.balance) && (m.at === undefined || now - m.at < SAVED_MAX_AGE)
  const balanceCell = (label: string, m: { balance: number; currency: string; at?: number; expires?: string } | undefined, hint: string): BalanceCell => {
    if (!m) return { label, amount: '—', trail: more ? hint : L.reading }
    const isUsd = m.currency === 'USD'
    const amount = fitValue(`${isUsd ? '$' : ''}${m.balance.toFixed(2)}`, m.balance, isUsd ? '$' : '')
    let datePart = ''; let urgency: 'error' | 'warning' | undefined
    if (m.expires) {
      const d = dateShort(m.expires); const days = daysUntil(m.expires, now)
      datePart = days !== null ? `${d} · ${days}d` : d
      if (days !== null) urgency = days <= 7 ? 'error' : days <= 14 ? 'warning' : undefined
    }
    const trail = [isUsd ? '' : m.currency, datePart].filter(Boolean).join(' · ')
    return { label, amount, trail, urgency }
  }
  const creditCell = (label: string, credits: ExtrasReading['credits'] | undefined, hint: string, note: string): BalanceCell => {
    if (credits && (credits.unlimited || Number.isFinite(credits.balance))) return { label, amount: credits.unlimited ? '∞' : fitValue(grouped(Math.round(credits.balance)), credits.balance, ''), trail: note }
    return { label, amount: '—', trail: more ? hint : L.reading }
  }
  const balances: BalanceCell[] = [
    balanceCell(L.apiBalance, more?.api && shown(more.api) ? more.api : undefined, L.apiHint),
    balanceCell(L.openaiApi, more?.openaiApi && shown(more.openaiApi) ? more.openaiApi : undefined, L.openaiApiHint),
    creditCell(L.codexCredits, more?.credits, L.codexHint, L.codexCreditsNote),
  ]
  const session: DetailRow[] = []
  if (reading) {
    const compacts = reading.compactsAt ? L.compactsAt(tokens(reading.compactsAt)) : ''
    session.push({ label: L.context, value: `${reading.percent}%`, note: `${tokens(reading.total)} / ${tokens(reading.window)}${compacts}` })
  } else session.push({ label: L.context, value: '—', note: L.noData })
  session.push({ label: L.cache, value: cacheShort(c, now, lang), note: cacheNote(c, reading, now, lang) })
  const cost = snap?.costUsd !== undefined && snap.costUsd > 0 ? `$${snap.costUsd.toFixed(2)}` : '—'
  const slices = reading ? reading.slices.slice(0, TOP_SLICES).map(s => `${sliceLabel(lang, s.name)} ${tokens(s.tokens)}`).join(' · ') : ''
  session.push({ label: L.session, value: cost, note: slices })
  const ats: number[] = []
  for (const m of [more?.api, more?.openaiApi]) if (m && shown(m) && m.at !== undefined) ats.push(m.at)
  // The oldest reading, so one caption for both balances never understates how stale either is.
  const caption = ats.length ? L.balanceAge(countdown(now - Math.min(...ats))) : ''
  return { weekly, balances, session, caption }
}

// "按现在速度约 40m 后用完", only when the window would run out before it resets.
// The first reading of each reset period is the base a pace is measured from. A window missing from
// one reading keeps its base; a new reset time, or a share below the last reading, starts a new one.
async function stampCache($: EngineInterface, usage: TurnUsage) {
  const tokens = usage.cache_read_input_tokens + usage.cache_creation_input_tokens
  const now = await $.clock.now()
  const ttlMs = await cacheTtl($).catch(() => HOUR)
  await update($, cache, () => ({ at: now, ttlMs, tokens }))
}

export function nextBases(old: Record<string, PaceBase>, windows: readonly UsageWindow[], now: number) {
  const fresh: Record<string, PaceBase> = { ...old }
  for (const w of windows) {
    const base = old[w.kind]
    const same = base && base.resetsAt === w.resetsAt && (base.last ?? base.pct) <= w.percentUsed
    fresh[w.kind] = same ? { ...base, last: w.percentUsed } : { at: now, pct: w.percentUsed, last: w.percentUsed, resetsAt: w.resetsAt }
  }
  return fresh
}

// The rate runs from the period's first reading to the latest one (`sampledAt`), so time passing
// with no new reading does not dilute it.
export function paceOut(base: PaceBase | undefined, w: UsageWindow, sampledAt: number, now: number, lang: Lang = 'zh') {
  if (!base || sampledAt - base.at < PACE_MIN_MS || w.percentUsed <= base.pct) return ''
  const perMs = (w.percentUsed - base.pct) / (sampledAt - base.at)
  const runsOutAt = sampledAt + (100 - w.percentUsed) / perMs
  const resetMs = resetTime(w)
  if (runsOutAt <= now || (resetMs > 0 && runsOutAt >= resetMs)) return ''
  return t(lang).runsOutIn(countdown(runsOutAt - now))
}

// One toast per cached response, a few minutes before a large conversation's cache expires.
async function warnExpiry($: EngineInterface, c: CacheState | null, now: number, lang: Lang) {
  if (!c || c.tokens < BIG_CONTEXT) return
  const left = c.at + c.ttlMs - now
  if (left <= 0 || left > EXPIRY_WARN_MS || (await read($, expiryWarned)) === c.at) return
  await update($, expiryWarned, () => c.at)
  $.ui.toast(t(lang).expiryToast(countdown(left)))
}

function cacheNote(c: CacheState | null, reading: ContextReading | null, now: number, lang: Lang) {
  const L = t(lang)
  if (!c) return L.appearsAfterReply
  if (c.tokens === 0) return L.cacheNotUsed
  const left = c.at + c.ttlMs - now
  if (left > 0) return L.cacheValid(c.ttlMs >= HOUR ? '1h' : '5m', tokens(c.tokens)) // the value column holds the minutes left
  return L.cacheRead(reading ? tokens(reading.total) : tokens(c.tokens))
}

export function countdown(ms: number) {
  const minutes = Math.max(0, Math.ceil(ms / 60_000))
  // Times read m, h and d throughout, as in the footer.
  if (minutes < 1) return '<1m'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}
// A weekly reset as "4d  6h" (hours padded so single- and double-digit hours line up), "18h 45m" under a day,
// "45m" under an hour.
export function weeklyReset(ms: number) {
  const minutes = Math.max(0, Math.ceil(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, ' ')}m`
  return `${Math.floor(hours / 24)}d ${String(hours % 24).padStart(2, ' ')}h`
}
// "2026-12-09" → "Dec 9" (UTC, matching the stored date).
export function dateShort(iso: string) {
  const ms = Date.parse(`${iso}T00:00:00Z`)
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  return `${months[d.getUTCMonth()] ?? ''} ${d.getUTCDate()}`
}
// Whole days from now to the expiry date (UTC midnight), clamped at 0; null when unparseable.
export function daysUntil(iso: string, now: number) {
  const ms = Date.parse(`${iso}T00:00:00Z`)
  if (!Number.isFinite(ms)) return null
  return Math.max(0, Math.ceil((ms - now) / (24 * 60 * 60_000)))
}

export function tokens(n: number) {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${+(n / 1000).toFixed(1)}k`
  return String(n)
}

// The exact form when it fits the value column, else a short one (10M), else >999M.
function fitValue(full: string, n: number, prefix: string) {
  if (cells(full) <= VALUE_CELLS) return full
  const head = `${n < 0 ? '-' : ''}${prefix}`
  const short = `${head}${tokens(Math.round(Math.abs(n)))}`
  return cells(short) <= VALUE_CELLS ? short : `${head}>999M`
}

function grouped(n: number) {
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

// Character cells a label takes: CJK and other wide characters take two.
export function cells(text: string) {
  return [...text].reduce((n, ch) => n + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0)
}

function windowName(kind: string, lang: Lang) {
  return windowLabel(lang, kind)
}

// The window's name as a toast says it: 周额度, 5h 额度, 花费上限.
function quotaName(kind: string, lang: Lang) {
  return t(lang).quotaName(windowName(kind, lang))
}

function resetTime(w: UsageWindow) {
  const ms = w.resetsAt ? Date.parse(w.resetsAt) : NaN
  return Number.isFinite(ms) ? ms : 0
}

// agent-watch, session-toolbar and session-usage each draw one band above the prompt, and the
// engine nests their hooks in an order a reload can change. So each takes apart the stack it is
// handed and sorts the bands by key: sub-agents, then the toolbar, then the usage details, with
// room between them. Anything else drawn here follows them. The same function is in all three.
const BANDS = 'momo-bands'
function stack(rest: RenderElement | undefined, mine: RenderElement, Box: ElementTable['Box']): RenderElement {
  const parts: RenderNode[] = [mine]
  if (rest?.type === 'Box' && rest.props?.key === BANDS) parts.push(...(rest.children ?? []))
  else if (rest && rest.type !== 'engine') parts.push(rest) // the engine's node draws nothing here without a survey
  const rank = (n: RenderNode) => {
    const key = typeof n !== 'string' && 'props' in n ? (n.props as { key?: unknown } | undefined)?.key : undefined
    return typeof key === 'string' && key.startsWith('momo-band-') ? key : '~'
  }
  parts.sort((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0))
  return (
    <Box key={BANDS} flexDirection="column" gap="md">
      {parts}
    </Box>
  )
}
