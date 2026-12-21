import { BaseStrategy } from './BaseStrategy'
import { loadSpotState, saveSpotState, type PendingSpotOrder } from './spotPositionStore'
import { coinbaseClient, CoinbaseClient } from '@/services/api/CoinbaseClient'
import type { CoinbaseOrderResult, MeanRevConfig, SpotPosition, MeanRevSignal } from '@/types'
import { useSettingsStore } from '@/stores/settingsStore'
import { activityLogger } from '@/services/trading/ActivityLogger'
import { tradeLogger } from '@/services/trading/TradeLogger'
import type { BinancePriceUpdate } from '@/services/realtime/BinanceWSService'

// ==========================================
// DEFAULTS
// ==========================================

const DEFAULT_CONFIG: MeanRevConfig = {
  enableBtc: false,
  enableEth: false,
  enableSol: false,
  lookbackPeriod: 20,
  entryZScore: 2.0,
  exitZScore: 0.5,
  bollingerMultiplier: 2.0,
  tradeSize: 10.0,
  scanIntervalMs: 10_000,
  maxConcurrentPositions: 1,
  cooldownMs: 60_000,
  stopLossPercent: 0.03,
  takeProfitPercent: 0.02,
  maxHoldMs: 3_600_000,
  takerFeeRate: 0.009,
}

/** How long Coinbase may take to list an order before we conclude it never arrived */
const ORDER_LOOKUP_GRACE_MS = 120_000

/** Leftovers worth less than this can't be sold (Coinbase's minimum order is about $1) */
const DUST_USD = 1

const FEE_SKIP_LOG_INTERVAL_MS = 10 * 60_000

type MrSymbol = 'BTC' | 'ETH' | 'SOL'

// ==========================================
// STRATEGY
// ==========================================

/**
 * Mean Reversion Strategy — Coinbase Spot Trading
 *
 * Uses Bollinger Bands / Z-score signals from BinanceWS prices
 * to buy oversold dips and sell when price reverts to the mean.
 *
 * Signal computation:
 *   prices = rolling buffer of last N prices (from BinanceWSService)
 *   mean = average(prices)
 *   stdDev = stdev(prices)
 *   zScore = (currentPrice - mean) / stdDev
 *
 *   Z <= -entryZScore → BUY signal (oversold, expect reversion up)
 *   Z >= +exitZScore and holding → SELL signal (reverted to mean)
 *   Also: hard SL/TP checks, max hold time exit
 *
 * Execution: Coinbase Advanced Trade market orders via CoinbaseClient.
 * Every order pays Coinbase's taker fee, so entries whose exit target can't cover the
 * buy and sell fees are skipped, and all P&L (dry run too) is after fees.
 */
export class MeanReversionStrategy extends BaseStrategy {
  name = 'Mean Reversion'
  description = 'Spot crypto mean reversion on Coinbase (Z-score / Bollinger Bands)'
  strategyType = 'mechanical' as const

  private mrConfig: MeanRevConfig = DEFAULT_CONFIG
  private scanInterval: number | null = null
  private unsubBinance: (() => void) | null = null
  private restPollInterval: number | null = null

  // Rolling price buffers — keyed by symbol
  private priceBuffers = new Map<MrSymbol, number[]>()

  // Open spot positions
  private positions = new Map<MrSymbol, SpotPosition>()

  // Live orders whose outcome is not known yet. A symbol with one gets no new order.
  private pendingOrders = new Map<MrSymbol, PendingSpotOrder>()

  // The account's own taker fee, once Coinbase has told us
  private accountFeeRate: number | null = null

  private scanning = false
  private lastFeeSkipLog = new Map<MrSymbol, number>()

  // Per-symbol cooldown tracking
  private lastTradeTimes = new Map<MrSymbol, number>()

  // Last computed signals (for dashboard display)
  private _lastSignals = new Map<MrSymbol, MeanRevSignal>()

