/**
 * Hosted dry-run bot: the app's own strategies, running in Node around the
 * clock instead of in a browser tab. See docs/HOSTING.md.
 *
 * It cannot place real orders. It never reads exchange credentials, so the
 * exchange client refuses every authenticated call, and dry run is forced on.
 */

import './shims'
import { loadConfig, unusedSecrets } from './config'
import { readSnapshot, restoreLocal, restoreStores, writeSnapshot, type SpotResult } from './snapshot'
import { createStatusServer, type BotStatus } from './statusServer'

const SAVE_EVERY_MS = 60_000
const MAX_SPOT_RESULTS = 5000

async function main(): Promise<void> {
  const config = loadConfig(process.env)
  const startedAt = Date.now()
  const ignored = unusedSecrets(process.env)
  if (ignored.length > 0) {
    console.warn(`[Server] ${ignored.join(', ')} set but never used by the dry-run bot. Remove them from this server.`)
  }

  const snapshot = await readSnapshot(config.dataDir)
  if (snapshot) restoreLocal(snapshot)

  // Settings first: the services read them when their modules load
  const { useSettingsStore, awaitSettingsHydration } = await import('@/stores/settingsStore')
  await awaitSettingsHydration()
  const has = (coin: string) => (config.coins as string[]).includes(coin)
  useSettingsStore.setState({
    dryRun: true,
    openRouterApiKey: config.openRouterApiKey,
    dailyLossLimit: config.dailyLossLimit,
    weeklyLossLimit: config.weeklyLossLimit,
    consecutiveFailureLimit: config.maxLossesInARow,
    btcEnableBtc: has('BTC'), btcEnableEth: has('ETH'), btcEnableSol: has('SOL'), btcEnableXrp: has('XRP'),
    mrEnableBtc: has('BTC'), mrEnableEth: has('ETH'), mrEnableSol: has('SOL'),
  })
  useSettingsStore.subscribe(s => {
    if (!s.dryRun) {
      console.error('[Server] Something turned dry run off; turning it back on')
      useSettingsStore.setState({ dryRun: true })
    }
  })

  const { useWalletStore } = await import('@/stores/walletStore')
  // The risk checks and sizing need a balance to work against
  useWalletStore.setState({ balance: config.paperBalance, buyingPower: config.paperBalance })

  const { tradingService, riskManager, positionLifecycleManager, activityLogger, tradeLogger } = await import('@/services/trading')
  const { btcSignalRecorder, confidenceReport } = await import('@/services/trading/BtcSignalRecorder')
  const { getRequestMetrics } = await import('@/services/api/requestThrottle')
  const { indexedDBService } = await import('@/services/storage')
  const { strategyManager } = await import('@/services/strategies')
  const { binanceWSService } = await import('@/services/realtime')
  if (!tradingService.isDryRun()) throw new Error('Trading service is not in dry run; refusing to start')

  await indexedDBService.initialize()
  if (snapshot) console.log(`[Server] Restored ${await restoreStores(snapshot)} saved records`)
  await activityLogger.loadFromStorage()
  await tradeLogger.hydrate()
  await riskManager.initialize()
  positionLifecycleManager.initialize()
  await strategyManager.initialize()

  const btc = strategyManager.getBtcUpDownStrategy()
  const meanRev = strategyManager.getMeanRevStrategy()
  // An invented market would fill the record with trades that mean nothing
  // and with no live book feed, scanning every second hits the exchange's rate limit
  btc.setBtcConfig({ syntheticDryRun: false, scanPauseMs: 5_000 })
  if (snapshot) meanRev.restorePositions(snapshot.spotPositions)
  const spotResults: SpotResult[] = snapshot?.spotResults ?? []
  meanRev.on('tradePlaced', (_event, data) => {
    const d = data as { symbol: string; side: string; pnl?: number; exitReason?: string }
    if (d.side !== 'SELL') return
    spotResults.push({ t: Date.now(), symbol: d.symbol, pnl: d.pnl ?? 0, exitReason: d.exitReason ?? '' })
    if (spotResults.length > MAX_SPOT_RESULTS) spotResults.shift()
  })

  // ── Status page ──
  let ready = false
  let haltedAt: number | null = null
  const resumeMs = config.resumeAfterHaltMin * 60_000
  const running = () => strategyManager.getStates().filter(s => (config.strategies as string[]).includes(s.id))

  const getStatus = (): BotStatus => {
    const now = Date.now()
    const byStrategy = tradeLogger.getSummary().byStrategy
    const risk = riskManager.getStatus()
    const { total, resolved } = btcSignalRecorder.getCounts()
    const limits = btc.getEntryLimits()
    const exchange = getRequestMetrics().gateway
    const priceAge = config.coins.map(c => {
      const p = binanceWSService.getCachedPrice(c)
      return { c, age: p ? Math.round((now - p.timestamp) / 1000) : null }
    })
    return {
      startedAt,
      paperBalance: config.paperBalance,
      halted: risk.emergencyStopped ? { reason: risk.emergencyReason ?? 'risk limit', resumesAt: (haltedAt ?? now) + resumeMs } : null,
      feeds: [
        { name: 'Binance.US prices', ok: binanceWSService.isConnected(), detail: priceAge.map(p => `${p.c} ${p.age == null ? 'no price yet' : `${p.age}s ago`}`).join(', ') },
        { name: 'Polymarket US requests', ok: exchange.pausedUntil <= now, detail: `${exchange.rateLimited} rate-limited since start` },
      ],
      strategies: running().map(s => ({ name: s.name, status: s.status })),
      results: running().map(s => {
        if (s.id === 'mean-reversion') {
          return {
            name: s.name, trades: spotResults.length, wins: spotResults.filter(r => r.pnl > 0).length,
            pnl: spotResults.reduce((sum, r) => sum + r.pnl, 0), note: 'Before Coinbase fees',
          }
        }
        const r = byStrategy[s.id === 'btc-updown' ? 'btc' : 'llm']
        return { name: s.name, trades: r?.trades ?? 0, wins: Math.round((r?.winRate ?? 0) * (r?.trades ?? 0)), pnl: r?.totalPnl ?? 0, note: 'Before exchange fees' }
      }),
      openPositions: [
        ...positionLifecycleManager.getPositions().map(p => ({ what: `${p.outcome.toUpperCase()} ${p.question}`, entry: p.entryPrice, cost: p.costBasis, since: p.entryTime })),
        ...meanRev.getOpenPositions().map(p => ({ what: `${p.symbol} spot`, entry: p.entryPrice, cost: p.costBasis, since: p.entryTime })),
      ],
      signals: {
        recorded: total,
        resolved,
        rows: total === 0 ? [] : confidenceReport(btcSignalRecorder.getSamples(), undefined, { minPrice: limits.minEntryPrice, maxPrice: limits.maxEntryPrice }),
      },
      activity: activityLogger.getActivities({ limit: 40 }).map(a => ({ t: a.timestamp.getTime(), type: a.type, message: a.message })),
    }
  }

  const server = createStatusServer({ password: config.statusPassword, isReady: () => ready, getStatus })
  server.listen(config.port, () => console.log(`[Server] Status page on port ${config.port}${config.statusPassword ? '' : ' (off: no STATUS_PASSWORD)'}`))

  // ── Saving ──
  let saving: Promise<void> | null = null
  const save = (): Promise<void> => {
    saving ??= writeSnapshot(config.dataDir, { spotPositions: meanRev.getOpenPositions(), spotResults })
      .finally(() => { saving = null })
    return saving
  }
  const shutDown = async (code: number) => {
    ready = false
    // A save already under way may predate the latest trades, so run another after it
    try { await saving; await save() } catch (err) { console.error('[Server] Final save failed:', err) }
    process.exit(code)
  }
  process.on('SIGTERM', () => void shutDown(0))
  process.on('SIGINT', () => void shutDown(0))
  process.on('uncaughtException', err => {
    console.error('[Server] Uncaught error, restarting:', err)
    void shutDown(1)
  })

  // ── Feeds and strategies ──
  const connectFeeds = async () => {
    if (!binanceWSService.isConnected()) await binanceWSService.connect()
  }
  // Mean Reversion only listens to the live prices if they were up when it started
  let startedWithPrices = false
  const startStrategies = async () => {
    startedWithPrices = binanceWSService.isConnected()
    for (const id of config.strategies) await strategyManager.enableStrategy(id)
  }
  await save() // fail now, not in an hour, if the data folder is not writable
  await connectFeeds()
  await startStrategies()
  ready = true
  console.log(`[Server] Dry run started: ${config.strategies.join(', ')} on ${config.coins.join(', ')}`)

  const checkFeeds = async () => {
    await connectFeeds()
    if (!startedWithPrices && binanceWSService.isConnected() && meanRev.enabled) {
      startedWithPrices = true
      await strategyManager.disableStrategy('mean-reversion')
      await strategyManager.enableStrategy('mean-reversion')
    }
  }

  setInterval(() => {
    save().catch(err => console.error('[Server] Save failed:', err))
    // The feeds stop retrying after 10 failures; a hosted bot must not
    checkFeeds().catch(err => console.error('[Server] Feed reconnect failed:', err))
    if (riskManager.getStatus().emergencyStopped) {
      haltedAt ??= Date.now()
      if (Date.now() - haltedAt >= resumeMs) {
        haltedAt = null
        riskManager.resetEmergencyStop()
        startStrategies().catch(err => console.error('[Server] Resume failed:', err))
      }
    }
  }, SAVE_EVERY_MS)
  setInterval(() => {
    indexedDBService.pruneAll().catch(() => {})
    riskManager.pruneInMemory()
  }, 6 * 3_600_000)
}

// Services start background work without waiting for it. A browser logs a
// failure there and carries on; Node would exit.
process.on('unhandledRejection', err => console.error('[Server] Background task failed:', err))

main().catch(err => {
  console.error('[Server] Could not start:', err instanceof Error ? err.message : err)
  process.exit(1)
})
