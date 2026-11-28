export type UsageWindow = { kind: string; percentUsed: number; resetsAt?: string }
export type UsageSnapshot = { rateLimits: UsageWindow[]; costUsd?: number; at?: number } // at: when it was read
export type ContextSlice = { name: string; tokens: number }
export type ContextReading = {
  slices: ContextSlice[] // used categories, largest first
  total: number // tokens in use
  window: number // the window measured against
  percent: number
  compactsAt?: number // where auto-compaction runs, when it is on
}
// The main conversation's prompt cache, as the last main-loop response left it.
export type CacheState = {
  at: number // when that response came back, in $.clock.now() milliseconds
  ttlMs: number // the cache lifetime that response's request asked for
  tokens: number // tokens the response read from or wrote to the cache; 0 when caching is off
}

// The first reading of a usage window in its reset period, which a pace is measured from.
export type PaceBase = { at: number; pct: number; last?: number; resetsAt?: string } // last: the latest reading's share

// Codex's quota and credits from `codex app-server`; Fable quota and Claude API balance from CodexBar's CLI.
export type CodexWindow = { percentUsed: number; windowMins?: number; resetsAt?: number } // resetsAt in milliseconds
export type ExtrasReading = {
  codex: CodexWindow[]
  fable?: { percentUsed: number; resetsAt: number } // reset in milliseconds; absent without a usable CodexBar window
  credits?: { unlimited: boolean; balance: number } // absent when Codex reports no credits
  api?: { balance: number; currency: string; at?: number; expires?: string } // the Claude API balance: CodexBar's, else the saved reading (`at` = when it was read, in milliseconds; `expires` = ISO date the credit expires, from the saved reading)
  openaiApi?: { balance: number; currency: string; at: number; expires?: string } // the OpenAI API balance from the saved reading (`expires` = ISO date the credit expires)
}

declare module 'claude-code' {
  interface PluginState {
    'session-usage': {
      usage: UsageSnapshot | null
      ctx: ContextReading | null
      cache: CacheState | null
      tick: number
      isOpen: boolean
      warned: Record<string, number>
      pace: Record<string, PaceBase>
      expiryWarned: number
      extras: ExtrasReading | null
      extrasAt: number
    }
  }
}
