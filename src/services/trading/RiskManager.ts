import { activityLogger } from './ActivityLogger'
import { indexedDBService } from '@/services/storage/IndexedDBService'
import { useWalletStore } from '@/stores/walletStore'
import { useSettingsStore } from '@/stores/settingsStore'

// ==========================================
// TYPES
// ==========================================

export interface RiskManagerConfig {
  dailyLossLimit: number
  weeklyLossLimit: number
  maxTradesPerHour: number
  consecutiveFailureLimit: number
  minBalanceForTrade: number
  minMaticForGas: number
  maxDrawdownPercent: number     // e.g. 0.30 = 30% max drawdown from peak balance
  maxPerMarketExposure: number   // e.g. 0.20 = 20% of capital per market
  maxCategoryExposure: number    // e.g. 0.40 = 40% of capital per category
  enabled: boolean
}

export type RiskCode =
  | 'DAILY_LOSS_EXCEEDED'
  | 'WEEKLY_LOSS_EXCEEDED'
  | 'HOURLY_TRADE_LIMIT'
  | 'CONSECUTIVE_FAILURES'
  | 'INSUFFICIENT_BALANCE'
  | 'INSUFFICIENT_GAS'
  | 'EMERGENCY_STOPPED'
  | 'STATE_LOADING'
  | 'MAX_DRAWDOWN'
  | 'MARKET_CONCENTRATION'
  | 'CATEGORY_CONCENTRATION'

export interface RiskCheckResult {
  allowed: boolean
  reason?: string
  riskCode?: RiskCode
}

/** What survives a restart: the stop latch and everything the limits are measured from */
export interface PersistedRiskState {
  emergencyStopped: boolean
  emergencyReason: string
  consecutiveFailures: number
  tradeTimestamps: number[]
  tradePnLs: Array<{ timestamp: number; pnl: number }>
  peakBalance: number
}

export interface RiskManagerStatus {
  emergencyStopped: boolean
  emergencyReason?: string
  consecutiveFailures: number
  tradesLastHour: number
  pnlLast24h: number
  pnlLast7d: number
  config: RiskManagerConfig
}

// ==========================================
// DEFAULTS
// ==========================================

const DEFAULT_CONFIG: RiskManagerConfig = {
  dailyLossLimit: 3,
  weeklyLossLimit: 10,
  maxTradesPerHour: 20,
  consecutiveFailureLimit: 5,
  minBalanceForTrade: 1.00,
  minMaticForGas: 0.01,
  maxDrawdownPercent: 0.30,       // 30% drawdown triggers emergency stop
  maxPerMarketExposure: 0.20,     // 20% of capital max per market
  maxCategoryExposure: 0.40,      // 40% of capital max per category
  enabled: true,
}

// ==========================================
// SERVICE
// ==========================================

/**
 * RiskManager - Circuit breaker and pre-trade validation gate
 *
 * Validates every trade before execution. Monitors error rates
 * and triggers emergency stop when safety limits are breached.
 */
export class RiskManager {
  private config: RiskManagerConfig
  private _emergencyStopped = false
  private _emergencyReason = ''
  private consecutiveFailures = 0
  private tradeTimestamps: number[] = []
  private tradePnLs: Array<{ timestamp: number; pnl: number }> = []
  private unsubscribeLogger: (() => void) | null = null
  private capitalReservationFns: Array<() => number> = []
  private peakBalance = 0
  private marketExposure = new Map<string, number>() // conditionId → USD exposure
  private categoryExposure = new Map<string, number>() // category → USD exposure
  private marketToCategory = new Map<string, string>() // conditionId → category
  private readonly overrides: Partial<RiskManagerConfig>
  /** Saving starts once initialize() runs, so instances made in tests or tools stay in memory */
  private persistState = false
  private stateLoading = false

