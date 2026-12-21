import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { CoinbaseWSService, coinbaseWSService, COINBASE_STALL_MS, COINBASE_PRICE_MAX_AGE_MS } from '../CoinbaseWSService'
import { PriceOracleService } from '@/services/api/PriceOracleService'

class FakeSocket {
  static OPEN = 1
  static all: FakeSocket[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) { FakeSocket.all.push(this) }
  send(data: string) { this.sent.push(data) }
  close() { this.readyState = 3 }
  open() { this.readyState = 1; this.onopen?.() }
  drop() { this.readyState = 3; this.onclose?.() }
  push(message: unknown) { this.onmessage?.({ data: JSON.stringify(message) }) }
  trade(product_id: string, price: string) {
    this.push({ channel: 'ticker', events: [{ type: 'update', tickers: [{ type: 'ticker', product_id, price }] }] })
  }
  beat() { this.push({ channel: 'heartbeats', events: [{ heartbeat_counter: 1 }] }) }
}
const latest = () => FakeSocket.all[FakeSocket.all.length - 1]

describe('CoinbaseWSService', () => {
  let svc: CoinbaseWSService
  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.all = []
    vi.stubGlobal('WebSocket', FakeSocket)
    svc = new CoinbaseWSService()
    svc.connect()
    latest().open()
  })
  afterEach(() => {
    svc.disconnect()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('subscribes to heartbeats and tickers without credentials', () => {
    const sent = latest().sent.map(s => JSON.parse(s))
    expect(sent).toEqual([
      { type: 'subscribe', channel: 'heartbeats' },
      { type: 'subscribe', channel: 'ticker', product_ids: ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD'] },
    ])
  })

  it('releases only the last trade of each second, and nothing in a second without trades', () => {
    const seen: number[] = []
    svc.onPriceUpdate(u => seen.push(u.priceUSD))
    latest().trade('BTC-USD', '100')
    latest().trade('BTC-USD', '101')
    vi.advanceTimersByTime(1_000)
    latest().beat()
    vi.advanceTimersByTime(1_000)
    expect(seen).toEqual([101])
  })

  it('stops offering a price when the coin goes quiet or the socket closes', () => {
    latest().trade('BTC-USD', '100')
    expect(svc.getCachedPrice('BTC')?.priceUSD).toBe(100)
    for (let t = 0; t <= COINBASE_PRICE_MAX_AGE_MS; t += 1_000) { vi.advanceTimersByTime(1_000); latest().beat() }
    expect(svc.isLive()).toBe(true)
    expect(svc.getCachedPrice('BTC')).toBeNull()

    latest().trade('BTC-USD', '102')
    latest().drop()
    expect(svc.getCachedPrice('BTC')).toBeNull()
    expect(svc.getStatus().state).toBe('reconnecting')
  })

  it('reopens a silent connection once, and an error reply does not count as data', () => {
    latest().push({ type: 'error', message: 'nope' })
    expect(svc.isLive()).toBe(false)
    vi.advanceTimersByTime(COINBASE_STALL_MS + 3_000)
    expect(FakeSocket.all).toHaveLength(2)
    expect(svc.getStatus().stallReconnects).toBe(1)
  })

  it('stays closed after disconnect', () => {
    latest().drop()
    svc.disconnect()
    vi.advanceTimersByTime(120_000)
    expect(FakeSocket.all).toHaveLength(1)
    expect(svc.getStatus().state).toBe('idle')
  })
})

describe('PriceOracleService with the Coinbase feed', () => {
  afterEach(() => vi.restoreAllMocks())

  it('prefers a live Coinbase price', async () => {
    vi.spyOn(coinbaseWSService, 'getCachedPrice').mockReturnValue({ symbol: 'BTC', priceUSD: 100, timestamp: 1, source: 'coinbase-ws' })
    expect(await new PriceOracleService().getPrice('BTC')).toMatchObject({ priceUSD: 100, source: 'coinbase' })
  })

  it('falls back to Binance when Coinbase has none', async () => {
    vi.spyOn(coinbaseWSService, 'getCachedPrice').mockReturnValue(null)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ price: '99' })))
    expect(await new PriceOracleService().getPrice('BTC')).toMatchObject({ priceUSD: 99, source: 'binance' })
  })
})
