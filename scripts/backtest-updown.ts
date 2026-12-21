/**
 * Backtest the Crypto Up/Down signal on finished windows, using only free
 * public data: Polymarket US (reference price, settlement, minute prices) and
 * spot trades from Coinbase (default, as live) or Binance.US. No keys needed, nothing is traded.
 *
 * Usage:
 *   npm run backtest                         # BTC, 15m windows, last 24 hours
 *   npm run backtest -- --asset ETH --hours 48
 *   npm run backtest -- --horizon 5m --hours 24  # 5-minute windows (also: 1h)
 *   npm run backtest -- --asset BTC,ETH,SOL --hours 72 --out results.json
 *   npm run backtest -- --spot binance        # Binance.US prices instead
 *   npm run backtest -- --compare             # also replay the same windows on the other venue
 */
import { writeFileSync } from 'node:fs'
import {
  DEFAULT_REPLAY_CONFIG, lastAtOrBefore, readWindow, tradeFromReadings, makerTradeFromReadings, summarize, settlePnlPerShare,
  type WindowData, type PricePoint, type ReplayReading, type ReplayTrade,
} from '../src/services/strategies/btcupdown/exchangeBacktest'

const GATEWAY = 'https://gateway.polymarket.us'
const BINANCE = 'https://api.binance.us'
const COINBASE = 'https://api.exchange.coinbase.com'
type Venue = 'coinbase' | 'binance'
const VENUE_NAMES: Record<Venue, string> = { coinbase: 'Coinbase', binance: 'Binance.US' }
/** Spot pair suffix: USD tracks the (USD) settlement index more closely than USDT */
const QUOTE = 'USD'
/** Spot trades are fetched in chunks this long */
const TICK_CHUNK_MS = 15 * 60_000
const HORIZON_MINUTES = { '5m': 5, '15m': 15, '1h': 60 } as const
const HORIZON = arg('horizon', '15m') as keyof typeof HORIZON_MINUTES
if (!(HORIZON in HORIZON_MINUTES)) throw new Error('--horizon must be 5m, 15m or 1h')
const WINDOW_MS = HORIZON_MINUTES[HORIZON] * 60_000
const DEFAULT_FEE = 0.095
type Asset = 'BTC' | 'ETH' | 'SOL' | 'XRP'

function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
/** Next free request slot per host, so hosts are paced independently */
const nextSlot = new Map<string, number>()
/** GET JSON, spaced `gapMs` apart per host, backing off on 429 / transient errors */
async function getJson<T>(url: string, gapMs = 260): Promise<T | null> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const host = new URL(url).host
    const slot = Math.max(Date.now(), nextSlot.get(host) ?? 0)
    nextSlot.set(host, slot + gapMs)
    if (slot > Date.now()) await sleep(slot - Date.now())
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (res.status === 404) return null
      if (res.status === 429 || res.status >= 500) { await sleep(1500 * (attempt + 1)); continue }
      if (!res.ok) return null
      return await res.json() as T
    } catch {
      await sleep(1000 * (attempt + 1))
    }
  }
  return null
}

