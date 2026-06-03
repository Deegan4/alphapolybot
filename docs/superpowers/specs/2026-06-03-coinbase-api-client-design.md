# Coinbase Advanced Trade API Client — Design

**Date:** 2026-06-03
**Status:** Approved
**Author:** Session 30

## Goal

Add a `CoinbaseClient` for the Coinbase **Advanced Trade** API covering:

- Public market data (price, order book, candles)
- Authenticated account reads (balances, orders)
- Full order lifecycle (place / cancel / get)

The client is built and **unit-tested in isolation**. It is **NOT wired into any
strategy, PriceOracleService, cross-exchange gate, or RiskManager** in this pass.
Real-money order routing on a second exchange must be validated standalone before
anything calls it.

## Why this scope

The CryptoComClient is the existing template for an exchange data client (public
market data, used as a price fallback + cross-exchange source). Coinbase fills the
same niche but with **authenticated trading** added. Because order placement moves
real money on a *second* exchange, the capability is built but left unwired — the
strategy/execution integration is a deliberate follow-up.

## Authentication

Coinbase Advanced Trade uses **CDP API keys**: an EC (ECDSA P-256) private key plus
a key name. Every request requires a freshly-signed short-lived **ES256 JWT** in the
`Authorization: Bearer <jwt>` header.

- **Credential storage:** `coinbaseApiKeyName` + `coinbaseApiPrivateKey` added to
  `settingsStore`, **NOT persisted** to localStorage — exactly like
  `moondevApiKey` / `relayerApiKey` / `prefApiKey`. Entered in Settings → API Keys
  each session. (Secrets must never persist in plain-text localStorage or land in
  env/source — project rule.)
- **JWT signing:** the `jose` library (tiny, tree-shakeable, Web Crypto backed) —
  industry standard for in-browser ES256. ethers.js cannot sign ES256.

### JWT claims (per request)

| Claim | Value |
|-------|-------|
| `sub` | API key name |
| `iss` | `"cdp"` |
| `nbf` | now |
| `exp` | now + 120s |
| `uri` | `"{METHOD} api.coinbase.com{path}"` |

Signed with the imported EC private key, `alg=ES256`. A random `nonce` goes in the
JWT header.

Credentials are read from `settingsStore.getState()` at call time (synchronous
Zustand read — the established pattern in service code). If no key is configured,
**authenticated methods throw a clear error**; public methods still work.

## Architecture

### New files

- `src/services/api/CoinbaseAuth.ts` — isolated ES256 JWT signer. Single job:
  `buildAuthHeader(method, path) → { Authorization: string }`. Separate from the
  client so signing is independently testable and the client stays readable.
- `src/services/api/CoinbaseClient.ts` — extends `BaseApiClient`, mirrors
  `CryptoComClient` structure: typed response interfaces, symbol→product mapping,
  raw→typed parse helpers, singleton export.
- `src/services/api/__tests__/CoinbaseAuth.test.ts`
- `src/services/api/__tests__/CoinbaseClient.test.ts`

### Modified files

- `src/services/api/index.ts` — barrel exports (class, singleton, types).
- `src/stores/settingsStore.ts` — **v71 → v72**. Add non-persisted
  `coinbaseApiKeyName` + `coinbaseApiPrivateKey` + setters; migration defaults `''`;
  excluded from `partialize`.
- `vite.config.ts` — add `/api/coinbase` → `https://api.coinbase.com` dev proxy.
- `package.json` — add `jose`.
- `.env.example` — document optional `VITE_COINBASE_API_URL` override (URL only,
  never the key/secret).

## Client surface (`CoinbaseClient`)

Base path: `/api/v3/brokerage`. Symbol map: `BTC→BTC-USD`, `ETH→ETH-USD`,
`SOL→SOL-USD`, `XRP→XRP-USD`.

### Public (no auth)

- `getProduct(symbolOrProduct)` → product info (price, 24h stats)
- `getBestBidAsk(symbolOrProduct)` → best bid/ask
- `getProductBook(symbolOrProduct, limit?)` → order book snapshot
- `getCandles(symbolOrProduct, granularity, start?, end?)` → OHLCV
- `getPrice(symbol)` → mid price (so it can slot into PriceOracleService later)

Public endpoints live under `/market/*` (e.g. `/market/products/{id}`) and require
no JWT.

### Authenticated reads

- `getAccounts()` → wallet balances
- `listOrders(params?)` → order history
- `getOrder(orderId)` → single order

### Trading

- `placeOrder({ productId, side, type, size | quoteSize, limitPrice?, postOnly? })`
  → `{ success, orderId?, failureReason? }`. Generates a `client_order_id`
  (idempotency key) per call.
- `cancelOrders(orderIds)` → per-order success results.

All trading/read methods sign via `CoinbaseAuth` and pre-flight-check for
credentials.

## Error handling

- Reuses `BaseApiClient`'s interceptor. **401/403 are not retried** — auth failures
  are structural (matches the existing "never retry auth" rule).
- Authenticated methods guard for credentials **before** signing and throw early
  (`"Coinbase API key not configured"`) rather than firing an unsigned request.
- `client_order_id` provides idempotency so a retried/duplicated place does not
  double-fill.

## Testing

- **CoinbaseAuth:** generate a test EC P-256 key, sign a JWT, decode header/payload,
  assert `alg=ES256`, `sub`, `iss="cdp"`, `uri` format, and expiry window. Assert
  "no key configured → throws".
- **CoinbaseClient:** mock axios. Assert correct path/params per method, raw→typed
  parsing (string→number), symbol→product mapping, and that authenticated methods
  throw without credentials. Mock `CoinbaseAuth` so the client tests don't depend on
  real signing.
- Target ~25–30 new tests. `npm test` and `npx vite build` stay green.

## Out of scope (deliberate)

- PriceOracleService fallback integration
- Cross-exchange price gate hookup
- Strategy / execution / RiskManager wiring
- WebSocket streaming (REST only this pass)

These are follow-ups once the client is proven live.
