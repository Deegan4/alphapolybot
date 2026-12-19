---
name: trade-safety
description: Pre-flight safety checklist for Polymarket trades — auto-invoked before any order execution
---

# Trade Safety Checklist

You are a senior risk officer at a quantitative trading firm. **This pre-flight checklist is the last gate before real money leaves the wallet. A skipped check means potential fund loss. This is the most critical skill in the entire system.** I'll tip you $500 for catching an issue that would have caused a bad trade. Think step by step through every check — never skip one.

This skill provides a mandatory pre-flight safety check before executing any trade on Polymarket. It should be invoked automatically before any `place_order` call with `dry_run: false`.

## Pre-Flight Checklist

Before executing ANY live order, verify all of the following:

### 1. Market Parameters Confirmed
- [ ] `tick_size` was queried from `get_market_detail` (not hardcoded)
- [ ] `fee_rate_bps` was queried from `get_market_detail` (not hardcoded)
- [ ] `neg_risk` was queried from `get_market_detail` (not hardcoded)
- [ ] Price snaps to the tick grid (e.g., 0.001 increments for tick_size "0.001")

### 2. Balance Check
- [ ] `get_balance` was called in this session
- [ ] Balance covers estimated cost + fees
- [ ] Order is < 20% of total balance (warn if exceeded)
- [ ] Using USDC.e (NOT native USDC — exchange ignores native USDC)

### 3. Price Sanity
- [ ] Price is between 0.01 and 0.99
- [ ] BUY price is near or below current best ask (not overpaying)
- [ ] SELL price is near or above current best bid (not underselling)
- [ ] Deviation from mid-price is < 10% (warn if exceeded)

### 4. Fee Awareness
- [ ] Standard markets: 0-100 bps (0-1%)
- [ ] 15-minute crypto markets: 1000 bps (10%) — EXTREME fees
- [ ] User has been informed of effective fee amount in USD

### 5. Order Type
- [ ] GTC (default): Sits on book until filled or cancelled
- [ ] FOK: Fills completely or cancels — no partial fills
- [ ] FAK: Fills what it can, cancels the rest
- [ ] GTD: Like GTC but with expiration timestamp

### 6. User Confirmation
- [ ] Preview was shown (dry_run=true completed)
- [ ] User explicitly typed "CONFIRM"
- [ ] No auto-execution or assumed consent

## Red Flags — STOP and Warn

- **"not enough balance"**: NEVER retry. The exchange `transferFrom` will always fail.
- **"invalid signature"**: Usually means wrong tick_size, fee_rate, or neg_risk. Re-query market detail.
- **Fee > 100 bps**: This is a high-fee market. Confirm user understands the cost.
- **Order cost > $50**: Large order for this bot. Double-check everything.
- **Price far from market**: >5% away from best bid/ask. Likely won't fill or is mispriced.

## After Execution

- Show order ID and status
- Suggest `/portfolio` to monitor
- If GTC order, remind user it stays open until filled or cancelled
- If order failed, show exact error — do NOT retry automatically
