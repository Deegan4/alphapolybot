/**
 * Coinbase Developer Platform (CDP) API key login.
 *
 * Every REST request carries its own short-lived JWT, signed with the key's private half.
 * Coinbase's older key + secret (HMAC) logins expired in February 2025.
 *
 * Two key types exist: ECDSA P-256 (a PEM block, ES256) and Ed25519 (base64, EdDSA).
 * Coinbase's docs ask for ES256; its official Python SDK signs with both, so both work here.
 */

import * as ed25519 from '@noble/ed25519'

const API_HOST = 'api.coinbase.com'
const JWT_LIFETIME_S = 120

/** DER bytes for AlgorithmIdentifier { ecPublicKey, prime256v1 } */
const P256_ALGORITHM = [
  0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01,
  0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
]

/** The key can't be used as entered. The message is safe to show: it never contains the key. */
export class CoinbaseKeyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CoinbaseKeyError'
  }
}

export interface CoinbaseSigner {
  keyName: string
  algorithm: 'ES256' | 'EdDSA'
  sign(data: Uint8Array<ArrayBuffer>): Promise<Uint8Array>
}

// ─── Encoding ───────────────────────────────────────────────

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n]
  if (n < 0x100) return [0x81, n]
  return [0x82, n >> 8, n & 0xff]
}

/** WebCrypto only imports PKCS#8, but Coinbase issues SEC1 ("BEGIN EC PRIVATE KEY") */
function sec1ToPkcs8(sec1: Uint8Array): Uint8Array<ArrayBuffer> {
  const octets = [0x04, ...derLength(sec1.length), ...sec1]
  const body = [0x02, 0x01, 0x00, ...P256_ALGORITHM, ...octets]
  return new Uint8Array([0x30, ...derLength(body.length), ...body])
}

// ─── Reading a pasted key ───────────────────────────────────

/** Split a whole downloaded key file (JSON) into its two parts; null when the text isn't one */
export function readCoinbaseKeyFile(text: string): { name: string; secret: string } | null {
  if (!text.trim().startsWith('{')) return null
  try {
    const file = JSON.parse(text) as Record<string, unknown>
    const name = file.name ?? file.id
    if (typeof name === 'string' && typeof file.privateKey === 'string') {
      return { name, secret: file.privateKey }
    }
  } catch { /* handled below */ }
  throw new CoinbaseKeyError('The pasted key file is not complete. Paste all of it, or fill in the key name and secret separately.')
}

/**
 * Turn the two settings fields into something that can sign.
 * Tolerates PEM blocks whose line breaks were lost or escaped, which is what
 * a single-line password field does to them.
 */
export async function loadCoinbaseSigner(apiKey: string, secret: string): Promise<CoinbaseSigner> {
  const file = readCoinbaseKeyFile(apiKey) ?? readCoinbaseKeyFile(secret)
  const keyName = (file?.name ?? apiKey).trim()
  const rawSecret = (file?.secret ?? secret).replace(/\\n/g, '\n').trim()

  if (!keyName || !rawSecret) throw new CoinbaseKeyError('Enter both the API key name and its secret.')

  const pem = rawSecret.match(/-----BEGIN (EC )?PRIVATE KEY-----([\s\S]*?)-----END (?:EC )?PRIVATE KEY-----/)
  if (pem) return loadEcdsa(keyName, pem[2], pem[1] !== undefined)
  if (rawSecret.includes('-----')) {
    throw new CoinbaseKeyError('The private key is cut off. Copy it again, including the BEGIN and END lines.')
  }

  // CDP key names are "organizations/…/apiKeys/…" or a UUID; the expired keys had short plain ids
  if (!keyName.includes('/') && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(keyName)) {
    throw new CoinbaseKeyError(
      'This looks like an old-style Coinbase key, which Coinbase no longer accepts. Create a new one at portal.cdp.coinbase.com.',
    )
  }
  return loadEd25519(keyName, rawSecret)
}

async function loadEcdsa(keyName: string, base64Body: string, isSec1: boolean): Promise<CoinbaseSigner> {
  let key: CryptoKey
  try {
    const der = base64ToBytes(base64Body.replace(/\s/g, ''))
    key = await crypto.subtle.importKey(
      'pkcs8', isSec1 ? sec1ToPkcs8(der) : der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
    )
  } catch {
    throw new CoinbaseKeyError('The private key could not be read. Copy it again from the file Coinbase gave you.')
  }
  return {
    keyName,
    algorithm: 'ES256',
    sign: async data => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data)),
  }
}

function loadEd25519(keyName: string, secret: string): CoinbaseSigner {
  let bytes: Uint8Array
  try {
    bytes = base64ToBytes(secret.replace(/\s/g, ''))
  } catch {
    bytes = new Uint8Array()
  }
  if (bytes.length !== 32 && bytes.length !== 64) {
    throw new CoinbaseKeyError('The API secret could not be read. Copy it again from the file Coinbase gave you.')
  }
  const seed = bytes.slice(0, 32) // a 64-byte secret is seed + public key
  return { keyName, algorithm: 'EdDSA', sign: data => ed25519.signAsync(data, seed) }
}

// ─── JWT ────────────────────────────────────────────────────

/** Build the bearer token for one REST request. `path` must not include the query string. */
export async function buildCoinbaseJwt(signer: CoinbaseSigner, method: string, path: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
  const encode = (value: unknown) => toBase64Url(new TextEncoder().encode(JSON.stringify(value)))

  const header = encode({ alg: signer.algorithm, kid: signer.keyName, nonce, typ: 'JWT' })
  const claims = encode({
    sub: signer.keyName,
    iss: 'cdp',
    nbf: now,
    exp: now + JWT_LIFETIME_S,
    uri: `${method.toUpperCase()} ${API_HOST}${path}`,
  })
  const signature = await signer.sign(new TextEncoder().encode(`${header}.${claims}`))
  return `${header}.${claims}.${toBase64Url(signature)}`
}