  /**
   * Scale an absolute dollar limit for penny trader mode.
   * Penny mode uses 20% of normal limits (e.g. $10 daily → $2).
   */
  private getPennyScaledLimit(baseLimit: number): number {
    const pennyMode = useSettingsStore.getState().pennyTraderMode ?? false
    return pennyMode ? baseLimit * 0.2 : baseLimit
  }

  constructor(config: Partial<RiskManagerConfig> = {}) {
    this.overrides = config
    this.config = this.readConfig()
  }

  /**
   * Re-read limits from the settings store. The singleton is built before the
   * encrypted settings have loaded, so its first config is only the defaults;
   * initialize() calls this once the saved limits are available.
   */
  applySettings(): void {
    this.config = this.readConfig()
  }

  private readConfig(): RiskManagerConfig {
    const settings = useSettingsStore.getState()
    // These limits have no Settings UI yet; read them loosely so a future setting is picked up,
    // otherwise fall back to defaults.
    const extra = settings as unknown as Partial<
      Pick<RiskManagerConfig, 'minMaticForGas' | 'maxDrawdownPercent' | 'maxPerMarketExposure' | 'maxCategoryExposure'>
    >
    return {
      dailyLossLimit: settings.dailyLossLimit ?? DEFAULT_CONFIG.dailyLossLimit,
      weeklyLossLimit: settings.weeklyLossLimit ?? DEFAULT_CONFIG.weeklyLossLimit,
      maxTradesPerHour: settings.maxTradesPerHour ?? DEFAULT_CONFIG.maxTradesPerHour,
      consecutiveFailureLimit: settings.consecutiveFailureLimit ?? DEFAULT_CONFIG.consecutiveFailureLimit,
      minBalanceForTrade: settings.minBalanceForTrade ?? DEFAULT_CONFIG.minBalanceForTrade,
      minMaticForGas: extra.minMaticForGas ?? DEFAULT_CONFIG.minMaticForGas,
      maxDrawdownPercent: extra.maxDrawdownPercent ?? DEFAULT_CONFIG.maxDrawdownPercent,
      maxPerMarketExposure: extra.maxPerMarketExposure ?? DEFAULT_CONFIG.maxPerMarketExposure,
      maxCategoryExposure: extra.maxCategoryExposure ?? DEFAULT_CONFIG.maxCategoryExposure,
      enabled: settings.riskManagementEnabled ?? DEFAULT_CONFIG.enabled,
      ...this.overrides,
    }
  }

  /**
   * Initialize - apply saved limits, subscribe to ActivityLogger and restore
   * the state saved before the last restart. Call this after settings and
   * IndexedDB are ready and before strategyManager.initialize(). Trades are
   * refused until the returned promise settles.
   */
  async initialize(): Promise<void> {
    this.applySettings()
    this.unsubscribeLogger = activityLogger.subscribe((activity) => {
      // Skip monitoring when risk management is disabled
      if (!this.config.enabled) return

      // Reset failure counter on successful trade
      if (activity.type === 'trade') {
        this.consecutiveFailures = 0
      }
      // Failure counting handled exclusively by recordTradeResult()
    })

    console.log('[RiskManager] Initialized with config:', {
      dailyLossLimit: this.config.dailyLossLimit,
      maxTradesPerHour: this.config.maxTradesPerHour,
      consecutiveFailureLimit: this.config.consecutiveFailureLimit,
    })

    await this.restoreState()
  }

  /** Merge the saved state with anything recorded since startup */
  private async restoreState(): Promise<void> {
    this.stateLoading = true
    try {
      const saved = await indexedDBService.loadRiskState()
      if (saved) {
        this.tradeTimestamps = [...saved.tradeTimestamps, ...this.tradeTimestamps]
        this.tradePnLs = [...saved.tradePnLs, ...this.tradePnLs]
        this.consecutiveFailures += saved.consecutiveFailures
        this.peakBalance = Math.max(this.peakBalance, saved.peakBalance)
        if (saved.emergencyStopped && !this._emergencyStopped) {
          this._emergencyStopped = true
          this._emergencyReason = saved.emergencyReason
          activityLogger.logWarning(`Emergency stop still active from before the restart: ${saved.emergencyReason}`)
        }
      }
    } catch (error) {
      // Unknown history: stay stopped until a person looks, rather than trade with reset limits
      console.error('[RiskManager] Could not read saved risk state:', error)
      this._emergencyStopped = true
      this._emergencyReason = 'Saved risk history could not be read. Check recent trades, then reset.'
      activityLogger.logWarning(`EMERGENCY STOP: ${this._emergencyReason}`)
    } finally {
      this.stateLoading = false
      this.persistState = true
    }
  }

