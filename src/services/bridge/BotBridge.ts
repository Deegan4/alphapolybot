/**
 * BotBridge — streams live bot state to the PulseBoard iOS app and executes its commands.
 *
 * Connects to the local relay (`npm run bridge`, scripts/bridge-relay.mjs) at ws://localhost:4010/bot.
 * Only runs when the app is served from localhost; silently retries if the relay isn't up.
 *
 * Outbound: { t: 'snapshot', data }, { t: 'activity', data }, { t: 'activityBatch', data }, { t: 'ack', id, ok, result?, error? }
 * Inbound:  { t: 'cmd', id, cmd, args } — every command is whitelisted and bounds-checked here.
 */
import type { ActivityItem, Market } from '@/types'
import { strategyManager } from '@/services/strategies/StrategyManager'
import { positionLifecycleManager } from '@/services/trading/PositionLifecycleManager'
import { gtcOrderManager } from '@/services/trading/GtcOrderManager'
import { riskManager } from '@/services/trading/RiskManager'
import { tradingService } from '@/services/trading/TradingService'
import { activityLogger } from '@/services/trading/ActivityLogger'
import { polymarketClient } from '@/services/api/PolymarketClient'
import { useSettingsStore } from '@/stores/settingsStore'
import { useWalletStore } from '@/stores/walletStore'

const BRIDGE_URL = import.meta.env.VITE_BRIDGE_URL || 'ws://localhost:4010/bot'
const SNAPSHOT_MIN_INTERVAL_MS = 400
const SNAPSHOT_HEARTBEAT_MS = 3000
const MANUAL_TRADE_MAX_USD = 25

type Args = Record<string, unknown>

interface NumericSetting {
  setter: string
  min: number
  max: number
}

const NUMERIC_SETTINGS: Record<string, NumericSetting> = {
  dailyLossLimit: { setter: 'setDailyLossLimit', min: 0.5, max: 100 },
  weeklyLossLimit: { setter: 'setWeeklyLossLimit', min: 1, max: 500 },
  maxTradesPerHour: { setter: 'setMaxTradesPerHour', min: 1, max: 60 },
  btcTradeSize: { setter: 'setBtcTradeSize', min: 1, max: 25 },
  dualSideTradeSize: { setter: 'setDualSideTradeSize', min: 1, max: 25 },
  gabagoolOrderSize: { setter: 'setGabagoolOrderSize', min: 1, max: 25 },
  impulseTradeSize: { setter: 'setImpulseTradeSize', min: 1, max: 25 },
  liqTradeSize: { setter: 'setLiqTradeSize', min: 1, max: 25 },
  copyTradeSize: { setter: 'setCopyTradeSize', min: 1, max: 25 },
  fadeImpulseTradeSize: { setter: 'setFadeImpulseTradeSize', min: 1, max: 25 },
  fwTradeSize: { setter: 'setFwTradeSize', min: 1, max: 25 },
}

const STRATEGY_SIZE_KEY: Record<string, string> = {
  'btc-updown': 'btcTradeSize',
  'dual-side': 'dualSideTradeSize',
  gabagool: 'gabagoolOrderSize',
  'impulse-sniper': 'impulseTradeSize',
  'liquidation-momentum': 'liqTradeSize',
  'copy-trading': 'copyTradeSize',
  'fade-impulse': 'fadeImpulseTradeSize',
  'project-fw': 'fwTradeSize',
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || !v) throw new Error(`Missing ${name}`)
  return v
}

