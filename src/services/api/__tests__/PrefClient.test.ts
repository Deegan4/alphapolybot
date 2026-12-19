import { describe, it, expect, beforeEach, vi } from 'vitest'
import { PrefClient, PrefAuthError } from '../PrefClient'

// Mock axios — same pattern as CryptoComClient.test.ts
vi.mock('axios', () => {
  const mockAxiosInstance = {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
    defaults: { headers: { common: {} } },
    interceptors: {
      response: { use: vi.fn() },
      request: { use: vi.fn() },
    },
  }
  return {
    default: { create: vi.fn(() => mockAxiosInstance) },
    __mockInstance: mockAxiosInstance,
  }
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let mockAxios: any

beforeEach(async () => {
  const axios = await import('axios')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mockAxios = (axios as any).__mockInstance
  vi.clearAllMocks()
  mockAxios.defaults.headers.common = {}
})

describe('PrefClient', () => {
  let client: PrefClient

  beforeEach(() => {
    client = new PrefClient()
  })

  describe('setApiKey', () => {
    it('sets Authorization: Bearer header', () => {
      client.setApiKey('pref_agent_xxx')
      expect(mockAxios.defaults.headers.common.Authorization).toBe('Bearer pref_agent_xxx')
      expect(client.isConfigured()).toBe(true)
    })

    it('clears header on empty key', () => {
      client.setApiKey('pref_agent_xxx')
      client.setApiKey('')
      expect(mockAxios.defaults.headers.common.Authorization).toBeUndefined()
      expect(client.isConfigured()).toBe(false)
    })

    it('trims whitespace from key', () => {
      client.setApiKey('  pref_agent_xxx  ')
      expect(mockAxios.defaults.headers.common.Authorization).toBe('Bearer pref_agent_xxx')
    })
  })

  describe('callTool', () => {
    it('throws PrefAuthError when key not set', async () => {
      await expect(client.callTool('any_tool')).rejects.toBeInstanceOf(PrefAuthError)
      expect(mockAxios.post).not.toHaveBeenCalled()
    })

    it('sends JSON-RPC 2.0 envelope with name and arguments', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: { jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true } } },
      })

      await client.callTool('some.tool', { foo: 'bar' })

      expect(mockAxios.post).toHaveBeenCalledWith(
        '/mcp',
        expect.objectContaining({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { name: 'some.tool', arguments: { foo: 'bar' } },
        }),
        undefined,
      )
    })

    it('prefers structuredContent over content[0].text', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: {
          jsonrpc: '2.0', id: 1,
          result: {
            structuredContent: { source: 'structured' },
            content: [{ type: 'text', text: '{"source":"text"}' }],
          },
        },
      })

      const result = await client.callTool<{ source: string }>('any')
      expect(result.source).toBe('structured')
    })

    it('falls back to parsing content[0].text when structuredContent missing', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: {
          jsonrpc: '2.0', id: 1,
          result: { content: [{ type: 'text', text: '{"foo":42}' }] },
        },
      })

      const result = await client.callTool<{ foo: number }>('any')
      expect(result.foo).toBe(42)
    })

    it('throws PrefError on JSON-RPC error', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } },
      })

      await expect(client.callTool('any')).rejects.toMatchObject({
        message: 'Invalid params',
        code: -32602,
      })
    })

    it('throws PrefError on tool isError flag', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: {
          jsonrpc: '2.0', id: 1,
          result: { isError: true, content: [{ type: 'text', text: 'rate limited' }] },
        },
      })

      await expect(client.callTool('any')).rejects.toMatchObject({ message: 'rate limited' })
    })

    it('increments request id across calls', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: { jsonrpc: '2.0', id: 1, result: { structuredContent: {} } },
      })

      await client.callTool('a')
      await client.callTool('b')

      const firstCallBody = mockAxios.post.mock.calls[0][1]
      const secondCallBody = mockAxios.post.mock.calls[1][1]
      expect(secondCallBody.id).toBe(firstCallBody.id + 1)
    })
  })

  describe('accountStatus', () => {
    it('calls preference_account_status with no args', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: {
          jsonrpc: '2.0', id: 1,
          result: { structuredContent: {
            identity_type: 'agent',
            auth_state: { authenticated: true, identity_type: 'agent', source: 'agent' },
            daily_included_credits: { status: 'available', tier: 'unclaimed', granted: 50, used: 0, remaining: 50, credit_date: '2026-05-23', resets_at: '2026-05-24T00:00:00' },
            persistent_credits: { status: 'unavailable', balance: 0 },
            agent_handle: 'alphapolybot',
            claim_status: 'unclaimed',
          } },
        },
      })

      const status = await client.accountStatus()

      expect(mockAxios.post.mock.calls[0][1].params).toEqual({
        name: 'preference_account_status',
        arguments: {},
      })
      expect(status.identity_type).toBe('agent')
      expect(status.daily_included_credits.remaining).toBe(50)
    })
  })

  describe('searchRewardMarkets', () => {
    it('maps camelCase opts to snake_case args, omitting undefined', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: { jsonrpc: '2.0', id: 1, result: { structuredContent: { markets: [], count: 0 } } },
      })

      await client.searchRewardMarkets({ query: 'btc', minRewardRate: 100, maxSpread: 0.02, limit: 25 })

      expect(mockAxios.post.mock.calls[0][1].params.arguments).toEqual({
        query: 'btc',
        min_reward_rate: 100,
        max_spread: 0.02,
        limit: 25,
      })
    })

    it('sends empty args when no opts provided', async () => {
      client.setApiKey('pref_agent_xxx')
      mockAxios.post.mockResolvedValue({
        data: { jsonrpc: '2.0', id: 1, result: { structuredContent: { markets: [], count: 0 } } },
      })

      await client.searchRewardMarkets()
      expect(mockAxios.post.mock.calls[0][1].params.arguments).toEqual({})
    })

    it('returns parsed markets array', async () => {
      client.setApiKey('pref_agent_xxx')
      const fixture = {
        markets: [
          { condition_id: '0xabc', question: 'BTC > 100k?', reward_rate: 50, spread: 0.01, liquidity: 5000 },
          { condition_id: '0xdef', question: 'BTC < 90k?', reward_rate: 75, spread: 0.005, liquidity: 8000 },
        ],
        count: 2,
      }
      mockAxios.post.mockResolvedValue({
        data: { jsonrpc: '2.0', id: 1, result: { structuredContent: fixture } },
      })

      const result = await client.searchRewardMarkets({ maxSpread: 0.02 })
      expect(result.count).toBe(2)
      expect(result.markets[0].condition_id).toBe('0xabc')
      expect(result.markets[1].reward_rate).toBe(75)
    })
  })
})