  constructor(config?: Partial<MeanRevConfig>) {
    super()
    // Hydrate from persisted settings
    const s = useSettingsStore.getState()
    const persisted: Partial<MeanRevConfig> = {
      enableBtc: s.mrEnableBtc,
      enableEth: s.mrEnableEth,
      enableSol: s.mrEnableSol,
      lookbackPeriod: s.mrLookbackPeriod,
      entryZScore: s.mrEntryZScore,
      exitZScore: s.mrExitZScore,
      tradeSize: s.mrTradeSize,
      scanIntervalMs: s.mrScanIntervalMs,
      stopLossPercent: s.mrStopLossPercent,
      takeProfitPercent: s.mrTakeProfitPercent,
      maxHoldMs: s.mrMaxHoldMs,
    }
    this.mrConfig = { ...DEFAULT_CONFIG, ...persisted, ...config }
    this._config = { enabled: false, ...this.mrConfig }

    const saved = loadSpotState()
    for (const pos of saved.positions) this.positions.set(pos.symbol as MrSymbol, pos)
    for (const order of saved.pending) this.pendingOrders.set(order.symbol as MrSymbol, order)
  }

  async initialize(): Promise<void> {
    this.log('Mean Reversion Strategy initialized')
    const open = new Set([...this.positions.keys(), ...this.pendingOrders.keys()])
    if (open.size > 0) {
      activityLogger.logWarning(
        `Mean Rev: ${[...open].join(', ')} still open from before the reload. Stop loss and take profit only work while Mean Reversion is on.`,
      )
    }
    this.setStatus('idle')
  }

  async start(): Promise<void> {
    if (this._status === 'running') return

    this.log('Starting Mean Reversion Strategy')
    this.setStatus('running')

    // Ensure Coinbase credentials are hydrated before we need them.
    // App.tsx hydration is fire-and-forget, so re-push here as a safety net.
    await this.ensureCoinbaseCredentials()
    await this.refreshFeeRate()

    // Bootstrap price buffers from Coinbase candles
    await this.bootstrapBuffers()

    // Subscribe to BinanceWS for live price updates
    try {
      const { binanceWSService } = await import('@/services/realtime/BinanceWSService')
      const connected = await binanceWSService.connect()
      if (connected) {
        this.unsubBinance = binanceWSService.onPriceUpdate((update) => {
          this.handlePriceUpdate(update)
        })
        this.log('Subscribed to BinanceWS price feed')
      } else {
        this.log('BinanceWS connection failed — falling back to Coinbase REST polling')
        this.startRestPollFallback()
      }
    } catch (error) {
      this.logError('BinanceWS unavailable — falling back to Coinbase REST polling', error)
      this.startRestPollFallback()
    }

    // Start scan interval
    await this.runScanCycle()
    this.scanInterval = window.setInterval(
      () => this.runScanCycle(),
      this.mrConfig.scanIntervalMs,
    )

    activityLogger.logSystem('Mean Reversion Strategy started')
  }

  async stop(): Promise<void> {
    this.log('Stopping Mean Reversion Strategy')

    if (this.scanInterval) {
      clearInterval(this.scanInterval)
      this.scanInterval = null
    }

    if (this.restPollInterval) {
      clearInterval(this.restPollInterval)
      this.restPollInterval = null
    }

    if (this.unsubBinance) {
      this.unsubBinance()
      this.unsubBinance = null
    }

    this.priceBuffers.clear()
    this.lastTradeTimes.clear()
    this._lastSignals.clear()
    // NOTE: positions are NOT cleared on stop — they persist until manually sold

    this.setStatus('idle')
    activityLogger.logSystem('Mean Reversion Strategy stopped')
  }

  // ==========================================
  // PRICE FEED
  // ==========================================

  private handlePriceUpdate(update: BinancePriceUpdate): void {
    const symbol = update.symbol as MrSymbol
    if (!this.isSymbolEnabled(symbol) && !this.positions.has(symbol)) return

    const buffer = this.priceBuffers.get(symbol) || []
    buffer.push(update.priceUSD)

    // Keep only lookbackPeriod entries
    while (buffer.length > this.mrConfig.lookbackPeriod) {
      buffer.shift()
    }
    this.priceBuffers.set(symbol, buffer)

    // Update current price on open positions
    const pos = this.positions.get(symbol)
    if (pos) {
      pos.currentPrice = update.priceUSD
      pos.unrealizedPnl = this.netProceeds(pos.quantity, update.priceUSD) - pos.costBasis
      pos.unrealizedPnlPercent = pos.unrealizedPnl / pos.costBasis
    }
  }

