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
