# Coinbase Advanced Trade API Client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a fully unit-tested `CoinbaseClient` for the Coinbase Advanced Trade API (public market data + authenticated account reads + order lifecycle), with ES256 JWT auth, left unwired from strategies.

**Architecture:** A small isolated `CoinbaseAuth` module signs a per-request ES256 JWT via `jose` from CDP credentials held (non-persisted) in `settingsStore`. `CoinbaseClient` extends the existing `BaseApiClient` (axios + rate limit + retry + auth-aware error handling), mirroring `CryptoComClient`'s structure. No strategy/PriceOracle/RiskManager wiring this pass.

**Tech Stack:** TypeScript, Vite, axios (via BaseApiClient), `jose` (ES256 JWT), Zustand (settingsStore), Vitest.

**Reference spec:** `docs/superpowers/specs/2026-06-03-coinbase-api-client-design.md`

---

## File Structure

- **Create** `src/services/api/CoinbaseAuth.ts` — ES256 JWT signer. Reads CDP creds from settingsStore at call time; exposes `buildAuthHeader(method, requestPath)`.
- **Create** `src/services/api/CoinbaseClient.ts` — extends `BaseApiClient`. Public + authenticated + trading methods. Singleton export.
- **Create** `src/services/api/__tests__/CoinbaseAuth.test.ts`
- **Create** `src/services/api/__tests__/CoinbaseClient.test.ts`
- **Modify** `src/stores/settingsStore.ts` — v71→v72, add `coinbaseApiKeyName` + `coinbaseApiPrivateKey` (non-persisted) + setters + migration.
- **Modify** `src/services/api/index.ts` — barrel exports.
- **Modify** `vite.config.ts` — `/api/coinbase` dev proxy.
- **Modify** `package.json` / lockfile — add `jose`.
- **Modify** `.env.example` — document `VITE_COINBASE_API_URL`.

---

## Task 0: Install `jose`

**Files:** `package.json`, `package-lock.json`

- [ ] **Step 1: Install**

```bash
npm install jose
```

- [ ] **Step 2: Verify**

Run: `node -e "console.log(require('jose/package.json').version)"`
Expected: a version string (e.g. `5.x.x` or `6.x.x`), no error.

- [ ] **Step 3: Commit**

```bash
git add package.json package-lock.json
git commit -m "chore: add jose for Coinbase ES256 JWT signing"
```

---

## Task 1: settingsStore — Coinbase credential fields (v71→v72)

**Files:**
- Modify: `src/stores/settingsStore.ts`
- Test: `src/stores/__tests__/settingsStore.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/stores/__tests__/settingsStore.test.ts` (inside the top-level `describe`). Build the fake PEM via concatenation so no literal key-block marker appears in source:

```typescript
describe('Coinbase credentials (v72)', () => {
  const FAKE_PEM = ['-----BEGIN EC PRIVATE', ' KEY-----', 'KEY', '-----END EC PRIVATE', ' KEY-----'].join('\n')

  it('defaults coinbase credentials to empty strings', () => {
    const s = useSettingsStore.getState()
    expect(s.coinbaseApiKeyName).toBe('')
    expect(s.coinbaseApiPrivateKey).toBe('')
  })

  it('sets coinbase credentials via setters', () => {
    useSettingsStore.getState().setCoinbaseApiKeyName('organizations/abc/apiKeys/xyz')
    useSettingsStore.getState().setCoinbaseApiPrivateKey(FAKE_PEM)
    expect(useSettingsStore.getState().coinbaseApiKeyName).toBe('organizations/abc/apiKeys/xyz')
    expect(useSettingsStore.getState().coinbaseApiPrivateKey).toContain('EC PRIVATE')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/stores/__tests__/settingsStore.test.ts -t "Coinbase credentials"`
Expected: FAIL — `coinbaseApiKeyName` undefined / `setCoinbaseApiKeyName is not a function`.

- [ ] **Step 3: Add interface fields**

In `src/stores/settingsStore.ts`, after the `prefApiKey: string` line (~227):

