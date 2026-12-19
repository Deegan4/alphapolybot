#!/usr/bin/env node
/* eslint-env node */
/**
 * Paper test on Polymarket US crypto Up/Down markets (5m + 15m, BTC/ETH/SOL/XRP).
 *
 * Read-only: uses public market data only (no API key, never places orders). Each strategy takes at most one
 * entry per market window, filled by sweeping the live book at the moment of the signal, and holds to settlement.
 *
 * PM US runs one book per window: "Up" is the long side. Buying Up lifts the offers; buying Down hits the bids
 * at a cost of (1 - bid). Settlement is $1/$0 on CF Benchmarks BRTI; Coinbase spot is used here as the proxy.
 * Taker fee = 0.0695 × contracts × p × (1 - p) (docs.polymarket.us/fees, Tier 1: no rebates).
 *
 * With PM_US_KEY_ID / PM_US_SECRET_KEY in .env, book and settlement reads are signed and sent to api.polymarket.us,
 * which isn't held to the strict unauthenticated gateway limit (measured 30/30 at ~6 req/s), so every market refreshes
 * every ~2s instead of ~25s. Signed reads are still read-only.
 *
 * Usage: node scripts/pmus-paper-test.mjs [--minutes 45] [--stake 5] [--out report.json]
 */
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(path.join(ROOT, 'mcp-server', 'package.json'))
const { PolymarketUS } = await import(require.resolve('polymarket-us'))
require('dotenv').config({ path: path.join(ROOT, '.env'), quiet: true })
const AUTH = Boolean(process.env.PM_US_KEY_ID && process.env.PM_US_SECRET_KEY)

const arg = (name, def) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : def
}
const MINUTES = Number(arg('minutes', 45))
const STAKE = Number(arg('stake', 5))
const OUT = arg('out', path.join(ROOT, `pmus-paper-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.json`))
const TAKER_THETA = 0.0695
// Unauthenticated gateway traffic is limited to ~18 requests per ~20s (measured), far below the documented 25 req/s, so poll one
// market per tick with calls spaced ≥ 3s (8 markets → each refreshed every ~25s) and back off on any rate-limit response.
// Signed reads go to api.polymarket.us under the documented 25 req/s, so they're spaced 250ms apart instead.
const POLL_MS = AUTH ? 250 : 1250
const RATE_LIMIT_PAUSE_MS = 15_000

const ASSETS = ['btc', 'eth', 'sol', 'xrp']
const LENGTHS = [{ label: '5m', sec: 300 }, { label: '15m', sec: 900 }]

const pm = AUTH
  ? new PolymarketUS({ keyId: process.env.PM_US_KEY_ID, secretKey: process.env.PM_US_SECRET_KEY })
  : new PolymarketUS()
/** Market-data GET: signed on the api host when a key is configured, otherwise the public gateway. */
const marketGet = (slug, kind) => AUTH
  ? pm.get(`/v1/markets/${slug}/${kind}`, { authenticated: true })
  : (kind === 'book' ? pm.markets.book(slug) : pm.markets.bbo(slug))
let pmPausedUntil = 0

// Failures used to be swallowed silently; log each distinct one once so a broken request path can't hide.
const seenFailures = new Set()
function logFailure(what, e) {
  const msg = String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 120)
  if (msg === 'paused') return
  const key = `${what}:${e?.status ?? ''}:${msg}`
  if (seenFailures.has(key)) return
  seenFailures.add(key)
  log(`request failed (${what}): ${e?.status ?? ''} ${msg}`)
}

const PM_MIN_GAP_MS = AUTH ? 250 : 3000
let pmNextSlot = 0

/** Every Polymarket US call goes through here: spaced PM_MIN_GAP_MS apart, and a rate limit pauses all of them. */
async function pmCall(fn) {
  if (Date.now() < pmPausedUntil) throw new Error('paused')
  const wait = pmNextSlot - Date.now()
  pmNextSlot = Math.max(Date.now(), pmNextSlot) + PM_MIN_GAP_MS
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  try {
    return await fn()
  } catch (e) {
    const msg = String(e?.message ?? e)
    if (e?.status === 429 || /rate limit|1015|Too Many/i.test(msg)) {
      pmPausedUntil = Date.now() + RATE_LIMIT_PAUSE_MS
      log(`rate limited by Polymarket US — pausing ${RATE_LIMIT_PAUSE_MS / 1000}s`)
    }
    throw e
  }
}
const pad = (n) => String(n).padStart(2, '0')
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

