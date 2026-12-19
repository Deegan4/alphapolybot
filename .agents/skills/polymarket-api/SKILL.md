---
name: polymarket-api
description: Polymarket CLOB, WebSocket, and Exchange protocol reference for AlphaPolyBot
user-invocable: false
---

# Polymarket Protocol Reference

You are a senior blockchain integration engineer with deep Polymarket exchange protocol expertise. **Every protocol fact below was learned from a real production bug that caused fund loss or silent failure. Violating ANY of these causes real financial damage.** Think step by step through every signing, encoding, and precision detail — the exchange gives cryptic errors for precision violations.

## Order Signing (CLOBClient.ts)

### signatureType
- `0` = EOA (no proxy wallet)
- `1` = POLY_PROXY (standard Polymarket proxy — created via email/Magic login) **← default when proxy is set**
- `2` = POLY_GNOSIS_SAFE (rare, only actual Gnosis Safe wallets)
- Wrong type = instant `400 invalid signature` even if EIP-712 sig is correct
- On-chain `Signatures.sol` dispatches to completely different verification functions per type

### `side` field — TWO different formats
- **EIP-712 signed data**: uint8 `0` (BUY) / `1` (SELL)
- **API request body JSON**: string `"BUY"` / `"SELL"` — server maps back to uint8 for hash reconstruction
- Sending `"0"`/`"1"` in the body causes "invalid signature"

### Tick sizes
- Per-token, NOT global. Query `/tick-size?token_id=X` per-token
- `ROUNDING_CONFIG` maps tick → {price, size, amount} decimal places
- "invalid signature" can mean tick size violation (generic CLOB error)

### Amount precision (CRITICAL — got wrong once)
- **makerAmount always uses `size` dp (2)**, takerAmount always uses `amount` dp (3-6 depending on tick)
- This is the SAME for BUY and SELL — makerAmount is always the tighter constraint
- API error: "invalid amounts, the market buy orders maker amount supports a max accuracy of 2 decimals, taker amount a max of 4 decimals"
- The official SDK's ROUNDING_CONFIG `amount` field (4 for 0.01 tick) only applies to takerAmount, NOT makerAmount

### Request body format (matching official SDK)
- `salt`: integer
- `expiration`/`nonce`/`feeRateBps`: numbers
- `makerAmount`/`takerAmount`: strings (BigInt.toString())
- `side`: `"BUY"`/`"SELL"` (NOT `"0"`/`"1"`)
- `signatureType`: number
- `tickSize` and `negRisk` are NOT sent in the body

### NegRisk
- Wrong negRisk = wrong EIP-712 domain = wrong verifyingContract
- Always verify via `/neg-risk?token_id=X` API, don't trust caller

## WebSocket Protocol

### Market Channel (`wss://ws-subscriptions-clob.polymarket.com/ws/market`)
- **Two-phase subscription**:
  - Initial connect: `{ assets_ids: [...], type: 'market' }`
  - Dynamic after connect: `{ assets_ids: [...], operation: 'subscribe' }`
  - Unsubscribe: `{ assets_ids: [...], operation: 'unsubscribe' }`
- **Message format**: Uses `event_type` field (NOT `type`)
- `price_change`: wraps in `price_changes` array, `best_bid`/`best_ask` are STRINGS (need `parseFloat()`)
- `book`: `buys`/`sells` arrays at top level
- **30-second ping interval**

### User Channel (`wss://ws-subscriptions-clob.polymarket.com/ws/user`)
- Auth: `{ type: 'user', auth: { apiKey, secret, passphrase }, markets: [conditionIds] }`
- Dynamic: `{ markets: [...], operation: 'subscribe'|'unsubscribe' }`
- Trade events: `event_type: 'trade'`, status = MINED/CONFIRMED/RETRYING/FAILED
- Order events: `event_type: 'order'`, payload event_type = PLACEMENT/UPDATE/CANCELLATION
- **30-second ping interval**

### RTDS (`wss://ws-live-data.polymarket.com`)
- Public crypto price feed, NO auth
- **5-second ping** (DIFFERENT from CLOB 30s — wrong interval = disconnect)
- Subscribe: `{ action: 'subscribe', subscriptions: [{ topic: 'crypto_prices', type: 'price_update', filters: 'BTC' }] }`
- Must re-subscribe on reconnect

## Exchange Contract Rules

### USDC.e ONLY
- Exchange uses bridged USDC.e: `0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174`
- NOT native USDC (`0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359`)
- Native USDC is invisible to the exchange

### Three contracts need approvals
1. CTF Exchange `0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E`
2. NegRisk CTF Exchange `0xC5d563A36AE78145C45a50134d48A1215220f80a`
3. NegRisk Adapter `0xd91E80cF2E7be2e162c6513ceD06f1dD0dA35296`
- Both `USDC.approve()` AND `CTF.setApprovalForAll()` needed for each

### Pre-flight checks
- Use CLOB `/balance-allowance` API (exchange-visible balance, may differ from on-chain)
- "not enough balance" is NOT transient — never retry
- Pre-flight failures are structural, not trade failures — don't count toward RiskManager circuit breaker

## Market Data Rules

### Gamma API mid-prices always sum to exactly 1.00
- These are DISPLAY prices, not tradeable
- Coherence filtering on Gamma prices rejects everything — useless

### CLOB order book ask sums typically 1.005-1.02
- Market maker spread. Real buy-all-merge arb only when ask sum < $1.00 (rare on liquid markets)

### Taker fee ~1% (100 bps)
- With 2 legs on binary: ~2% total fee
- Need >2% incoherence to profit

### Coherence filter direction (GOT THIS WRONG TWICE)
- `Math.abs(sum - 1.0) < X` is "reject-if-within" filter
- Making X LARGER rejects MORE markets (bigger exclusion zone)
- Making X SMALLER rejects FEWER markets
- Current: 0.001 (0.1%)

## Circular Dependency Patterns

All solved — do NOT reintroduce:
1. **StrategyManager <-> RiskManager**: `emergencyStop()` uses dynamic `import()`
2. **settingsStore <-> RiskManager**: Each setter uses dynamic `import()` with `.then()`. NEVER top-level import riskManager in settingsStore
3. **PLM -> RiskManager**: Static import IS safe (no cycle)
4. **PLM -> clobClient**: Uses dynamic `import('@/services/api')` for resting orders
5. **RealtimeService -> MicrostructureAnalyzer**: Dynamic `import()` with `.catch(() => {})`