```typescript
  coinbaseApiKeyName: string           // Coinbase CDP API key name (organizations/.../apiKeys/...)
  coinbaseApiPrivateKey: string        // Coinbase CDP EC private key (PEM) — non-persisted
```

After the `setPrefApiKey` declaration in the interface (search `setPrefApiKey:`):

```typescript
  setCoinbaseApiKeyName: (name: string) => void
  setCoinbaseApiPrivateKey: (key: string) => void
```

- [ ] **Step 4: Add default values**

After the `prefApiKey: '',` default (~644):

```typescript
      coinbaseApiKeyName: '',
      coinbaseApiPrivateKey: '',
```

- [ ] **Step 5: Add setters**

After the `setPrefApiKey` implementation (~1106):

```typescript
      setCoinbaseApiKeyName: (name: string) => set({ coinbaseApiKeyName: name }),
      setCoinbaseApiPrivateKey: (key: string) => set({ coinbaseApiPrivateKey: key }),
```

- [ ] **Step 6: Bump version + migration**

Change the `version: 71,` line (~1280) to:

```typescript
      version: 72, // v72: Coinbase Advanced Trade API client — CDP credentials (non-persisted)
```

In the migrate function, after the `if (version < 71) { ... }` block (~1922), add:

```typescript
        if (version < 72) {
          // v71→v72: Coinbase Advanced Trade API client
          if (state.coinbaseApiKeyName === undefined) state.coinbaseApiKeyName = ''
          if (state.coinbaseApiPrivateKey === undefined) state.coinbaseApiPrivateKey = ''
        }
```

- [ ] **Step 7: Add partialize exclusion comment**

After the `// prefApiKey: NOT persisted ...` comment line (~2084):

```typescript
        // coinbaseApiKeyName: NOT persisted — secrets must not persist in plain-text localStorage
        // coinbaseApiPrivateKey: NOT persisted — secrets must not persist in plain-text localStorage
```

(Do NOT add these to the partialize return object — leaving them out is what makes them non-persisted.)

- [ ] **Step 8: Run test to verify it passes**

Run: `npx vitest run src/stores/__tests__/settingsStore.test.ts -t "Coinbase credentials"`
Expected: PASS (both tests).

- [ ] **Step 9: Commit**

```bash
git add src/stores/settingsStore.ts src/stores/__tests__/settingsStore.test.ts
git commit -m "feat: add non-persisted Coinbase CDP credentials to settingsStore (v72)"
```

---

## Task 2: CoinbaseAuth — ES256 JWT signer

**Files:**
- Create: `src/services/api/CoinbaseAuth.ts`
- Test: `src/services/api/__tests__/CoinbaseAuth.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/services/api/__tests__/CoinbaseAuth.test.ts`. The test generates a real
ES256 keypair at runtime via `jose.generateKeyPair` and exports it to PKCS8 — there
is no hardcoded key:

```typescript
import { describe, it, expect, beforeEach } from 'vitest'
import { exportPKCS8, generateKeyPair, decodeJwt, decodeProtectedHeader } from 'jose'
import { buildCoinbaseAuthHeader } from '../CoinbaseAuth'
import { useSettingsStore } from '@/stores/settingsStore'

async function setTestKey(name = 'organizations/test/apiKeys/abc') {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const pem = await exportPKCS8(privateKey)
  useSettingsStore.getState().setCoinbaseApiKeyName(name)
  useSettingsStore.getState().setCoinbaseApiPrivateKey(pem)
  return { name, pem }
}

describe('CoinbaseAuth', () => {
  beforeEach(() => {
    useSettingsStore.getState().setCoinbaseApiKeyName('')
    useSettingsStore.getState().setCoinbaseApiPrivateKey('')
  })

  it('throws when credentials are not configured', async () => {
    await expect(buildCoinbaseAuthHeader('GET', '/api/v3/brokerage/accounts'))
      .rejects.toThrow(/not configured/i)
  })

  it('builds a signed ES256 JWT with correct claims', async () => {
    const { name } = await setTestKey()
    const header = await buildCoinbaseAuthHeader('GET', '/api/v3/brokerage/accounts')
    expect(header.Authorization).toMatch(/^Bearer /)

    const jwt = header.Authorization.slice('Bearer '.length)
    const protectedHeader = decodeProtectedHeader(jwt)
    const claims = decodeJwt(jwt)

    expect(protectedHeader.alg).toBe('ES256')
    expect(protectedHeader.kid).toBe(name)
    expect((protectedHeader as { nonce?: string }).nonce).toBeTruthy()
    expect(claims.sub).toBe(name)
    expect(claims.iss).toBe('cdp')
    expect(claims.uri).toBe('GET api.coinbase.com/api/v3/brokerage/accounts')
    expect(claims.exp! - claims.nbf!).toBe(120)
  })

  it('encodes method and path into the uri claim', async () => {
    await setTestKey('keyname')
    const header = await buildCoinbaseAuthHeader('POST', '/api/v3/brokerage/orders')
    const claims = decodeJwt(header.Authorization.slice('Bearer '.length))
    expect(claims.uri).toBe('POST api.coinbase.com/api/v3/brokerage/orders')
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/services/api/__tests__/CoinbaseAuth.test.ts`
Expected: FAIL — `Cannot find module '../CoinbaseAuth'`.

- [ ] **Step 3: Write minimal implementation**

Create `src/services/api/CoinbaseAuth.ts`:

```typescript
/**
 * CoinbaseAuth — ES256 JWT signer for Coinbase Advanced Trade (CDP keys).
 *
 * Coinbase requires a freshly-signed short-lived JWT per request in the
 * `Authorization: Bearer` header. Claims: sub/iss/nbf/exp + a `uri` claim of the
 * form "{METHOD} api.coinbase.com{path}". Signed ES256 (ECDSA P-256) with the CDP
 * EC private key. Credentials live (non-persisted) in settingsStore.
 *
 * API docs: https://docs.cdp.coinbase.com/advanced-trade/docs/rest-api-auth
 */
import { SignJWT, importPKCS8 } from 'jose'
import { useSettingsStore } from '@/stores/settingsStore'

const ALGORITHM = 'ES256'
const REQUEST_HOST = 'api.coinbase.com'
const JWT_TTL_SECONDS = 120

function randomNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Build the Authorization header for a Coinbase Advanced Trade request.
 * @param method HTTP method, uppercase (GET/POST/DELETE)
 * @param requestPath Path including leading slash, e.g. /api/v3/brokerage/accounts
 * @throws if Coinbase credentials are not configured in settingsStore
 */
export async function buildCoinbaseAuthHeader(
  method: string,
  requestPath: string,
): Promise<{ Authorization: string }> {
  const { coinbaseApiKeyName, coinbaseApiPrivateKey } = useSettingsStore.getState()
  if (!coinbaseApiKeyName || !coinbaseApiPrivateKey) {
    throw new Error('Coinbase API key not configured — set it in Settings → API Keys')
  }

  const privateKey = await importPKCS8(coinbaseApiPrivateKey, ALGORITHM)
  const now = Math.floor(Date.now() / 1000)
  const uri = `${method.toUpperCase()} ${REQUEST_HOST}${requestPath}`

  const jwt = await new SignJWT({ sub: coinbaseApiKeyName, iss: 'cdp', uri })
    .setProtectedHeader({ alg: ALGORITHM, kid: coinbaseApiKeyName, nonce: randomNonce() })
    .setNotBefore(now)
    .setExpirationTime(now + JWT_TTL_SECONDS)
    .sign(privateKey)

  return { Authorization: `Bearer ${jwt}` }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/services/api/__tests__/CoinbaseAuth.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/services/api/CoinbaseAuth.ts src/services/api/__tests__/CoinbaseAuth.test.ts
git commit -m "feat: add CoinbaseAuth ES256 JWT signer"
```

---

## Task 3: CoinbaseClient — public market data

