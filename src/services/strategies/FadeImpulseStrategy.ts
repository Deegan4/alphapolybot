/**
 * Fade Impulse Strategy — Polyrec-style contrarian plays on 5m/15m BTC markets.
 *
 * Core idea: when a price impulse hits (sudden ask change, lat_dir spike, or volume spike),
 * the market overreacts. Buy the underdog (cheaper side) with a limit order and the
 * favorite (expensive side) aggressively. Both sides held to resolution.
 *
 * Impulse detection via 3 independent triggers (any one fires):
 *   1. Ask price change ≥ threshold (Polymarket orderbook movement)
 *   2. lat_dir_norm × 1000 ≥ threshold (Binance leads Chainlink oracle)
 *   3. Volume spike ≥ threshold (unusual Binance trade volume)
 *
 * Entry gates:
 *   - Combined ask (UP + DOWN) ≤ maxSpread
 *   - Both sides depth ≥ minDepth
 *   - Cooldown since last entry on same market
 *   - Budget cap per market window
 *
 * Order placement:
 *   - Underdog: GTC postOnly limit @ (ask - limitOffset) — maker 0% fee
 *   - Favorite: GTC postOnly limit @ ask — aggressive maker fill
 *
 * Exit: resolution hold only (winning side → $1 per contract)
 *
 * Ported from: github.com/txbabaxyz/polyrec (fade_impulse_backtest.py)
 */

import { BaseStrategy } from './BaseStrategy'
import type { Market } from '@/types'
import { activityLogger } from '@/services/trading/ActivityLogger'
import { useSettingsStore } from '@/stores/settingsStore'

// ==========================================
// TYPES
// ==========================================

export interface FadeImpulseConfig {
  enabled: boolean
  tradeSize: number
  favoriteMultiplier: number
  maxBudgetPerMarket: number
  stopLoss: number
  priceThresh: number
  latDirThresh: number
  volSpikeThresh: number
  maxSpread: number
  limitOffset: number
  minDepth: number
  cooldownMs: number
  durations: Array<'5m' | '15m'>
}

interface ActiveMarketEntry {
  marketId: string
  slug: string
  invested: number
  upContracts: number
  downContracts: number
  lastEntryAt: number
  windowEndMs: number
}

// ==========================================
// STRATEGY
// ==========================================

export class FadeImpulseStrategy extends BaseStrategy {
  name = 'Fade Impulse'
  description = 'Contrarian impulse fading on 5m/15m BTC markets (polyrec-style)'
  strategyType = 'mechanical' as const

  private scanInterval: ReturnType<typeof setInterval> | null = null
  private activeMarkets = new Map<string, ActiveMarketEntry>()
  private cleanupFns: Array<() => void> = []

  // ==========================================
  // CONFIG
  // ==========================================

  get fadeConfig(): FadeImpulseConfig {
    const s = useSettingsStore.getState()
    return {
      enabled: s.fadeImpulseEnabled ?? false,
      tradeSize: s.fadeImpulseTradeSize ?? 1.00,
      favoriteMultiplier: s.fadeImpulseFavoriteMultiplier ?? 1.0,
      maxBudgetPerMarket: s.fadeImpulseMaxBudgetPerMarket ?? 2.00,
      stopLoss: s.fadeImpulseStopLoss ?? -1.00,
      priceThresh: s.fadeImpulsePriceThresh ?? 0.04,
      latDirThresh: s.fadeImpulseLatDirThresh ?? 40,
      volSpikeThresh: s.fadeImpulseVolSpikeThresh ?? 2.5,
      maxSpread: s.fadeImpulseMaxSpread ?? 1.015,
      limitOffset: s.fadeImpulseLimitOffset ?? 0.005,
      minDepth: s.fadeImpulseMinDepth ?? 300,
      cooldownMs: s.fadeImpulseCooldownMs ?? 30_000,
      durations: s.fadeImpulseDurations ?? ['5m', '15m'],
    }
  }

  // ==========================================
  // LIFECYCLE
  // ==========================================

  async initialize(): Promise<void> {
    this.log('Fade Impulse strategy initialized')
  }

  async start(): Promise<void> {
    if (!this._enabled) return
    this._status = 'running'
    this.log('Fade Impulse strategy started — scanning for impulses on 5m/15m BTC markets')

    // Start OrderBookAnalyticsService if not already running
    const { orderBookAnalyticsService } = await import('@/services/trading/OrderBookAnalyticsService')
    orderBookAnalyticsService.start()

    // Scan every 2 seconds (match polyrec's 1-2s cadence)
    this.scanInterval = setInterval(() => this.scan(), 2_000)
  }

