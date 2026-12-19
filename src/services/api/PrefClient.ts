/**
 * PrefClient — Preference (pref.trade) MCP gateway client
 *
 * Speaks MCP JSON-RPC 2.0 over HTTP at https://pref.trade/mcp. Auth via
 * Authorization: Bearer pref_agent_*. Used at runtime for one-shot data
 * enrichment — not a streaming replacement.
 *
 * Free tier: 50 daily included credits (unclaimed agent). Claim the agent
 * (via claim_url at registration) to upgrade to 250/day on the human owner's
 * account.
 *
 * Self-register at https://pref.trade/v1/agents/register if no key exists.
 * Key is non-persisted in settingsStore — set at runtime via Settings UI.
 *
 * Response envelope: MCP returns either `result.structuredContent` (parsed
 * object) or `result.content[0].text` (JSON-stringified string). This client
 * prefers `structuredContent` and falls back to parsing `content[0].text`.
 */
import { BaseApiClient } from './BaseApiClient'

// ==========================================
// MCP JSON-RPC ENVELOPE TYPES
// ==========================================

interface McpToolCallResponse<T = unknown> {
  jsonrpc: '2.0'
  id: number
  result?: {
    content?: { type: string; text: string }[]
    structuredContent?: T
    isError?: boolean
  }
  error?: { code: number; message: string; data?: unknown }
}

// ==========================================
// TOOL RESULT TYPES — narrow to what we actually use
// ==========================================

/** Output of preference_account_status */
export interface PrefAccountStatus {
  identity_type: string                   // 'agent' | 'human' | 'anonymous'
  auth_state: { authenticated: boolean; identity_type: string; source: string }
  daily_included_credits: {
    status: string                        // 'available' | 'unavailable'
    tier: string                          // 'anonymous' | 'unclaimed' | 'claimed'
    granted: number
    used: number
    remaining: number
    credit_date: string
    resets_at: string
  }
  persistent_credits: { status: string; balance: number }
  agent_handle?: string
  claim_status?: string                   // 'unclaimed' | 'claimed'
}

/** Single reward market entry from polymarket.platform.search_reward_markets */
export interface PrefRewardMarket {
  // PREF returns Polymarket fields plus reward-program fields. We keep this
  // loose because the upstream schema isn't fully pinned; downstream code
  // should treat fields as optional.
  condition_id?: string
  question?: string
  slug?: string
  reward_rate?: number                    // tokens/day or similar — upstream-defined
  spread?: number                         // normalized 0..1 ask-bid spread
  liquidity?: number                      // USD
  volume_24hr?: number
  end_date?: string
  outcome_prices?: number[]               // [yes, no]
  [k: string]: unknown
}

export interface PrefRewardMarketsResult {
  markets: PrefRewardMarket[]
  count: number
}

// ==========================================
// ERRORS
// ==========================================

export class PrefError extends Error {
  constructor(message: string, public code?: number, public data?: unknown) {
    super(message)
    this.name = 'PrefError'
  }
}

export class PrefAuthError extends PrefError {
  constructor(message = 'Preference key not configured — set it in Settings → API Keys') {
    super(message)
    this.name = 'PrefAuthError'
  }
}

// ==========================================
// CLIENT
// ==========================================

export class PrefClient extends BaseApiClient {
  private apiKey = ''
  private requestId = 0

  constructor() {
    super(import.meta.env.VITE_PREF_API_URL || '/api/pref', {
      maxRequestsPerMinute: 30,           // conservative — daily quota is the real limit
      maxRetries: 2,
      retryDelay: 1500,
      timeout: 30_000,                    // some PREF tools (search_unified) can take >10s
      headers: {
        // MCP servers require both content types in Accept even for non-streaming calls.
        Accept: 'application/json, text/event-stream',
      },
    })
  }

  /** Set or clear the bearer key. Empty string disables the client. */
  setApiKey(key: string): void {
    this.apiKey = key.trim()
    if (this.apiKey) {
      this.client.defaults.headers.common['Authorization'] = `Bearer ${this.apiKey}`
    } else {
      delete this.client.defaults.headers.common['Authorization']
    }
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0
  }

  /**
   * Low-level MCP tools/call. Throws PrefError on JSON-RPC error or tool error.
   * Prefers structuredContent; falls back to parsing content[0].text.
   */
  async callTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    if (!this.apiKey) throw new PrefAuthError()
    const body = {
      jsonrpc: '2.0' as const,
      id: ++this.requestId,
      method: 'tools/call',
      params: { name, arguments: args },
    }
    const env = await this.post<McpToolCallResponse<T>>('/mcp', body)

    if (env.error) {
      throw new PrefError(env.error.message, env.error.code, env.error.data)
    }
    if (!env.result) {
      throw new PrefError('Empty MCP response')
    }
    if (env.result.isError) {
      const errText = env.result.content?.[0]?.text || 'Tool returned error'
      throw new PrefError(errText)
    }

    if (env.result.structuredContent !== undefined) {
      return env.result.structuredContent
    }
    const text = env.result.content?.[0]?.text
    if (typeof text === 'string') {
      try {
        return JSON.parse(text) as T
      } catch {
        // Some helper tools return plain text — pass through as-is
        return text as unknown as T
      }
    }
    throw new PrefError('MCP response missing content')
  }

  /** Cheap, free, identity & credit check. Use to verify configuration. */
  async accountStatus(): Promise<PrefAccountStatus> {
    return this.callTool<PrefAccountStatus>('preference_account_status')
  }

  /**
   * Search Polymarket reward markets (markets paying maker rebates).
   * Higher reward_rate + lower spread = better maker edge.
   */
  async searchRewardMarkets(opts: {
    query?: string
    minRewardRate?: number
    maxSpread?: number
    limit?: number
  } = {}): Promise<PrefRewardMarketsResult> {
    const args: Record<string, unknown> = {}
    if (opts.query) args.query = opts.query
    if (opts.minRewardRate !== undefined) args.min_reward_rate = opts.minRewardRate
    if (opts.maxSpread !== undefined) args.max_spread = opts.maxSpread
    if (opts.limit !== undefined) args.limit = opts.limit
    return this.callTool<PrefRewardMarketsResult>(
      'polymarket.platform.search_reward_markets',
      args,
    )
  }
}

// Singleton
export const prefClient = new PrefClient()
