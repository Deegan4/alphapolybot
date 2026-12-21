/**
 * CoinbaseClient — Coinbase Advanced Trade REST API wrapper
 *
 * Spot orders, balances, fees and market data for the Mean Reversion strategy.
 *
 * Auth: CDP API key, one signed JWT per request (see coinbaseAuth.ts).
 * Base URL: /api/coinbase (proxied via vite.config.ts / netlify.toml)
 * Product IDs: BTC-USD, ETH-USD, SOL-USD
 */

import { buildCoinbaseJwt, loadCoinbaseSigner, CoinbaseKeyError, type CoinbaseSigner } from './coinbaseAuth'
import type {
  CoinbaseOrderResult, CoinbaseOrderPreview, CoinbaseCandle,
  CoinbaseFeeRates, CoinbaseProduct, CoinbaseConnectionCheck,
} from '@/types'

// ─── Constants ──────────────────────────────────────────────

const BASE_PATH = '/api/coinbase'
const BROKERAGE = '/api/v3/brokerage'

const SYMBOL_TO_PRODUCT: Record<string, string> = {
  BTC: 'BTC-USD',
  ETH: 'ETH-USD',
  SOL: 'SOL-USD',
}

// Coinbase candle granularities (in seconds string for the API)
export const CANDLE_GRANULARITY = {
  ONE_MINUTE: 'ONE_MINUTE',
  FIVE_MINUTE: 'FIVE_MINUTE',
  FIFTEEN_MINUTE: 'FIFTEEN_MINUTE',
  ONE_HOUR: 'ONE_HOUR',
  ONE_DAY: 'ONE_DAY',
} as const

/** Fee tier and product rules change rarely; an hour old is fine */
const CACHE_MS = 60 * 60 * 1000

/** An order in one of these states will not change any more */
const FINAL_STATUSES = new Set(['FILLED', 'CANCELLED', 'EXPIRED', 'FAILED'])

/** A request that hangs would also hold up the stop loss */
const REQUEST_TIMEOUT_MS = 15_000

const FILL_POLL_MS = 500
const FILL_POLL_ATTEMPTS = 10

// ─── Helpers ────────────────────────────────────────────────

const num = (value: unknown): number => parseFloat(String(value ?? '')) || 0

/** Round down to a multiple of Coinbase's increment, as a plain decimal string */
export function floorToIncrement(value: number, increment: string): string {
  const step = parseFloat(increment)
  if (!(step > 0)) return value.toString()
  const decimals = step >= 1 ? 0 : (increment.split('.')[1] ?? '').replace(/0+$/, '').length
  // The small nudge keeps 0.3 / 0.1 = 2.999… from losing a step
  return (Math.floor(value / step + 1e-6) * step).toFixed(decimals)
}

const isFinal = (order: CoinbaseOrderResult): boolean => FINAL_STATUSES.has(order.status ?? '')

function toOrderResult(order: Record<string, string>): CoinbaseOrderResult {
  return {
    success: true,
    orderId: order.order_id,
    clientOrderId: order.client_order_id,
    productId: order.product_id,
    side: order.side as 'BUY' | 'SELL',
    filledSize: num(order.filled_size),
    filledValue: num(order.filled_value),
    avgPrice: num(order.average_filled_price),
    totalFees: num(order.total_fees),
    status: order.status,
    error: order.reject_message || undefined,
  }
}

// ─── Client ─────────────────────────────────────────────────

export class CoinbaseClient {
  private apiKey = ''
  private secret = ''
  private signer: Promise<CoinbaseSigner> | null = null
  private fees: { rates: CoinbaseFeeRates; at: number } | null = null
  private products = new Map<string, { product: CoinbaseProduct; at: number }>()

  // ─── Configuration ────────────────────────────────────────

  setCredentials(apiKey: string, secret: string): void {
    this.apiKey = apiKey.trim()
    this.secret = secret.trim()
    this.signer = null
    this.fees = null
    if (this.apiKey && this.secret) {
      console.log('[CoinbaseClient] Credentials set')
    }
  }

  hasCredentials(): boolean {
    return this.apiKey.length > 0 && this.secret.length > 0
  }

  // ─── Account ──────────────────────────────────────────────

