// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { CoinbaseClient, floorToIncrement } from '../CoinbaseClient'

const KEY_NAME = 'organizations/o/apiKeys/k'
const SECRET = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'sec1', format: 'pem' }) as string

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const PRODUCT = { price: '100000', base_increment: '0.00000001', quote_increment: '0.01', base_min_size: '0.00000001', quote_min_size: '1' }

describe('CoinbaseClient', () => {
  const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>()
  let client: CoinbaseClient

  /** Answer by path; the last matching route wins */
  function routes(map: Record<string, () => Response | Promise<Response>>) {
    fetchMock.mockImplementation(async url => {
      const hit = Object.keys(map).filter(path => url.split('?')[0].endsWith(path)).pop()
      if (!hit) throw new Error(`unexpected request ${url}`)
      return map[hit]()
    })
  }
  const sent = (path: string) => fetchMock.mock.calls.filter(([url]) => url.split('?')[0].endsWith(path))
  const bodyOf = (call: [string, RequestInit?]) => JSON.parse(call[1]!.body as string)

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    client = new CoinbaseClient()
    client.setCredentials(KEY_NAME, SECRET)
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('rounds down to the increment', () => {
    expect(floorToIncrement(0.123456789, '0.00000001')).toBe('0.12345678')
    expect(floorToIncrement(0.3, '0.1')).toBe('0.3')
    expect(floorToIncrement(0.00000012, '0.00000001')).toBe('0.00000012') // not 1.2e-7
    expect(floorToIncrement(17.9, '1')).toBe('17')
    expect(floorToIncrement(1.239, '0.0100')).toBe('1.23')
  })

  it('logs in with a bearer token whose uri leaves out the query string', async () => {
    routes({ '/accounts': () => json({ accounts: [{ currency: 'USD', available_balance: { value: '12.5' } }] }) })
    expect(await client.getBalance('USD')).toBe(12.5)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toContain('?limit=250')
    const token = (init!.headers as Record<string, string>).Authorization.replace('Bearer ', '')
    expect(JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).uri)
      .toBe('GET api.coinbase.com/api/v3/brokerage/accounts')
  })

  it('tells "no balance" from "could not read the balance"', async () => {
    routes({ '/accounts': () => json({ accounts: [] }) })
    expect(await client.getBalance('USD')).toBe(0)
    routes({ '/accounts': () => json({}, 500) })
    expect(await client.getBalance('USD')).toBeNull()
  })

  it('buys by dollars and sells by a quantity Coinbase accepts', async () => {
    routes({
      '/products/BTC-USD': () => json(PRODUCT),
      '/orders': () => json({ success: true, success_response: { order_id: 'o1' } }),
    })
    await client.placeMarketOrder('BTC-USD', 'BUY', 10, 'mine')
    const result = await client.placeMarketOrder('BTC-USD', 'SELL', 0.000099123456789)

    const [buy, sell] = sent('/orders').map(bodyOf)
    expect(buy).toEqual({
      client_order_id: 'mine', product_id: 'BTC-USD', side: 'BUY',
      order_configuration: { market_market_ioc: { quote_size: '10.00' } },
    })
    expect(sell.order_configuration).toEqual({ market_market_ioc: { base_size: '0.00009912' } })
    expect(result).toMatchObject({ success: true, orderId: 'o1' })
  })

  it('reports a refusal as final, with Coinbase\'s reason', async () => {
    routes({ '/orders': () => json({ success: false, error_response: { error: 'INSUFFICIENT_FUND', message: 'Insufficient balance' } }) })
    const result = await client.placeMarketOrder('BTC-USD', 'BUY', 10)
    expect(result).toMatchObject({ success: false, error: 'Insufficient balance' })
    expect(result.uncertain).toBeUndefined()
  })

  it.each<[string, () => Response]>([
    ['the connection drops', () => { throw new TypeError('Failed to fetch') }],
    ['a gateway error', () => json({}, 502)],
    ['an unreadable answer', () => new Response('<html>')],
    ['an answer without an order id', () => json({ success: true })],
  ])('calls the order uncertain after %s, and sends it only once', async (_name, answer) => {
    routes({ '/orders': answer })
    const result = await client.placeMarketOrder('BTC-USD', 'BUY', 10, 'mine')
    expect(result).toMatchObject({ success: false, uncertain: true, clientOrderId: 'mine' })
    expect(sent('/orders')).toHaveLength(1)
  })

  it('sends nothing with a key it cannot use', async () => {
    client.setCredentials('a1B2c3D4e5F6g7H8', 'c2VjcmV0')
    const result = await client.placeMarketOrder('BTC-USD', 'BUY', 10)
    expect(result.error).toMatch(/old-style/)
    expect(result.uncertain).toBeUndefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('finds an order by our own id, and tells "not there" from "could not look"', async () => {
    const order = { order_id: 'o1', client_order_id: 'mine', status: 'FILLED', filled_size: '0.1', filled_value: '9.91', total_fees: '0.09' }
    routes({ '/historical/batch': () => json({ orders: [order] }) })
    expect(await client.findOrder('BTC-USD', 'mine', Date.now())).toMatchObject({ orderId: 'o1', totalFees: 0.09, filledValue: 9.91 })
    expect(await client.findOrder('BTC-USD', 'other', Date.now())).toBeNull()

    routes({ '/historical/batch': () => json({}, 503) })
    expect(await client.findOrder('BTC-USD', 'mine', Date.now())).toMatchObject({ success: false })
  })

  it('waits until the order is finished', async () => {
    vi.useFakeTimers()
    const getOrder = vi.spyOn(client, 'getOrder')
    for (const status of ['PENDING', 'OPEN', 'FILLED']) getOrder.mockResolvedValueOnce({ success: true, orderId: 'o1', status })
    const waiting = client.waitForOrder('o1')
    await vi.advanceTimersByTimeAsync(2_000)
    const order = await waiting
    expect(order.status).toBe('FILLED')
    expect(CoinbaseClient.isOrderFinal(order)).toBe(true)
  })

  it('previews without placing', async () => {
    routes({ '/orders/preview': () => json({ order_total: '10', commission_total: '0.09', errs: [] }) })
    expect(await client.previewMarketOrder('BTC-USD', 'BUY', 10)).toMatchObject({ ok: true, total: 10, commission: 0.09 })
    routes({ '/orders/preview': () => json({ errs: ['PREVIEW_INSUFFICIENT_FUND'] }) })
    expect(await client.previewMarketOrder('BTC-USD', 'BUY', 10)).toMatchObject({ ok: false, error: 'PREVIEW_INSUFFICIENT_FUND' })
  })

  it('reads market data without the key', async () => {
    routes({ '/market/products/BTC-USD': () => json(PRODUCT) })
    expect(await client.getTickerPrice('BTC-USD')).toBe(100000)
    expect(fetchMock.mock.calls[0][1]!.headers).not.toHaveProperty('Authorization')
  })

  describe('connection check', () => {
    const account = {
      '/accounts': () => json({ accounts: [{ currency: 'USD', available_balance: { value: '50' } }] }),
      '/transaction_summary': () => json({ fee_tier: { taker_fee_rate: '0.009', maker_fee_rate: '0.005' } }),
    }

    it('reports balance and fee, and places nothing', async () => {
      routes({ ...account, '/key_permissions': () => json({ can_view: true, can_trade: true, can_transfer: false }) })
      const check = await client.checkConnection()
      expect(check).toEqual({ ok: true, warnings: [], message: 'Connected, trading allowed · $50.00 USD available · 0.90% fee per market order' })
      expect(fetchMock.mock.calls.every(([, init]) => init!.method === 'GET')).toBe(true)
    })

    it('warns about a key that can move money', async () => {
      routes({ ...account, '/key_permissions': () => json({ can_trade: true, can_transfer: true }) })
      expect((await client.checkConnection()).warnings[0]).toMatch(/move money/)
    })

    it('says when the key may not trade, is refused, or is unusable', async () => {
      routes({ ...account, '/key_permissions': () => json({ can_view: true }) })
      expect(await client.checkConnection()).toMatchObject({ ok: false, message: expect.stringMatching(/not allowed to trade/) })
      routes({ '/key_permissions': () => new Response('Unauthorized', { status: 401 }) })
      expect(await client.checkConnection()).toMatchObject({ ok: false, message: expect.stringMatching(/refused this key/) })
      client.setCredentials('oldkey', 'c2VjcmV0')
      expect(await client.checkConnection()).toMatchObject({ ok: false, message: expect.stringMatching(/old-style/) })
    })
  })
})