**Files:**
- Create: `src/services/api/CoinbaseClient.ts`
- Test: `src/services/api/__tests__/CoinbaseClient.test.ts`

- [ ] **Step 1: Write the failing test**

Create `src/services/api/__tests__/CoinbaseClient.test.ts`:

```typescript
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock CoinbaseAuth so client tests don't perform real signing.
vi.mock('../CoinbaseAuth', () => ({
  buildCoinbaseAuthHeader: vi.fn(async () => ({ Authorization: 'Bearer test.jwt.token' })),
}))

import { CoinbaseClient } from '../CoinbaseClient'
import { buildCoinbaseAuthHeader } from '../CoinbaseAuth'

// Helper: build a client whose protected axios methods are stubbed.
function makeClient() {
  const client = new CoinbaseClient()
  const getMock = vi.fn()
  const postMock = vi.fn()
  // @ts-expect-error access protected for test stubbing
  client.get = getMock
  // @ts-expect-error access protected for test stubbing
  client.post = postMock
  return { client, getMock, postMock }
}

describe('CoinbaseClient — public', () => {
  beforeEach(() => vi.clearAllMocks())

  it('maps BTC to BTC-USD and parses product price', async () => {
    const { client, getMock } = makeClient()
    getMock.mockResolvedValue({ product_id: 'BTC-USD', price: '65000.50', volume_24h: '1234.5' })
    const product = await client.getProduct('BTC')
    expect(getMock).toHaveBeenCalledWith('/api/v3/brokerage/market/products/BTC-USD')
    expect(product.productId).toBe('BTC-USD')
    expect(product.price).toBe(65000.5)
  })

  it('returns mid price from best bid/ask', async () => {
    const { client, getMock } = makeClient()
    getMock.mockResolvedValue({
      pricebooks: [{
        product_id: 'ETH-USD',
        bids: [{ price: '3000', size: '1' }],
        asks: [{ price: '3002', size: '1' }],
      }],
    })
    const price = await client.getPrice('ETH')
    expect(getMock).toHaveBeenCalledWith('/api/v3/brokerage/market/product_book', { params: { product_id: 'ETH-USD', limit: 1 } })
    expect(price).toBe(3001)
  })

  it('does not call auth for public endpoints', async () => {
    const { client, getMock } = makeClient()
    getMock.mockResolvedValue({ product_id: 'SOL-USD', price: '150', volume_24h: '10' })
    await client.getProduct('SOL')
    expect(buildCoinbaseAuthHeader).not.toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/services/api/__tests__/CoinbaseClient.test.ts`
Expected: FAIL — `Cannot find module '../CoinbaseClient'`.

- [ ] **Step 3: Write minimal implementation**

Create `src/services/api/CoinbaseClient.ts`. NOTE: do NOT import CoinbaseAuth yet —
the auth import is added in Task 4 (an unused import would fail lint):