function eventSlugFor(asset, len, startSec) {
  const d = new Date(startSec * 1000)
  return `${asset}-updown-${len.label}-${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}z`
}

// Market slugs carry an asset-specific prefix (cpc-btc-…, cpceth-eth-…), so resolve them from the event.
const marketSlugCache = new Map()
async function marketSlugFor(eventSlug) {
  if (marketSlugCache.has(eventSlug)) return marketSlugCache.get(eventSlug)
  const r = await pmCall(() => pm.events.retrieveBySlug(eventSlug))
  const slug = (r.event ?? r).markets?.[0]?.slug ?? null
  if (slug) marketSlugCache.set(eventSlug, slug)
  return slug
}

const levels = (arr) => (arr ?? []).map((l) => ({ px: Number(l.px?.value ?? l.price?.value ?? l.price), qty: Number(l.qty ?? l.quantity ?? 0) }))
const fee = (contracts, p) => TAKER_THETA * contracts * p * (1 - p)

// ── Spot (Coinbase, BRTI proxy) ───────────────────────────────

const spot = {}       // asset → latest price
const history = {}    // asset → [{t, v}] sampled each poll

async function pollSpot() {
  await Promise.all(ASSETS.map(async (a) => {
    try {
      const r = await fetch(`https://api.exchange.coinbase.com/products/${a.toUpperCase()}-USD/ticker`)
      const j = await r.json()
      const v = Number(j.price)
      if (!v) return
      spot[a] = v
      const h = (history[a] ??= [])
      h.push({ t: Date.now() / 1000, v })
      while (h.length && h[0].t < Date.now() / 1000 - 1800) h.shift()
    } catch { /* keep last */ }
  }))
}

async function openPrice(asset, startSec) {
  const iso = (s) => new Date(s * 1000).toISOString()
  const r = await fetch(`https://api.exchange.coinbase.com/products/${asset.toUpperCase()}-USD/candles?granularity=60&start=${iso(startSec - 60)}&end=${iso(startSec)}`)
  const rows = await r.json()
  // BRTI's open is the average of the minute before the start; approximate with that minute's (open + close) / 2.
  const m = Array.isArray(rows) ? rows.find((x) => x[0] === startSec - 60) : null
  return m ? (m[3] + m[4]) / 2 : null
}

/** Per-second variance from recent samples, scaled to the remaining time: driftless lognormal P(close ≥ open). */
function modelUp(asset, open, remainingSec) {
  const h = (history[asset] ?? []).slice(-200)
  if (h.length < 20 || !open || !spot[asset]) return null
  let s = 0, n = 0
  for (let i = 1; i < h.length; i++) {
    const dt = h[i].t - h[i - 1].t
    if (dt <= 0.5) continue
    const r = Math.log(h[i].v / h[i - 1].v)
    s += (r * r) / dt
    n++
  }
  if (n < 10 || s === 0) return null
  const sigma = Math.sqrt(s / n)
  if (remainingSec <= 0) return spot[asset] >= open ? 1 : 0
  const z = Math.log(spot[asset] / open) / (sigma * Math.sqrt(remainingSec))
  return 0.5 * erfc(-z / Math.SQRT2)
}

function erfc(x) {
  // Numerical Recipes erfc, |err| < 1.2e-7
  const z = Math.abs(x), t = 1 / (1 + 0.5 * z)
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 +
    t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))))
  return x >= 0 ? r : 2 - r
}

// ── Strategies ────────────────────────────────────────────────
// Each returns { side: 'up'|'down', reason } or null. Evaluated every poll; first signal per window wins.

