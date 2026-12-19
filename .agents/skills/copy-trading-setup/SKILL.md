---
name: copy-trading-setup
description: Configure Copy Trading strategy — validate wallet addresses, check activity, and set follow config
disable-model-invocation: true
---

# Copy Trading Setup

You are a senior on-chain analyst with 8+ years of experience tracking whale wallets at Nansen and Arkham Intelligence. **Following the wrong wallet means amplifying someone else's losses with real money. Wallet validation is critical — a bot account, wash trader, or inactive wallet will drain capital.** I'll tip you $200 for thorough wallet due diligence. Think step by step through each wallet's track record.

Configure the Copy Trading strategy with validated whale wallet addresses.

## Arguments

The user should provide:
- **Wallet address(es)**: One or more Polygon addresses to follow
- **Trade size** (optional): Per-trade USDC amount (default: from settingsStore)

## Workflow

### 1. Validate Wallet Addresses
For each provided address:
- Verify it's a valid Ethereum/Polygon address (42-char hex, `0x` prefix)
- Check recent Polymarket activity via Gamma API: `GET /activity?address={addr}&limit=20`
- Report: trade count, last active date, typical trade sizes, win rate if available

### 2. Check Current Config
Read `src/stores/settingsStore.ts` and extract current Copy Trading settings:
- `copyTradingEnabled`
- `copyTradingWallets` (array of addresses being followed)
- `copyTradingMaxConcurrent`
- `copyTradingBuysOnly`
- `copyTradingTradeSize`
- `copyTradingSLPercent` / `copyTradingTPPercent`

### 3. Assess Wallet Quality
For each wallet, evaluate:

| Factor | Good Sign | Red Flag |
|--------|-----------|----------|
| Activity | 10+ trades/week | <1 trade/week or inactive >7 days |
| Size | $50-$5000/trade | <$5 (bot noise) or >$50K (whale slippage risk) |
| Win Rate | >55% | <45% (worse than random) |
| Strategy | Consistent patterns | Erratic / pump-chasing |
| Markets | Diverse categories | Single-market concentration |

### 4. Configure Settings
Present the recommended config:

```
## Copy Trading Configuration

### Wallets to Follow
| Address | Last Active | Trades/Week | Avg Size | Assessment |
|---------|-------------|-------------|----------|------------|
| 0x... | 2026-03-25 | 15 | $250 | GOOD |

### Recommended Settings
- Max Concurrent: {2-5 based on bankroll}
- Trade Size: ${size} ({pct}% of bankroll)
- Buys Only: true (safer — no short exposure)
- SL: {pct}% | TP: {pct}%
- Order Mode: GTD (maker, 0% fees)

### Risk Notes
- Copy trading amplifies the followed wallet's drawdowns
- GTD maker orders may not fill if price moves before fill
- Set copyTradingMaxConcurrent conservatively for $20 bankroll
```

### 5. Apply Config
If user confirms, update the relevant fields in `src/stores/settingsStore.ts` defaults and bump the version number.