  /** Spendable balance in one currency, or null when Coinbase could not be asked */
  async getBalance(currency: string): Promise<number | null> {
    try {
      const resp = await this.signedRequest('GET', `${BROKERAGE}/accounts`, undefined, { limit: '250' })
      if (!resp.ok) return null
      const { accounts } = await resp.json() as { accounts?: Array<{ currency: string; available_balance?: { value: string } }> }
      return (accounts ?? [])
        .filter(a => a.currency === currency)
        .reduce((sum, a) => sum + num(a.available_balance?.value), 0)
    } catch {
      return null
    }
  }

  /** This account's own fee rates (0.009 = 0.9%), or null when they can't be read */
  async getFeeRates(): Promise<CoinbaseFeeRates | null> {
    if (this.fees && Date.now() - this.fees.at < CACHE_MS) return this.fees.rates
    if (!this.hasCredentials()) return null
    try {
      const resp = await this.signedRequest('GET', `${BROKERAGE}/transaction_summary`, undefined, { product_type: 'SPOT' })
      if (!resp.ok) return null
      const { fee_tier: tier } = await resp.json()
      const taker = parseFloat(tier?.taker_fee_rate)
      const maker = parseFloat(tier?.maker_fee_rate)
      if (!Number.isFinite(taker) || !Number.isFinite(maker)) return null
      this.fees = { rates: { taker, maker }, at: Date.now() }
      return this.fees.rates
    } catch {
      return null
    }
  }

  /** Check the saved key without placing anything: does it work, and what may it do? */
  async checkConnection(): Promise<CoinbaseConnectionCheck> {
    if (!this.hasCredentials()) return { ok: false, message: 'Enter and save a Coinbase API key first.', warnings: [] }
    try {
      const resp = await this.signedRequest('GET', `${BROKERAGE}/key_permissions`)
      if (resp.status === 401) {
        return { ok: false, message: 'Coinbase refused this key. Check the key name, the secret and any IP allowlist on the key.', warnings: [] }
      }
      if (!resp.ok) return { ok: false, message: `Coinbase answered with an error (HTTP ${resp.status}).`, warnings: [] }

      const permissions = await resp.json()
      const [usd, fees] = await Promise.all([this.getBalance('USD'), this.getFeeRates()])
      const warnings: string[] = []
      if (permissions.can_transfer) {
        warnings.push('This key can move money out of your account. The bot does not need that: make a key without Transfer.')
      }
      if (!permissions.can_trade) {
        return { ok: false, message: 'The key works, but it is not allowed to trade. Turn on Trade for it.', warnings }
      }
      const details = [
        usd !== null && `$${usd.toFixed(2)} USD available`,
        fees && `${(fees.taker * 100).toFixed(2)}% fee per market order`,
      ].filter(Boolean)
      return { ok: true, message: ['Connected, trading allowed', ...details].join(' · '), warnings }
    } catch (error) {
      const message = error instanceof CoinbaseKeyError ? error.message : 'Could not reach Coinbase.'
      return { ok: false, message, warnings: [] }
    }
  }

  // ─── Trading ──────────────────────────────────────────────

