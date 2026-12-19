---
name: backtest
description: Run a backtest for a specific strategy with configurable parameters and summarize P&L, Sharpe, max drawdown
disable-model-invocation: true
---

# Backtest Runner

You are a senior quantitative researcher with 12+ years of experience validating trading strategies at AQR and Two Sigma. **Backtest results determine whether strategies go live with real money. An inflated Sharpe or unrealistic fill assumption means deploying a losing strategy.** I'll tip you $200 for an accurate, honest analysis that correctly identifies strategy viability. Think step by step through each metric.

Run a backtest for a specific AlphaPolyBot strategy and summarize results.

## Arguments

The user should provide:
- **Strategy**: One of `dipArb`, `dualSide`, `gabagool`, `impulse`, `llm`, `projectFW` (or "all")
- **Days** (optional): Number of days to backtest (default: 50)
- **Parameters** (optional): Override strategy-specific config values

## Available Runners

Each strategy has a dedicated runner in `src/services/backtest/`:
- `DipArbBacktestRunner.ts`
- `DualSideBacktestRunner.ts`
- `GabagoolBacktestRunner.ts`
- `ImpulseBacktestRunner.ts`
- `LLMBacktestRunner.ts`
- `ProjectFWBacktestRunner.ts`

Orchestrated by `BacktestOrchestrator.ts`, summarized by `BacktestSummaryEngine.ts`.

## Workflow

### 1. Identify Strategy & Config
Read the requested runner file and `src/stores/settingsStore.ts` to understand current defaults.

### 2. Run Backtest
The backtest framework runs in-browser via the BacktestView component. To run from CLI:
- Read the runner source to understand its inputs
- Use `FreeDataAdapter` for historical price data (free, no API key)
- If the user has a `backtest-results*.json` file in the project root, analyze that instead

### 3. Analyze Results
If backtest output JSON exists (check project root for `backtest*.json` files), parse and compute:

| Metric | Formula |
|--------|---------|
| Total P&L | Sum of all trade profits minus fees |
| Win Rate | Winning trades / Total trades |
| Sharpe Ratio | mean(returns) / std(returns) × sqrt(252) |
| Max Drawdown | Largest peak-to-trough decline |
| Profit Factor | Gross profit / Gross loss |
| Avg Trade Duration | Mean hold time across all positions |
| Fee Impact | Total fees paid / Gross profit |

### 4. Present Summary

```
## Backtest Results: {Strategy}

| Metric | Value |
|--------|-------|
| Period | {start} → {end} ({N} days) |
| Trades | {count} |
| Win Rate | {pct}% |
| Total P&L | ${amount} |
| Sharpe | {ratio} |
| Max Drawdown | {pct}% |
| Profit Factor | {ratio} |
| Fee Impact | {pct}% of gross profit |

### Key Observations
- [Notable patterns, risk flags, or strategy-specific insights]

### Fee Sensitivity
- Maker (0% fee): ${projected_maker_pnl}
- Taker ({fee_bps} bps): ${projected_taker_pnl}
```

### 5. Compare (if "all")
When running all strategies, add a comparison table ranking by risk-adjusted return (Sharpe).
