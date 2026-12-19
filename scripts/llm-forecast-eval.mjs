#!/usr/bin/env node
// Does the local LLM forecast better than the Polymarket price?
//
// For recently RESOLVED yes/no markets it takes the YES price 24h before the
// close, asks the model for P(yes) as of that moment (once without the price,
// once with it), and scores both against what actually happened.
// A model only has a tradeable edge if its Brier score beats the market's.
//
//   node scripts/llm-forecast-eval.mjs --model plutus --n 40 --out results.json
//
// Read-only: public Gamma/CLOB endpoints and the local Ollama. Places no orders.

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]])
    return acc
  }, []),
)
const MODEL = args.model ?? 'plutus'
const N = Number(args.n ?? 40)
const OUT = args.out
const HOURS_BEFORE = Number(args.hours ?? 24)
const EDGE = Number(args.edge ?? 0.1)
const OLLAMA = args.ollama ?? 'http://localhost:11434'
const GAMMA = 'https://gamma-api.polymarket.com'
const CLOB = 'https://clob.polymarket.com'

const getJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!r.ok) throw new Error(`${r.status} ${url}`)
  return r.json()
}

async function resolvedMarkets(wanted) {
  const out = []
  const perSlug = new Map()
  for (let offset = 0; out.length < wanted && offset < 6000; offset += 500) {
    // Gamma rejects deep offsets with 422; stop paging and score what we have.
    const page = await getJson(
      `${GAMMA}/markets?closed=true&limit=500&offset=${offset}&order=endDate&ascending=false` +
        `&volume_num_min=20000&end_date_max=${new Date(Date.now() - 86_400_000).toISOString()}`,
    ).catch(() => [])
    if (!page.length) break
    for (const m of page) {
      let outcomes, prices, tokens
      try {
        outcomes = JSON.parse(m.outcomes)
        prices = JSON.parse(m.outcomePrices).map(Number)
        tokens = JSON.parse(m.clobTokenIds)
      } catch {
        continue
      }
      if (outcomes.join('|') !== 'Yes|No') continue
      if (!(prices[0] === 1 || prices[0] === 0)) continue
      // Up/Down and price-threshold crypto windows are the mechanical strategies' job.
      if (/up or down|above \$|below \$|price of/i.test(m.question)) continue
      // One market per event family, so 30 strikes of one question don't dominate.
      const family = (m.events?.[0]?.slug ?? m.slug ?? m.question).replace(/[-\d.]+$/, '')
      const seen = perSlug.get(family) ?? 0
      if (seen >= 2) continue
      perSlug.set(family, seen + 1)
      const closeTs = Math.floor(new Date(m.closedTime?.replace(' ', 'T').replace('+00', 'Z') ?? m.endDate).getTime() / 1000)
      if (!Number.isFinite(closeTs)) continue
      out.push({ question: m.question, description: m.description ?? '', yesToken: tokens[0], closeTs, yesWon: prices[0] === 1 })
      if (out.length >= wanted) break
    }
  }
  return out
}

async function priceBefore(token, closeTs) {
  const at = closeTs - HOURS_BEFORE * 3600
  const d = await getJson(`${CLOB}/prices-history?market=${token}&startTs=${at - 6 * 3600}&endTs=${at}&fidelity=10`)
  const h = d.history ?? []
  return h.length ? { p: h[h.length - 1].p, t: h[h.length - 1].t } : null
}

async function ask(market, asOf, price) {
  const today = new Date(asOf * 1000).toISOString().slice(0, 10)
  const prompt =
    `Today is ${today}. Estimate the probability that this prediction market resolves YES.\n\n` +
    `Question: ${market.question}\n` +
    `Resolution rules: ${market.description.slice(0, 700)}\n` +
    (price == null ? '' : `Current market price of YES: ${price.toFixed(2)}\n`) +
    `\nReply with JSON only: {"probability": <number between 0 and 1>, "reasoning": "<one sentence>"}`
  const r = await fetch(`${OLLAMA}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      stream: false,
      format: 'json',
      think: false,
      options: { temperature: 0, num_predict: 200 },
      messages: [
        { role: 'system', content: 'Market analyst. JSON only.' },
        { role: 'user', content: prompt },
      ],
    }),
    signal: AbortSignal.timeout(180_000),
  })
  if (!r.ok) throw new Error(`ollama ${r.status}: ${(await r.text()).slice(0, 200)}`)
  const text = (await r.json()).message?.content ?? ''
  const p = Number(JSON.parse(text).probability)
  if (!(p >= 0 && p <= 1)) throw new Error(`bad probability: ${text.slice(0, 120)}`)
  return p
}

const brier = (rows, key) => rows.reduce((s, r) => s + (r[key] - (r.yesWon ? 1 : 0)) ** 2, 0) / rows.length

// $1 on whichever side the model thinks is underpriced by at least EDGE, held
// to resolution at the quoted price. No spread and no fees: this flatters the model.
function pnl(rows, key) {
  let total = 0
  let bets = 0
  let wins = 0
  for (const r of rows) {
    const diff = r[key] - r.market
    if (Math.abs(diff) < EDGE) continue
    const buyYes = diff > 0
    const cost = buyYes ? r.market : 1 - r.market
    const won = buyYes === r.yesWon
    total += won ? 1 / cost - 1 : -1
    bets += 1
    wins += won ? 1 : 0
  }
  return { bets, wins, pnlUsd: Number(total.toFixed(2)) }
}

const candidates = await resolvedMarkets(N * 4)
const rows = []
for (const m of candidates) {
  if (rows.length >= N) break
  try {
    const before = await priceBefore(m.yesToken, m.closeTs)
    if (!before || before.p < 0.08 || before.p > 0.92) continue // already decided: nothing to forecast
    const blind = await ask(m, before.t, null)
    const informed = await ask(m, before.t, before.p)
    rows.push({ question: m.question, market: before.p, blind, informed, yesWon: m.yesWon })
    console.error(`${rows.length}/${N} mkt=${before.p.toFixed(2)} blind=${blind.toFixed(2)} informed=${informed.toFixed(2)} yes=${m.yesWon} | ${m.question.slice(0, 60)}`)
  } catch (e) {
    console.error(`skip: ${String(e.message ?? e).slice(0, 120)}`)
  }
}

if (!rows.length) {
  console.error('No markets scored.')
  process.exit(1)
}
const summary = {
  model: MODEL,
  markets: rows.length,
  hoursBeforeClose: HOURS_BEFORE,
  brier: {
    market: Number(brier(rows, 'market').toFixed(4)),
    llmBlind: Number(brier(rows, 'blind').toFixed(4)),
    llmInformed: Number(brier(rows, 'informed').toFixed(4)),
    alwaysHalf: 0.25,
  },
  simulatedTrades: { edge: EDGE, blind: pnl(rows, 'blind'), informed: pnl(rows, 'informed') },
}
console.log(JSON.stringify(summary, null, 2))
if (OUT) (await import('node:fs')).writeFileSync(OUT, JSON.stringify({ summary, rows }, null, 2))
