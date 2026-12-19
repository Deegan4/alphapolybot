/**
 * OrderBookAnalyticsService — Polyrec-style orderbook analytics for short-duration markets.
 *
 * Computes 5 indicators from existing real-time data sources:
 * 1. lat_dir — Binance-leads-Chainlink latency direction signal
 * 2. microprice — Volume-weighted mid-price from L2 orderbook
 * 3. eat-flow — Rate of depth consumption (negative = being eaten)
 * 4. ob slope — Depth concentration near best price
 * 5. volume spike — Current volume vs 30s moving average
 *
 * All purely derived from existing services — no additional API calls.
 * Singleton pattern, consistent with other trading services.
 */

import { chainlinkFeedService, type ChainlinkPrice } from './ChainlinkFeedService'
import { l2OrderBookTracker, type L2Snapshot } from './L2OrderBookTracker'
import { binanceWSService, type BinancePriceUpdate, type BinanceTradeUpdate } from '@/services/realtime/BinanceWSService'

// ==========================================
// TYPES
// ==========================================

export interface LatDirSignal {
  /** Raw lat_dir: (bn_price - cl_price) × bn_1s_return */
  raw: number
  /** Normalized: (lag / cl_price) × bn_1s_return — scale-invariant */
  norm: number
  /** Normalized × 1000 (matches polyrec threshold units) */
  normX1000: number
  timestamp: number
}

export interface MicropriceResult {
  /** Volume-weighted mid-price */
  microprice: number
  /** Standard mid-price for comparison */
  mid: number
  /** Deviation from mid (positive = ask pressure) */
  deviation: number
}

export interface EatFlowResult {
  /** Depth change per second (negative = being consumed) */
  bidEatFlow: number
  askEatFlow: number
}

export interface OBSlopeResult {
  /** Fraction of depth concentrated in top 2 levels (0-1) */
  bidSlope: number
  askSlope: number
}

export interface VolumeSpikeResult {
  /** Current 1s volume / 30s MA ratio */
  ratio: number
  /** Current 1s volume (USD) */
  currentVolume: number
  /** 30s volume moving average (USD) */
  volumeMA: number
}

// ==========================================
// RING BUFFER
// ==========================================

interface TimestampedPrice {
  ts: number
  price: number
}

interface TimestampedVolume {
  ts: number
  volume: number
}

interface TimestampedDepth {
  ts: number
  bidDepth: number
  askDepth: number
}

// ==========================================
// SERVICE
// ==========================================

export class OrderBookAnalyticsService {
  /** BN price ticks — 35-element ring for 1s returns + 30s lookback */
  private bnPriceBuffer: TimestampedPrice[] = []
  private readonly BN_BUFFER_SIZE = 35

  /** BN trade volumes — 35-element ring for 30s volume MA */
  private bnVolumeBuffer: TimestampedVolume[] = []
  private readonly BN_VOLUME_BUFFER_SIZE = 35

  /** Depth history per token — 10-element ring for eat-flow */
  private depthHistory = new Map<string, TimestampedDepth[]>()
  private readonly DEPTH_HISTORY_SIZE = 10

  /** Last Chainlink price for lat_dir */
  private lastClPrice: number | null = null
  private lastClTimestamp = 0

  /** Subscriptions for cleanup */
  private cleanupFns: Array<() => void> = []
  private _started = false

  // ─── Lifecycle ─────────────────────────────────────

  start(): void {
    if (this._started) return
    this._started = true

    // Subscribe to BinanceWS price ticks
    const unsubPrice = binanceWSService.onPriceUpdate((update: BinancePriceUpdate) => {
      if (update.symbol !== 'BTC') return
      this.pushBnPrice(update.timestamp, update.priceUSD)
    })
    this.cleanupFns.push(unsubPrice)

    // Subscribe to BinanceWS trades for volume tracking
    const unsubTrade = binanceWSService.onTradeUpdate((trade: BinanceTradeUpdate) => {
      if (trade.symbol !== 'BTC') return
      this.pushBnVolume(trade.timestamp, trade.quoteQuantity)
    })
    this.cleanupFns.push(unsubTrade)

    // Subscribe to Chainlink updates
    const unsubCl = chainlinkFeedService.onPriceUpdate((price: ChainlinkPrice) => {
      if (price.symbol !== 'BTC') return
      this.lastClPrice = price.priceUSD
      this.lastClTimestamp = price.updatedAt * 1000
    })
    this.cleanupFns.push(unsubCl)

    // Subscribe to L2 depth updates for eat-flow
    const unsubDepth = l2OrderBookTracker.onDepthUpdate((tokenId, snapshot) => {
      this.recordDepthSnapshot(tokenId, snapshot)
    })
    this.cleanupFns.push(unsubDepth)

    // Start Chainlink polling if not already running (2s interval, BTC only)
    chainlinkFeedService.startPolling(2000, ['BTC'])
  }