function slugTime(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}z`
}

interface RawEvent {
  markets?: Array<{
    slug: string
    feeCoefficient?: number | string | null
    outcomePrices?: string[] | string | null
    assetPriceTerms?: { priceToBeat?: { value?: string } | null; settlementPrice?: { value?: string } | null } | null
  }>
}

async function loadWindow(asset: Asset, startMs: number): Promise<{ window: WindowData; disagreed: boolean } | null> {
  const eventSlug = `${asset.toLowerCase()}-updown-${HORIZON}-${slugTime(startMs)}`
  const data = await getJson<{ event?: RawEvent } & RawEvent>(`${GATEWAY}/v1/events/slug/${eventSlug}`)
  const market = (data?.event ?? data)?.markets?.[0]
  const terms = market?.assetPriceTerms
  const priceToBeat = Number(terms?.priceToBeat?.value)
  const settlement = Number(terms?.settlementPrice?.value)
  if (!market || !(priceToBeat > 0) || !(settlement > 0)) return null
  const upWon = settlement >= priceToBeat

  // Cross-check against the paid-out outcome (YES = Up)
  let disagreed = false
  const raw = typeof market.outcomePrices === 'string' ? JSON.parse(market.outcomePrices) as string[] : market.outcomePrices
  if (Array.isArray(raw) && raw.length === 2 && (Number(raw[0]) === 1 || Number(raw[0]) === 0)) {
    disagreed = (Number(raw[0]) === 1) !== upWon
  }

  const s = Math.floor(startMs / 1000)
  const history = await getJson<{ history?: Array<{ timestamp: number; longPrice: number; shortPrice: number }> }>(
    `${GATEWAY}/v1/price-history?symbol=${market.slug}&timestamp.startTimestamp=${s}&timestamp.endTimestamp=${s + WINDOW_MS / 1000}&fidelity=1`)
  const marketPrices = (history?.history ?? [])
    .map(p => ({ timestamp: p.timestamp * 1000, up: Number(p.longPrice), down: Number(p.shortPrice) }))
    .sort((a, b) => a.timestamp - b.timestamp)
  if (marketPrices.length < (HORIZON === '5m' ? 3 : 5)) return null

  return {
    disagreed,
    window: {
      slug: market.slug,
      asset,
      startMs,
      endMs: startMs + WINDOW_MS,
      priceToBeat,
      // If the two sources disagree, trust what was actually paid out
      upWon: disagreed ? !upWon : upWon,
      feeCoefficient: Number(market.feeCoefficient) > 0 ? Number(market.feeCoefficient) : DEFAULT_FEE,
      marketPrices,
    },
  }
}

/** Binance.US trades for [fromMs, toMs), one reading per second at most */
async function loadBinanceTicks(asset: Asset, fromMs: number, toMs: number): Promise<PricePoint[]> {
  const ticks: PricePoint[] = []
  for (let start = fromMs; start < toMs; start += TICK_CHUNK_MS) {
    let cursor = start
    const end = Math.min(start + TICK_CHUNK_MS, toMs)
    // A busy 15 minutes can exceed the 1000-trade page: keep paging forward
    for (let page = 0; page < 20 && cursor < end; page++) {
      const trades = await getJson<Array<{ p: string; T: number }>>(
        `${BINANCE}/api/v3/aggTrades?symbol=${asset}${QUOTE}&startTime=${cursor}&endTime=${end - 1}&limit=1000`, 120)
      if (!trades || trades.length === 0) break
      for (const t of trades) {
        const second = Math.floor(t.T / 1000) * 1000
        const last = ticks[ticks.length - 1]
        if (last && last.timestamp === second) last.price = Number(t.p)
        else ticks.push({ timestamp: second, price: Number(t.p) })
      }
      if (trades.length < 1000) break
      cursor = trades[trades.length - 1].T + 1
    }
  }
  return ticks
}

interface CoinbaseTrade { trade_id: number; price: string; time: string }

/** First page of trades at or before `cursor` (newest first); throws rather than leave a hole in the data */
async function coinbasePage(asset: Asset, cursor?: number): Promise<CoinbaseTrade[]> {
  const page = await getJson<CoinbaseTrade[]>(
    `${COINBASE}/products/${asset}-USD/trades?limit=1000${cursor ? `&after=${cursor}` : ''}`, 130)
  if (!page) throw new Error(`Coinbase trades for ${asset} could not be loaded`)
  return page
}

/**
 * Coinbase trades for [fromMs, toMs), last trade of each second. The endpoint
 * pages by trade id only, so the ids at both ends are found by bisection and
 * the pages between them are fetched a few at a time.
 */
async function loadCoinbaseTicks(asset: Asset, fromMs: number, toMs: number): Promise<PricePoint[]> {
  const newest = (await coinbasePage(asset))[0]
  if (!newest) return []
  /** An id whose trade is at or just after `ms` (within one page) */
  const idAt = async (ms: number): Promise<number> => {
    let lo = 1, hi = newest.trade_id
    while (hi - lo > 1000) {
      const mid = Math.floor((lo + hi) / 2)
      const at = (await coinbasePage(asset, mid + 1))[0]
      if (at && Date.parse(at.time) >= ms) hi = mid
      else lo = mid
    }
    return hi
  }
  const [firstId, lastId] = await Promise.all([idAt(fromMs), idAt(toMs)])
  const cursors: number[] = []
  for (let c = lastId + 1; c > firstId - 1000; c -= 1000) cursors.push(c)
  /** second -> [trade id, price], keeping the highest id */
  const bySecond = new Map<number, [number, number]>()
  const worker = async () => {
    for (let c = cursors.pop(); c !== undefined; c = cursors.pop()) {
      for (const t of await coinbasePage(asset, c)) {
        const ms = Date.parse(t.time)
        if (ms < fromMs || ms >= toMs) continue
        const second = Math.floor(ms / 1000) * 1000
        const seen = bySecond.get(second)
        if (!seen || t.trade_id > seen[0]) bySecond.set(second, [t.trade_id, Number(t.price)])
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return [...bySecond].sort((a, b) => a[0] - b[0]).map(([timestamp, [, price]]) => ({ timestamp, price }))
}

const loadTicks: Record<Venue, typeof loadCoinbaseTicks> = { coinbase: loadCoinbaseTicks, binance: loadBinanceTicks }

const pct = (x: number) => `${(x * 100).toFixed(1)}%`
const usd = (x: number) => `${x >= 0 ? '+' : '-'}$${Math.abs(x).toFixed(2)}`

async function main() {
  const assets = arg('asset', 'BTC').toUpperCase().split(',') as Asset[]
  const hours = Number(arg('hours', '24'))
  const out = arg('out', '')
  const lastStart = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS - 2 * WINDOW_MS // settled windows only
  const count = Math.round(hours * 3_600_000 / WINDOW_MS)
  const config = DEFAULT_REPLAY_CONFIG
  const spot = arg('spot', 'coinbase') as Venue
  if (!(spot in VENUE_NAMES)) throw new Error('--spot must be coinbase or binance')
  const other: Venue = spot === 'coinbase' ? 'binance' : 'coinbase'
  const venues: Venue[] = process.argv.includes('--compare') ? [spot, other] : [spot]

  const windows: WindowData[] = []
  let readings: ReplayReading[][] = []
  const replay = {} as Record<Venue, { exchange: ReplayReading[][]; venue: ReplayReading[][]; gaps: number[]; ticks: number }>
  for (const v of venues) replay[v] = { exchange: [], venue: [], gaps: [], ticks: 0 }
  let missing = 0, disagreements = 0

  for (const asset of assets) {
    const firstStart = lastStart - (count - 1) * WINDOW_MS
    process.stderr.write(`${asset}: loading ${count} windows and ${hours}h of spot trades...\n`)
    const loadWindows = async () => {
      const found: WindowData[] = []
      for (let i = 0; i < count; i++) {
        const loaded = await loadWindow(asset, firstStart + i * WINDOW_MS)
        if ((i + 1) % 48 === 0) process.stderr.write(`${asset}: ${i + 1}/${count}\n`)
        if (!loaded) { missing++; continue }
        if (loaded.disagreed) disagreements++
        found.push(loaded.window)
      }
      return found
    }
    // Different hosts, each paced on its own, so they can load side by side
    const [found, ...ticksByVenue] = await Promise.all([
      loadWindows(),
      ...venues.map(v => loadTicks[v](asset, firstStart - 10 * 60_000, lastStart + WINDOW_MS)),
    ] as const)
    windows.push(...found)
    venues.forEach((v, k) => {
      const ticks = ticksByVenue[k]
      const r = replay[v]
      r.ticks += ticks.length
      process.stderr.write(`${asset}: ${ticks.length} ${VENUE_NAMES[v]} readings\n`)
      for (const w of found) {
        r.exchange.push(readWindow(w, ticks, { ...config, reference: 'exchange' }))
        r.venue.push(readWindow(w, ticks, { ...config, reference: 'venue' }))
        const atStart = lastAtOrBefore(ticks, w.startMs)
        if (atStart >= 0 && w.startMs - ticks[atStart].timestamp <= 60_000) {
          r.gaps.push((ticks[atStart].price - w.priceToBeat) / w.priceToBeat)
        }
      }
    })
  }
  const readingsByReference = replay[spot]
  const gaps = replay[spot].gaps

  const fee = windows[0]?.feeCoefficient ?? DEFAULT_FEE
  const directionRight = (rs: ReplayReading[][]) => {
    const all = rs.flat()
    return all.filter(r => r.won).length / Math.max(1, all.length)
  }
  const referenceArg = arg('reference', 'venue') as 'exchange' | 'venue'
  readings = readingsByReference[referenceArg]
  const avgGap = gaps.reduce((s, g) => s + g, 0) / Math.max(1, gaps.length)
  const avgAbsGap = gaps.reduce((s, g) => s + Math.abs(g), 0) / Math.max(1, gaps.length)
  const tradesAt = (minConfidence: number, maxEntryPrice = config.maxEntryPrice, minEntryPrice = config.minEntryPrice): ReplayTrade[] =>
    windows.map((w, i) => tradeFromReadings(readings[i], w, { minConfidence, minEntryPrice, maxEntryPrice }))
      .filter((t): t is ReplayTrade => t !== null)

  const live = tradesAt(config.minConfidence)
  const summary = summarize(live, windows.length, fee)
  const allReadings = readings.flat()
  const maxConfidence = allReadings.reduce((m, r) => Math.max(m, r.confidence), 0)
  const upShare = windows.filter(w => w.upWon).length / Math.max(1, windows.length)

  const lines: string[] = []
  lines.push(`Crypto Up/Down backtest: ${assets.join(', ')} · ${HORIZON_MINUTES[HORIZON]}-minute windows · last ${hours}h`)
  lines.push(`Windows with data: ${windows.length} (${missing} missing) · settled Up: ${pct(upShare)} · strongest signal seen: ${pct(maxConfidence)}`)
  lines.push(`Spot feed (${VENUE_NAMES[spot]} ${QUOTE}) vs the exchange's reference price at window start: ${(avgGap * 100).toFixed(3)}% on average, ${(avgAbsGap * 100).toFixed(3)}% typical size`)
  lines.push(`Signal direction right — measuring spot against the exchange's reference: ${pct(directionRight(readingsByReference.exchange))}; against the feed's own window-start price: ${pct(directionRight(readingsByReference.venue))}`)
  lines.push(`Everything below uses: ${referenceArg === 'venue' ? "the feed's own window-start price" : "the exchange's reference price"} (--reference ${referenceArg})`)
  if (disagreements > 0) lines.push(`Note: ${disagreements} window(s) where settlement price and paid outcome disagreed (paid outcome used).`)
  lines.push('')
  lines.push(`With the bot's current settings (confidence ≥ ${pct(config.minConfidence)}, entry price ${config.minEntryPrice}–${config.maxEntryPrice}):`)
  if (summary.trades === 0) {
    lines.push('  No trades: the signal never passed the entry gates.')
  } else {
    lines.push(`  Trades: ${summary.trades} of ${summary.windows} windows · wins: ${summary.wins} (${pct(summary.winRate)} ± ${pct(summary.winRateMargin)})`)
    lines.push(`  Average entry price: ${summary.avgEntryPrice.toFixed(3)} · win rate needed to break even after fees: ${pct(summary.breakEvenWinRate)}`)
    lines.push(`  Result staking $1 per trade: ${usd(summary.pnlPerDollarStaked)} (${pct(summary.roi)} per trade)`)
  }

  lines.push('')
  lines.push('If the confidence threshold were different (same price limits):')
  lines.push('  threshold  trades  win rate   avg price  break-even  $1/trade result')
  const sweep = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7].map(threshold => {
    const s = summarize(tradesAt(threshold), windows.length, fee)
    lines.push(`  ${pct(threshold).padStart(8)}  ${String(s.trades).padStart(6)}  ${(s.trades ? pct(s.winRate) : '--').padStart(8)}   ${(s.trades ? s.avgEntryPrice.toFixed(3) : '--').padStart(9)}  ${(s.trades ? pct(s.breakEvenWinRate) : '--').padStart(10)}  ${(s.trades ? usd(s.pnlPerDollarStaked) : '--').padStart(10)}`)
    return { threshold, ...s }
  })

  // Resting orders: no taker fee and a better price, but they only fill when someone sells to them
  const makerAt = (minConfidence: number, fill: 'conservative' | 'bestCase'): ReplayTrade[] =>
    windows.map((w, i) => makerTradeFromReadings(readings[i], w, { minConfidence, minEntryPrice: config.minEntryPrice, maxEntryPrice: config.maxEntryPrice }, fill))
      .filter((t): t is ReplayTrade => t !== null)
  lines.push('')
  lines.push('Same entries with a resting buy order at the bid instead of taking the ask (no fee):')
  lines.push('             ---- filled only if the price came down to it ----   -- if every order filled (upper bound) --')
  lines.push('  threshold  trades  win rate  avg price  $1/trade result          trades  win rate  $1/trade result')
  const makerSweep = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55].map(threshold => {
    const c = summarize(makerAt(threshold, 'conservative'), windows.length, 0)
    const b = summarize(makerAt(threshold, 'bestCase'), windows.length, 0)
    lines.push(`  ${pct(threshold).padStart(8)}  ${String(c.trades).padStart(6)}  ${(c.trades ? pct(c.winRate) : '--').padStart(8)}  ${(c.trades ? c.avgEntryPrice.toFixed(3) : '--').padStart(9)}  ${(c.trades ? usd(c.pnlPerDollarStaked) : '--').padStart(15)}          ${String(b.trades).padStart(6)}  ${(b.trades ? pct(b.winRate) : '--').padStart(8)}  ${(b.trades ? usd(b.pnlPerDollarStaked) : '--').padStart(15)}`)
    return { threshold, conservative: c, bestCase: b }
  })

  // Two-sided check (the old Dip Arbitrage idea): can Up and Down ever be bought together for under $1?
  const sums = allReadings.map(r => r.upAsk + r.downAsk)
  const minSum = sums.reduce((m, x) => Math.min(m, x), Infinity)
  const below = sums.filter(x => x < 1 - 1e-9).length
  lines.push('')
  lines.push(`Buying both sides at once: Up ask + Down ask was never below $${Number.isFinite(minSum) ? minSum.toFixed(2) : '--'} (${below} of ${sums.length} readings under $1.00), so there is ${below === 0 ? 'no' : 'rarely any'} risk-free pair to buy.`)

  // Is the signal's direction any better than the market's own price?
  lines.push('')
  lines.push('Does the signal beat the market price? (every scan, any price, by confidence)')
  lines.push('  confidence   readings  direction right  avg price paid  edge after fees')
  const buckets = [[0, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.5], [0.5, 0.6], [0.6, 1.01]].map(([lo, hi]) => {
    const rs = allReadings.filter(r => r.confidence >= lo && r.confidence < hi)
    const n = rs.length
    const right = rs.filter(r => r.won).length / Math.max(1, n)
    const price = rs.reduce((s, r) => s + r.price, 0) / Math.max(1, n)
    const edge = rs.reduce((s, r) => s + settlePnlPerShare(r.price, r.won, fee), 0) / Math.max(1, n)
    lines.push(`  ${`${pct(lo)}–${pct(Math.min(hi, 1))}`.padEnd(12)} ${String(n).padStart(8)}  ${(n ? pct(right) : '--').padStart(15)}  ${(n ? price.toFixed(3) : '--').padStart(14)}  ${(n ? `${(edge * 100).toFixed(1)}¢/share` : '--').padStart(15)}`)
    return { lo, hi, readings: n, directionRight: right, avgPrice: price, edgePerShare: edge }
  })

  const comparison = venues.length < 2 ? undefined : venues.flatMap(v => (['exchange', 'venue'] as const).map(reference => {
    const rs = replay[v][reference]
    const n = Math.max(1, replay[v].gaps.length)
    return {
      spot: v,
      reference,
      secondsWithTrades: replay[v].ticks / Math.max(1, assets.length * hours * 3600),
      typicalGap: replay[v].gaps.reduce((s, g) => s + Math.abs(g), 0) / n,
      readings: rs.flat().length,
      directionRight: directionRight(rs),
      maxConfidence: rs.flat().reduce((m, r) => Math.max(m, r.confidence), 0),
      sweep: [0.2, 0.3, 0.4, 0.55].map(minConfidence => ({
        minConfidence,
        ...summarize(windows.map((w, i) => tradeFromReadings(rs[i], w, { ...config, minConfidence }))
          .filter((t): t is ReplayTrade => t !== null), windows.length, fee),
      })),
    }
  }))
  if (comparison) {
    lines.push('')
    lines.push(`Same ${windows.length} windows on each price source ("exchange" = measured against the published price to beat, as the live bot does):`)
    lines.push('  source       measured vs  secs with trades  typical gap  readings  right  strongest | trades, $1/trade result at 20% / 30% / 40% / 55%')
    for (const c of comparison) {
      lines.push(`  ${VENUE_NAMES[c.spot].padEnd(11)}  ${c.reference.padEnd(11)}  ${pct(c.secondsWithTrades).padStart(16)}  ${`${(c.typicalGap * 100).toFixed(3)}%`.padStart(11)}  ${String(c.readings).padStart(8)}  ${pct(c.directionRight).padStart(5)}  ${pct(c.maxConfidence).padStart(9)} | ${c.sweep.map(s => `${s.trades}, ${s.trades ? usd(s.pnlPerDollarStaked) : '--'}`).join(' / ')}`)
    }
  }

  lines.push('')
  lines.push('Limits: order-flow factor not replayed (no historical order books); market prices are one reading per')
  lines.push('minute; spot ticks are one venue while the exchange settles on an index; fills assumed at the shown ask.')
  console.log(lines.join('\n'))

  if (out) {
    writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), assets, hours, spot, comparison, config, reference: referenceArg, spotGap: { average: avgGap, typical: avgAbsGap }, directionRight: { exchange: directionRight(readingsByReference.exchange), venue: directionRight(readingsByReference.venue) }, horizon: HORIZON, summary, sweep, makerSweep, bothSides: { minSum, readingsBelowOne: below, readings: sums.length }, buckets, trades: live }, null, 2))
    process.stderr.write(`Saved ${out}\n`)
  }
}

main().catch(error => { console.error(error); process.exit(1) })
