import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { FadeImpulseStrategy } from '../FadeImpulseStrategy'

// Mock settingsStore
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: {
    getState: vi.fn(() => ({
      fadeImpulseEnabled: true,
      fadeImpulseTradeSize: 1.00,
      fadeImpulseFavoriteMultiplier: 1.0,
      fadeImpulseMaxBudgetPerMarket: 2.00,
      fadeImpulseStopLoss: -1.00,
      fadeImpulsePriceThresh: 0.04,
      fadeImpulseLatDirThresh: 40,
      fadeImpulseVolSpikeThresh: 2.5,
      fadeImpulseMaxSpread: 1.015,
      fadeImpulseLimitOffset: 0.005,
      fadeImpulseMinDepth: 300,
      fadeImpulseCooldownMs: 30_000,
      fadeImpulseDurations: ['5m', '15m'],
      dryRun: true,
    })),
  },
}))

// Mock ActivityLogger
vi.mock('@/services/trading/ActivityLogger', () => ({
  activityLogger: {
    logTrade: vi.fn(),
    logWarning: vi.fn(),
  },
}))

// Mock TradingService
const mockPlaceBet = vi.fn().mockResolvedValue({ success: true, orderId: 'order-1' })
vi.mock('@/services/trading/TradingService', () => ({
  tradingService: {
    placeBet: (...args: unknown[]) => mockPlaceBet(...args),
  },
}))

// Mock PolymarketClient
vi.mock('@/services/api/PolymarketClient', () => ({
  polymarketClient: {
    getEventBySlug: vi.fn(),
  },
}))

// Mock OrderBookAnalyticsService
const mockGetLatDir = vi.fn()
const mockGetVolumeSpike = vi.fn()
const mockGetAskDelta = vi.fn()
vi.mock('@/services/trading/OrderBookAnalyticsService', () => ({
  orderBookAnalyticsService: {
    start: vi.fn(),
    stop: vi.fn(),
    getLatDir: () => mockGetLatDir(),
    getVolumeSpike: () => mockGetVolumeSpike(),
    getAskDelta: (id: string) => mockGetAskDelta(id),
  },
}))

// Mock L2OrderBookTracker
const mockGetBBO = vi.fn()
const mockGetAskDepth = vi.fn(() => 500)
const mockGetBidDepth = vi.fn(() => 500)
vi.mock('@/services/trading/L2OrderBookTracker', () => ({
  l2OrderBookTracker: {
    getBBO: (id: string) => mockGetBBO(id),
    getAskDepth: () => mockGetAskDepth(),
    getBidDepth: () => mockGetBidDepth(),
    isTracking: vi.fn(() => true),
    track: vi.fn(),
  },
}))