function num(v: unknown, name: string, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}`)
  return n
}

function serializeActivity(a: ActivityItem) {
  let data = a.data
  try {
    if (data && JSON.stringify(data).length > 2000) data = undefined
  } catch {
    data = undefined
  }
  return {
    id: a.id,
    ts: new Date(a.timestamp).getTime(),
    type: a.type,
    message: a.message,
    data,
  }
}

class BotBridge {
  private ws: WebSocket | null = null
  private started = false
  private retryMs = 2000
  private lastSnapshotAt = 0
  private snapshotTimer: number | null = null
  private heartbeat: number | null = null
  private warned = false

  start(): void {
    if (this.started || typeof window === 'undefined') return
    if (!['localhost', '127.0.0.1'].includes(window.location.hostname)) return
    this.started = true

    strategyManager.subscribe(() => this.scheduleSnapshot())
    positionLifecycleManager.onChange(() => this.scheduleSnapshot())
    gtcOrderManager.onChange(() => this.scheduleSnapshot())
    useWalletStore.subscribe(() => this.scheduleSnapshot())
    useSettingsStore.subscribe(() => this.scheduleSnapshot())
    activityLogger.subscribe((a) => {
      this.send({ t: 'activity', data: serializeActivity(a) })
      this.scheduleSnapshot()
    })

    this.connect()
  }

  private connect(): void {
    let ws: WebSocket
    try {
      ws = new WebSocket(BRIDGE_URL)
    } catch {
      this.retry()
      return
    }
    this.ws = ws

    ws.onopen = () => {
      this.retryMs = 2000
      this.warned = false
      console.log('[BotBridge] Connected to phone relay')
      this.send({ t: 'activityBatch', data: activityLogger.getActivities({ limit: 150 }).map(serializeActivity) })
      this.sendSnapshot()
      this.heartbeat = window.setInterval(() => this.sendSnapshot(), SNAPSHOT_HEARTBEAT_MS)
    }
    ws.onmessage = (ev) => {
      let msg: { t?: string; id?: string; cmd?: string; args?: Args }
      try { msg = JSON.parse(String(ev.data)) } catch { return }
      if (msg.t === 'cmd' && msg.id && msg.cmd) void this.handle(msg.id, msg.cmd, msg.args ?? {})
    }
    ws.onclose = () => {
      if (this.heartbeat) window.clearInterval(this.heartbeat)
      this.heartbeat = null
      if (this.ws === ws) this.ws = null
      this.retry()
    }
    ws.onerror = () => {
      if (!this.warned) {
        this.warned = true
        console.info('[BotBridge] Phone relay not running (npm run bridge) — retrying quietly')
      }
    }
  }

  private retry(): void {
    window.setTimeout(() => this.connect(), this.retryMs)
    this.retryMs = Math.min(this.retryMs * 2, 30_000)
  }

  private send(msg: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg))
  }

  private scheduleSnapshot(): void {
    if (this.snapshotTimer !== null) return
    const wait = Math.max(0, SNAPSHOT_MIN_INTERVAL_MS - (Date.now() - this.lastSnapshotAt))
    this.snapshotTimer = window.setTimeout(() => {
      this.snapshotTimer = null
      this.sendSnapshot()
    }, wait)
  }

  private sendSnapshot(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return
    this.lastSnapshotAt = Date.now()
    try {
      this.send({ t: 'snapshot', data: this.buildSnapshot() })
    } catch (error) {
      console.warn('[BotBridge] Snapshot failed:', error)
    }
  }

  private buildSnapshot() {
    const settings = useSettingsStore.getState() as unknown as Record<string, unknown>
    const wallet = useWalletStore.getState()
    const risk = riskManager.getStatus()

    return {
      ts: Date.now(),
      dryRun: Boolean(settings.dryRun),
      paperBalance: Number(settings.paperBalance ?? 0),
      wallet: {
        connected: wallet.isConnected,
        address: wallet.address,
        balance: wallet.balance,
        buyingPower: wallet.buyingPower,
      },
      risk: {
        emergencyStopped: risk.emergencyStopped,
        emergencyReason: risk.emergencyReason ?? null,
        consecutiveFailures: risk.consecutiveFailures,
        tradesLastHour: risk.tradesLastHour,
        pnlLast24h: risk.pnlLast24h,
        pnlLast7d: risk.pnlLast7d,
        dailyLossLimit: risk.config.dailyLossLimit,
        weeklyLossLimit: risk.config.weeklyLossLimit,
        maxTradesPerHour: risk.config.maxTradesPerHour,
        consecutiveFailureLimit: risk.config.consecutiveFailureLimit,
      },
      combined: strategyManager.getCombinedStats(),
      strategies: strategyManager.getStates().map((s) => {
        const sizeKey = STRATEGY_SIZE_KEY[s.id] ?? null
        return { ...s, sizeKey, size: sizeKey ? Number(settings[sizeKey] ?? 0) : null }
      }),
      positions: positionLifecycleManager.getPositions().map((p) => ({
        id: p.marketSlug,
        marketSlug: p.marketSlug,
        outcome: p.outcome,
        question: p.question,
        strategy: p.strategy,
        entryPrice: p.entryPrice,
        currentPrice: p.currentPrice,
        size: p.size,
        costBasis: p.costBasis,
        pnlUsd: p.pnlUsd,
        pnlPercent: p.pnlPercent,
        entryTime: p.entryTime,
        stopLossPercent: p.stopLossPercent,
        takeProfitPercent: p.takeProfitPercent,
        isStale: p.isStale,
        sellFailed: Boolean(p.sellFailed),
      })),
      orders: gtcOrderManager.getPendingOrders().map((o) => ({
        orderId: o.orderId,
        marketSlug: o.marketSlug,
        outcome: o.outcome,
        question: o.question,
        side: o.side,
        price: o.price,
        size: o.size,
        costBasis: o.costBasis,
        strategy: o.strategy,
        placedAt: o.placedAt,
        expiresAt: o.expiresAt,
        status: o.status,
      })),
      settings: Object.fromEntries(Object.keys(NUMERIC_SETTINGS).map((k) => [k, Number(settings[k] ?? 0)])),
      manualTradeMaxUsd: MANUAL_TRADE_MAX_USD,
    }
  }

  private async handle(id: string, cmd: string, args: Args): Promise<void> {
    try {
      const result = await this.execute(cmd, args)
      this.send({ t: 'ack', id, ok: true, result })
    } catch (error) {
      this.send({ t: 'ack', id, ok: false, error: error instanceof Error ? error.message : String(error) })
    } finally {
      this.sendSnapshot()
    }
  }

  private async execute(cmd: string, args: Args): Promise<unknown> {
    switch (cmd) {
      case 'strategy.enable':
        activityLogger.logSystem(`📱 Phone: enable ${str(args.id, 'id')}`)
        await strategyManager.enableStrategy(str(args.id, 'id'))
        return null
      case 'strategy.disable':
        activityLogger.logSystem(`📱 Phone: disable ${str(args.id, 'id')}`)
        await strategyManager.disableStrategy(str(args.id, 'id'))
        return null
      case 'strategy.stopAll':
        activityLogger.logSystem('📱 Phone: stop all strategies')
        await strategyManager.stopAll()
        return null
      case 'risk.emergencyStop':
        riskManager.emergencyStop(typeof args.reason === 'string' && args.reason ? args.reason : 'Kill switch from phone')
        return null
      case 'risk.reset':
        activityLogger.logSystem('📱 Phone: reset emergency stop')
        riskManager.resetEmergencyStop()
        return null
      case 'position.close': {
        const ok = await positionLifecycleManager.forceClosePosition(str(args.id, 'id'))
        if (!ok) throw new Error('Close failed or position not found')
        return null
      }
      case 'position.closeAll':
        activityLogger.logWarning('📱 Phone: close ALL positions')
        return positionLifecycleManager.forceCloseAll()
      case 'order.cancel': {
        const ok = await tradingService.cancelOrder(str(args.orderId, 'orderId'))
        if (!ok) throw new Error('Cancel failed')
        activityLogger.logSystem(`📱 Phone: cancelled order ${String(args.orderId).slice(0, 10)}…`)
        return null
      }
      case 'order.cancelAll':
        activityLogger.logSystem('📱 Phone: cancel all resting orders')
        return gtcOrderManager.cancelAll()
      case 'settings.set':
        return this.setSetting(args)
      case 'trade.manual':
        return this.manualTrade(args)
      default:
        throw new Error(`Unknown command: ${cmd}`)
    }
  }

  private setSetting(args: Args): null {
    const key = str(args.key, 'key')
    const store = useSettingsStore.getState() as unknown as Record<string, unknown>

    if (key === 'dryRun') {
      if (typeof args.value !== 'boolean') throw new Error('dryRun must be true or false')
      activityLogger.logWarning(`📱 Phone: ${args.value ? 'PAPER' : 'LIVE'} trading mode`)
      ;(store.setDryRun as (v: boolean) => void)(args.value)
      return null
    }

    const spec = NUMERIC_SETTINGS[key]
    if (!spec) throw new Error(`Setting ${key} cannot be changed from the phone`)
    const value = num(args.value, key, spec.min, spec.max)
    ;(store[spec.setter] as (v: number) => void)(value)
    activityLogger.logSystem(`📱 Phone: ${key} → ${value}`)
    return null
  }

  private async manualTrade(args: Args) {
    const slug = str(args.slug, 'slug')
    const side = args.side === 'down' ? 'down' : args.side === 'up' ? 'up' : null
    if (!side) throw new Error('side must be up or down')
    const amount = num(args.amount, 'amount', 1, MANUAL_TRADE_MAX_USD)
    const limitPrice = args.limitPrice == null ? undefined : num(args.limitPrice, 'limitPrice', 0.01, 0.99)

    const event = await polymarketClient.getEventBySlug(slug)
    const market = (event?.markets?.[0] ?? null) as Market | null
    if (!market) throw new Error(`Market ${slug} not found`)

    const outcomeIndex = market.outcomes.findIndex((o) => o.toLowerCase() === side)
    if (outcomeIndex < 0) throw new Error(`No ${side} outcome on ${slug}`)
    const outcome = outcomeIndex === 0 ? 'yes' : 'no'

    activityLogger.logTrade(`📱 Manual BUY ${side.toUpperCase()} $${amount.toFixed(2)} on ${slug}${limitPrice ? ` @ ${limitPrice}` : ''}`)
    const result = await tradingService.placeBet(market, outcome, amount, {
      outcomeIndex,
      limitPrice,
      orderType: 'GTD',
      gtdExpiryMs: 60_000,
      skipGtcFallback: true,
      strategy: 'manual',
      asset: slug.split('-')[0]?.toUpperCase(),
    })
    if (!result.success) throw new Error(result.error ?? 'Order rejected')
    return { orderId: result.orderId ?? null }
  }
}

export const botBridge = new BotBridge()