const STRATEGIES = {
  /** Taker when the vol model disagrees with the book by ≥ 8¢ after fees. Mid-window only. */
  model_edge: ({ elapsed, remaining, p, upAsk, downAsk }) => {
    if (p == null || elapsed < 30 || remaining < 45) return null
    if (upAsk != null && p - upAsk - fee(1, upAsk) >= 0.08) return { side: 'up', reason: `model ${(p * 100).toFixed(0)}% vs ask ${upAsk}` }
    if (downAsk != null && (1 - p) - downAsk - fee(1, downAsk) >= 0.08) return { side: 'down', reason: `model ${((1 - p) * 100).toFixed(0)}% vs ask ${downAsk.toFixed(2)}` }
    return null
  },
  /** Last minute: buy a 80–95¢ favorite only when spot strongly agrees (model ≥ 93%). */
  late_favorite: ({ remaining, p, upAsk, downAsk }) => {
    if (p == null || remaining > 60 || remaining < 8) return null
    if (upAsk != null && upAsk >= 0.8 && upAsk <= 0.95 && p >= 0.93) return { side: 'up', reason: `fav up @${upAsk}, model ${(p * 100).toFixed(0)}%` }
    if (downAsk != null && downAsk >= 0.8 && downAsk <= 0.95 && 1 - p >= 0.93) return { side: 'down', reason: `fav down @${downAsk.toFixed(2)}, model ${((1 - p) * 100).toFixed(0)}%` }
    return null
  },
  /** Early momentum: after the first fifth of the window, follow a move from open while the side is still ≤ 65¢. */
  early_momentum: ({ len, elapsed, open, s, upAsk, downAsk }) => {
    if (!open || !s || elapsed < len.sec * 0.2 || elapsed > len.sec * 0.4) return null
    const move = (s - open) / open
    const thresh = len.sec === 300 ? 0.0006 : 0.001
    if (move >= thresh && upAsk != null && upAsk <= 0.65) return { side: 'up', reason: `+${(move * 100).toFixed(3)}% @${upAsk}` }
    if (move <= -thresh && downAsk != null && downAsk <= 0.65) return { side: 'down', reason: `${(move * 100).toFixed(3)}% @${downAsk.toFixed(2)}` }
    return null
  },
}

// ── Engine ────────────────────────────────────────────────────

const windows = new Map()   // slug → { asset, len, startSec, endSec, open, entered:Set, ...}
const trades = []

function fillBuy(book, side, stake) {
  // Up: walk offers ascending. Down: walk bids descending, each at price (1 - bid).
  const ladder = side === 'up'
    ? book.offers.map((l) => ({ px: l.px, qty: l.qty }))
    : book.bids.map((l) => ({ px: +(1 - l.px).toFixed(4), qty: l.qty }))
  let cash = stake, contracts = 0, cost = 0
  for (const l of ladder) {
    if (cash <= 0) break
    if (l.px > ladder[0].px + 0.02) break // max 2¢ slippage
    const take = Math.min(l.qty, cash / l.px)
    contracts += take
    cost += take * l.px
    cash -= take * l.px
  }
  if (contracts < 1) return null
  const avg = cost / contracts
  return { contracts, cost, avg, fee: fee(contracts, avg) }
}

const KEYS = LENGTHS.flatMap((len) => ASSETS.map((asset) => ({ asset, len })))
let cursor = 0

async function tick() {
  const now = Date.now() / 1000
  await pollSpot()

  if (Date.now() < pmPausedUntil) return
  {
    {
      const { asset, len } = KEYS[cursor++ % KEYS.length]
      const startSec = Math.floor(now / len.sec) * len.sec
      let slug
      try { slug = await marketSlugFor(eventSlugFor(asset, len, startSec)) } catch { return }
      if (!slug) return
      let w = windows.get(slug)
      if (!w) {
        w = { slug, asset, len: len.label, lenSec: len.sec, startSec, endSec: startSec + len.sec, open: null, entered: new Set(), joinedAt: now }
        windows.set(slug, w)
      }
      if (w.open == null && now - startSec > 3) w.open = await openPrice(asset, startSec).catch(() => null)

      let md
      try {
        const b = await pmCall(() => marketGet(slug, 'book'))
        md = b.marketData ?? b
      } catch (e) {
        logFailure('book', e)
        return
      }
      if (md.state !== 'MARKET_STATE_OPEN') return
      const book = {
        bids: levels(md.bids).sort((a, b) => b.px - a.px),
        offers: levels(md.offers).sort((a, b) => a.px - b.px),
      }
      const upAsk = book.offers[0]?.px ?? null
      const downAsk = book.bids[0] ? +(1 - book.bids[0].px).toFixed(4) : null
      const elapsed = now - startSec
      const remaining = w.endSec - now
      const p = modelUp(asset, w.open, remaining)
      w.lastMid = upAsk != null && book.bids[0] ? (upAsk + book.bids[0].px) / 2 : w.lastMid

      for (const [name, fn] of Object.entries(STRATEGIES)) {
        if (w.entered.has(name)) continue
        // Only trade windows we watched from (near) the start, so the open price is trustworthy.
        if (w.joinedAt - startSec > 45 && name !== 'late_favorite') continue
        const sig = fn({ len, elapsed, remaining, p, upAsk, downAsk, open: w.open, s: spot[asset] })
        if (!sig) continue
        const fill = fillBuy(book, sig.side, STAKE)
        if (!fill) continue
        w.entered.add(name)
        const t = { strategy: name, slug, asset, len: len.label, side: sig.side, reason: sig.reason, at: Math.round(elapsed), ...fill, model: p, settled: false }
        trades.push(t)
        log(`PAPER BUY ${name.padEnd(14)} ${asset.toUpperCase()} ${len.label.padEnd(3)} ${sig.side.toUpperCase().padEnd(4)} ${fill.contracts.toFixed(1)} @ ${fill.avg.toFixed(3)}  fee $${fill.fee.toFixed(3)}  (${sig.reason})`)
      }
    }
  }
  // Settle at most one position per tick to keep request volume flat.
  await settle(1)
}

