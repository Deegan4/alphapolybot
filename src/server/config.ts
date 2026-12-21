/** Environment settings of the hosted bot. Everything has a safe default. */

export const HOSTED_STRATEGIES = ['btc-updown', 'mean-reversion', 'llm-prediction'] as const
export type HostedStrategy = (typeof HOSTED_STRATEGIES)[number]
export type Coin = 'BTC' | 'ETH' | 'SOL' | 'XRP'

export interface ServerConfig {
  port: number
  dataDir: string
  /** Password of the status page; the page is off without one */
  statusPassword: string | null
  strategies: HostedStrategy[]
  coins: Coin[]
  /** Pretend balance the dry run sizes and risk-checks against (USD) */
  paperBalance: number
  dailyLossLimit: number
  weeklyLossLimit: number
  /** Losing trades in a row before the risk manager halts */
  maxLossesInARow: number
  /** Minutes to wait after the risk manager halts the dry run before resuming */
  resumeAfterHaltMin: number
  openRouterApiKey: string
}

type Env = Record<string, string | undefined>

function positive(env: Env, name: string, fallback: number): number {
  const raw = env[name]
  if (raw == null || raw === '') return fallback
  const n = Number(raw)
  if (!(n > 0) || !Number.isFinite(n)) throw new Error(`${name} must be a positive number, got "${raw}"`)
  return n
}

function list<T extends string>(env: Env, name: string, allowed: readonly T[], fallback: T[]): T[] {
  const raw = env[name]
  if (raw == null || raw.trim() === '') return fallback
  const items = [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))]
  for (const item of items) {
    if (!(allowed as readonly string[]).includes(item)) {
      throw new Error(`${name}: "${item}" is not supported here (use ${allowed.join(', ')})`)
    }
  }
  return items as T[]
}

export function loadConfig(env: Env): ServerConfig {
  // This build cannot trade. Fail loudly rather than let someone believe it does.
  if (env.DRY_RUN != null && env.DRY_RUN !== '' && env.DRY_RUN.toLowerCase() !== 'true') {
    throw new Error('The hosted bot only supports dry run. Remove DRY_RUN or set it to true.')
  }
  const openRouterApiKey = env.OPENROUTER_API_KEY ?? ''
  const strategies = list(env, 'STRATEGIES', HOSTED_STRATEGIES, ['btc-updown', 'mean-reversion'])
  if (strategies.includes('llm-prediction') && !openRouterApiKey) {
    throw new Error('STRATEGIES includes llm-prediction, which needs OPENROUTER_API_KEY')
  }
  return {
    port: positive(env, 'PORT', 8080),
    dataDir: env.DATA_DIR || './data',
    statusPassword: env.STATUS_PASSWORD || null,
    strategies,
    coins: list<Coin>(env, 'COINS', ['BTC', 'ETH', 'SOL', 'XRP'], ['BTC', 'ETH', 'SOL']),
    paperBalance: positive(env, 'PAPER_BALANCE_USD', 100),
    dailyLossLimit: positive(env, 'DAILY_LOSS_LIMIT_USD', 50),
    weeklyLossLimit: positive(env, 'WEEKLY_LOSS_LIMIT_USD', 150),
    maxLossesInARow: positive(env, 'MAX_LOSSES_IN_A_ROW', 20),
    resumeAfterHaltMin: positive(env, 'RESUME_AFTER_HALT_MIN', 60),
    openRouterApiKey,
  }
}

/** Trading credentials someone may have set by mistake; the bot never reads them */
export function unusedSecrets(env: Env): string[] {
  return Object.keys(env).filter(k =>
    /^(POLYMARKET|PM_US|COINBASE|VITE)_.*(KEY|SECRET)/.test(k) && env[k])
}