```typescript
/**
 * CoinbaseClient — Coinbase Advanced Trade API (REST).
 *
 * Public market data needs no auth. Account reads and order placement sign a
 * per-request ES256 JWT via CoinbaseAuth (CDP credentials from settingsStore).
 * Mirrors CryptoComClient's structure. NOT wired into any strategy yet.
 *
 * API docs: https://docs.cdp.coinbase.com/advanced-trade/docs/rest-api-overview
 */
import { BaseApiClient } from './BaseApiClient'

const BROKERAGE = '/api/v3/brokerage'

const SYMBOL_TO_PRODUCT: Record<string, string> = {
  BTC: 'BTC-USD',
  ETH: 'ETH-USD',
  SOL: 'SOL-USD',
  XRP: 'XRP-USD',
}

function toProduct(symbolOrProduct: string): string {
  return SYMBOL_TO_PRODUCT[symbolOrProduct] || symbolOrProduct
}

// ---- response types ----
export interface CoinbaseProduct {
  productId: string
  price: number
  volume24h: number
}

export interface CoinbaseBookLevel {
  price: number
  size: number
}

export interface CoinbaseProductBook {
  productId: string
  bids: CoinbaseBookLevel[]
  asks: CoinbaseBookLevel[]
}

interface RawProduct {
  product_id: string
  price: string
  volume_24h: string
}

interface RawPricebook {
  product_id: string
  bids: { price: string; size: string }[]
  asks: { price: string; size: string }[]
}

export class CoinbaseClient extends BaseApiClient {
  constructor() {
    const baseURL = import.meta.env.VITE_COINBASE_API_URL
      || (import.meta.env.DEV ? '/api/coinbase' : 'https://api.coinbase.com')
    super(baseURL, { maxRequestsPerMinute: 300, maxRetries: 2, retryDelay: 500, timeout: 8000 })
  }

  async getProduct(symbolOrProduct: string): Promise<CoinbaseProduct> {
    const product = toProduct(symbolOrProduct)
    const raw = await this.get<RawProduct>(`${BROKERAGE}/market/products/${product}`)
    return { productId: raw.product_id, price: parseFloat(raw.price), volume24h: parseFloat(raw.volume_24h) }
  }

  async getProductBook(symbolOrProduct: string, limit = 10): Promise<CoinbaseProductBook> {
    const product = toProduct(symbolOrProduct)
    const raw = await this.get<{ pricebooks: RawPricebook[] }>(`${BROKERAGE}/market/product_book`, {
      params: { product_id: product, limit },
    })
    const book = raw.pricebooks[0]
    return {
      productId: book.product_id,
      bids: book.bids.map(l => ({ price: parseFloat(l.price), size: parseFloat(l.size) })),
      asks: book.asks.map(l => ({ price: parseFloat(l.price), size: parseFloat(l.size) })),
    }
  }

  async getPrice(symbol: 'BTC' | 'ETH' | 'SOL' | 'XRP'): Promise<number> {
    const product = toProduct(symbol)
    const raw = await this.get<{ pricebooks: RawPricebook[] }>(`${BROKERAGE}/market/product_book`, {
      params: { product_id: product, limit: 1 },
    })
    const book = raw.pricebooks[0]
    return (parseFloat(book.bids[0].price) + parseFloat(book.asks[0].price)) / 2
  }
}

export const coinbaseClient = new CoinbaseClient()
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/services/api/__tests__/CoinbaseClient.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/services/api/CoinbaseClient.ts src/services/api/__tests__/CoinbaseClient.test.ts
git commit -m "feat: add CoinbaseClient public market data methods"
```

---

## Task 4: CoinbaseClient — authenticated reads + trading

**Files:**
- Modify: `src/services/api/CoinbaseClient.ts`
- Test: `src/services/api/__tests__/CoinbaseClient.test.ts`

- [ ] **Step 1: Write the failing test**

Append to `src/services/api/__tests__/CoinbaseClient.test.ts`:

```typescript
describe('CoinbaseClient — authenticated', () => {
  beforeEach(() => vi.clearAllMocks())

  it('signs and fetches accounts', async () => {
    const { client, getMock } = makeClient()
    getMock.mockResolvedValue({ accounts: [{ uuid: 'a1', currency: 'USD', available_balance: { value: '42.5', currency: 'USD' } }] })
    const accounts = await client.getAccounts()
    expect(buildCoinbaseAuthHeader).toHaveBeenCalledWith('GET', '/api/v3/brokerage/accounts')
    expect(accounts[0].currency).toBe('USD')
    expect(accounts[0].available).toBe(42.5)
  })

  it('places a market order with a client_order_id', async () => {
    const { client, postMock } = makeClient()
    postMock.mockResolvedValue({ success: true, success_response: { order_id: 'ord-1' } })
    const result = await client.placeOrder({ productId: 'BTC-USD', side: 'BUY', type: 'market', quoteSize: '5' })
    expect(buildCoinbaseAuthHeader).toHaveBeenCalledWith('POST', '/api/v3/brokerage/orders')
    expect(postMock).toHaveBeenCalledTimes(1)
    const body = postMock.mock.calls[0][1]
    expect(body.product_id).toBe('BTC-USD')
    expect(body.side).toBe('BUY')
    expect(body.client_order_id).toBeTruthy()
    expect(body.order_configuration.market_market_ioc.quote_size).toBe('5')
    expect(result.success).toBe(true)
    expect(result.orderId).toBe('ord-1')
  })

  it('places a limit post-only order', async () => {
    const { client, postMock } = makeClient()
    postMock.mockResolvedValue({ success: true, success_response: { order_id: 'ord-2' } })
    await client.placeOrder({ productId: 'ETH-USD', side: 'SELL', type: 'limit', size: '0.1', limitPrice: '3100', postOnly: true })
    const cfg = postMock.mock.calls[0][1].order_configuration.limit_limit_gtc
    expect(cfg.base_size).toBe('0.1')
    expect(cfg.limit_price).toBe('3100')
    expect(cfg.post_only).toBe(true)
  })

  it('cancels orders', async () => {
    const { client, postMock } = makeClient()
    postMock.mockResolvedValue({ results: [{ success: true, order_id: 'ord-1' }] })
    const res = await client.cancelOrders(['ord-1'])
    expect(buildCoinbaseAuthHeader).toHaveBeenCalledWith('POST', '/api/v3/brokerage/orders/batch_cancel')
    expect(postMock.mock.calls[0][1].order_ids).toEqual(['ord-1'])
    expect(res[0].success).toBe(true)
  })
})
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/services/api/__tests__/CoinbaseClient.test.ts -t "authenticated"`
Expected: FAIL — `getAccounts is not a function`.

- [ ] **Step 3: Add types, auth import, and methods**

In `src/services/api/CoinbaseClient.ts`, add the auth import directly below the
`BaseApiClient` import:

```typescript
import { buildCoinbaseAuthHeader } from './CoinbaseAuth'
```

Add these types after the `CoinbaseProductBook` interface:

```typescript
export interface CoinbaseAccount {
  uuid: string
  currency: string
  available: number
}

export interface PlaceOrderParams {
  productId: string
  side: 'BUY' | 'SELL'
  type: 'market' | 'limit'
  size?: string          // base size (required for limit, optional for market sell)
  quoteSize?: string     // quote size (market buy)
  limitPrice?: string    // required for limit
  postOnly?: boolean     // limit only
}

export interface PlaceOrderResult {
  success: boolean
  orderId?: string
  failureReason?: string
}

export interface CancelResult {
  success: boolean
  orderId: string
}

interface RawAccount {
  uuid: string
  currency: string
  available_balance: { value: string; currency: string }
}
```

Add a private signed-request helper and the methods inside the `CoinbaseClient` class (after `getPrice`):

