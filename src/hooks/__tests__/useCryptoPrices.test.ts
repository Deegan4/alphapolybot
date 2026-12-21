import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useCryptoPrices } from '../useCryptoPrices'
import { binanceWSService, type BinancePriceUpdate } from '@/services/realtime/BinanceWSService'
import { coinbaseWSService, type CoinbasePriceUpdate } from '@/services/realtime/CoinbaseWSService'
import { priceOracleService } from '@/services/api/PriceOracleService'

let fromBinance: (priceUSD: number) => void
let fromCoinbase: (priceUSD: number) => void

describe('useCryptoPrices source switching', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(priceOracleService, 'getPrice').mockRejectedValue(new Error('down'))
    vi.spyOn(binanceWSService, 'connect').mockResolvedValue(true)
    vi.spyOn(coinbaseWSService, 'connect').mockImplementation(() => {})
    vi.spyOn(binanceWSService, 'onPriceUpdate').mockImplementation((cb) => {
      fromBinance = (priceUSD) => cb({ symbol: 'BTC', priceUSD } as BinancePriceUpdate)
      return () => {}
    })
    vi.spyOn(coinbaseWSService, 'onPriceUpdate').mockImplementation((cb) => {
      fromCoinbase = (priceUSD) => cb({ symbol: 'BTC', priceUSD } as CoinbasePriceUpdate)
      return () => {}
    })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('ignores Coinbase while Binance delivers, takes over when it goes silent, and hands back', () => {
    const { result } = renderHook(() => useCryptoPrices())

    act(() => { fromBinance(100); fromCoinbase(200) })
    expect(result.current.BTC.price).toBe(100)

    act(() => { vi.advanceTimersByTime(15_000); fromCoinbase(200) })
    expect(result.current.BTC.price).toBe(200)

    act(() => { fromBinance(101); fromCoinbase(200) })
    expect(result.current.BTC.price).toBe(101)
  })
})
