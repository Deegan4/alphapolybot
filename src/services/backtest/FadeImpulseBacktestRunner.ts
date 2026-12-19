/**
 * FadeImpulseBacktestRunner — replay Fade Impulse logic against PolyBacktest snapshots.
 *
 * Strategy: on impulse detection, buy BOTH sides (favorite at ask, underdog at ask - offset)
 * and hold to resolution. Winner pays $1, loser pays $0. Maker-only = 0% fees.
 *
 * Limitations vs. live strategy (documented, not bugs):
 *   - lat_dir trigger CANNOT be modeled — requires sub-second Binance + Chainlink data.
 *     Snapshots are ~1min cadence. Only ask-delta + volume-spike proxy triggers evaluated.
 *   - Favorite fill: assumed to fill at ask within 3 snapshots (postOnly often rests at BBO).
 *   - Underdog fill: REALISTIC model — only fills if a later snapshot in the window
 *     has ask ≤ limit price. If never, leg is skipped and only the favorite leg trades.
 *   - Volume spike proxy: uses orderbook size delta, not Binance trade tape.
 *
 * Results should be treated as a directional signal of whether the ask-delta trigger
 * has edge, NOT a precise forecast of live P&L.
 */
import type {
  UnifiedTradeRecord,
  StrategyBacktestResult,
  UnpairedFillStats,
  PolyBacktestMarket,
  PolyBacktestSnapshot,
} from '@/types'
import { computeBacktestSummary } from './BacktestSummaryEngine'

export interface FadeImpulseBacktestConfig {
  priceThresh: number        // Min ask delta between consecutive snapshots (default 0.04)
  volSpikeThresh: number     // Min orderbook size spike ratio (default 2.5)
  maxSpread: number          // Max combined ask (default 1.015)
  minDepth: number           // Min combined book size per side (default 300)
  tradeSize: number          // USD per leg (default 1.0)
  favoriteMultiplier: number // Fav size multiplier (default 1.0)
  limitOffset: number        // Underdog ask - offset (default 0.005)
  cooldownMs: number         // Per-market cooldown (default 30_000)
  favFillWindowSnapshots: number // Max snapshots to wait for fav fill (default 3)
  onlyDurations: Array<'5m' | '15m'> // Filter market types; empty = all
}

const DEFAULT_CONFIG: FadeImpulseBacktestConfig = {
  priceThresh: 0.04,
  volSpikeThresh: 2.5,
  maxSpread: 1.015,
  minDepth: 300,
  tradeSize: 1.0,
  favoriteMultiplier: 1.0,
  limitOffset: 0.005,
  cooldownMs: 30_000,
  favFillWindowSnapshots: 3,
  onlyDurations: ['5m', '15m'],
}