  /**
   * Ask Coinbase what a market order would cost, without placing it.
   * BUY sizes are USD to spend, SELL sizes are the quantity of the asset.
   */
  async previewMarketOrder(productId: string, side: 'BUY' | 'SELL', size: number): Promise<CoinbaseOrderPreview> {
    try {
      const resp = await this.signedRequest('POST', `${BROKERAGE}/orders/preview`, {
        product_id: productId,
        side,
        order_configuration: await this.marketConfig(productId, side, size),
      })
      const data = await resp.json()
      const errors: string[] = resp.ok ? data.errs ?? [] : [data.message || `HTTP ${resp.status}`]
      return {
        ok: errors.length === 0,
        error: errors.join(', ') || undefined,
        total: num(data.order_total),
        commission: num(data.commission_total),
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error), total: 0, commission: 0 }
    }
  }

  /**
   * Place a market order (buy by USD amount, sell by base quantity).
   *
   * A result with `uncertain` means Coinbase may or may not have the order: look it up
   * with findOrder(clientOrderId) and never send another one before that is settled.
   */
  async placeMarketOrder(
    productId: string,
    side: 'BUY' | 'SELL',
    size: number,
    clientOrderId: string = crypto.randomUUID(),
  ): Promise<CoinbaseOrderResult> {
    return this.placeOrder(productId, side, await this.marketConfig(productId, side, size), clientOrderId)
  }

  /** Place a limit order that stays open until it fills or is cancelled (GTC). */
  async placeLimitOrder(
    productId: string,
    side: 'BUY' | 'SELL',
    baseSize: number,
    limitPrice: number,
    clientOrderId: string = crypto.randomUUID(),
  ): Promise<CoinbaseOrderResult> {
    const product = await this.getProduct(productId)
    if (!product) return { success: false, error: `Could not read Coinbase's rules for ${productId}` }
    return this.placeOrder(productId, side, {
      limit_limit_gtc: {
        base_size: floorToIncrement(baseSize, product.baseIncrement),
        limit_price: floorToIncrement(limitPrice, product.quoteIncrement),
      },
    }, clientOrderId)
  }

  private async marketConfig(productId: string, side: 'BUY' | 'SELL', size: number) {
    if (side === 'BUY') return { market_market_ioc: { quote_size: floorToIncrement(size, '0.01') } }
    // An exit must not wait on the product lookup, so fall back to 8 decimals
    const product = await this.getProduct(productId)
    return { market_market_ioc: { base_size: floorToIncrement(size, product?.baseIncrement ?? '0.00000001') } }
  }

  private async placeOrder(
    productId: string,
    side: 'BUY' | 'SELL',
    orderConfiguration: unknown,
    clientOrderId: string,
  ): Promise<CoinbaseOrderResult> {
    const base = { clientOrderId, productId, side }
    if (!this.hasCredentials()) {
      return { ...base, success: false, error: 'Coinbase credentials not configured' }
    }
    try {
      await this.getSigner()
    } catch (error) {
      return { ...base, success: false, error: error instanceof Error ? error.message : String(error) }
    }

    try {
      const resp = await this.signedRequest('POST', `${BROKERAGE}/orders`, {
        client_order_id: clientOrderId,
        product_id: productId,
        side,
        order_configuration: orderConfiguration,
      })
      if (resp.status >= 500 || resp.status === 408) {
        return { ...base, success: false, uncertain: true, error: `HTTP ${resp.status}` }
      }
      // An unreadable body falls through to the catch below: also uncertain
      const data = await resp.json()

      if (!resp.ok || data.success === false) {
        const details = data.error_response ?? data
        const error = details.message || details.error_details || details.error || `HTTP ${resp.status}`
        console.error('[CoinbaseClient] Order refused:', error)
        return { ...base, success: false, error }
      }

      const orderId = data.success_response?.order_id
      if (!orderId) return { ...base, success: false, uncertain: true, error: 'Coinbase did not return an order id' }
      return { ...base, success: true, orderId, status: 'PENDING' }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      console.error('[CoinbaseClient] Order unconfirmed:', msg)
      return { ...base, success: false, uncertain: true, error: msg }
    }
  }

  /**
   * Wait a few seconds for an order to finish. The result can still be unfinished
   * (check `CoinbaseClient.isOrderFinal`), and can be a partial fill.
   */
  async waitForOrder(orderId: string): Promise<CoinbaseOrderResult> {
    let order = await this.getOrder(orderId)
    for (let i = 1; i < FILL_POLL_ATTEMPTS && !isFinal(order); i++) {
      await new Promise(resolve => setTimeout(resolve, FILL_POLL_MS))
      order = await this.getOrder(orderId)
    }
    return order
  }

  /**
   * Find an order by the id we gave it. `null` means Coinbase answered and has no such
   * order; a failed lookup returns success: false.
   */
  async findOrder(productId: string, clientOrderId: string, placedAt: number): Promise<CoinbaseOrderResult | null> {
    try {
      const resp = await this.signedRequest('GET', `${BROKERAGE}/orders/historical/batch`, undefined, {
        product_ids: productId,
        start_date: new Date(placedAt - 5 * 60_000).toISOString(), // allow for a wrong local clock
        limit: '250',
      })
      if (!resp.ok) return { success: false, error: `HTTP ${resp.status}` }
      const data = await resp.json()
      if (!Array.isArray(data.orders)) return { success: false, error: 'Unexpected order list' }
      const order = data.orders.find((o: Record<string, string>) => o.client_order_id === clientOrderId)
      if (order) return toOrderResult(order)
      return data.has_next ? { success: false, error: 'Order list is incomplete' } : null
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  static isOrderFinal(order: CoinbaseOrderResult): boolean {
    return order.success && isFinal(order)
  }

  /** Cancel a pending order */
  async cancelOrder(orderId: string): Promise<boolean> {
    try {
      const resp = await this.signedRequest('POST', `${BROKERAGE}/orders/batch_cancel`, {
        order_ids: [orderId],
      })
      const data = await resp.json()
      return data.results?.[0]?.success === true
    } catch {
      return false
    }
  }

  /** Get order details by ID */
  async getOrder(orderId: string): Promise<CoinbaseOrderResult> {
    try {
      const resp = await this.signedRequest('GET', `${BROKERAGE}/orders/historical/${orderId}`)
      if (!resp.ok) return { success: false, error: `HTTP ${resp.status}` }

      const { order } = await resp.json()
      return order ? toOrderResult(order) : { success: false, error: 'Order not found' }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return { success: false, error: msg }
    }
  }

  // ─── Market Data (public endpoints, no key needed) ────────

  /** Get historical candles for a product */
  async getCandles(
    productId: string,
    granularity: string,
    limit: number = 100,
  ): Promise<CoinbaseCandle[]> {
    const now = Math.floor(Date.now() / 1000)
    // Estimate start time based on granularity and limit
    const granularitySeconds = this.granularityToSeconds(granularity)
    const start = now - (granularitySeconds * limit)

    try {
      const resp = await this.publicRequest(`/products/${productId}/candles`, {
        start: start.toString(),
        end: now.toString(),
        granularity,
      })
      if (!resp.ok) return []

      const data = await resp.json()
      return (data.candles || []).map((c: Record<string, string>) => ({
        start: parseInt(c.start, 10),
        open: parseFloat(c.open),
        high: parseFloat(c.high),
        low: parseFloat(c.low),
        close: parseFloat(c.close),
        volume: parseFloat(c.volume),
      }))
    } catch {
      return []
    }
  }

  /** Get the last traded price */
  async getTickerPrice(productId: string): Promise<number | null> {
    try {
      const resp = await this.publicRequest(`/products/${productId}`)
      if (!resp.ok) return null

      const data = await resp.json()
      return num(data.price) || null
    } catch {
      return null
    }
  }

  /** Order size rules for a product */
  async getProduct(productId: string): Promise<CoinbaseProduct | null> {
    const cached = this.products.get(productId)
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.product
    try {
      const resp = await this.publicRequest(`/products/${productId}`)
      if (!resp.ok) return null
      const data = await resp.json()
      if (!data.base_increment || !data.quote_increment) return null
      const product: CoinbaseProduct = {
        baseIncrement: data.base_increment,
        quoteIncrement: data.quote_increment,
        baseMinSize: num(data.base_min_size),
        quoteMinSize: num(data.quote_min_size),
      }
      this.products.set(productId, { product, at: Date.now() })
      return product
    } catch {
      return null
    }
  }

  // ─── Symbols ──────────────────────────────────────────────

  /** Convert symbol (BTC/ETH/SOL) to Coinbase product ID */
  static productId(symbol: string): string {
    return SYMBOL_TO_PRODUCT[symbol.toUpperCase()] || `${symbol.toUpperCase()}-USD`
  }

  private granularityToSeconds(granularity: string): number {
    switch (granularity) {
      case 'ONE_MINUTE': return 60
      case 'FIVE_MINUTE': return 300
      case 'FIFTEEN_MINUTE': return 900
      case 'ONE_HOUR': return 3600
      case 'ONE_DAY': return 86400
      default: return 60
    }
  }

  // ─── Requests ─────────────────────────────────────────────

  private getSigner(): Promise<CoinbaseSigner> {
    this.signer ??= loadCoinbaseSigner(this.apiKey, this.secret)
    return this.signer
  }

  private publicRequest(path: string, queryParams?: Record<string, string>): Promise<Response> {
    const query = queryParams ? `?${new URLSearchParams(queryParams)}` : ''
    return fetch(`${BASE_PATH}${BROKERAGE}/market${path}${query}`, {
      method: 'GET',
      headers: { 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  }

  /** Make an authenticated request. The token covers the method and path, not the query string. */
  private async signedRequest(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    queryParams?: Record<string, string>,
  ): Promise<Response> {
    if (!this.hasCredentials()) {
      return new Response(null, { status: 401, statusText: 'Coinbase credentials not configured' })
    }

    const jwt = await buildCoinbaseJwt(await this.getSigner(), method, path)
    const query = queryParams ? `?${new URLSearchParams(queryParams)}` : ''
    return fetch(`${BASE_PATH}${path}${query}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  }
}

// Singleton export
export const coinbaseClient = new CoinbaseClient()