  private saveState(): void {
    if (!this.persistState) return
    void indexedDBService.storeRiskState({
      emergencyStopped: this._emergencyStopped,
      emergencyReason: this._emergencyReason,
      consecutiveFailures: this.consecutiveFailures,
      tradeTimestamps: [...this.tradeTimestamps],
      tradePnLs: [...this.tradePnLs],
      peakBalance: this.peakBalance,
    })
  }

  /**
   * Pre-trade validation gate (synchronous)
   * Checks are ordered cheapest-first for fast rejection
   */
  validateTrade(tradeAmountUSDC: number, conditionId?: string, category?: string): RiskCheckResult {
    // Risk management disabled: skip all checks
    if (!this.config.enabled) {
      return { allowed: true }
    }

    if (this.stateLoading) {
      return { allowed: false, reason: 'Risk history is still loading', riskCode: 'STATE_LOADING' }
    }

    // 1. Emergency stop latch
    if (this._emergencyStopped) {
      return {
        allowed: false,
        reason: `Emergency stop active: ${this._emergencyReason}`,
        riskCode: 'EMERGENCY_STOPPED',
      }
    }

    // 2. Consecutive failure check
    if (this.consecutiveFailures >= this.config.consecutiveFailureLimit) {
      this.emergencyStop(`${this.consecutiveFailures} consecutive failures`)
      return {
        allowed: false,
        reason: `Circuit breaker: ${this.consecutiveFailures} consecutive failures`,
        riskCode: 'CONSECUTIVE_FAILURES',
      }
    }

    // 3. Hourly trade limit (rolling window)
    const oneHourAgo = Date.now() - 60 * 60 * 1000
    this.tradeTimestamps = this.tradeTimestamps.filter(t => t > oneHourAgo)
    if (this.tradeTimestamps.length >= this.config.maxTradesPerHour) {
      return {
        allowed: false,
        reason: `Hourly trade limit reached (${this.config.maxTradesPerHour}/hour)`,
        riskCode: 'HOURLY_TRADE_LIMIT',
      }
    }

    // 4. Daily loss limit (rolling 24h window, scaled for penny mode)
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000
    // Older entries stay: the weekly limit below needs them (pruneInMemory drops them after 7 days)
    const totalPnl = this.tradePnLs
      .filter(t => t.timestamp > oneDayAgo)
      .reduce((sum, t) => sum + t.pnl, 0)
    const effectiveDailyLimit = this.getPennyScaledLimit(this.config.dailyLossLimit)
    if (totalPnl <= -effectiveDailyLimit) {
      this.emergencyStop(`Daily loss limit reached: $${Math.abs(totalPnl).toFixed(2)} lost`)
      return {
        allowed: false,
        reason: `Daily loss limit exceeded ($${effectiveDailyLimit})`,
        riskCode: 'DAILY_LOSS_EXCEEDED',
      }
    }

    // 4b. Weekly loss limit (rolling 7-day window, scaled for penny mode)
    const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000
    const weeklyPnl = this.tradePnLs
      .filter(t => t.timestamp > oneWeekAgo)
      .reduce((sum, t) => sum + t.pnl, 0)
    const effectiveWeeklyLimit = this.getPennyScaledLimit(this.config.weeklyLossLimit)
    if (weeklyPnl <= -effectiveWeeklyLimit) {
      this.emergencyStop(`Weekly loss limit reached: $${Math.abs(weeklyPnl).toFixed(2)} lost`)
      return {
        allowed: false,
        reason: `Weekly loss limit exceeded ($${effectiveWeeklyLimit})`,
        riskCode: 'WEEKLY_LOSS_EXCEEDED',
      }
    }

    // 5. Read wallet balance — used by drawdown, concentration, and balance checks below.
    const { balance: currentBalance } = useWalletStore.getState()
    const reserved = this.capitalReservationFns.reduce((sum, fn) => sum + (fn() ?? 0), 0)
    const tradeable = currentBalance - reserved

    // 5a. Max drawdown check — triggers emergency stop if balance drops too far from peak
    if (this.peakBalance > 0 && currentBalance > 0) {
      const drawdown = (this.peakBalance - currentBalance) / this.peakBalance
      if (drawdown >= this.config.maxDrawdownPercent) {
        this.emergencyStop(`Max drawdown breached: ${(drawdown * 100).toFixed(1)}% from peak $${this.peakBalance.toFixed(2)}`)
        return {
          allowed: false,
          reason: `Max drawdown breached (${(drawdown * 100).toFixed(1)}% ≥ ${(this.config.maxDrawdownPercent * 100).toFixed(0)}%)`,
          riskCode: 'MAX_DRAWDOWN',
        }
      }
    }
    // Update peak balance tracking
    if (currentBalance > this.peakBalance) {
      this.peakBalance = currentBalance
      this.saveState()
    }

    // 5b. Per-market concentration check
    if (conditionId && this.config.maxPerMarketExposure > 0) {
      const existingExposure = this.marketExposure.get(conditionId) ?? 0
      const totalCapital = currentBalance > 0 ? currentBalance : 1 // avoid /0
      const newExposureRatio = (existingExposure + tradeAmountUSDC) / totalCapital
      if (newExposureRatio > this.config.maxPerMarketExposure) {
        return {
          allowed: false,
          reason: `Market concentration limit: $${(existingExposure + tradeAmountUSDC).toFixed(2)} would be ${(newExposureRatio * 100).toFixed(0)}% of capital (max ${(this.config.maxPerMarketExposure * 100).toFixed(0)}%)`,
          riskCode: 'MARKET_CONCENTRATION',
        }
      }
    }

    // 5c. Category correlation check — caps exposure to any single category (e.g. "Crypto", "Politics")
    if (category && this.config.maxCategoryExposure > 0) {
      const existingCatExposure = this.categoryExposure.get(category) ?? 0
      const totalCapital = currentBalance > 0 ? currentBalance : 1
      const newCatRatio = (existingCatExposure + tradeAmountUSDC) / totalCapital
      if (newCatRatio > this.config.maxCategoryExposure) {
        return {
          allowed: false,
          reason: `Category '${category}' concentration: $${(existingCatExposure + tradeAmountUSDC).toFixed(2)} would be ${(newCatRatio * 100).toFixed(0)}% of capital (max ${(this.config.maxCategoryExposure * 100).toFixed(0)}%)`,
          riskCode: 'CATEGORY_CONCENTRATION',
        }
      }
    }

    // 6. Balance check (uses wallet snapshot + reservations computed above)
    if (tradeable < tradeAmountUSDC || tradeable < this.config.minBalanceForTrade) {
      const reservedNote = reserved > 0
        ? ` ($${reserved.toFixed(2)} reserved in pending GTD orders)`
        : ''
      return {
        allowed: false,
        reason: `Insufficient balance: $${tradeable.toFixed(2)} (need $${tradeAmountUSDC.toFixed(2)}, min $${this.config.minBalanceForTrade})${reservedNote}`,
        riskCode: 'INSUFFICIENT_BALANCE',
      }
    }

    return { allowed: true }
  }

