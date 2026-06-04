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
