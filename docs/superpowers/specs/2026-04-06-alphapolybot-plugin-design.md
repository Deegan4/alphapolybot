# AlphaPolyBot Plugin Design

## Overview

Consolidate all existing Claude Code components (6 commands, 6 agents, 12 skills, 8 hooks) into a single portable plugin, then extend with new trade execution, market analysis, strategy development, and monitoring capabilities.

## Decisions

- **Structure**: Monolith plugin (all 4 capability areas in one plugin)
- **Location**: In-repo at `alphapolybot-plugin/`
- **Monitoring**: Session-start auto-check via hook + on-demand `/health`
- **Migration**: Build plugin first, verify, then remove `.claude/` originals

## Plugin Structure

```
alphapolybot-plugin/
├── .claude-plugin/
│   └── plugin.json
├── commands/
│   ├── trade.md              # (migrated) Execute trades
│   ├── scan.md               # (migrated) Scan opportunities
│   ├── analyze.md            # (migrated) Deep market analysis
│   ├── portfolio.md          # (migrated) Wallet + positions
│   ├── risk.md               # (migrated) Risk dashboard
│   ├── strategy.md           # (migrated) Strategy configs
│   ├── backtest.md           # (new) Run backtest for a strategy
│   └── health.md             # (new) On-demand full health check
├── agents/
│   ├── trading-bot-architect.md   # (migrated)
│   ├── trade-flow-reviewer.md     # (migrated)
│   ├── security-reviewer.md       # (migrated)
│   ├── market-researcher.md       # (migrated)
│   ├── fee-impact-reviewer.md     # (migrated)
│   ├── backtest-reviewer.md       # (migrated)
│   └── strategy-tester.md         # (new) Validates strategy logic + edge cases
├── skills/
│   ├── scan-status/SKILL.md       # (migrated)
│   ├── run-checks/SKILL.md        # (migrated)
│   ├── new-strategy/SKILL.md      # (migrated)
│   ├── polymarket-api/SKILL.md    # (migrated)
│   ├── trade-safety/SKILL.md      # (migrated)
│   ├── fee-calculator/SKILL.md    # (migrated)
│   ├── strategy-health/SKILL.md   # (migrated)
│   ├── scout/SKILL.md             # (migrated)
│   ├── backtest/SKILL.md          # (migrated)
│   ├── copy-trading-setup/SKILL.md # (migrated)
│   ├── deploy/SKILL.md            # (migrated)
│   ├── ci/SKILL.md                # (migrated)
│   ├── session-briefing/SKILL.md  # (new) Auto-invoked health snapshot
│   └── strategy-validator/SKILL.md # (new) Pre-deploy strategy validation
├── hooks/
│   ├── hooks.json                 # All 8 existing + session-start
│   └── scripts/
│       └── session-briefing.sh    # Fast strategy status check
└── scripts/
    └── health-check.sh            # Shared health check logic for /health command
```

## Manifest

```json
{
  "name": "alphapolybot",
  "version": "1.0.0",
  "description": "Trade execution, market analysis, strategy development, and monitoring for AlphaPolyBot",
  "author": { "name": "Deegan" },
  "license": "MIT",
  "keywords": ["polymarket", "trading", "strategies", "monitoring"]
}
```

## New Components

### Command: `/backtest`

Runs a backtest for a specified strategy using the existing `BacktestOrchestrator`. Accepts strategy name, date range, and optional params. Outputs summary stats (win rate, Sharpe, max drawdown, P&L). Leverages existing per-strategy runners in `src/services/backtest/`.

### Command: `/health`

On-demand full health check combining:
1. Wallet balance (via `useWalletStore`)
2. Open positions (via PLM)
3. Risk limit headroom (via RiskManager)
4. Strategy enable/disable status (via settingsStore)
5. Test suite pass/fail (`npm test`)
6. Build status (`npx vite build`)

Outputs a single dashboard table.

### Agent: `strategy-tester`

Validates strategy logic before enabling in production. Reads strategy source code and checks:
- Fee assumptions match order type (FOK = taker, GTD/GTC = maker 0%)
- Risk limits compatible with bankroll
- Trade sizes respect Kelly fraction
- Strategy dependencies met (e.g., DualSide needs BTC Up/Down for market discovery)
- No circular dep violations

Distinct from `backtest-reviewer` (reviews historical results) — this reviews code and config.

### Skill: `session-briefing`

Lightweight session-start skill. Parses `settingsStore.ts` to extract:
- Enabled strategies
- Bankroll config
- Risk limits

No API calls, no wallet calls, no test/build runs. Just instant code-level awareness. The `SessionStart` hook triggers a fast script; the skill provides the full reference for `/health`.

### Skill: `strategy-validator`

Pre-deploy validation. Before enabling a strategy, checks:
- Fee assumptions match order mode
- Trade size respects Kelly fraction and bankroll
- Risk limits (daily loss, consecutive failures) are compatible
- Strategy dependencies are met
- No circular dep violations introduced

## Hooks

### Migrated (8 existing, unchanged logic)

**PreToolUse:**
1. `.env`/lockfile edit block
2. Wallet/security file confirmation

**PostToolUse:**
3. ESLint on `.ts`/`.tsx` edit
4. Smart test matching (source file -> `__tests__/` runner)
5. Build on type/store/index changes
6. settingsStore version guard (>= 20)
7. Circular dep prevention (settingsStore, RiskManager)
8. Strategy file fee reminder + CLAUDE.md update reminder

### New: SessionStart

Fast Node one-liner that parses `settingsStore.ts` for enabled strategies and prints a 3-line briefing. Timeout: 10 seconds. No heavy operations (tests/build are in `/health`).

```json
{
  "SessionStart": [{
    "hooks": [{
      "type": "command",
      "command": "cd '/Volumes/SAMSUNG 1TB/alphapolybot' && node -e \"const fs=require('fs'); const s=fs.readFileSync('src/stores/settingsStore.ts','utf8'); const enabled=[]; const strategies=['btcUpDown','dualSide','gabagool','impulseSniper','liqMomentum','fadeImpulse','copyTrading']; strategies.forEach(s2=>{const m=s.match(new RegExp(s2+'Enabled.*?:\\\\s*(true|false)')); if(m&&m[1]==='true') enabled.push(s2)}); console.log('AlphaPolyBot Session Briefing'); console.log('Enabled strategies: '+enabled.join(', ')); console.log('Run /health for full dashboard');\"",
      "timeout": 10
    }]
  }]
}
```

## Migration Plan

### Phase 1: Build Plugin
Create the plugin directory at `alphapolybot-plugin/`. Copy (not move) all existing components from `.claude/`. Create new components. Git commit.

### Phase 2: Verify
Confirm plugin loads — commands register, agents appear, skills activate, hooks fire. Test a few commands end-to-end.

### Phase 3: Clean Up Originals
Remove from `.claude/`:
- `commands/` (6 files)
- `agents/` (6 files)
- `skills/` (12 directories)
- Hook entries from `settings.json` (keep the file, remove hook config)

Git commit.

### What Does NOT Move
- `CLAUDE.md` — stays at repo root
- `.claude/settings.json` — stays (hooks removed after verify)
- Memory files in `/Users/deegan4/.claude/projects/` — separate system

### Risk Mitigation
- Git commit after Phase 1 before any deletions
- Git commit after Phase 3
- `git revert` restores originals if plugin loading fails