  /**
   * Record that a trade was attempted (for hourly rate tracking)
   */
  recordTradeAttempt(): void {
    this.tradeTimestamps.push(Date.now())
    this.saveState()
  }

  /**
   * Record trade outcome (success/failure + P&L)
   *
   * P&L always counts toward the loss limits, whatever `success` says: callers
   * report a losing trade as success = false.
   *
   * @param reason - 'structural' for balance/allowance issues that don't count
   *   toward circuit breaker (these are config problems, not trade failures).
   *   Omit or pass undefined/'transient' for real execution failures.
   */
  recordTradeResult(success: boolean, pnl = 0, reason?: 'transient' | 'structural'): void {
    if (success || pnl !== 0) {
      this.tradePnLs.push({ timestamp: Date.now(), pnl })
    }
    if (success) {
      this.consecutiveFailures = 0
    } else {
      // Structural failures (balance, allowance, min-size) are config problems —
      // don't count toward consecutive failure circuit breaker
      if (reason === 'structural') {
        console.warn('[RiskManager] Structural failure recorded (not counted toward circuit breaker)')
        this.saveState()
        return
      }
      this.consecutiveFailures++
      if (this.consecutiveFailures >= this.config.consecutiveFailureLimit) {
        this.emergencyStop(`${this.consecutiveFailures} consecutive trade failures`)
      }
    }
    this.saveState()
  }