  /**
   * Bootstrap price buffers from Coinbase candles so Z-score is
   * immediately usable without waiting for N live ticks.
   */
  private async bootstrapBuffers(): Promise<void> {
    try {
      const symbols = this.getEnabledSymbols()
      for (const symbol of symbols) {
        try {
          const productId = CoinbaseClient.productId(symbol)
          const candles = await coinbaseClient.getCandles(productId, 'ONE_MINUTE', this.mrConfig.lookbackPeriod)

          if (candles.length > 0) {
            // Candles are newest-first, reverse for chronological order
            const prices = candles.reverse().map(c => c.close)
            this.priceBuffers.set(symbol, prices)
            this.log(`Bootstrapped ${symbol} buffer: ${prices.length} candles (latest $${prices[prices.length - 1].toFixed(2)})`)
          }
        } catch (error) {
          this.logError(`Bootstrap failed for ${symbol}`, error)
        }
      }
    } catch (error) {
      this.logError('Candle bootstrap failed', error)
    }
  }

  // ==========================================
  // CREDENTIAL HYDRATION
  // ==========================================

  /**
   * Ensure CoinbaseClient has credentials before the strategy needs them.
   * App.tsx hydration is fire-and-forget, so if the strategy starts quickly
   * after page load, credentials may not be there yet.
   */
  private async ensureCoinbaseCredentials(): Promise<void> {
    try {
      const { coinbaseApiKey, coinbaseSecret } = useSettingsStore.getState()
      if (!coinbaseApiKey || !coinbaseSecret) {
        this.log('WARNING: Coinbase API credentials are empty — orders will fail. Check Settings.')
        return
      }
      if (!coinbaseClient.hasCredentials()) {
        coinbaseClient.setCredentials(coinbaseApiKey, coinbaseSecret)
        this.log('Coinbase credentials hydrated from settings store')
      }
    } catch (error) {
      this.logError('Failed to hydrate Coinbase credentials', error)
    }
  }

  // ==========================================
  // REST POLL FALLBACK (when BinanceWS unavailable)
  // ==========================================

  /**
   * Fall back to polling Coinbase REST candles when BinanceWS is blocked.
   * Polls every 10 seconds for the latest 1-minute candle close price.
   * Slower than WS (~10s vs ~1s) but works everywhere.
   */
  private startRestPollFallback(): void {
    if (this.restPollInterval) return

    this.log('Starting Coinbase REST price polling (10s interval)')
    activityLogger.logSystem('Mean Rev: Using Coinbase REST fallback (BinanceWS unavailable)')

    const poll = async () => {
      if (!this._enabled || this._status !== 'running') return

      try {
        const symbols = this.getTrackedSymbols()
        for (const symbol of symbols) {
          try {
            const productId = CoinbaseClient.productId(symbol)
            const price = await coinbaseClient.getTickerPrice(productId)
            if (price && price > 0) {
              this.handlePriceUpdate({
                symbol,
                priceUSD: price,
                priceChange24hPct: 0,
                volume24hUSD: 0,
                high24h: price,
                low24h: price,
                timestamp: Date.now(),
                source: 'binance-ws' as const, // same type for buffer compat
              })
            }
          } catch { /* individual symbol failure — continue */ }
        }
      } catch (error) {
        this.logError('REST poll failed', error)
      }
    }

    // Immediate first poll
    poll()
    this.restPollInterval = window.setInterval(poll, 10_000)
  }

  // ==========================================
  // SCAN LOOP
  // ==========================================

  private async runScanCycle(): Promise<void> {
    if (!this._enabled || this._status !== 'running') return
    if (this.scanning) return // waiting for an order to fill can outlast the scan interval

    this.scanning = true
    try {
      const symbols = this.getTrackedSymbols()
      if (symbols.length === 0) {
        this.log('Scan skipped: no symbols enabled (enable BTC/ETH/SOL in Settings)')
        return
      }

      for (const symbol of symbols) {
        if (!this._enabled) break

        await this.settlePendingOrder(symbol)
        if (this.pendingOrders.has(symbol)) continue

        const buffer = this.priceBuffers.get(symbol)
        if (!buffer || buffer.length < 5) {
          this.log(`${symbol}: buffer too small (${buffer?.length ?? 0}/${this.mrConfig.lookbackPeriod}) — waiting for price data`)
          continue
        }

        await this.analyzeSymbol(symbol)
      }
    } catch (error) {
      this.logError('Scan cycle failed', error)
    } finally {
      this.scanning = false
    }
  }

