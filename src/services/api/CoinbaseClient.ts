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
import { buildCoinbaseAuthHeader } from './CoinbaseAuth'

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

interface RawProduct {
  product_id: string
  price: string
  volume_24h: string
}

interface RawAccount {
  uuid: string
  currency: string
  available_balance: { value: string; currency: string }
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

  // ---- authenticated ----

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
}

export const coinbaseClient = new CoinbaseClient()