export class FadeImpulseBacktestRunner {
  run(
    market: PolyBacktestMarket,
    snapshots: PolyBacktestSnapshot[],
    config?: Partial<FadeImpulseBacktestConfig>,
  ): StrategyBacktestResult {
    const cfg = { ...DEFAULT_CONFIG, ...config }
    const trades: UnifiedTradeRecord[] = []

    // Market-type filter
    if (cfg.onlyDurations.length > 0 && !cfg.onlyDurations.includes(market.market_type as '5m' | '15m')) {
      return this.emptyResult(cfg)
    }

    if (snapshots.length < 3) return this.emptyResult(cfg)

    const windowEndMs = new Date(market.end_time).getTime()
    let lastEntryMs = 0

    for (let i = 1; i < snapshots.length; i++) {
      const prev = snapshots[i - 1]
      const curr = snapshots[i]
      const tsMs = new Date(curr.time).getTime()

      // Cooldown
      if (tsMs - lastEntryMs < cfg.cooldownMs) continue

      // Need ≥60s window remaining (match live strategy)
      if (windowEndMs - tsMs < 60_000) continue

      // ─── Gate 1: Spread ────────────────────────────
      const upAsk = curr.price_up
      const downAsk = curr.price_down
      if (upAsk <= 0 || downAsk <= 0) continue
      const combinedAsk = upAsk + downAsk
      if (combinedAsk > cfg.maxSpread) continue

      // ─── Gate 2: Depth (size of best 5 levels per side) ────
      const upDepth = this.bookDepth(curr.orderbook_up)
      const downDepth = this.bookDepth(curr.orderbook_down)
      if (upDepth < cfg.minDepth || downDepth < cfg.minDepth) continue

      // ─── Impulse Detection (2 of 3 triggers — lat_dir unavailable) ───
      let triggered = false
      let triggerSource = ''

      // Trigger 1: Ask price delta on either side
      const upAskDelta = Math.abs(upAsk - prev.price_up)
      const downAskDelta = Math.abs(downAsk - prev.price_down)
      if (upAskDelta >= cfg.priceThresh || downAskDelta >= cfg.priceThresh) {
        triggered = true
        triggerSource = `askΔ=${Math.max(upAskDelta, downAskDelta).toFixed(3)}`
      }

      // Trigger 2: Orderbook size spike (proxy for volume spike)
      if (!triggered) {
        const prevSize = this.bookDepth(prev.orderbook_up) + this.bookDepth(prev.orderbook_down)
        const currSize = upDepth + downDepth
        if (prevSize > 0 && currSize / prevSize >= cfg.volSpikeThresh) {
          triggered = true
          triggerSource = `depthSpike=${(currSize / prevSize).toFixed(1)}x`
        }
      }

      if (!triggered) continue

      // ─── Determine underdog (cheaper) vs favorite ───
      const underdogSide: 'up' | 'down' = upAsk < downAsk ? 'up' : 'down'
      const favoriteSide: 'up' | 'down' = underdogSide === 'up' ? 'down' : 'up'
      const favoriteAsk = favoriteSide === 'up' ? upAsk : downAsk
      const underdogAsk = underdogSide === 'up' ? upAsk : downAsk
      const dogLimitPrice = Math.max(0.01, underdogAsk - cfg.limitOffset)

      // ─── Favorite fill: check if ask stays ≤ favoriteAsk within N snapshots ───
      const favFillResult = this.simulateFavFill(snapshots, i, favoriteSide, favoriteAsk, cfg.favFillWindowSnapshots)
      if (!favFillResult.filled) continue // No fill → no trade

      // ─── Underdog fill: check if ask drops to ≤ dogLimitPrice anywhere in window ───
      const dogFillResult = this.simulateDogFill(snapshots, i, underdogSide, dogLimitPrice, windowEndMs)

      // ─── Compute P&L at resolution ───
      const favSize = cfg.tradeSize * cfg.favoriteMultiplier
      const favContracts = favSize / favFillResult.fillPrice

      let totalInvested = favSize
      let upContracts = favoriteSide === 'up' ? favContracts : 0
      let downContracts = favoriteSide === 'down' ? favContracts : 0

      if (dogFillResult.filled) {
        const dogContracts = cfg.tradeSize / dogFillResult.fillPrice
        totalInvested += cfg.tradeSize
        if (underdogSide === 'up') upContracts += dogContracts
        else downContracts += dogContracts
      }

      const payout = market.winner === 'up' ? upContracts : market.winner === 'down' ? downContracts : 0
      const pnl = payout - totalInvested
      // Maker orders: 0% fee + potential rebate (ignored here for honesty)
      const fee = 0

      trades.push({
        timestamp: curr.time,
        strategy: 'fade-impulse',
        direction: favoriteSide,
        entryPrice: totalInvested,
        exitPrice: payout,
        pnl,
        feePaid: fee,
        holdTimeMs: windowEndMs - tsMs,
        metadata: {
          marketId: market.market_id,
          marketType: market.market_type,
          trigger: triggerSource,
          combinedAsk,
          favoriteSide,
          favoriteAsk: favFillResult.fillPrice,
          underdogSide,
          underdogFillPrice: dogFillResult.filled ? dogFillResult.fillPrice : null,
          dogFilled: dogFillResult.filled,
          favContracts,
          upContracts,
          downContracts,
          winner: market.winner,
        },
      })

      lastEntryMs = tsMs
    }

    return {
      strategy: 'fade-impulse',
      strategyName: 'Fade Impulse',
      trades,
      summary: computeBacktestSummary(trades),
      dataSource: 'polybacktest',
      config: cfg,
      unpairedFillStats: this.computeUnpairedFillStats(trades),
    }
  }