  /**
   * Record USD exposure for a market (called on successful buy).
   * Used by per-market concentration check in validateTrade().
   */
  recordMarketExposure(conditionId: string, amountUSDC: number): void {
    const existing = this.marketExposure.get(conditionId) ?? 0
    this.marketExposure.set(conditionId, existing + amountUSDC)
  }

  /**
   * Reduce USD exposure for a market (called on position close/sell).
   * Clears the entry entirely if exposure drops to zero or below.
   */
  reduceMarketExposure(conditionId: string, amountUSDC: number): void {
    const existing = this.marketExposure.get(conditionId) ?? 0
    const remaining = existing - amountUSDC
    if (remaining <= 0) {
      this.marketExposure.delete(conditionId)
    } else {
      this.marketExposure.set(conditionId, remaining)
    }
  }

  /**
   * Record category exposure for a market. Call alongside recordMarketExposure().
   */
  recordCategoryExposure(conditionId: string, category: string, amountUSDC: number): void {
    this.marketToCategory.set(conditionId, category)
    const existing = this.categoryExposure.get(category) ?? 0
    this.categoryExposure.set(category, existing + amountUSDC)
  }

  /**
   * Reduce category exposure when a position closes.
   * Also cleans up marketToCategory mapping when exposure hits zero.
   */
  reduceCategoryExposure(conditionId: string, amountUSDC: number): void {
    const category = this.marketToCategory.get(conditionId)
    if (!category) return
    const existing = this.categoryExposure.get(category) ?? 0
    const remaining = existing - amountUSDC
    if (remaining <= 0) {
      this.categoryExposure.delete(category)
    } else {
      this.categoryExposure.set(category, remaining)
    }
    // Clean up reverse lookup if market has no more exposure
    if (!this.marketExposure.has(conditionId)) {
      this.marketToCategory.delete(conditionId)
    }
  }

  /**
   * Trigger emergency stop - latches until manual reset
   * Uses dynamic import to avoid circular dependency with StrategyManager
   */
  emergencyStop(reason: string): void {
    if (this._emergencyStopped) return

    this._emergencyStopped = true
    this._emergencyReason = reason
    this.saveState()

    activityLogger.logWarning(`EMERGENCY STOP: ${reason}`)
    activityLogger.logSystem('All strategies halted by RiskManager')

    // Dynamic import breaks: StrategyManager → strategies → TradingService → RiskManager → StrategyManager
    import('@/services/strategies').then(({ strategyManager }) => {
      strategyManager.stopAll()
    }).catch((error) => {
      console.error('[RiskManager] Failed to stop strategies:', error)
    })

    // Cancel all pending GTD orders
    import('./GtcOrderManager').then(({ gtcOrderManager }) => {
      gtcOrderManager.cancelAll().then(cancelled => {
        if (cancelled > 0) {
          activityLogger.logWarning(`Emergency: cancelled ${cancelled} pending GTD order(s)`)
        }
      })
    }).catch(() => {})
  }

