import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PriceOracleService } from '../PriceOracleService'
import { coinbaseWSService } from '@/services/realtime/CoinbaseWSService'

const live = { symbol: 'BTC' as const, priceUSD: 101, timestamp: Date.now(), source: 'coinbase-ws' as const }

describe('PriceOracleService source order', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('uses Binance while it answers, even when Coinbase is live', async () => {
    vi.spyOn(coinbaseWSService, 'getCachedPrice').mockReturnValue(live)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ price: '100' }) }))
    expect(await new PriceOracleService().getPrice('BTC')).toMatchObject({ priceUSD: 100, source: 'binance' })
  })

  it('uses the Coinbase stream when Binance fails', async () => {
    vi.spyOn(coinbaseWSService, 'getCachedPrice').mockReturnValue(live)
    const fetchMock = vi.fn().mockRejectedValue(new Error('down'))
    vi.stubGlobal('fetch', fetchMock)
    expect(await new PriceOracleService().getPrice('BTC')).toMatchObject({ priceUSD: 101, source: 'coinbase' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls through to CoinGecko when Binance and Coinbase are both down', async () => {
    vi.spyOn(coinbaseWSService, 'getCachedPrice').mockReturnValue(null)
    vi.stubGlobal('fetch', vi.fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ ok: true, json: async () => ({ bitcoin: { usd: 99 } }) }))
    expect(await new PriceOracleService().getPrice('BTC')).toMatchObject({ priceUSD: 99, source: 'coingecko' })
  })
})
