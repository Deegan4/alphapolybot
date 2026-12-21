// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import '../shims'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import type { Server } from 'node:http'
import { loadConfig, unusedSecrets } from '../config'
import { createStatusServer, isAuthorized, renderPage, type BotStatus } from '../statusServer'
import { readSnapshot, restoreLocal, restoreStores, writeSnapshot } from '../snapshot'
import { indexedDBService } from '@/services/storage'
import { tradeLogger } from '@/services/trading/TradeLogger'

const status: BotStatus = {
  startedAt: 0, paperBalance: 100, halted: null, feeds: [], strategies: [], results: [], openPositions: [],
  signals: { recorded: 0, resolved: 0, rows: [] },
  activity: [{ t: 0, type: 'info', message: '<script>alert(1)</script>' }],
}
const basic = (pw: string) => `Basic ${Buffer.from(`bot:${pw}`).toString('base64')}`

describe('config', () => {
  it('defaults to the strategies that need no key', () => {
    expect(loadConfig({}).strategies).toEqual(['btc-updown', 'mean-reversion'])
  })
  it('refuses to start when asked to trade live', () => {
    expect(() => loadConfig({ DRY_RUN: 'false' })).toThrow(/only supports dry run/)
    expect(() => loadConfig({ DRY_RUN: 'true' })).not.toThrow()
  })
  it('rejects unsupported strategies, bad numbers and an LLM run without a key', () => {
    expect(() => loadConfig({ STRATEGIES: 'micro-momentum' })).toThrow(/not supported/)
    expect(() => loadConfig({ PAPER_BALANCE_USD: '-5' })).toThrow(/positive number/)
    expect(() => loadConfig({ STRATEGIES: 'llm-prediction' })).toThrow(/OPENROUTER_API_KEY/)
  })
  it('names trading secrets that should not be there', () => {
    expect(unusedSecrets({ POLYMARKET_SECRET_KEY: 'x', COINBASE_API_KEY: '', PORT: '1' })).toEqual(['POLYMARKET_SECRET_KEY'])
  })
})

describe('status server', () => {
  let server: Server | undefined
  const start = async (password: string | null) => {
    server = createStatusServer({ password, isReady: () => true, getStatus: () => status })
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  afterEach(() => { server?.close(); server = undefined })

  it('leaves only the health check open', async () => {
    const url = await start('secret')
    const health = await fetch(`${url}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ ok: true })
    for (const p of ['/', '/api/status', '/nope']) expect((await fetch(url + p)).status).toBe(401)
    expect((await fetch(url, { headers: { authorization: basic('wrong') } })).status).toBe(401)
    const page = await fetch(url, { headers: { authorization: basic('secret') } })
    expect(page.status).toBe(200)
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'")
  })
  it('is off without a password, and never accepts writes', async () => {
    const url = await start(null)
    expect((await fetch(url)).status).toBe(404)
    expect((await fetch(`${url}/health`, { method: 'POST' })).status).toBe(405)
  })
  it('handles malformed credentials and escapes page text', () => {
    expect(isAuthorized(undefined, 'x')).toBe(false)
    expect(isAuthorized('Basic !!!', 'x')).toBe(false)
    expect(isAuthorized(basic('a:b'), 'a:b')).toBe(true)
    expect(renderPage(status)).not.toContain('<script>')
  })
})

describe('snapshot', () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'bot-')) })
  afterEach(() => rm(dir, { recursive: true, force: true }))

  it('brings back trades, positions and signal samples, but never settings', async () => {
    await indexedDBService.initialize()
    const trade = { id: 't1', timestamp: Date.now(), marketId: '42', strategy: 'btc' }
    await indexedDBService.storeTradeRecord(trade as never)
    localStorage.setItem('apb:btc-signal-samples', '[1]')
    localStorage.setItem('alphapolybot-settings', 'would hold keys')
    const position = { symbol: 'BTC', entryPrice: 5 } as never
    await writeSnapshot(dir, { spotPositions: [position], spotResults: [] })

    localStorage.clear()
    const snap = (await readSnapshot(dir))!
    expect(JSON.stringify(snap)).not.toContain('would hold keys')
    expect(snap.spotPositions).toEqual([position])
    restoreLocal(snap)
    expect(localStorage.getItem('apb:btc-signal-samples')).toBe('[1]')
    expect(await restoreStores(snap)).toBeGreaterThan(0)
    expect(await indexedDBService.loadTradeRecords()).toContainEqual(trade)
  })
  it('starts empty with no file and keeps a damaged one', async () => {
    expect(await readSnapshot(dir)).toBeNull()
    await writeFile(path.join(dir, 'bot-state.json'), '{broken')
    expect(await readSnapshot(dir)).toBeNull()
    expect((await readdir(dir))[0]).toContain('unreadable')
  })
})

describe('closing a trade record', () => {
  it('finds a trade by slug when the market id is numeric', () => {
    const id = tradeLogger.logEntry({
      marketId: '42', slug: 'btc-updown-15m-x', question: '', outcomes: [], strategy: 'btc', side: 'BUY', outcome: 'yes',
      marketPrice: 0.4, kellyFraction: 0, kellyBetSize: 1, actualBetSize: 1, orderType: 'FOK', success: true,
    })
    expect(tradeLogger.findOpenRecord('btc-updown-15m-x', 'btc', 'yes')?.id).toBe(id)
  })
})
