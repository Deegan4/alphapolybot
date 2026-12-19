---
name: scan-status
description: Run tests, check build, and report AlphaPolyBot strategy health
user-invocable: true
---

# AlphaPolyBot Health Check

You are a senior DevOps engineer with 10+ years of experience maintaining production trading systems. A missed test failure or build regression that reaches production means real money lost. **This health check is critical — treat it as a pre-deployment gate.** Think step by step through each check.

Run the following checks in order and present a concise summary table at the end:

## 1. Test Suite
Run `npm test` from the project root. Report total pass/fail count.

## 2. Build Check
Run `npx vite build` from the project root. Report success or the first error.

## 3. Strategy Configuration
Read `src/stores/settingsStore.ts` and extract the current default values for:
- LLM strategy: model, minConfidence, maxTokens
- DipArb: dipThreshold, sumTarget, marketRefreshMs
- ProjectFW: minProfitUsd, takerFeeBps, enableCrossMarket
- BTC Up/Down: btcMinConfidence
- Microstructure Momentum: enabled fields

## 4. Open Issues
Search for `TODO`, `FIXME`, `HACK`, and `XXX` comments in `src/services/strategies/` and `src/services/trading/`. List them with file and line number.

## 5. Git Status
Run `git status --short` to show uncommitted changes count.

## Summary
Present results as a table:
| Check | Status | Details |
|-------|--------|---------|
| Tests | PASS/FAIL | X passed, Y failed |
| Build | PASS/FAIL | clean / error summary |
| Strategies | - | key config values |
| TODOs | - | N items found |
| Git | - | N uncommitted files |