  stop(): void {
    for (const fn of this.cleanupFns) fn()
    this.cleanupFns = []
    this.bnPriceBuffer = []
    this.bnVolumeBuffer = []
    this.depthHistory.clear()
    this.lastClPrice = null
    this._started = false
  }

  get started(): boolean { return this._started }

  // ─── Indicator 1: lat_dir ─────────────────────────

  /**
   * Compute lat_dir — measures Binance leading Chainlink oracle.
   *
   * Formula: lat_dir_raw = (bn_price - cl_price) × bn_1s_return
   * Normalized: (lag / cl_price) × bn_1s_return
   *
   * Positive lat_dir_norm when BN moved up and oracle hasn't caught up = BTC going UP.
   * Negative lat_dir_norm when BN moved down and oracle hasn't caught up = BTC going DOWN.
   */
  getLatDir(): LatDirSignal | null {
    if (this.bnPriceBuffer.length < 2 || this.lastClPrice === null) return null

    const now = Date.now()
    const bnNow = this.bnPriceBuffer[this.bnPriceBuffer.length - 1]

    // Find BN price ~1 second ago
    const targetTs = now - 1000
    let bn1sAgo: TimestampedPrice | null = null
    let minDiff = Infinity
    for (const entry of this.bnPriceBuffer) {
      const diff = Math.abs(entry.ts - targetTs)
      if (diff < minDiff) {
        minDiff = diff
        bn1sAgo = entry
      }
    }

    if (!bn1sAgo || bn1sAgo.price <= 0 || bnNow.price <= 0 || this.lastClPrice <= 0) return null

    const ret1s = (bnNow.price - bn1sAgo.price) / bn1sAgo.price
    if (!isFinite(ret1s)) return null

    const lag = bnNow.price - this.lastClPrice
    const raw = lag * ret1s
    const norm = (lag / this.lastClPrice) * ret1s

    return {
      raw,
      norm,
      normX1000: norm * 1000,
      timestamp: now,
    }
  }

  // ─── Indicator 2: Microprice ──────────────────────

  /**
   * Volume-weighted mid-price from L2 orderbook.
   * microprice = (ask × bid_size + bid × ask_size) / (bid_size + ask_size)
   */
  getMicroprice(tokenId: string): MicropriceResult | null {
    const snap = l2OrderBookTracker.getSnapshot(tokenId)
    if (!snap || snap.bids.length === 0 || snap.asks.length === 0) return null

    const bestBid = snap.bids[0]
    const bestAsk = snap.asks[0]

    const totalSize = bestBid.size + bestAsk.size
    if (totalSize === 0) return null

    const microprice = (bestAsk.price * bestBid.size + bestBid.price * bestAsk.size) / totalSize
    const mid = (bestBid.price + bestAsk.price) / 2

    return {
      microprice,
      mid,
      deviation: mid > 0 ? (microprice - mid) / mid : 0,
    }
  }

  // ─── Indicator 3: Eat-flow ────────────────────────

  /**
   * Rate of depth consumption over last 5 seconds.
   * Negative = being eaten (aggressive buying/selling).
   */
  getEatFlow(tokenId: string, windowSec = 5): EatFlowResult {
    const history = this.depthHistory.get(tokenId)
    if (!history || history.length < 2) return { bidEatFlow: 0, askEatFlow: 0 }

    const cutoff = Date.now() - windowSec * 1000
    const recent = history.filter(h => h.ts >= cutoff)
    if (recent.length < 2) return { bidEatFlow: 0, askEatFlow: 0 }

    const first = recent[0]
    const last = recent[recent.length - 1]
    const dt = (last.ts - first.ts) / 1000
    if (dt === 0) return { bidEatFlow: 0, askEatFlow: 0 }

    return {
      bidEatFlow: (last.bidDepth - first.bidDepth) / dt,
      askEatFlow: (last.askDepth - first.askDepth) / dt,
    }
  }

