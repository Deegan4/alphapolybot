/**
 * CoinbaseWSService: live crypto prices from Coinbase's public WebSocket.
 *
 * Preferred spot source for Crypto Up/Down. Those markets settle on a USD
 * index (BRTI for BTC) that is built from Coinbase and other USD exchanges,
 * while the Binance stream is a USDT pair. No API key; market data only.
 *
 * The ticker channel pushes on every trade, so readings are released at most
 * once per second per coin (the last trade of that second, and only if there
 * was one). That is the cadence the signal engine's 300-reading buffer expects.
 */

export type SpotSymbol = 'BTC' | 'ETH' | 'SOL' | 'XRP'

export interface CoinbasePriceUpdate {
  symbol: SpotSymbol
  priceUSD: number
  /** When the message arrived (local clock, ms) */
  timestamp: number
  source: 'coinbase-ws'
}

type PriceCallback = (price: CoinbasePriceUpdate) => void

interface TickerMessage {
  channel?: string
  events?: Array<{ tickers?: Array<{ product_id?: string; price?: string }> }>
}

const WS_URL = import.meta.env.VITE_COINBASE_WS_URL || 'wss://advanced-trade-ws.coinbase.com'

const PRODUCT_TO_SYMBOL: Record<string, SpotSymbol> = {
  'BTC-USD': 'BTC',
  'ETH-USD': 'ETH',
  'SOL-USD': 'SOL',
  'XRP-USD': 'XRP',
}

const EMIT_INTERVAL_MS = 1_000
/** Heartbeats arrive every second, so this much silence means the socket is dead */
export const COINBASE_STALL_MS = 15_000
/** A coin with no trade for this long is not current, even on a healthy socket */
export const COINBASE_PRICE_MAX_AGE_MS = 30_000
const MAX_RECONNECT_DELAY_MS = 60_000

export class CoinbaseWSService {
  private ws: WebSocket | null = null
  private wanted = false
  private openedAt = 0
  private lastMessageAt = 0
  private reconnectAttempts = 0
  private stallReconnects = 0
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null
  private ticker: ReturnType<typeof setInterval> | null = null

  private prices = new Map<SpotSymbol, CoinbasePriceUpdate>()
  private pending = new Set<SpotSymbol>()
  private priceCallbacks = new Set<PriceCallback>()

  /** Open the feed and keep it open (reconnects by itself). Safe to call repeatedly. */
  connect(): void {
    if (this.wanted) return
    this.wanted = true
    this.ticker = setInterval(() => this.tick(), EMIT_INTERVAL_MS)
    this.open()
  }

  disconnect(): void {
    this.wanted = false
    if (this.ticker) clearInterval(this.ticker)
    if (this.reconnectTimeout) clearTimeout(this.reconnectTimeout)
    this.ticker = null
    this.reconnectTimeout = null
    this.dropSocket()
    this.prices.clear()
    this.pending.clear()
    this.lastMessageAt = 0
    this.reconnectAttempts = 0
  }

  /** Latest price, or null when the feed is down or the coin has not traded recently */
  getCachedPrice(symbol: SpotSymbol): CoinbasePriceUpdate | null {
    const price = this.prices.get(symbol)
    if (!price || !this.isLive() || Date.now() - price.timestamp > COINBASE_PRICE_MAX_AGE_MS) return null
    return price
  }

  /** Subscribe to price updates (at most one per second per coin). Returns unsubscribe function. */
  onPriceUpdate(callback: PriceCallback): () => void {
    this.priceCallbacks.add(callback)
    return () => { this.priceCallbacks.delete(callback) }
  }

  /** Socket open and heard from recently */
  isLive(): boolean {
    return this.ws?.readyState === WebSocket.OPEN
      && this.lastMessageAt > 0
      && Date.now() - this.lastMessageAt <= COINBASE_STALL_MS
  }

  getStatus(): { state: 'idle' | 'connected' | 'reconnecting'; lastMessageAt: number; stallReconnects: number } {
    return {
      state: !this.wanted ? 'idle' : this.isLive() ? 'connected' : 'reconnecting',
      lastMessageAt: this.lastMessageAt,
      stallReconnects: this.stallReconnects,
    }
  }

  // ─── Internal ────────────────────────────────────────────────

  private open(): void {
    let ws: WebSocket
    try {
      ws = new WebSocket(WS_URL)
    } catch (error) {
      console.error('[CoinbaseWS] Failed to open:', error)
      this.scheduleReconnect()
      return
    }
    this.ws = ws
    this.openedAt = Date.now()

    ws.onopen = () => {
      const product_ids = Object.keys(PRODUCT_TO_SYMBOL)
      ws.send(JSON.stringify({ type: 'subscribe', channel: 'heartbeats' }))
      ws.send(JSON.stringify({ type: 'subscribe', channel: 'ticker', product_ids }))
    }
    ws.onmessage = (event) => this.handleMessage(String(event.data))
    ws.onclose = () => {
      if (this.ws !== ws) return
      this.dropSocket()
      this.scheduleReconnect()
    }
    // onclose always follows and does the reconnecting
    ws.onerror = () => console.warn('[CoinbaseWS] Socket error')
  }

  private handleMessage(raw: string): void {
    let message: TickerMessage
    try {
      message = JSON.parse(raw)
    } catch {
      return
    }
    // Only data counts as life: an error reply must not make the feed look healthy
    if (message.channel !== 'ticker' && message.channel !== 'heartbeats') return
    const now = Date.now()
    this.lastMessageAt = now
    if (message.channel !== 'ticker') return
    this.reconnectAttempts = 0

    for (const event of message.events ?? []) {
      for (const t of event.tickers ?? []) {
        const symbol = PRODUCT_TO_SYMBOL[t.product_id ?? '']
        const priceUSD = Number(t.price)
        if (!symbol || !(priceUSD > 0)) continue
        this.prices.set(symbol, { symbol, priceUSD, timestamp: now, source: 'coinbase-ws' })
        this.pending.add(symbol)
      }
    }
  }

  private tick(): void {
    const quietSince = Math.max(this.lastMessageAt, this.openedAt)
    if (this.ws && Date.now() - quietSince > COINBASE_STALL_MS) {
      console.warn('[CoinbaseWS] No data, reopening the connection')
      this.stallReconnects++
      this.dropSocket()
      this.scheduleReconnect()
      return
    }
    for (const symbol of this.pending) {
      const update = this.prices.get(symbol)
      if (!update) continue
      for (const cb of this.priceCallbacks) {
        try { cb(update) } catch (e) { console.error('[CoinbaseWS] Callback error:', e) }
      }
    }
    this.pending.clear()
  }

  /** Detach first, so a late event from the old socket cannot trigger a second reconnect */
  private dropSocket(): void {
    const ws = this.ws
    this.ws = null
    if (!ws) return
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
    try { ws.close() } catch { /* already closed */ }
  }

  private scheduleReconnect(): void {
    if (!this.wanted || this.reconnectTimeout) return
    const delay = Math.min(1_000 * 2 ** this.reconnectAttempts, MAX_RECONNECT_DELAY_MS)
    this.reconnectAttempts++
    this.reconnectTimeout = setTimeout(() => {
      this.reconnectTimeout = null
      if (this.wanted) this.open()
    }, delay)
  }
}

export const coinbaseWSService = new CoinbaseWSService()
