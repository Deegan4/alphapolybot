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
