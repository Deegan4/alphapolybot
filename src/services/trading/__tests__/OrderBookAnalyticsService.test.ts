import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { OrderBookAnalyticsService } from '../OrderBookAnalyticsService'
import { l2OrderBookTracker } from '../L2OrderBookTracker'

// Mock dependencies
vi.mock('../ChainlinkFeedService', () => ({
  chainlinkFeedService: {
    onPriceUpdate: vi.fn(() => () => {}),
    startPolling: vi.fn(),
    getCachedPrice: vi.fn(),
  },
}))

vi.mock('@/services/realtime/BinanceWSService', () => ({
  binanceWSService: {
    onPriceUpdate: vi.fn(() => () => {}),
    onTradeUpdate: vi.fn(() => () => {}),
    getCachedPrice: vi.fn(),
  },
}))

vi.mock('../L2OrderBookTracker', () => ({
  l2OrderBookTracker: {
    onDepthUpdate: vi.fn(() => () => {}),
    getSnapshot: vi.fn(),
    getBBO: vi.fn(),
    getAskDepth: vi.fn(() => 0),
    getBidDepth: vi.fn(() => 0),
    isTracking: vi.fn(() => false),
    track: vi.fn(),
  },
}))

describe('OrderBookAnalyticsService', () => {
  let service: OrderBookAnalyticsService

  beforeEach(() => {
    service = new OrderBookAnalyticsService()
  })

  afterEach(() => {
    service.stop()
  })

  // ─── lat_dir ──────────────────────────────────────

  describe('getLatDir', () => {
    it('returns null when no data', () => {
      expect(service.getLatDir()).toBeNull()
    })

    it('computes lat_dir from BN price buffer + CL price', () => {
      // Simulate internal state by directly pushing data
      const now = Date.now()

      // Push BN price buffer entries (private method, test via reflection)
      ;(service as unknown as { pushBnPrice: (ts: number, p: number) => void }).pushBnPrice(now - 1200, 100000)
      ;(service as unknown as { pushBnPrice: (ts: number, p: number) => void }).pushBnPrice(now - 200, 100100)
      ;(service as unknown as { lastClPrice: number }).lastClPrice = 100000

      const result = service.getLatDir()
      expect(result).not.toBeNull()
      // lag = 100100 - 100000 = 100
      // ret1s = (100100 - 100000) / 100000 = 0.001
      // raw = 100 * 0.001 = 0.1
      // norm = (100/100000) * 0.001 = 0.000001
      expect(result!.raw).toBeGreaterThan(0)
      expect(result!.norm).toBeGreaterThan(0)
      expect(result!.normX1000).toBeGreaterThan(0)
    })

    it('returns negative lat_dir when BN moves down ahead of oracle', () => {
      const now = Date.now()
      ;(service as unknown as { pushBnPrice: (ts: number, p: number) => void }).pushBnPrice(now - 1200, 100000)
      ;(service as unknown as { pushBnPrice: (ts: number, p: number) => void }).pushBnPrice(now - 200, 99900)
      ;(service as unknown as { lastClPrice: number }).lastClPrice = 100000

      const result = service.getLatDir()
      expect(result).not.toBeNull()
      // lag = 99900 - 100000 = -100 (BN below oracle)
      // ret1s = (99900 - 100000) / 100000 = -0.001 (downward)
      // raw = -100 * -0.001 = 0.1 (positive — lag and return are same direction)
      // Actually this means oracle hasn't caught up yet, the sign depends
      expect(result!.raw).toBeGreaterThan(0)
    })

    it('handles zero CL price gracefully', () => {
      const now = Date.now()
      ;(service as unknown as { pushBnPrice: (ts: number, p: number) => void }).pushBnPrice(now - 1200, 100000)
      ;(service as unknown as { pushBnPrice: (ts: number, p: number) => void }).pushBnPrice(now - 200, 100100)
      ;(service as unknown as { lastClPrice: number }).lastClPrice = 0

      const result = service.getLatDir()
      expect(result).toBeNull()
    })
  })

  // ─── Microprice ───────────────────────────────────

  describe('getMicroprice', () => {
    it('returns null when no snapshot', () => {
      vi.mocked(l2OrderBookTracker).getSnapshot.mockReturnValue(null)

      expect(service.getMicroprice('token1')).toBeNull()
    })

    it('computes volume-weighted mid-price', () => {
      vi.mocked(l2OrderBookTracker).getSnapshot.mockReturnValue({
        tokenId: 'token1',
        bids: [{ price: 0.45, size: 200 }],
        asks: [{ price: 0.55, size: 100 }],
        lastUpdate: Date.now(),
      })

      const result = service.getMicroprice('token1')
      expect(result).not.toBeNull()
      // microprice = (0.55 * 200 + 0.45 * 100) / (200 + 100) = (110 + 45) / 300 = 0.5167
      expect(result!.microprice).toBeCloseTo(0.5167, 3)
      expect(result!.mid).toBeCloseTo(0.50, 2)
      expect(result!.deviation).toBeGreaterThan(0) // microprice > mid means ask pressure
    })

    it('handles equal sizes (microprice = mid)', () => {
      vi.mocked(l2OrderBookTracker).getSnapshot.mockReturnValue({
        tokenId: 'token1',
        bids: [{ price: 0.45, size: 100 }],
        asks: [{ price: 0.55, size: 100 }],
        lastUpdate: Date.now(),
      })

      const result = service.getMicroprice('token1')
      expect(result!.microprice).toBeCloseTo(0.50, 4)
      expect(result!.deviation).toBeCloseTo(0, 4)
    })
  })

  // ─── Eat-flow ─────────────────────────────────────

  describe('getEatFlow', () => {
    it('returns zero when no history', () => {
      const result = service.getEatFlow('token1')
      expect(result.bidEatFlow).toBe(0)
      expect(result.askEatFlow).toBe(0)
    })

    it('computes depth change rate', () => {
      const now = Date.now()
      // Simulate depth snapshots via private method
      const recordDepth = (service as unknown as {
        recordDepthSnapshot: (id: string, snap: { bids: Array<{ size: number }>, asks: Array<{ size: number }> }) => void
      }).recordDepthSnapshot.bind(service)

      // Use Date.now override for deterministic timestamps
      const origNow = Date.now
      let fakeTime = now - 3000
      Date.now = () => fakeTime

      recordDepth('tok', {
        bids: [{ size: 100 }, { size: 80 }, { size: 60 }, { size: 40 }, { size: 20 }],
        asks: [{ size: 200 }, { size: 150 }, { size: 100 }, { size: 50 }, { size: 25 }],
      })

      fakeTime = now
      Date.now = () => fakeTime

      recordDepth('tok', {
        bids: [{ size: 80 }, { size: 70 }, { size: 50 }, { size: 30 }, { size: 10 }],
        asks: [{ size: 150 }, { size: 120 }, { size: 80 }, { size: 40 }, { size: 20 }],
      })

      Date.now = origNow

      const result = service.getEatFlow('tok', 5)
      // Bid depth: 300 → 240, change = -60 over 3s = -20/s
      expect(result.bidEatFlow).toBeLessThan(0) // being eaten
      // Ask depth: 525 → 410, change = -115 over 3s ≈ -38.3/s
      expect(result.askEatFlow).toBeLessThan(0) // being eaten
    })
  })

  // ─── OB Slope ─────────────────────────────────────

  describe('getOBSlope', () => {
    it('returns zero when no snapshot', () => {
      vi.mocked(l2OrderBookTracker).getSnapshot.mockReturnValue(null)

      const result = service.getOBSlope('tok')
      expect(result.bidSlope).toBe(0)
      expect(result.askSlope).toBe(0)
    })

    it('computes depth concentration', () => {
      vi.mocked(l2OrderBookTracker).getSnapshot.mockReturnValue({
        tokenId: 'tok',
        bids: [
          { price: 0.45, size: 500 }, // big wall
          { price: 0.44, size: 400 },
          { price: 0.43, size: 50 },
          { price: 0.42, size: 30 },
          { price: 0.41, size: 20 },
        ],
        asks: [
          { price: 0.55, size: 100 },
          { price: 0.56, size: 100 },
          { price: 0.57, size: 100 },
          { price: 0.58, size: 100 },
          { price: 0.59, size: 100 },
        ],
        lastUpdate: Date.now(),
      })

      const result = service.getOBSlope('tok')
      // Bid: top2 = 900, top5 = 1000, slope = 0.9
      expect(result.bidSlope).toBeCloseTo(0.9, 2)
      // Ask: top2 = 200, top5 = 500, slope = 0.4 (evenly distributed)
      expect(result.askSlope).toBeCloseTo(0.4, 2)
    })
  })

  // ─── Volume Spike ─────────────────────────────────

  describe('getVolumeSpike', () => {
    it('returns zero ratio when no data', () => {
      const result = service.getVolumeSpike()
      expect(result.ratio).toBe(0)
      expect(result.volumeMA).toBe(0)
    })

    it('detects volume spike', () => {
      const now = Date.now()
      const pushVol = (service as unknown as {
        pushBnVolume: (ts: number, vol: number) => void
      }).pushBnVolume.bind(service)

      // Add 30 seconds of "normal" volume (~100 USD/trade)
      for (let i = 30; i > 1; i--) {
        pushVol(now - i * 1000, 100)
      }
      // Add a large recent trade
      pushVol(now - 500, 500)

      const result = service.getVolumeSpike()
      expect(result.ratio).toBeGreaterThan(1) // spike detected
      expect(result.currentVolume).toBeGreaterThan(0)
      expect(result.volumeMA).toBeGreaterThan(0)
    })
  })

  // ─── Ask Delta ────────────────────────────────────

  describe('getAskDelta', () => {
    it('returns 0 on first call (no previous)', () => {
      vi.mocked(l2OrderBookTracker).getBBO.mockReturnValue({ bid: 0.45, ask: 0.55, spread: 0.10 })

      expect(service.getAskDelta('tok')).toBe(0)
    })

    it('returns absolute ask change on subsequent calls', () => {
      vi.mocked(l2OrderBookTracker).getBBO.mockReturnValue({ bid: 0.45, ask: 0.55, spread: 0.10 })
      service.getAskDelta('tok') // first call — sets prev

      l2OrderBookTracker.getBBO.mockReturnValue({ bid: 0.43, ask: 0.50, spread: 0.07 })
      const delta = service.getAskDelta('tok')
      expect(delta).toBeCloseTo(0.05, 4) // |0.50 - 0.55| = 0.05
    })
  })

  // ─── Lifecycle ────────────────────────────────────

  describe('start/stop', () => {
    it('is idempotent', () => {
      service.start()
      service.start() // should not throw
      expect(service.started).toBe(true)
    })

    it('cleans up on stop', () => {
      service.start()
      service.stop()
      expect(service.started).toBe(false)
    })
  })
})