  private async analyzeSymbol(symbol: MrSymbol): Promise<void> {
    const buffer = this.priceBuffers.get(symbol)
    if (!buffer || buffer.length < 5) {
      // Need at least 5 data points for meaningful stats
      return
    }

    const currentPrice = buffer[buffer.length - 1]
    const signal = this.computeSignal(symbol, buffer, currentPrice)

    // Store for dashboard
    this._lastSignals.set(symbol, signal)
    this.emit('signalComputed', { symbol, signal })

    const hasPosition = this.positions.has(symbol)

    if (signal.action === 'buy' && !hasPosition && this.isSymbolEnabled(symbol)) {
      await this.handleBuySignal(symbol, signal)
    } else if ((signal.action === 'sell' || this.shouldForceExit(symbol)) && hasPosition) {
      await this.handleSellSignal(symbol, signal)
    }
  }

  // ==========================================
  // SIGNAL COMPUTATION — Bollinger Bands / Z-Score
  // ==========================================

  /**
   * Compute mean reversion signal using Bollinger Bands.
   *
   * zScore = (price - mean) / stdDev
   *   Z <= -entryZScore → BUY (oversold)
   *   Z >= +exitZScore → SELL (reverted)
   *
   * Confidence maps |Z| to 0-1 range: higher |Z| = stronger signal.
   */
  private computeSignal(symbol: string, prices: number[], currentPrice: number): MeanRevSignal {
    const { mean, stdDev } = this.computeStats(prices)
    const zScore = stdDev > 0 ? (currentPrice - mean) / stdDev : 0

    const upperBand = mean + this.mrConfig.bollingerMultiplier * stdDev
    const lowerBand = mean - this.mrConfig.bollingerMultiplier * stdDev

    let action: 'buy' | 'sell' | 'hold' = 'hold'

    if (zScore <= -this.mrConfig.entryZScore) {
      action = 'buy'
    } else if (zScore >= this.mrConfig.exitZScore && this.positions.has(symbol as MrSymbol)) {
      action = 'sell'
    }

    // Confidence: map |Z| relative to entry threshold to 0-1
    const absZ = Math.abs(zScore)
    const confidence = Math.min(1, absZ / (this.mrConfig.entryZScore * 1.5))

    return {
      symbol,
      action,
      zScore,
      mean,
      stdDev,
      upperBand,
      lowerBand,
      currentPrice,
      confidence,
      timestamp: Date.now(),
    }
  }

  private computeStats(prices: number[]): { mean: number; stdDev: number } {
    const n = prices.length
    if (n === 0) return { mean: 0, stdDev: 0 }

    const mean = prices.reduce((sum, p) => sum + p, 0) / n
    const variance = prices.reduce((sum, p) => sum + (p - mean) ** 2, 0) / n
    const stdDev = Math.sqrt(variance)

    return { mean, stdDev }
  }

  // ==========================================
  // FEES
  // ==========================================

  private get feeRate(): number {
    return this.accountFeeRate ?? this.mrConfig.takerFeeRate
  }

  private async refreshFeeRate(): Promise<void> {
    try {
      if (!coinbaseClient.hasCredentials()) return
      const rates = await coinbaseClient.getFeeRates()
      if (rates) this.accountFeeRate = rates.taker
    } catch (error) {
      this.logError('Could not read Coinbase fees', error)
    }
  }

  /** USD received for selling at this price, after the fee */
  private netProceeds(quantity: number, price: number): number {
    return quantity * price * (1 - this.feeRate)
  }

