#!/usr/bin/env npx tsx
/**
 * Ask-Sum Distribution Analyzer — empirically test the "both legs under 100c" claim.
 *
 * The "buy YES + NO, collect $1" pitch only works when the COMBINED BEST ASK
 * (yesAsk + noAsk) temporarily dips below $1.00. This script measures how often
 * that actually happens on real BTC 5m markets, using PolyBacktest orderbook
 * snapshots (the only historical source with real ask prices).
 *
 * WHY ORDERBOOK, NOT prices-history:
 *   CLOB /prices-history returns mid/last prices, which on a binary market sum to
 *   ~1.00 by construction (see CLAUDE.md: "Gamma mid-prices always sum to exactly
 *   1.00"). A mid-sum histogram is therefore useless — it tells you nothing about
 *   tradeable arb. Only the best-ASK sum reveals a real buy-both-sides opportunity,
 *   and that requires full orderbook snapshots. This script uses those.
 *
 * Auth: requires a PolyBacktest API key (https://polybacktest.com/dashboard).
 *   Pass via --api-key <key>, or set POLYBACKTEST_API_KEY / VITE_POLYBACKTEST_API_KEY.
 *
 * Usage:
 *   npx tsx scripts/analyze-ask-sum.ts --api-key pbk_xxx
 *   npx tsx scripts/analyze-ask-sum.ts --market-type 5m --max-markets 40
 *   npx tsx scripts/analyze-ask-sum.ts -m 15m -n 25 -o ask-sum-5m.json
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

// ─── Types (mirror src/types/api.ts PolyBacktest shapes) ──────────

type MarketType = '5m' | '15m' | '1hr' | '4hr' | '24hr'

interface OrderBookLevel { price: number; size: number }
interface OrderBook { bids: OrderBookLevel[]; asks: OrderBookLevel[] }

interface PBMarket {
  market_id: string
  slug: string
  market_type: MarketType
  end_time: string
  winner: 'up' | 'down' | null
  final_liquidity: number | null
}

interface PBSnapshot {
  time: string
  price_up: number
  price_down: number
  orderbook_up: OrderBook | null
  orderbook_down: OrderBook | null
}

interface MarketsResponse { markets: PBMarket[]; total: number }
interface SnapshotsResponse { snapshots: PBSnapshot[]; total: number }

// ─── CLI ──────────────────────────────────────────────────────────

interface CLIArgs {
  apiKey: string
  marketType: MarketType
  maxMarkets: number
  output: string | null
  help: boolean
}

function parseArgs(): CLIArgs {
  const args = process.argv.slice(2)
  const result: CLIArgs = {
    apiKey: process.env.POLYBACKTEST_API_KEY || process.env.VITE_POLYBACKTEST_API_KEY || '',
    marketType: '5m',
    maxMarkets: 30,
    output: null,
    help: false,
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    const next = args[i + 1]
    switch (arg) {
      case '--help': case '-h': result.help = true; break
      case '--api-key': case '-k': result.apiKey = next; i++; break
      case '--market-type': case '-m': result.marketType = next as MarketType; i++; break
      case '--max-markets': case '-n': result.maxMarkets = parseInt(next, 10); i++; break
      case '--output': case '-o': result.output = next; i++; break
      default: console.error(`Unknown argument: ${arg}`); process.exit(1)
    }
  }
  return result
}

function printHelp(): void {
  console.log(`
Ask-Sum Distribution Analyzer

Measures how often the combined best ask (yesAsk + noAsk) on real BTC markets
dips below $1.00 — the precondition for the "buy both sides, collect $1" trade.

Usage:
  npx tsx scripts/analyze-ask-sum.ts [options]

Options:
  -k, --api-key <key>       PolyBacktest API key (or POLYBACKTEST_API_KEY env)
  -m, --market-type <type>  5m, 15m, 1hr, 4hr, 24hr (default: 5m)
  -n, --max-markets <num>   Markets to sample (default: 30)
  -o, --output <file>       Write JSON results to file
  -h, --help                Show this help

Get a key: https://polybacktest.com/dashboard
`)
}

// ─── API (direct fetch, mirrors PolyBacktestClient endpoints) ──────

const BASE = 'https://api.polybacktest.com'

async function pbFetch<T>(path: string, apiKey: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { headers: { 'X-API-Key': apiKey } })
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}: ${path}`)
  return res.json() as Promise<T>
}

async function getResolvedMarkets(type: MarketType, max: number, apiKey: string): Promise<PBMarket[]> {
  const out: PBMarket[] = []
  let offset = 0
  while (out.length < max) {
    const page = await pbFetch<MarketsResponse>(
      `/v1/markets?limit=100&offset=${offset}&market_type=${type}&resolved=true`, apiKey,
    )
    if (!page.markets?.length) break
    out.push(...page.markets)
    offset += page.markets.length
    if (offset >= page.total) break
  }
  return out.slice(0, max)
}

async function getSnapshots(marketId: string, apiKey: string): Promise<PBSnapshot[]> {
  const out: PBSnapshot[] = []
  let offset = 0
  for (;;) {
    const page = await pbFetch<SnapshotsResponse>(
      `/v1/markets/${marketId}/snapshots?limit=1000&offset=${offset}&include_orderbook=true`, apiKey,
    )
    if (!page.snapshots?.length) break
    out.push(...page.snapshots)
    offset += page.snapshots.length
    if (offset >= page.total) break
  }
  return out
}

// ─── Analysis ──────────────────────────────────────────────────────

function bestAsk(book: OrderBook | null): number | null {
  if (!book?.asks?.length) return null
  // Best ask = lowest ask price
  let best = Infinity
  for (const lvl of book.asks) {
    if (lvl.price > 0 && lvl.price < best) best = lvl.price
  }
  return best < Infinity ? best : null
}

interface Stats {
  marketsSampled: number
  snapshotsWithBothBooks: number
  // Real ask-sum distribution
  askSumSamples: number
  belowThresholds: Record<string, number>   // count of snapshots with askSum < threshold
  histogram: Record<string, number>          // 2c-wide buckets of askSum
  minAskSum: number
  medianAskSum: number
  // Sanity contrast: the useless mid-sum
  midSumSamples: number
  midSumWithin1c: number                     // |midSum - 1.00| < 0.01 (expected: ~all)
}

const THRESHOLDS = [0.96, 0.98, 0.99, 1.00]

function analyze(markets: PBMarket[], snapshotsByMarket: Map<string, PBSnapshot[]>): Stats {
  const askSums: number[] = []
  const belowThresholds: Record<string, number> = Object.fromEntries(THRESHOLDS.map(t => [t.toFixed(2), 0]))
  const histogram: Record<string, number> = {}
  let snapshotsWithBothBooks = 0
  let midSumSamples = 0
  let midSumWithin1c = 0

  for (const m of markets) {
    const snaps = snapshotsByMarket.get(m.market_id) ?? []
    for (const s of snaps) {
      // Mid-sum sanity contrast (expected to cluster at ~1.00 — proves it's useless)
      if (s.price_up > 0 && s.price_down > 0) {
        midSumSamples++
        if (Math.abs(s.price_up + s.price_down - 1.0) < 0.01) midSumWithin1c++
      }

      // Real ask-sum (the only number that matters for buy-both-sides)
      const upAsk = bestAsk(s.orderbook_up)
      const downAsk = bestAsk(s.orderbook_down)
      if (upAsk == null || downAsk == null) continue
      snapshotsWithBothBooks++

      const askSum = upAsk + downAsk
      askSums.push(askSum)
      for (const t of THRESHOLDS) {
        if (askSum < t) belowThresholds[t.toFixed(2)]++
      }
      // 2c histogram bucket, e.g. "0.98–1.00"
      const lo = Math.floor(askSum * 50) / 50
      const key = `${lo.toFixed(2)}-${(lo + 0.02).toFixed(2)}`
      histogram[key] = (histogram[key] ?? 0) + 1
    }
  }

  askSums.sort((a, b) => a - b)
  const median = askSums.length ? askSums[Math.floor(askSums.length / 2)] : 0

  return {
    marketsSampled: markets.length,
    snapshotsWithBothBooks,
    askSumSamples: askSums.length,
    belowThresholds,
    histogram,
    minAskSum: askSums.length ? askSums[0] : 0,
    medianAskSum: median,
    midSumSamples,
    midSumWithin1c,
  }
}

function pct(n: number, d: number): string {
  return d > 0 ? `${((n / d) * 100).toFixed(2)}%` : '—'
}

function printReport(stats: Stats, type: MarketType): void {
  console.log('\n' + '='.repeat(72))
  console.log(`  ASK-SUM DISTRIBUTION — BTC ${type} markets`)
  console.log('='.repeat(72))
  console.log(`  Markets sampled:           ${stats.marketsSampled}`)
  console.log(`  Snapshots w/ both books:   ${stats.snapshotsWithBothBooks}`)
  console.log(`  Min combined ask:          ${stats.minAskSum.toFixed(4)}`)
  console.log(`  Median combined ask:       ${stats.medianAskSum.toFixed(4)}`)

  console.log('\n  How often the buy-both-sides edge actually exists:')
  for (const t of THRESHOLDS) {
    const c = stats.belowThresholds[t.toFixed(2)]
    console.log(`    askSum < ${t.toFixed(2)}:   ${String(c).padStart(7)}   (${pct(c, stats.askSumSamples)} of snapshots)`)
  }

  console.log('\n  Distribution (2c buckets):')
  const keys = Object.keys(stats.histogram).sort()
  const maxCount = Math.max(1, ...Object.values(stats.histogram))
  for (const k of keys) {
    const c = stats.histogram[k]
    const bar = '█'.repeat(Math.round((c / maxCount) * 40))
    console.log(`    ${k}  ${String(c).padStart(6)}  ${bar}`)
  }

  console.log('\n  Sanity check — the mid-sum is useless:')
  console.log(`    mid-sum (price_up+price_down) within 1c of $1.00: ${pct(stats.midSumWithin1c, stats.midSumSamples)}`)
  console.log(`    → confirms display mids cluster at 1.00 and tell you nothing about real arb.`)
  console.log('\n' + '='.repeat(72) + '\n')
}

// ─── Main ──────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = parseArgs()
  if (args.help) { printHelp(); return }

  if (!args.apiKey) {
    console.error('No PolyBacktest API key. Pass --api-key <key> or set POLYBACKTEST_API_KEY.')
    console.error('Get one at https://polybacktest.com/dashboard')
    console.error('(Only orderbook snapshots reveal real ask sums — prices-history mids are useless here.)')
    process.exit(1)
  }

  console.log(`\nAsk-Sum Analyzer — market type ${args.marketType}, sampling ${args.maxMarkets} markets`)
  console.log('Discovering resolved markets...')
  const markets = await getResolvedMarkets(args.marketType, args.maxMarkets, args.apiKey)
  console.log(`  Found ${markets.length} resolved ${args.marketType} markets`)
  if (markets.length === 0) {
    console.error('No resolved markets returned — check API key or market type.')
    process.exit(1)
  }

  const snapshotsByMarket = new Map<string, PBSnapshot[]>()
  for (let i = 0; i < markets.length; i++) {
    process.stdout.write(`\r  Fetching snapshots ${i + 1}/${markets.length}...`)
    try {
      snapshotsByMarket.set(markets[i].market_id, await getSnapshots(markets[i].market_id, args.apiKey))
    } catch (err) {
      console.warn(`\n  Skipped ${markets[i].slug}: ${(err as Error).message}`)
      snapshotsByMarket.set(markets[i].market_id, [])
    }
  }
  console.log()

  const stats = analyze(markets, snapshotsByMarket)
  printReport(stats, args.marketType)

  if (args.output) {
    const outputPath = resolve(process.cwd(), args.output)
    writeFileSync(outputPath, JSON.stringify({ marketType: args.marketType, ...stats, runTimestamp: new Date().toISOString() }, null, 2))
    console.log(`Results written to ${outputPath}`)
  }
}

main().catch(err => {
  console.error('Analysis failed:', err)
  process.exit(1)
})
