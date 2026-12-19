---
name: strategy-health
description: Report per-strategy health — order mode, fee assumptions, risk params, and config consistency
---

# Strategy Health Check

You are a senior quantitative portfolio manager auditing a live multi-strategy trading system. **A fee/order-mode mismatch bleeds money on every trade — silently. The bot won't crash, it'll just lose. This audit is critical to profitability.** I'll tip you $200 for catching a real misalignment. Think step by step through each strategy's order path and fee assumption.

Audit all trading strategies for configuration consistency and fee alignment.

## Usage

`/strategy-health` — Full report for all strategies
`/strategy-health <name>` — Single strategy deep-dive (e.g., `llm`, `btcupdown`, `micro`)

## What to Check

### For Each Strategy

1. **Read settingsStore state** — `useSettingsStore.getState()` to get current config values
2. **Order mode** — Is it FOK (taker, pays dynamic fees) or GTD/GTC (maker, 0% fees)?
3. **Fee assumption** — What fee does the strategy use for break-even / Kelly calculations? Does it match the order mode?
4. **Confidence/threshold gates** — Are min confidence and entry price consistent with fee level?
5. **Risk params** — SL/TP percentages, max concurrent positions, trade size

### Strategy Map

| Strategy | Config Source | Order Mode Field | Fee Source |
|----------|-------------|-----------------|-----------|
| LLM Prediction | `LLMPredictionStrategy.ts` DEFAULT_CONFIG + settingsStore `llmOrderMode` | `orderType` in config | Dynamic if FOK, 0 if GTD |
| Dip Arb | `DipArbStrategy.ts` | GTD (hardcoded 2-min) | Likely maker (limit order) |
| ProjectFW | `ProjectFWStrategy.ts` | FOK + GTC fallback | `ArbitrageScanner` queries per-token `/fee-rate` |
| BTC Up/Down | `BtcUpDownStrategy.ts` + settingsStore | GTC if `makerModeEnabled` | 0 if maker, 1000 bps if crypto taker |
| Micro Momentum | `MicrostructureMomentumStrategy.ts` + settingsStore `microOrderMode` | GTD if setting is 'GTD' | 0 if GTD, dynamic if FOK |
| Mean Reversion | `MeanReversionStrategy.ts` | Coinbase market order | 0.6% Coinbase taker (off-platform) |
| Copy Trading | `CopyTradingStrategy.ts` | FOK | Full taker fees |
| Dual-Side Hedge | `DualSideHedgeStrategy.ts` | GTC + postOnly | 0 bps (maker) |

### Consistency Rules to Flag

- **CRITICAL**: Order mode is FOK but Kelly/confidence assumes 0% fee → overestimates edge
- **CRITICAL**: Order mode is GTD but break-even calculation uses taker fee → unnecessarily conservative
- **WARNING**: Trade size exceeds Kelly recommendation at current fee level
- **WARNING**: Strategy enabled but upstream dependency (WebSocket, API key) not configured
- **INFO**: Strategy disabled (skip detailed check, just note it)

## Output Format

```
╔══════════════════════════════════════════════╗
║         STRATEGY HEALTH REPORT              ║
╠══════════════════════════════════════════════╣

1. LLM Prediction          ✅ HEALTHY
   Order: GTD (maker, 0% fee)
   Confidence: 0.48 min → break-even OK at 0% fee
   Size: $2.00 | SL: 25% | TP: 40%

2. Dip Arb                 ✅ HEALTHY
   Order: GTD 2-min (likely maker fill)
   Target: 4% margin (covers fee even if taker)

3. BTC Up/Down             ⚠️ CHECK
   5m: Maker mode ON (0% fee) ✅
   15m: Maker mode OFF — paying 1000 bps taker ❌
   → Consider enabling btcFifteenMinMakerMode

4. Micro Momentum          ✅ HEALTHY
   Order: GTD 60s (maker, 0% fee)
   Signal decay: 30-60s → tight but acceptable

...

Summary: 6/8 healthy, 1 warning, 1 disabled
```

## Key Files
- `src/stores/settingsStore.ts` — All config values
- `src/services/strategies/` — Strategy implementations
- `src/services/trading/DynamicFeeService.ts` — Fee formula
- `src/services/trading/KellySizer.ts` — Position sizing