  // ─── Indicator 4: OB Slope ────────────────────────

  /**
   * Depth concentration near best price.
   * slope = top_2_levels_depth / top_5_levels_depth
   * High slope (→1.0) = concentrated wall at top. Low (→0.2) = distributed.
   */
  getOBSlope(tokenId: string): OBSlopeResult {
    const snap = l2OrderBookTracker.getSnapshot(tokenId)
    if (!snap) return { bidSlope: 0, askSlope: 0 }

    const bidSlope = this.computeSlope(snap.bids)
    const askSlope = this.computeSlope(snap.asks)

    return { bidSlope, askSlope }
  }

  private computeSlope(levels: Array<{ size: number }>): number {
    if (levels.length < 5) return 0
    const top2 = levels.slice(0, 2).reduce((s, l) => s + l.size, 0)
    const top5 = levels.slice(0, 5).reduce((s, l) => s + l.size, 0)
    return top5 > 0 ? top2 / top5 : 0
  }

  // ─── Indicator 5: Volume Spike ────────────────────

  /**
   * Current trade volume vs 30s moving average.
   * Spike > 2-3x indicates unusual activity.
   */
  getVolumeSpike(): VolumeSpikeResult {
    const now = Date.now()
    const cutoff30s = now - 30_000
    const cutoff1s = now - 1_000

    const vol30s = this.bnVolumeBuffer.filter(v => v.ts >= cutoff30s)
    const vol1s = this.bnVolumeBuffer.filter(v => v.ts >= cutoff1s)

    const totalVol30s = vol30s.reduce((s, v) => s + v.volume, 0)
    const currentVol = vol1s.reduce((s, v) => s + v.volume, 0)

    // Average per-second volume over 30s window
    const volumeMA = vol30s.length > 0 ? totalVol30s / 30 : 0

    return {
      ratio: volumeMA > 0 ? currentVol / volumeMA : 0,
      currentVolume: currentVol,
      volumeMA,
    }
  }

  // ─── Composite: Ask Delta ─────────────────────────

  /**
   * Track ask price changes between ticks for a token pair.
   * Used by FadeImpulse to detect sudden price movements.
   */
  private prevAsks = new Map<string, number>()

  getAskDelta(tokenId: string): number {
    const bbo = l2OrderBookTracker.getBBO(tokenId)
    if (!bbo) return 0

    const prev = this.prevAsks.get(tokenId)
    this.prevAsks.set(tokenId, bbo.ask)

    if (prev === undefined) return 0
    return Math.abs(bbo.ask - prev)
  }

  // ─── Internal State Management ────────────────────

  private pushBnPrice(ts: number, price: number): void {
    this.bnPriceBuffer.push({ ts, price })
    if (this.bnPriceBuffer.length > this.BN_BUFFER_SIZE) {
      this.bnPriceBuffer.shift()
    }
  }

  private pushBnVolume(ts: number, volume: number): void {
    this.bnVolumeBuffer.push({ ts, volume })
    if (this.bnVolumeBuffer.length > this.BN_VOLUME_BUFFER_SIZE) {
      this.bnVolumeBuffer.shift()
    }
  }

  private recordDepthSnapshot(tokenId: string, snapshot: L2Snapshot): void {
    const bidDepth = snapshot.bids.slice(0, 5).reduce((s, l) => s + l.size, 0)
    const askDepth = snapshot.asks.slice(0, 5).reduce((s, l) => s + l.size, 0)

    let history = this.depthHistory.get(tokenId)
    if (!history) {
      history = []
      this.depthHistory.set(tokenId, history)
    }

    history.push({ ts: Date.now(), bidDepth, askDepth })
    if (history.length > this.DEPTH_HISTORY_SIZE) {
      history.shift()
    }
  }
}

// Singleton export
export const orderBookAnalyticsService = new OrderBookAnalyticsService()
