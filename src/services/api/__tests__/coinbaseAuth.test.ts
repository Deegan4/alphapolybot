// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { createPrivateKey, generateKeyPairSync, verify, type KeyObject } from 'node:crypto'
import { buildCoinbaseJwt, loadCoinbaseSigner, readCoinbaseKeyFile, CoinbaseKeyError } from '../coinbaseAuth'

const KEY_NAME = 'organizations/11111111-1111-1111-1111-111111111111/apiKeys/22222222-2222-2222-2222-222222222222'
const PATH = '/api/v3/brokerage/orders'

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const sec1 = ec.privateKey.export({ type: 'sec1', format: 'pem' }) as string
const pkcs8 = ec.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string

const ed = generateKeyPairSync('ed25519')
const edJwk = ed.privateKey.export({ format: 'jwk' })
const edSecret = Buffer.concat([Buffer.from(edJwk.d!, 'base64url'), Buffer.from(edJwk.x!, 'base64url')]).toString('base64')

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())

/** Checks the signature with Node's crypto, independently of the code under test */
function check(jwt: string, publicKey: KeyObject): { header: Record<string, string>; claims: Record<string, unknown> } {
  const [header, claims, signature] = jwt.split('.')
  const data = Buffer.from(`${header}.${claims}`)
  const sig = Buffer.from(signature, 'base64url')
  const valid = publicKey.asymmetricKeyType === 'ec'
    ? verify('sha256', data, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig)
    : verify(null, data, publicKey, sig)
  expect(valid).toBe(true)
  return { header: decode(header), claims: decode(claims) }
}

describe('Coinbase JWT', () => {
  it('signs the claims Coinbase asks for', async () => {
    const jwt = await buildCoinbaseJwt(await loadCoinbaseSigner(KEY_NAME, sec1), 'post', PATH)
    const { header, claims } = check(jwt, ec.publicKey)

    expect(header).toMatchObject({ alg: 'ES256', kid: KEY_NAME, typ: 'JWT' })
    expect(header.nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(claims).toMatchObject({ sub: KEY_NAME, iss: 'cdp', uri: `POST api.coinbase.com${PATH}` })
    expect((claims.exp as number) - (claims.nbf as number)).toBe(120)
  })

  it.each([
    ['line breaks lost in a password field', sec1.replace(/\n/g, '')],
    ['line breaks as literal \\n', sec1.replace(/\n/g, '\\n')],
    ['PKCS#8 instead of SEC1', pkcs8],
  ])('reads a private key with %s', async (_name, secret) => {
    check(await buildCoinbaseJwt(await loadCoinbaseSigner(KEY_NAME, secret), 'GET', PATH), ec.publicKey)
  })

  it('reads a whole key file pasted into the secret field', async () => {
    const file = JSON.stringify({ name: KEY_NAME, privateKey: sec1 })
    expect(readCoinbaseKeyFile(file)).toEqual({ name: KEY_NAME, secret: sec1 })
    const signer = await loadCoinbaseSigner('', file)
    expect(signer.keyName).toBe(KEY_NAME)
  })

  it('signs with an Ed25519 key', async () => {
    const id = '22222222-2222-2222-2222-222222222222'
    const { header } = check(await buildCoinbaseJwt(await loadCoinbaseSigner(id, edSecret), 'GET', PATH), ed.publicKey)
    expect(header).toMatchObject({ alg: 'EdDSA', kid: id })
  })

  it('uses a new nonce for every request', async () => {
    const signer = await loadCoinbaseSigner(KEY_NAME, sec1)
    const [a, b] = await Promise.all([1, 2].map(() => buildCoinbaseJwt(signer, 'GET', PATH)))
    expect(decode(a.split('.')[0]).nonce).not.toBe(decode(b.split('.')[0]).nonce)
  })

  it.each([
    ['an expired old-style key', 'a1B2c3D4e5F6g7H8', 'c2VjcmV0c2VjcmV0c2VjcmV0', /old-style/],
    ['a cut-off private key', KEY_NAME, sec1.slice(0, 80), /cut off/],
    ['a damaged private key', KEY_NAME, '-----BEGIN EC PRIVATE KEY-----AAAA-----END EC PRIVATE KEY-----', /could not be read/],
    ['a secret of the wrong length', KEY_NAME, 'c2hvcnQ=', /could not be read/],
    ['half a key file', '', '{"name": "x"', /not complete/],
    ['a missing secret', KEY_NAME, '', /Enter both/],
  ])('explains %s', async (_name, key, secret, message) => {
    const error = await loadCoinbaseSigner(key, secret).catch(e => e)
    expect(error).toBeInstanceOf(CoinbaseKeyError)
    expect(error.message).toMatch(message)
  })

  it('refuses a key on another curve', async () => {
    const other = createPrivateKey(generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey.export({ type: 'sec1', format: 'pem' }))
    await expect(loadCoinbaseSigner(KEY_NAME, other.export({ type: 'sec1', format: 'pem' }) as string)).rejects.toBeInstanceOf(CoinbaseKeyError)
  })
})