  /**
   * Quantify the naked-directional loss tail. Every trade opens once the favorite
   * leg fills; the underdog leg may or may not fill. When it doesn't (dogFilled=false),
   * the position is one-sided — a 50/50 directional bet, NOT a hedged arb. This is
   * exactly the "7 losses" tail in the "guaranteed 86%" pitch. Surfacing the rate and
   * its P&L lets us judge whether the both-sides framing actually holds.
   */
  private computeUnpairedFillStats(trades: UnifiedTradeRecord[]): UnpairedFillStats {
    let pairedEntries = 0
    let unpairedEntries = 0
    let pairedPnl = 0
    let unpairedPnl = 0

    for (const t of trades) {
      const paired = t.metadata?.dogFilled === true
      if (paired) {
        pairedEntries++
        pairedPnl += t.pnl
      } else {
        unpairedEntries++
        unpairedPnl += t.pnl
      }
    }

    const totalEntries = trades.length
    return {
      totalEntries,
      pairedEntries,
      unpairedEntries,
      unpairedRate: totalEntries > 0 ? unpairedEntries / totalEntries : 0,
      pairedPnl,
      unpairedPnl,
    }
  }

  /** Depth = sum of sizes across best 5 bid + ask levels. */
  private bookDepth(book: PolyBacktestSnapshot['orderbook_up']): number {
    if (!book) return 0
    const askSum = (book.asks ?? []).slice(0, 5).reduce((s, l) => s + l.size, 0)
    const bidSum = (book.bids ?? []).slice(0, 5).reduce((s, l) => s + l.size, 0)
    return askSum + bidSum
  }

  /**
   * Simulate favorite postOnly fill: look forward up to N snapshots and check if ask
   * remains ≤ favoriteAsk. Assume fill at min ask seen in window.
   */
  private simulateFavFill(
    snapshots: PolyBacktestSnapshot[],
    entryIdx: number,
    side: 'up' | 'down',
    targetAsk: number,
    maxSnapshots: number,
  ): { filled: boolean; fillPrice: number } {
    const end = Math.min(snapshots.length, entryIdx + maxSnapshots + 1)
    let bestFill = Infinity
    for (let j = entryIdx; j < end; j++) {
      const ask = side === 'up' ? snapshots[j].price_up : snapshots[j].price_down
      if (ask > 0 && ask <= targetAsk) {
        bestFill = Math.min(bestFill, ask)
      }
    }
    return bestFill < Infinity
      ? { filled: true, fillPrice: bestFill }
      : { filled: false, fillPrice: 0 }
  }

  /**
   * Simulate underdog resting limit fill: look forward through the rest of the window
   * and fill if any snapshot's ask drops to ≤ limit price.
   */
  private simulateDogFill(
    snapshots: PolyBacktestSnapshot[],
    entryIdx: number,
    side: 'up' | 'down',
    limitPrice: number,
    windowEndMs: number,
  ): { filled: boolean; fillPrice: number } {
    for (let j = entryIdx + 1; j < snapshots.length; j++) {
      const tsMs = new Date(snapshots[j].time).getTime()
      if (tsMs > windowEndMs) break
      const ask = side === 'up' ? snapshots[j].price_up : snapshots[j].price_down
      if (ask > 0 && ask <= limitPrice) {
        return { filled: true, fillPrice: limitPrice } // Fill at our limit
      }
    }
    return { filled: false, fillPrice: 0 }
  }

  private emptyResult(cfg: FadeImpulseBacktestConfig): StrategyBacktestResult {
    return {
      strategy: 'fade-impulse',
      strategyName: 'Fade Impulse',
      trades: [],
      summary: computeBacktestSummary([]),
      dataSource: 'polybacktest',
      config: cfg,
      unpairedFillStats: this.computeUnpairedFillStats([]),
    }
  }
}

export const fadeImpulseBacktestRunner = new FadeImpulseBacktestRunner()
