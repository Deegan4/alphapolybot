import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { OrderRequest, OrderResult } from '@/types/api'

const placeOrder = vi.fn()
const findUnconfirmedOrder = vi.fn()

vi.mock('@/services/api', async () => {
  const wire = await vi.importActual<typeof import('@/services/api/pmusWire')>('@/services/api/pmusWire')
  return {
    ...wire,
    polymarketUSClient: {
      placeOrder: (r: OrderRequest) => placeOrder(r),
      findUnconfirmedOrder: (r: OrderRequest, since: number) => findUnconfirmedOrder(r, since),
      getBalances: vi.fn().mockResolvedValue({ balance: 1000, buyingPower: 1000 }),
      getOrder: vi.fn().mockResolvedValue(null),
    },
  }
})
vi.mock('@/services/realtime', () => ({ realtimeService: { getPrice: vi.fn() } }))
vi.mock('@/stores/settingsStore', () => ({ useSettingsStore: { getState: () => ({}) } }))
vi.mock('../RiskManager', () => ({
  riskManager: {
    addCapitalReservationFn: vi.fn(),
    recordTradeAttempt: vi.fn(),
    recordTradeResult: vi.fn(),
    recordMarketExposure: vi.fn(),
  },
}))
vi.mock('../TradeLogger', () => ({ tradeLogger: { logEntry: vi.fn() } }))
vi.mock('../RejectionTracker', () => ({ rejectionTracker: { record: vi.fn() } }))
vi.mock('../ActivityLogger', () => ({ activityLogger: { logWarning: vi.fn(), logInfo: vi.fn(), logError: vi.fn() } }))

import { TradingService } from '../TradingService'
import { isUnconfirmedOrderError } from '@/services/api/pmusWire'

const buy: OrderRequest = { marketSlug: 'mkt', outcome: 'yes', side: 'BUY', price: 0.5, size: 10, type: 'FOK' }
const timeout: OrderResult = { success: false, error: 'Request timeout', uncertain: true }

function send(s: TradingService, request: OrderRequest, meta?: unknown): Promise<OrderResult> {
  const p = (s as unknown as { executeOrder: (r: OrderRequest, m?: unknown) => Promise<OrderResult> }).executeOrder({ ...request }, meta)
  return vi.runAllTimersAsync().then(() => p)
}

describe('orders the exchange never confirmed', () => {
  let s: TradingService
  beforeEach(() => {
    vi.useFakeTimers()
    placeOrder.mockReset()
    findUnconfirmedOrder.mockReset()
    s = new TradingService({ dryRun: false })
  })
  afterEach(() => { vi.useRealTimers() })

  it('is sent once and reported as filled when the exchange shows the fill', async () => {
    placeOrder.mockResolvedValue(timeout)
    findUnconfirmedOrder.mockResolvedValue({ filledSize: 10, avgPrice: 0.49 })
    const r = await send(s, buy)
    expect(placeOrder).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ success: true, filledSize: 10, avgPrice: 0.49 })
  })

  it('is not resent when the exchange has no trace of it, and later orders still work', async () => {
    placeOrder.mockResolvedValueOnce(timeout)
    findUnconfirmedOrder.mockResolvedValue(null)
    const r = await send(s, buy)
    expect(placeOrder).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ success: false, uncertain: true })

    placeOrder.mockResolvedValueOnce({ success: true, orderId: 'a', filledSize: 10 })
    expect((await send(s, buy)).success).toBe(true)
  })

  it('blocks the market while the exchange cannot be asked, then adopts the lost fill', async () => {
    placeOrder.mockResolvedValue(timeout)
    findUnconfirmedOrder.mockRejectedValue(new Error('offline'))
    await send(s, buy)
    expect((await send(s, buy)).success).toBe(false)
    expect(placeOrder).toHaveBeenCalledTimes(1)

    findUnconfirmedOrder.mockResolvedValue({ filledSize: 10, avgPrice: 0.5 })
    expect(await send(s, buy)).toMatchObject({ success: true, filledSize: 10 })
    expect(placeOrder).toHaveBeenCalledTimes(1)
  })

  it('a lost fallback order that filled is reported as filled', async () => {
    placeOrder
      .mockResolvedValueOnce({ success: false, error: "order couldn't be fully filled" })
      .mockResolvedValueOnce(timeout)
    findUnconfirmedOrder.mockResolvedValue({ filledSize: 10, avgPrice: 0.5 })
    const r = await send(s, buy, { marketSlug: 'mkt', outcome: 'yes', question: 'Q', costBasis: 5, stopLossPercent: 0.1, takeProfitPercent: 0.2 })
    expect(placeOrder).toHaveBeenCalledTimes(2)
    expect(r).toMatchObject({ success: true, filledSize: 10 })
  })

  it('still retries an explicit rejection', async () => {
    placeOrder.mockResolvedValueOnce({ success: false, error: 'Rate limit exceeded' }).mockResolvedValueOnce({ success: true, orderId: 'a', filledSize: 10 })
    expect((await send(s, buy)).success).toBe(true)
    expect(placeOrder).toHaveBeenCalledTimes(2)
  })
})

describe('isUnconfirmedOrderError', () => {
  it('separates lost answers from refusals', () => {
    for (const status of [0, 408, 500, 503]) expect(isUnconfirmedOrderError(status, 'x')).toBe(true)
    for (const status of [undefined, 400, 401, 429]) expect(isUnconfirmedOrderError(status, 'x')).toBe(false)
    expect(isUnconfirmedOrderError(500, 'Order Processing Max Delay Exceeded')).toBe(false)
  })
})