  /** Can the price reach our own exit target and still pay for the buy and the sell? */
  private coversFees(symbol: MrSymbol, signal: MeanRevSignal): boolean {
    const reversionTarget = signal.mean + this.mrConfig.exitZScore * signal.stdDev
    const takeProfitTarget = signal.currentPrice * (1 + this.mrConfig.takeProfitPercent)
    const expectedMove = Math.min(reversionTarget, takeProfitTarget) / signal.currentPrice - 1
    const breakEvenMove = (1 + this.feeRate) / (1 - this.feeRate) - 1
    if (expectedMove > breakEvenMove) return true

    if (Date.now() - (this.lastFeeSkipLog.get(symbol) ?? 0) >= FEE_SKIP_LOG_INTERVAL_MS) {
      this.lastFeeSkipLog.set(symbol, Date.now())
      activityLogger.logInfo(
        `Mean Rev skipped ${symbol}: expected move ${(expectedMove * 100).toFixed(2)}%, but Coinbase fees need ${(breakEvenMove * 100).toFixed(2)}% to break even`,
      )
    }
    return false
  }

  // ==========================================
  // TRADE EXECUTION
  // ==========================================

  private async handleBuySignal(symbol: MrSymbol, signal: MeanRevSignal): Promise<void> {
    if (this.pendingOrders.has(symbol)) return

    // Cooldown check
    const lastTrade = this.lastTradeTimes.get(symbol) || 0
    if (Date.now() - lastTrade < this.mrConfig.cooldownMs) return

    const dryRun = useSettingsStore.getState().dryRun
    const size = this.mrConfig.tradeSize

    await this.refreshFeeRate()
    if (!this.coversFees(symbol, signal)) return

    // RiskManager check (dynamic import to avoid circular deps)
    try {
      const { riskManager } = await import('@/services/trading/RiskManager')
      // Live orders spend Coinbase cash, not the Polymarket wallet
      let coinbaseCash: number | undefined
      if (!dryRun) {
        const balance = await coinbaseClient.getBalance('USD')
        if (balance === null) {
          this.log(`${symbol}: could not read the Coinbase balance — not buying`)
          return
        }
        coinbaseCash = balance
      }
      const validation = await riskManager.validateTrade(size, `${symbol}-USD`, 'Crypto Spot', coinbaseCash)
      if (!validation.allowed) {
        this.log(`RiskManager rejected ${symbol} buy: ${validation.reason}`)
        return
      }
    } catch (error) {
      this.logError('RiskManager check failed — not buying', error)
      return
    }

    this.lastTradeTimes.set(symbol, Date.now())

    if (dryRun) {
      // Simulate buy. Like Coinbase, the fee comes out of the amount spent.
      this.log(`[DRY RUN] BUY ${symbol} @ $${signal.currentPrice.toFixed(2)} (Z=${signal.zScore.toFixed(2)}, $${size})`)
      this.openPosition(symbol, {
        entryPrice: signal.currentPrice,
        quantity: size / (1 + this.feeRate) / signal.currentPrice,
        costBasis: size,
        currentPrice: signal.currentPrice,
        dryRun: true,
      })

      activityLogger.logTrade(
        `[DRY] Mean Rev BUY ${symbol} $${size.toFixed(2)} @ $${signal.currentPrice.toFixed(2)} (Z=${signal.zScore.toFixed(2)})`,
        { symbol, zScore: signal.zScore, dryRun: true },
      )
      this.emit('tradePlaced', { symbol, side: 'BUY', signal, dryRun: true })
      return
    }

    // Live execution via Coinbase
    const preview = await coinbaseClient.previewMarketOrder(CoinbaseClient.productId(symbol), 'BUY', size)
    if (!preview.ok) {
      this.logError(`${symbol} BUY not sent, Coinbase would refuse it: ${preview.error}`)
      activityLogger.logError(`Mean Rev ${symbol} BUY not sent, Coinbase would refuse it: ${preview.error}`)
      return
    }
    await this.sendOrder(symbol, 'BUY', size, signal)
  }

