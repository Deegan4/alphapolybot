# The "Buy Both Sides, Collect $1" Pitch — Reality Check

> Internal reference. Whenever a "buy YES + NO under 100c = guaranteed profit, 86%
> win rate" pitch resurfaces (TycheTerminal, Tyche Terminal, and clones), read this
> instead of re-evaluating from scratch.

## The claim

> Buy YES and NO on the same market at once. If both fill under 100c total, you
> collect 100c no matter what happens. Ran it 52 times: 45 wins, 7 losses, 86% hit
> rate. The 7 losses only happen when one leg fills and the other doesn't — a stop
> loss handles it.

## Why it's dishonest (not wrong — dishonest)

The math is real. The *framing* hides the only thing that matters.

1. **A true arb has no "hit rate."** If YES+NO both fill under $1.00 and you hold to
   resolution, the winning side pays $1.00 — you win 100% of the time. So a quoted
   **86% win rate is an admission that this is NOT a guaranteed arb.** It's a
   directional strategy with a 14% loss tail. You cannot have "guaranteed profit"
   and "86%" in the same breath. The 86% *is* the tell.

2. **The losses are the strategy, not a footnote.** "Losses only happen when one leg
   fills and the other doesn't" = the **unpaired-exposure problem**. One filled leg +
   a moved market = naked directional position. "A stop loss handles it" is backwards:
   a stop loss **locks in** the directional loss — it does not restore the hedge.
   This codebase has a whole service for this exact failure mode
   (`HyperliquidHedgeService`).

3. **The precondition essentially never exists on liquid markets.** YES 20c + NO 20c
   = 40c implies a 60c gap. On a real binary heading to resolution, the combined
   *best ask* sits ~$1.005–1.02 (market-maker spread). It only dips below $1.00 when
   the market is illiquid or already resolving one way — i.e. precisely when the
   second leg won't fill. See `CLAUDE.md` → Market Data.

4. **n=52 is noise**, not a backtest. Our own synthetic set is 1740+ pairs and we
   still treat the both-sides Fade Impulse strategy as *unvalidated*.

5. **"Nobody is running this, that's why the gaps are still there"** is the oldest
   tell in trading. Persistent guaranteed money does not sit unclaimed; market makers
   close sub-$1.00 ask sums in milliseconds. Named product + "it automates it for
   you" = affiliate/shill structure.

## What the honest version looks like (already built here)

- **Gabagool Accumulator** — maker-only (0% fees), accumulates YES+NO until the pair
  cost is genuinely < $1.00, then merges for a *real* $1.00. Guaranteed profit, but
  opportunities are rare and capital sits idle. This is the truthful form of the pitch.
- **Dual-Side Hedge 5m arb** and **Fade Impulse** — both-sides + resolution hold, no
  directional risk *only when both legs fill*. Fade Impulse is OFF by default pending
  live validation precisely because of the unpaired-leg tail.

## How to measure it yourself (instrumentation added this session)

- **`scripts/analyze-ask-sum.ts`** — pulls real BTC orderbook snapshots and reports
  how often the combined best ask actually dips below 1.00 / 0.98 / 0.96. Run it
  before believing "the gaps are still there." (Uses orderbook asks, not prices-
  history mids — mids sum to ~1.00 by construction and prove nothing.)
- **`FadeImpulseBacktestRunner.unpairedFillStats`** — quantifies the naked-leg loss
  tail (`unpairedRate`, `unpairedPnl`): the real "7 losses."
- **`GabagoolStrategy.getOpportunityStats()`** — `subMarginRate` = how often the
  market actually presents a profitable merge edge. Turns "opportunities are rare"
  into a measured number. Note `subDollar` ≫ `subMargin`: sitting just under $1.00
  is common, but clearing the profit margin after the spread is not.

## One-line summary

The trade is real; the "guaranteed 86%" is a contradiction in terms. The edge is
gated entirely by both legs filling under your margin, which is rare on anything
liquid — and the advertised "stop loss" turns the unpaired-leg case from a missed
arb into a realized directional loss.
</content>
