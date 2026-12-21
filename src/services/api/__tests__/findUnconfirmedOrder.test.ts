import { describe, it, expect, vi } from 'vitest'
import { PolymarketUSClient } from '../PolymarketUSClient'

const since = Date.parse('2026-12-21T12:00:00Z')
const buyNo = { marketSlug: 'mkt', outcome: 'no' as const, side: 'BUY' as const, price: 0.4, size: 10 }

function client(orders: unknown[], trades: unknown[]) {
  const c = new PolymarketUSClient()
  const sdk = {
    orders: { list: vi.fn().mockResolvedValue({ orders }) },
    portfolio: { activities: vi.fn().mockResolvedValue({ activities: trades.map(trade => ({ type: 'ACTIVITY_TYPE_TRADE', trade })) }) },
  }
  Object.assign(c, { getAuthSDK: () => sdk })
  return c
}
const trade = (over: object) => ({ marketSlug: 'mkt', qty: '4', price: { value: '0.60', currency: 'USD' }, createTime: '2026-12-21T12:00:03Z', ...over })

describe('findUnconfirmedOrder', () => {
  it('finds a resting order by side, price, size and time', async () => {
    const order = {
      id: 'o1', marketSlug: 'mkt', side: 'ORDER_SIDE_BUY', intent: 'ORDER_INTENT_BUY_SHORT', price: { value: '0.60', currency: 'USD' },
      quantity: 10, cumQuantity: 0, leavesQuantity: 10, tif: 'TIME_IN_FORCE_GOOD_TILL_DATE', state: 'ORDER_STATE_NEW', createTime: '2026-12-21T12:00:01Z',
    }
    expect(await client([order], []).findUnconfirmedOrder(buyNo, since)).toMatchObject({ orderId: 'o1', filledSize: 0 })
    expect(await client([{ ...order, createTime: '2026-12-21T11:00:00Z' }], []).findUnconfirmedOrder(buyNo, since)).toBeNull()
  })

  it('adds up fills since the order, in the outcome\'s own price', async () => {
    const found = await client([], [
      trade({}), trade({ qty: '6' }),
      trade({ createTime: '2026-12-21T11:00:00Z' }), trade({ marketSlug: 'other' }),
    ]).findUnconfirmedOrder(buyNo, since)
    expect(found!.filledSize).toBe(10)
    expect(found!.avgPrice).toBeCloseTo(0.4)
  })

  it('returns null when the exchange has no trace of it', async () => {
    expect(await client([], []).findUnconfirmedOrder(buyNo, since)).toBeNull()
  })
})