  private async handleSellSignal(symbol: MrSymbol, signal: MeanRevSignal): Promise<void> {
    const pos = this.positions.get(symbol)
    if (!pos || this.pendingOrders.has(symbol)) return

    const exitReason = this.getExitReason(symbol, signal)
    const dryRunMode = useSettingsStore.getState().dryRun

    // A simulated position is only ever closed on paper, whatever the mode is now
    if (pos.dryRun ?? dryRunMode) {
      const pnl = this.netProceeds(pos.quantity, signal.currentPrice) - pos.costBasis
      this.log(`[DRY RUN] SELL ${symbol} @ $${signal.currentPrice.toFixed(2)} (${exitReason}, PnL $${pnl.toFixed(2)} after fees)`)
      this.recordTrade(pnl, pos.costBasis, Date.now() - pos.entryTime)
      this.positions.delete(symbol)
      this.saveState()

      activityLogger.logTrade(
        `[DRY] Mean Rev SELL ${symbol} @ $${signal.currentPrice.toFixed(2)} (${exitReason}, PnL $${pnl.toFixed(2)} after fees)`,
        { symbol, pnl, exitReason, dryRun: true },
      )
      this.emit('tradePlaced', { symbol, side: 'SELL', signal, pnl, exitReason, dryRun: true })
      return
    }

    if (dryRunMode) {
      this.log(`${symbol}: exit signal (${exitReason}) on a real position, but Dry Run is on — not selling`)
      return
    }

    await this.sendOrder(symbol, 'SELL', pos.quantity, signal, exitReason)
  }

  /** Send a live market order and follow it until its outcome is known */
  private async sendOrder(
    symbol: MrSymbol, side: 'BUY' | 'SELL', size: number, signal: MeanRevSignal, exitReason?: string,
  ): Promise<void> {
    const order: PendingSpotOrder = {
      symbol,
      side,
      productId: CoinbaseClient.productId(symbol),
      clientOrderId: crypto.randomUUID(),
      placedAt: Date.now(),
      price: signal.currentPrice,
      confidence: signal.confidence,
      exitReason,
    }

    // Written down before it is sent, so a reload can't lose track of it
    this.pendingOrders.set(symbol, order)
    if (!this.saveState() && side === 'BUY') {
      this.pendingOrders.delete(symbol)
      activityLogger.logError(`Mean Rev ${symbol} BUY not sent: this browser can't save the position`)
      return
    }

    try {
      const { riskManager } = await import('@/services/trading/RiskManager')
      riskManager.recordTradeAttempt()
    } catch { /* best effort */ }

    const result = await coinbaseClient.placeMarketOrder(order.productId, side, size, order.clientOrderId)
    if (!result.success && !result.uncertain) {
      this.pendingOrders.delete(symbol)
      this.saveState()
      this.logError(`${symbol} ${side} failed: ${result.error}`)
      activityLogger.logError(`Mean Rev ${symbol} ${side} failed: ${result.error}`)
      return
    }
    if (result.uncertain) {
      activityLogger.logWarning(`Mean Rev ${symbol} ${side}: no clear answer from Coinbase (${result.error}). Checking before doing anything else.`)
    } else {
      order.orderId = result.orderId
      this.saveState()
    }

    await this.settlePendingOrder(symbol)
  }

  /** Find out what happened to an unfinished order. Leaves it pending if that is still unclear. */
  private async settlePendingOrder(symbol: MrSymbol): Promise<void> {
    const pending = this.pendingOrders.get(symbol)
    if (!pending) return

    const order = pending.orderId
      ? await coinbaseClient.waitForOrder(pending.orderId)
      : await coinbaseClient.findOrder(pending.productId, pending.clientOrderId, pending.placedAt)

    if (order === null) {
      if (Date.now() - pending.placedAt < ORDER_LOOKUP_GRACE_MS) return
      this.pendingOrders.delete(symbol)
      this.saveState()
      activityLogger.logWarning(`Mean Rev ${symbol} ${pending.side} never reached Coinbase. Nothing was traded.`)
      return
    }
    if (!order.success) {
      this.log(`${symbol} ${pending.side}: order status unknown (${order.error}), checking again next scan`)
      return
    }
    if (order.orderId && !pending.orderId) {
      pending.orderId = order.orderId
      this.saveState()
    }
    if (!CoinbaseClient.isOrderFinal(order)) return

    this.pendingOrders.delete(symbol)
    if (!order.filledSize || !order.filledValue) {
      this.saveState()
      activityLogger.logError(`Mean Rev ${symbol} ${pending.side} ended as ${order.status} without a fill${order.error ? `: ${order.error}` : ''}`)
      return
    }
    // Both save positions and the cleared order in one write
    if (pending.side === 'BUY') await this.applyBuyFill(symbol, pending, order)
    else await this.applySellFill(symbol, pending, order)
  }

