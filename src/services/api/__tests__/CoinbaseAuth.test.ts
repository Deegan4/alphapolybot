// @vitest-environment node
// jose's ES256 signing relies on Node's native Web Crypto. jsdom ships its own
// CryptoKey shim that fails jose's instanceof checks ("payload must be an instance
// of Uint8Array"), so this crypto-only suite runs in the node environment.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { exportPKCS8, generateKeyPair, decodeJwt, decodeProtectedHeader } from 'jose'

// Strip Zustand's persist wrapper so store mutations don't hit localStorage
// (same pattern as settingsStore.test.ts). We're testing signing, not persistence.
vi.mock('zustand/middleware', async () => {
  const actual = await vi.importActual<typeof import('zustand/middleware')>('zustand/middleware')
  return { ...actual, persist: (fn: unknown) => fn }
})

import { buildCoinbaseAuthHeader } from '../CoinbaseAuth'
import { useSettingsStore } from '@/stores/settingsStore'

async function setTestKey(name = 'organizations/test/apiKeys/abc') {
  const { privateKey } = await generateKeyPair('ES256', { extractable: true })
  const pem = await exportPKCS8(privateKey)
  useSettingsStore.getState().setCoinbaseApiKeyName(name)
  useSettingsStore.getState().setCoinbaseApiPrivateKey(pem)
  return { name, pem }
}

describe('CoinbaseAuth', () => {
  beforeEach(() => {
    useSettingsStore.getState().setCoinbaseApiKeyName('')
    useSettingsStore.getState().setCoinbaseApiPrivateKey('')
  })

  it('throws when credentials are not configured', async () => {
    await expect(buildCoinbaseAuthHeader('GET', '/api/v3/brokerage/accounts'))
      .rejects.toThrow(/not configured/i)
  })

  it('builds a signed ES256 JWT with correct claims', async () => {
    const { name } = await setTestKey()
    const header = await buildCoinbaseAuthHeader('GET', '/api/v3/brokerage/accounts')
    expect(header.Authorization).toMatch(/^Bearer /)

    const jwt = header.Authorization.slice('Bearer '.length)
    const protectedHeader = decodeProtectedHeader(jwt)
    const claims = decodeJwt(jwt)

    expect(protectedHeader.alg).toBe('ES256')
    expect(protectedHeader.kid).toBe(name)
    expect((protectedHeader as { nonce?: string }).nonce).toBeTruthy()
    expect(claims.sub).toBe(name)
    expect(claims.iss).toBe('cdp')
    expect(claims.uri).toBe('GET api.coinbase.com/api/v3/brokerage/accounts')
    expect(claims.exp! - claims.nbf!).toBe(120)
  })

  it('encodes method and path into the uri claim', async () => {
    await setTestKey('keyname')
    const header = await buildCoinbaseAuthHeader('POST', '/api/v3/brokerage/orders')
    const claims = decodeJwt(header.Authorization.slice('Bearer '.length))
    expect(claims.uri).toBe('POST api.coinbase.com/api/v3/brokerage/orders')
  })
})
