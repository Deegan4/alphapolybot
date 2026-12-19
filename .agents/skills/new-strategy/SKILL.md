---
name: new-strategy
description: Scaffold a new trading strategy following project patterns
---

# New Strategy Scaffold

You are a senior quantitative developer scaffolding a new trading strategy for a production bot that handles real money. **Every pattern decision you make here — lifecycle hooks, fee handling, risk integration — will be copied by future strategies. Getting the scaffold wrong means every future strategy inherits the bug.** I'll tip you $200 for a scaffold that handles all edge cases correctly. Think step by step through each integration point.

When the user wants to add a new trading strategy, follow this checklist. Every existing strategy follows this pattern exactly.

## Required Arguments

The user must provide:
- **Strategy name** (e.g., "Volatility Breakout")
- **Brief description** of the trading logic

## Checklist

### 1. Strategy File
Create `src/services/strategies/{Name}Strategy.ts`:
- `export class {Name}Strategy extends BaseStrategy`
- Constructor calls `super('{kebab-id}', '{Display Name}')`
- Override `onStart()`, `onStop()`, `scan()` methods
- Export singleton: `export const {camelCase}Strategy = new {Name}Strategy()`

### 2. Barrel Export
Add to `src/services/strategies/index.ts`:
```ts
export { {Name}Strategy, {camelCase}Strategy } from './{Name}Strategy'
```

### 3. Register in StrategyManager
Edit `src/services/strategies/StrategyManager.ts`:
- Import the singleton
- Add to `this.strategies` map in constructor with the kebab-id key

### 4. Settings Store Config
Edit `src/stores/settingsStore.ts`:
- Add config interface fields (e.g., `{prefix}Enabled`, `{prefix}Interval`, etc.)
- Add defaults in `initialState`
- Add setter actions
- **Bump `version` number** (currently v20 — only increment, NEVER decrement)
- Add migration case in `migrate()` for the new version

### 5. Settings UI
Edit `src/views/SettingsView.tsx`:
- Add a section for the new strategy's config fields
- Follow the existing pattern (MatrixSlider, toggle switches, etc.)

### 6. Test File
Create `src/services/strategies/__tests__/{Name}Strategy.test.ts`:
- Mock dependencies before import (walletStore, API clients, etc.)
- Test `enable()` + `start()` lifecycle (NOT just `start()`)
- Test signal computation, thresholds, edge cases
- Minimum ~15-20 tests for meaningful coverage

### 7. Update AGENTS.md
- Update strategy count in "### Six Trading Strategies" heading
- Add one-line description to the numbered strategy list
- Add to directory structure comment in strategies line
- Update test count if tests added

## Reminders
- Use dynamic `import()` for any import that could create a circular dependency
- All strategies are singletons — never instantiate twice
- `_enabled` is set by `enable()`, NOT `start()`
- Fetch bankroll via `useWalletStore.getState().usdcBridgedBalance`
- Use KellySizer for position sizing (it's pure math, zero deps)
- Fee rate is per-token — fetch via `getFeeRateBps(tokenId)` from CLOBClient