  private async applyBuyFill(symbol: MrSymbol, pending: PendingSpotOrder, order: CoinbaseOrderResult): Promise<void> {
    const quantity = order.filledSize ?? 0
    const filledValue = order.filledValue ?? 0
    const fee = order.totalFees ?? 0
    const fillPrice = order.avgPrice || filledValue / quantity
    const costBasis = filledValue + fee

    this.openPosition(symbol, {
      entryPrice: fillPrice,
      quantity,
      costBasis,
      entryTime: pending.placedAt,
      orderId: order.orderId,
      currentPrice: fillPrice,
      dryRun: false,
    })

    activityLogger.logTrade(
      `Mean Rev BUY ${symbol} $${costBasis.toFixed(2)} @ $${fillPrice.toFixed(2)} (fee $${fee.toFixed(2)})`,
      { symbol, orderId: order.orderId, fee },
    )
    this.logOrder(pending, order, { outcome: 'LONG', price: fillPrice, betSize: costBasis })

    // No realized PnL on BUY — only on SELL
    await this.recordRiskResult(true, 0)
    this.emit('tradePlaced', { symbol, side: 'BUY', result: order })
  }

  private async applySellFill(symbol: MrSymbol, pending: PendingSpotOrder, order: CoinbaseOrderResult): Promise<void> {
    const pos = this.positions.get(symbol)
    if (!pos) {
      this.saveState()
      return
    }

    const soldQty = order.filledSize ?? 0
    const filledValue = order.filledValue ?? 0
    const fee = order.totalFees ?? 0
    const exitPrice = order.avgPrice || filledValue / soldQty

    // A partial fill keeps the rest open, with its share of the cost
    const remaining = pos.quantity - soldQty
    const keepsRest = remaining * exitPrice >= DUST_USD
    const soldCost = keepsRest ? pos.costBasis * (soldQty / pos.quantity) : pos.costBasis
    const pnl = filledValue - fee - soldCost

    if (keepsRest) {
      pos.quantity = remaining
      pos.costBasis -= soldCost
    } else {
      this.positions.delete(symbol)
    }
    this.saveState()

    this.recordTrade(pnl, soldCost, Date.now() - pos.entryTime)
    activityLogger.logTrade(
      `Mean Rev SELL ${symbol} @ $${exitPrice.toFixed(2)} (${pending.exitReason}, PnL $${pnl.toFixed(2)} after fees)`,
      { symbol, orderId: order.orderId, pnl, fee, exitReason: pending.exitReason },
    )
    this.logOrder(pending, order, { outcome: 'FLAT', price: exitPrice, betSize: soldCost, pnl })

    await this.recordRiskResult(pnl >= 0, pnl)
    this.emit('tradePlaced', { symbol, side: 'SELL', result: order, pnl, exitReason: pending.exitReason })
  }

  private logOrder(
    pending: PendingSpotOrder,
    order: CoinbaseOrderResult,
    fill: { outcome: 'LONG' | 'FLAT'; price: number; betSize: number; pnl?: number },
  ): void {
    tradeLogger.logEntry({
      marketId: pending.productId,
      conditionId: pending.productId,
      question: `Mean Reversion: ${pending.productId}`,
      outcomes: ['LONG', 'FLAT'],
      strategy: 'meanrev',
      side: pending.side,
      outcome: fill.outcome,
      marketPrice: pending.price,
      kellyFraction: 0,                       // fixed-size spot entries, no Kelly
      kellyBetSize: fill.betSize,
      actualBetSize: fill.betSize,
      orderId: order.orderId,
      orderType: 'MARKET',
      fillPrice: fill.price,
      filledSize: order.filledSize,
      success: true,
      modelProbability: pending.confidence,
      pnlUSD: fill.pnl,
      dryRun: false,
    })
  }

  private async recordRiskResult(success: boolean, pnl: number): Promise<void> {
    try {
      const { riskManager } = await import('@/services/trading/RiskManager')
      riskManager.recordTradeResult(success, pnl)
    } catch { /* best effort */ }
  }