async function settle(max = Infinity) {
  const now = Date.now() / 1000
  const due = trades.filter((x) => !x.settled && now >= windows.get(x.slug).endSec + 20).slice(0, max)
  for (const t of due) {
    try {
      const b = await pmCall(() => marketGet(t.slug, 'bbo'))
      const md = b.marketData ?? b
      const sp = md.settlementPx?.value
      if (sp == null) continue
      const upWon = Number(sp) >= 0.5
      const won = (t.side === 'up') === upWon
      t.settled = true
      t.won = won
      t.pnl = (won ? t.contracts : 0) - t.cost - t.fee
      log(`SETTLED ${t.strategy.padEnd(14)} ${t.asset.toUpperCase()} ${t.len.padEnd(3)} ${t.side.toUpperCase().padEnd(4)} ${won ? 'WIN ' : 'LOSS'} ${t.pnl >= 0 ? '+' : ''}$${t.pnl.toFixed(2)}`)
    } catch { /* retry next tick */ }
  }
}

function summarize() {
  const done = trades.filter((t) => t.settled)
  const group = (key) => {
    const out = {}
    for (const t of done) {
      const k = key(t)
      const g = (out[k] ??= { trades: 0, wins: 0, staked: 0, fees: 0, pnl: 0 })
      g.trades++
      g.wins += t.won ? 1 : 0
      g.staked += t.cost
      g.fees += t.fee
      g.pnl += t.pnl
    }
    for (const g of Object.values(out)) {
      g.winRate = g.trades ? g.wins / g.trades : 0
      g.roi = g.staked ? g.pnl / g.staked : 0
    }
    return out
  }
  return {
    startedAt: new Date(started).toISOString(),
    minutes: MINUTES,
    stakePerTrade: STAKE,
    windowsObserved: windows.size,
    tradesOpened: trades.length,
    tradesSettled: done.length,
    byStrategy: group((t) => t.strategy),
    byStrategyAndLength: group((t) => `${t.strategy} ${t.len}`),
    byAsset: group((t) => t.asset),
    total: group(() => 'all').all ?? null,
    trades,
  }
}

const started = Date.now()
const deadline = started + MINUTES * 60_000
log(`Paper test: ${MINUTES} min, $${STAKE}/trade, ${AUTH ? 'signed reads (fast)' : 'public gateway (slow)'}, strategies: ${Object.keys(STRATEGIES).join(', ')}`)

while (Date.now() < deadline) {
  const t0 = Date.now()
  try { await tick() } catch (e) { log('tick error', e.message) }
  await new Promise((r) => setTimeout(r, Math.max(0, POLL_MS - (Date.now() - t0))))
}

// Let open positions settle (15m windows can need up to ~16 min).
const settleDeadline = Date.now() + 17 * 60_000
log('Entry window closed; waiting for open positions to settle…')
while (trades.some((t) => !t.settled) && Date.now() < settleDeadline) {
  await settle(3)
  await new Promise((r) => setTimeout(r, 10_000))
}

const report = summarize()
writeFileSync(OUT, JSON.stringify(report, null, 2))
log(`Report written: ${OUT}`)
console.log(JSON.stringify({ total: report.total, byStrategy: report.byStrategy }, null, 2))