  async stop(): Promise<void> {
    this._status = 'idle'
    if (this.scanInterval) {
      clearInterval(this.scanInterval)
      this.scanInterval = null
    }
    for (const fn of this.cleanupFns) fn()
    this.cleanupFns = []
    this.activeMarkets.clear()
    this.log('Fade Impulse strategy stopped')
  }

  // ==========================================
  // CORE SCAN LOOP
  // ==========================================

  private async scan(): Promise<void> {
    const cfg = this.fadeConfig
    if (!cfg.enabled || !this._enabled) return

    try {
      // Discover active markets for each configured duration
      const { polymarketClient } = await import('@/services/api/PolymarketClient')
      const nowSec = Math.floor(Date.now() / 1000)

      for (const duration of cfg.durations) {
        const windowSec = duration === '5m' ? 300 : 900
        const currentStart = Math.floor(nowSec / windowSec) * windowSec
        const slug = `btc-updown-${duration}-${currentStart}`

        // Skip if already over budget for this market
        const active = this.activeMarkets.get(slug)
        if (active && active.invested >= cfg.maxBudgetPerMarket) continue

        // Skip if in cooldown
        if (active && Date.now() - active.lastEntryAt < cfg.cooldownMs) continue

        // Check window has enough time remaining (at least 60s)
        const windowEndMs = (currentStart + windowSec) * 1000
        const remaining = windowEndMs - Date.now()
        if (remaining < 60_000) continue

        try {
          const event = await polymarketClient.getEventBySlug(slug)
          if (!event) continue

          const markets = event.markets || []
          for (const market of markets) {
            if (!market.active || market.closed) continue
            if (!market.clobTokenIds || market.clobTokenIds.length < 2) continue

            await this.evaluateMarket(market, slug, windowEndMs, cfg)
          }
        } catch { /* slug not found — normal for future windows */ }
      }

      // Cleanup expired entries
      const now = Date.now()
      for (const [slug, entry] of this.activeMarkets) {
        if (now > entry.windowEndMs) {
          this.activeMarkets.delete(slug)
        }
      }
    } catch (err) {
      this.log(`Scan error: ${err}`)
    }
  }

  // ==========================================
  // IMPULSE DETECTION + ENTRY
  // ==========================================