  private openPosition(
    symbol: MrSymbol,
    fill: Pick<SpotPosition, 'entryPrice' | 'quantity' | 'costBasis' | 'currentPrice' | 'dryRun'> & Partial<SpotPosition>,
  ): void {
    const unrealizedPnl = this.netProceeds(fill.quantity, fill.currentPrice) - fill.costBasis
    this.positions.set(symbol, {
      symbol,
      side: 'LONG',
      entryTime: Date.now(),
      unrealizedPnl,
      unrealizedPnlPercent: unrealizedPnl / fill.costBasis,
      ...fill,
    })
    this.saveState()
  }

  private saveState(): boolean {
    return saveSpotState({
      positions: [...this.positions.values()],
      pending: [...this.pendingOrders.values()],
    })
  }

  // ==========================================
  // EXIT LOGIC
  // ==========================================

  private shouldForceExit(symbol: MrSymbol): boolean {
    const pos = this.positions.get(symbol)
    if (!pos) return false

    const pnlPct = pos.currentPrice > 0
      ? (pos.currentPrice - pos.entryPrice) / pos.entryPrice
      : 0

    // Stop loss
    if (pnlPct <= -this.mrConfig.stopLossPercent) return true

    // Take profit
    if (pnlPct >= this.mrConfig.takeProfitPercent) return true

    // Max hold time
    if (Date.now() - pos.entryTime >= this.mrConfig.maxHoldMs) return true

    return false
  }

  private getExitReason(symbol: MrSymbol, signal: MeanRevSignal): string {
    const pos = this.positions.get(symbol)
    if (!pos) return 'no_position'

    const pnlPct = pos.currentPrice > 0
      ? (pos.currentPrice - pos.entryPrice) / pos.entryPrice
      : 0

    if (pnlPct <= -this.mrConfig.stopLossPercent) return 'stop_loss'
    if (pnlPct >= this.mrConfig.takeProfitPercent) return 'take_profit'
    if (Date.now() - pos.entryTime >= this.mrConfig.maxHoldMs) return 'max_hold_time'
    if (signal.action === 'sell') return 'z_reversion'
    return 'unknown'
  }

  // ==========================================
  // HELPERS
  // ==========================================

  private isSymbolEnabled(symbol: string): boolean {
    switch (symbol) {
      case 'BTC': return this.mrConfig.enableBtc
      case 'ETH': return this.mrConfig.enableEth
      case 'SOL': return this.mrConfig.enableSol
      default: return false
    }
  }

  private getEnabledSymbols(): MrSymbol[] {
    const symbols: MrSymbol[] = []
    if (this.mrConfig.enableBtc) symbols.push('BTC')
    if (this.mrConfig.enableEth) symbols.push('ETH')
    if (this.mrConfig.enableSol) symbols.push('SOL')
    return symbols
  }

  /** Symbols to watch: the enabled ones, plus any we still hold or have an order for */
  private getTrackedSymbols(): MrSymbol[] {
    return [...new Set([...this.getEnabledSymbols(), ...this.positions.keys(), ...this.pendingOrders.keys()])]
  }

  // ==========================================
  // DASHBOARD DATA API
  // ==========================================

  /** Get the latest computed signal for a symbol */
  getLastSignal(symbol: MrSymbol): MeanRevSignal | null {
    return this._lastSignals.get(symbol) ?? null
  }

  /** Get all open spot positions */
  getOpenPositions(): SpotPosition[] {
    return Array.from(this.positions.values())
  }

  /** Get the rolling price buffer for a symbol (for chart display) */
  getPriceBuffer(symbol: MrSymbol): number[] {
    return [...(this.priceBuffers.get(symbol) || [])]
  }

  // ==========================================
  // CONFIG API
  // ==========================================

  getMrConfig(): MeanRevConfig {
    return { ...this.mrConfig }
  }

  setMrConfig(config: Partial<MeanRevConfig>): void {
    this.mrConfig = { ...this.mrConfig, ...config }
    this._config = { ...this._config, ...this.mrConfig }
    this.emit('configUpdated', this.mrConfig)
  }
}

// Singleton
export const meanReversionStrategy = new MeanReversionStrategy()