```typescript
  private async signedGet<T>(path: string, params?: Record<string, unknown>): Promise<T> {
    const headers = await buildCoinbaseAuthHeader('GET', path)
    return this.get<T>(path, { headers, params })
  }

  private async signedPost<T>(path: string, body: unknown): Promise<T> {
    const headers = await buildCoinbaseAuthHeader('POST', path)
    return this.post<T>(path, body, { headers })
  }

  async getAccounts(): Promise<CoinbaseAccount[]> {
    const raw = await this.signedGet<{ accounts: RawAccount[] }>(`${BROKERAGE}/accounts`)
    return raw.accounts.map(a => ({
      uuid: a.uuid,
      currency: a.currency,
      available: parseFloat(a.available_balance.value),
    }))
  }

  async listOrders(params?: Record<string, unknown>): Promise<unknown> {
    return this.signedGet(`${BROKERAGE}/orders/historical/batch`, params)
  }

  async getOrder(orderId: string): Promise<unknown> {
    return this.signedGet(`${BROKERAGE}/orders/historical/${orderId}`)
  }

  async placeOrder(p: PlaceOrderParams): Promise<PlaceOrderResult> {
    const clientOrderId = (crypto.randomUUID?.() ?? `cb-${Date.now()}-${Math.round(Math.random() * 1e9)}`)
    let orderConfiguration: Record<string, unknown>
    if (p.type === 'market') {
      orderConfiguration = {
        market_market_ioc: p.side === 'BUY'
          ? { quote_size: p.quoteSize }
          : { base_size: p.size },
      }
    } else {
      orderConfiguration = {
        limit_limit_gtc: {
          base_size: p.size,
          limit_price: p.limitPrice,
          post_only: p.postOnly ?? false,
        },
      }
    }
    const body = {
      client_order_id: clientOrderId,
      product_id: p.productId,
      side: p.side,
      order_configuration: orderConfiguration,
    }
    const raw = await this.signedPost<{
      success: boolean
      success_response?: { order_id: string }
      error_response?: { message?: string }
    }>(`${BROKERAGE}/orders`, body)
    return {
      success: raw.success,
      orderId: raw.success_response?.order_id,
      failureReason: raw.error_response?.message,
    }
  }

  async cancelOrders(orderIds: string[]): Promise<CancelResult[]> {
    const raw = await this.signedPost<{ results: { success: boolean; order_id: string }[] }>(
      `${BROKERAGE}/orders/batch_cancel`,
      { order_ids: orderIds },
    )
    return raw.results.map(r => ({ success: r.success, orderId: r.order_id }))
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/services/api/__tests__/CoinbaseClient.test.ts`
Expected: PASS (all tests, public + authenticated).

- [ ] **Step 5: Commit**

```bash
git add src/services/api/CoinbaseClient.ts src/services/api/__tests__/CoinbaseClient.test.ts
git commit -m "feat: add CoinbaseClient authenticated reads and order lifecycle"
```

---

## Task 5: Barrel exports + dev proxy + env docs

**Files:**
- Modify: `src/services/api/index.ts`
- Modify: `vite.config.ts`
- Modify: `.env.example`

- [ ] **Step 1: Add barrel exports**

In `src/services/api/index.ts`, after the PrefClient export lines:

```typescript
export { CoinbaseClient, coinbaseClient } from './CoinbaseClient'
export { buildCoinbaseAuthHeader } from './CoinbaseAuth'
export type {
  CoinbaseProduct, CoinbaseProductBook, CoinbaseBookLevel, CoinbaseAccount,
  PlaceOrderParams, PlaceOrderResult, CancelResult,
} from './CoinbaseClient'
```

- [ ] **Step 2: Add dev proxy**

In `vite.config.ts`, inside the `proxy` object, after the `/api/pref` block (~310):

```typescript
        '/api/coinbase': {
          target: 'https://api.coinbase.com',
          changeOrigin: true,
          rewrite: path => path.replace(/^\/api\/coinbase/, ''),
          secure: true,
        },
```

- [ ] **Step 3: Document env var**

In `.env.example`, after the Binance block (~34):

```bash
# Coinbase Advanced Trade API base URL override (optional; default api.coinbase.com).
# Never put the CDP key/secret here — set those in Settings → API Keys (non-persisted).
VITE_COINBASE_API_URL=https://api.coinbase.com
```

- [ ] **Step 4: Verify build + full test suite**

Run: `npx vite build`
Expected: build succeeds, no type errors.

Run: `npm test`
Expected: all tests pass (prior suite + new Coinbase tests).

- [ ] **Step 5: Commit**

```bash
git add src/services/api/index.ts vite.config.ts .env.example
git commit -m "feat: wire CoinbaseClient barrel exports, dev proxy, and env docs"
```

---

## Final verification

- [ ] **Run lint:** `npm run lint` → 0 errors/warnings.
- [ ] **Run build:** `npx vite build` → success.
- [ ] **Run tests:** `npm test` → green.
- [ ] Confirm `coinbaseApiKeyName` / `coinbaseApiPrivateKey` are NOT in the partialize return object (grep `partialize` block).
- [ ] Confirm no strategy/PriceOracle/RiskManager file imports `coinbaseClient` (`grep -rln coinbaseClient src/` should show only api/ files + tests).