  private async evaluateMarket(
    market: Market,
    slug: string,
    windowEndMs: number,
    cfg: FadeImpulseConfig,
  ): Promise<void> {
    const { orderBookAnalyticsService } = await import('@/services/trading/OrderBookAnalyticsService')

    const upTokenId = market.clobTokenIds![0]
    const downTokenId = market.clobTokenIds![1]

    // Ensure L2 tracking is active for these tokens
    const { l2OrderBookTracker } = await import('@/services/trading/L2OrderBookTracker')
    if (!l2OrderBookTracker.isTracking(upTokenId)) l2OrderBookTracker.track(upTokenId)
    if (!l2OrderBookTracker.isTracking(downTokenId)) l2OrderBookTracker.track(downTokenId)

    // Get current asks from L2 (or fall back to Gamma mid-prices)
    const upBBO = l2OrderBookTracker.getBBO(upTokenId)
    const downBBO = l2OrderBookTracker.getBBO(downTokenId)

    const upAsk = upBBO?.ask ?? market.outcomePrices?.[0] ?? 0.50
    const downAsk = downBBO?.ask ?? market.outcomePrices?.[1] ?? 0.50

    if (upAsk <= 0 || downAsk <= 0) return

    // ─── Gate 1: Spread check ─────────────────────
    const combinedAsk = upAsk + downAsk
    if (combinedAsk > cfg.maxSpread) return

    // ─── Gate 2: Depth check ──────────────────────
    const upDepth = l2OrderBookTracker.getAskDepth(upTokenId, 5) + l2OrderBookTracker.getBidDepth(upTokenId, 5)
    const downDepth = l2OrderBookTracker.getAskDepth(downTokenId, 5) + l2OrderBookTracker.getBidDepth(downTokenId, 5)
    if (upDepth < cfg.minDepth || downDepth < cfg.minDepth) return

    // ─── Impulse Detection (any of 3 triggers) ───
    let impulseDetected = false
    let triggerSource = ''

    // Trigger 1: Ask price change on either side
    const upAskDelta = orderBookAnalyticsService.getAskDelta(upTokenId)
    const downAskDelta = orderBookAnalyticsService.getAskDelta(downTokenId)
    if (upAskDelta >= cfg.priceThresh || downAskDelta >= cfg.priceThresh) {
      impulseDetected = true
      triggerSource = `askΔ ${Math.max(upAskDelta, downAskDelta).toFixed(3)}`
    }

    // Trigger 2: lat_dir (Binance leads oracle)
    if (!impulseDetected) {
      const latDir = orderBookAnalyticsService.getLatDir()
      if (latDir && Math.abs(latDir.normX1000) >= cfg.latDirThresh) {
        impulseDetected = true
        triggerSource = `lat_dir ${latDir.normX1000.toFixed(1)}`
      }
    }

    // Trigger 3: Volume spike
    if (!impulseDetected) {
      const volSpike = orderBookAnalyticsService.getVolumeSpike()
      if (volSpike.ratio >= cfg.volSpikeThresh) {
        impulseDetected = true
        triggerSource = `volSpike ${volSpike.ratio.toFixed(1)}x`
      }
    }

    if (!impulseDetected) return

    // ─── Determine underdog (cheaper) vs favorite ─
    const underdogSide: 'yes' | 'no' = upAsk < downAsk ? 'yes' : 'no'
    const favoriteSide: 'yes' | 'no' = upAsk < downAsk ? 'no' : 'yes'
    const underdogAsk = underdogSide === 'yes' ? upAsk : downAsk
    const favoriteAsk = favoriteSide === 'yes' ? upAsk : downAsk

    // ─── Place orders ─────────────────────────────
    this.log(
      `IMPULSE [${triggerSource}] ${slug} ` +
      `combined=${combinedAsk.toFixed(3)} ` +
      `fav=${favoriteSide}@${(favoriteAsk * 100).toFixed(1)}c ` +
      `dog=${underdogSide}@${(underdogAsk * 100).toFixed(1)}c`
    )

    activityLogger.logTrade(
      `FadeImpulse: ${slug} [${triggerSource}] ` +
      `fav=${favoriteSide}@${(favoriteAsk * 100).toFixed(0)}c ` +
      `dog=${underdogSide}@${(underdogAsk * 100).toFixed(0)}c ` +
      `spread=${combinedAsk.toFixed(3)}`
    )

    try {
      const { tradingService } = await import('@/services/trading/TradingService')

      // Favorite: aggressive maker order at ask price
      const favSize = cfg.tradeSize * cfg.favoriteMultiplier
      const favResult = await tradingService.placeBet(market, favoriteSide, favSize, {
        orderType: 'GTC',
        skipGtcFallback: true,
        strategy: 'fade-impulse',
        postOnly: true,
        limitPrice: favoriteAsk,
      })

      // Underdog: limit order offset below ask for better price
      const dogLimitPrice = Math.max(0.01, underdogAsk - cfg.limitOffset)
      const dogResult = await tradingService.placeBet(market, underdogSide, cfg.tradeSize, {
        orderType: 'GTC',
        skipGtcFallback: true,
        strategy: 'fade-impulse',
        postOnly: true,
        limitPrice: dogLimitPrice,
      })

      // Track market entry
      const totalInvested = favSize + cfg.tradeSize
      const existing = this.activeMarkets.get(slug)
      if (existing) {
        existing.invested += totalInvested
        existing.lastEntryAt = Date.now()
        if (favoriteSide === 'yes') {
          existing.upContracts += (favResult.success ? favSize / favoriteAsk : 0)
          existing.downContracts += (dogResult.success ? cfg.tradeSize / dogLimitPrice : 0)
        } else {
          existing.downContracts += (favResult.success ? favSize / favoriteAsk : 0)
          existing.upContracts += (dogResult.success ? cfg.tradeSize / dogLimitPrice : 0)
        }
      } else {
        const upContracts = favoriteSide === 'yes'
          ? (favResult.success ? favSize / favoriteAsk : 0)
          : (dogResult.success ? cfg.tradeSize / dogLimitPrice : 0)
        const downContracts = favoriteSide === 'no'
          ? (favResult.success ? favSize / favoriteAsk : 0)
          : (dogResult.success ? cfg.tradeSize / dogLimitPrice : 0)

        this.activeMarkets.set(slug, {
          marketId: market.id,
          slug,
          invested: totalInvested,
          upContracts,
          downContracts,
          lastEntryAt: Date.now(),
          windowEndMs,
        })
      }

      this.emit('impulseEntry', {
        slug,
        trigger: triggerSource,
        favoriteSide,
        favoriteAsk,
        underdogSide,
        underdogAsk: dogLimitPrice,
        combinedAsk,
        favResult: favResult.success,
        dogResult: dogResult.success,
      })
    } catch (err) {
      this.log(`Order placement failed: ${err}`)
    }
  }
}

// Singleton export
export const fadeImpulseStrategy = new FadeImpulseStrategy()