describe('FadeImpulseStrategy', () => {
  let strategy: FadeImpulseStrategy

  beforeEach(() => {
    vi.clearAllMocks()
    strategy = new FadeImpulseStrategy()
    mockGetLatDir.mockReturnValue(null)
    mockGetVolumeSpike.mockReturnValue({ ratio: 0, currentVolume: 0, volumeMA: 0 })
    mockGetAskDelta.mockReturnValue(0)
    mockGetBBO.mockReturnValue(null)
  })

  afterEach(async () => {
    await strategy.stop()
  })

  // ─── Config ───────────────────────────────────────

  describe('fadeConfig', () => {
    it('reads from settingsStore', () => {
      const cfg = strategy.fadeConfig
      expect(cfg.enabled).toBe(true)
      expect(cfg.tradeSize).toBe(1.00)
      expect(cfg.priceThresh).toBe(0.04)
      expect(cfg.latDirThresh).toBe(40)
      expect(cfg.volSpikeThresh).toBe(2.5)
      expect(cfg.maxSpread).toBe(1.015)
      expect(cfg.limitOffset).toBe(0.005)
      expect(cfg.durations).toEqual(['5m', '15m'])
    })
  })

  // ─── Lifecycle ────────────────────────────────────

  describe('lifecycle', () => {
    it('initializes', async () => {
      await strategy.initialize()
      expect(strategy.name).toBe('Fade Impulse')
    })

    it('starts and stops', async () => {
      strategy._enabled = true
      await strategy.start()
      expect(strategy.status).toBe('running')

      await strategy.stop()
      expect(strategy.status).toBe('idle')
    })

    it('does not start when not enabled', async () => {
      strategy._enabled = false
      await strategy.start()
      expect(strategy.status).not.toBe('running')
    })
  })

  // ─── Impulse Detection Logic ──────────────────────

  describe('evaluateMarket (via scan)', () => {
    const mockMarket = {
      id: 'market-1',
      active: true,
      closed: false,
      clobTokenIds: ['up-token', 'down-token'],
      outcomePrices: [0.48, 0.52],
      outcomes: ['Up', 'Down'],
    }

    it('skips when no impulse detected', async () => {
      // No triggers fire — all return sub-threshold values
      mockGetAskDelta.mockReturnValue(0.01) // below 0.04 threshold
      mockGetLatDir.mockReturnValue({ normX1000: 10 }) // below 40 threshold
      mockGetVolumeSpike.mockReturnValue({ ratio: 1.0 }) // below 2.5 threshold

      mockGetBBO
        .mockReturnValueOnce({ bid: 0.45, ask: 0.48, spread: 0.03 })
        .mockReturnValueOnce({ bid: 0.49, ask: 0.52, spread: 0.03 })

      // Access private method for unit testing
      const evaluateMarket = (strategy as unknown as {
        evaluateMarket: (m: unknown, slug: string, windowEnd: number, cfg: unknown) => Promise<void>
      }).evaluateMarket.bind(strategy)

      await evaluateMarket(mockMarket, 'test-slug', Date.now() + 300_000, strategy.fadeConfig)

      expect(mockPlaceBet).not.toHaveBeenCalled()
    })

    it('places orders when ask delta triggers impulse', async () => {
      mockGetAskDelta.mockReturnValue(0.05) // above 0.04 threshold

      mockGetBBO
        .mockImplementation((id: string) => {
          if (id === 'up-token') return { bid: 0.45, ask: 0.48, spread: 0.03 }
          return { bid: 0.49, ask: 0.52, spread: 0.03 }
        })

      const evaluateMarket = (strategy as unknown as {
        evaluateMarket: (m: unknown, slug: string, windowEnd: number, cfg: unknown) => Promise<void>
      }).evaluateMarket.bind(strategy)

      await evaluateMarket(mockMarket, 'test-slug', Date.now() + 300_000, strategy.fadeConfig)

      // Should place 2 orders: favorite + underdog
      expect(mockPlaceBet).toHaveBeenCalledTimes(2)

      // Favorite (NO side, more expensive at 0.52) should be first
      expect(mockPlaceBet.mock.calls[0][1]).toBe('no') // favorite
      expect(mockPlaceBet.mock.calls[0][3]).toMatchObject({
        orderType: 'GTC',
        postOnly: true,
        strategy: 'fade-impulse',
      })

      // Underdog (YES side, cheaper at 0.48) with limit offset
      expect(mockPlaceBet.mock.calls[1][1]).toBe('yes') // underdog
      expect(mockPlaceBet.mock.calls[1][3].limitPrice).toBeCloseTo(0.475, 3) // 0.48 - 0.005
    })

    it('places orders when lat_dir triggers impulse', async () => {
      mockGetAskDelta.mockReturnValue(0.01) // below threshold
      mockGetLatDir.mockReturnValue({ normX1000: 50, raw: 0.5, norm: 0.00005 }) // above 40 threshold

      mockGetBBO
        .mockImplementation((id: string) => {
          if (id === 'up-token') return { bid: 0.45, ask: 0.48, spread: 0.03 }
          return { bid: 0.49, ask: 0.52, spread: 0.03 }
        })

      const evaluateMarket = (strategy as unknown as {
        evaluateMarket: (m: unknown, slug: string, windowEnd: number, cfg: unknown) => Promise<void>
      }).evaluateMarket.bind(strategy)

      await evaluateMarket(mockMarket, 'test-slug', Date.now() + 300_000, strategy.fadeConfig)

      expect(mockPlaceBet).toHaveBeenCalledTimes(2)
    })

    it('places orders when volume spike triggers', async () => {
      mockGetAskDelta.mockReturnValue(0.01) // below
      mockGetLatDir.mockReturnValue({ normX1000: 10 }) // below
      mockGetVolumeSpike.mockReturnValue({ ratio: 3.0, currentVolume: 10000, volumeMA: 3333 }) // above 2.5

      mockGetBBO
        .mockImplementation((id: string) => {
          if (id === 'up-token') return { bid: 0.45, ask: 0.48, spread: 0.03 }
          return { bid: 0.49, ask: 0.52, spread: 0.03 }
        })

      const evaluateMarket = (strategy as unknown as {
        evaluateMarket: (m: unknown, slug: string, windowEnd: number, cfg: unknown) => Promise<void>
      }).evaluateMarket.bind(strategy)

      await evaluateMarket(mockMarket, 'test-slug', Date.now() + 300_000, strategy.fadeConfig)

      expect(mockPlaceBet).toHaveBeenCalledTimes(2)
    })

    it('respects spread gate', async () => {
      mockGetAskDelta.mockReturnValue(0.05) // impulse detected

      // Combined ask = 0.80 + 0.25 = 1.05 — above 1.015 threshold
      mockGetBBO
        .mockImplementation((id: string) => {
          if (id === 'up-token') return { bid: 0.75, ask: 0.80, spread: 0.05 }
          return { bid: 0.20, ask: 0.25, spread: 0.05 }
        })

      const evaluateMarket = (strategy as unknown as {
        evaluateMarket: (m: unknown, slug: string, windowEnd: number, cfg: unknown) => Promise<void>
      }).evaluateMarket.bind(strategy)

      await evaluateMarket(mockMarket, 'test-slug', Date.now() + 300_000, strategy.fadeConfig)

      expect(mockPlaceBet).not.toHaveBeenCalled()
    })

    it('respects depth gate', async () => {
      mockGetAskDelta.mockReturnValue(0.05)
      mockGetAskDepth.mockReturnValue(100) // below 300 threshold
      mockGetBidDepth.mockReturnValue(100)

      mockGetBBO
        .mockImplementation((id: string) => {
          if (id === 'up-token') return { bid: 0.45, ask: 0.48, spread: 0.03 }
          return { bid: 0.49, ask: 0.52, spread: 0.03 }
        })

      const evaluateMarket = (strategy as unknown as {
        evaluateMarket: (m: unknown, slug: string, windowEnd: number, cfg: unknown) => Promise<void>
      }).evaluateMarket.bind(strategy)

      await evaluateMarket(mockMarket, 'test-slug', Date.now() + 300_000, strategy.fadeConfig)

      expect(mockPlaceBet).not.toHaveBeenCalled()
    })
  })

  // ─── Strategy Identity ────────────────────────────

  describe('identity', () => {
    it('has correct name and type', () => {
      expect(strategy.name).toBe('Fade Impulse')
      expect(strategy.strategyType).toBe('mechanical')
      expect(strategy.description).toContain('polyrec')
    })
  })
})