  /**
   * Manual reset - requires user action to resume trading
   */
  resetEmergencyStop(): void {
    this._emergencyStopped = false
    this._emergencyReason = ''
    this.consecutiveFailures = 0
    // Measure drawdown from here on; the saved peak would trip the stop again at once
    this.peakBalance = 0
    this.saveState()
    activityLogger.logSystem('Emergency stop reset by user')
  }

  /**
   * Get current risk manager status (for UI display)
   */
  getStatus(): RiskManagerStatus {
    const oneHourAgo = Date.now() - 60 * 60 * 1000
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000
    const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000

    const tradesLastHour = this.tradeTimestamps.filter(t => t > oneHourAgo).length
    const pnlLast24h = this.tradePnLs
      .filter(t => t.timestamp > oneDayAgo)
      .reduce((sum, t) => sum + t.pnl, 0)
    const pnlLast7d = this.tradePnLs
      .filter(t => t.timestamp > oneWeekAgo)
      .reduce((sum, t) => sum + t.pnl, 0)

    return {
      emergencyStopped: this._emergencyStopped,
      emergencyReason: this._emergencyReason || undefined,
      consecutiveFailures: this.consecutiveFailures,
      tradesLastHour,
      pnlLast24h,
      pnlLast7d,
      config: {
        ...this.config,
        dailyLossLimit: this.getPennyScaledLimit(this.config.dailyLossLimit),
        weeklyLossLimit: this.getPennyScaledLimit(this.config.weeklyLossLimit),
      },
    }
  }

  /**
   * Register a function that returns capital reserved (GTD orders, in-flight trades, etc.)
   * Called by GtcOrderManager and TradingService — avoids circular dependency.
   * Multiple registrations are additive (all amounts are summed).
   */
  addCapitalReservationFn(fn: () => number): void {
    this.capitalReservationFns.push(fn)
  }

  /** @deprecated Use addCapitalReservationFn — kept for backward compatibility */
  setCapitalReservationFn(fn: () => number): void {
    this.addCapitalReservationFn(fn)
  }

  /**
   * Update configuration (called from settings store setters)
   */
  setConfig(config: Partial<RiskManagerConfig>): void {
    this.config = { ...this.config, ...config }
  }

  /**
   * Check if emergency stop is active
   */
  get emergencyStopped(): boolean {
    return this._emergencyStopped
  }

  /**
   * Prune in-memory collections. Called periodically from App.tsx.
   * Removes expired rolling-window entries that validateTrade()
   * would also clean, but this ensures cleanup even during idle periods.
   */
  pruneInMemory(): void {
    const oneHourAgo = Date.now() - 60 * 60 * 1000
    const oneWeekAgo = Date.now() - 7 * 24 * 60 * 60 * 1000

    const oldTimestamps = this.tradeTimestamps.length
    this.tradeTimestamps = this.tradeTimestamps.filter(t => t > oneHourAgo)

    const oldPnLs = this.tradePnLs.length
    this.tradePnLs = this.tradePnLs.filter(t => t.timestamp > oneWeekAgo)

    const pruned = (oldTimestamps - this.tradeTimestamps.length) + (oldPnLs - this.tradePnLs.length)
    if (pruned > 0) {
      console.log(`[RiskManager] Pruned ${pruned} expired in-memory entries`)
    }
  }

  /**
   * Cleanup subscriptions
   */
  destroy(): void {
    if (this.unsubscribeLogger) {
      this.unsubscribeLogger()
      this.unsubscribeLogger = null
    }
  }
}

// Export singleton instance
export const riskManager = new RiskManager()
