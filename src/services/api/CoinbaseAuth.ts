/**
 * CoinbaseAuth — ES256 JWT signer for Coinbase Advanced Trade (CDP keys).
 *
 * Coinbase requires a freshly-signed short-lived JWT per request in the
 * `Authorization: Bearer` header. Claims: sub/iss/nbf/exp + a `uri` claim of the
 * form "{METHOD} api.coinbase.com{path}". Signed ES256 (ECDSA P-256) with the CDP
 * EC private key. Credentials live (non-persisted) in settingsStore.
 *
 * API docs: https://docs.cdp.coinbase.com/advanced-trade/docs/rest-api-auth
 */
import { SignJWT, importPKCS8 } from 'jose'
import { useSettingsStore } from '@/stores/settingsStore'

const ALGORITHM = 'ES256'
const REQUEST_HOST = 'api.coinbase.com'
const JWT_TTL_SECONDS = 120

function randomNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Build the Authorization header for a Coinbase Advanced Trade request.
 * @param method HTTP method, uppercase (GET/POST/DELETE)
 * @param requestPath Path including leading slash, e.g. /api/v3/brokerage/accounts
 * @throws if Coinbase credentials are not configured in settingsStore
 */
export async function buildCoinbaseAuthHeader(
  method: string,
  requestPath: string,
): Promise<{ Authorization: string }> {
  const { coinbaseApiKeyName, coinbaseApiPrivateKey } = useSettingsStore.getState()
  if (!coinbaseApiKeyName || !coinbaseApiPrivateKey) {
    throw new Error('Coinbase API key not configured — set it in Settings → API Keys')
  }

  const privateKey = await importPKCS8(coinbaseApiPrivateKey, ALGORITHM)
  const now = Math.floor(Date.now() / 1000)
  const uri = `${method.toUpperCase()} ${REQUEST_HOST}${requestPath}`

  const jwt = await new SignJWT({ sub: coinbaseApiKeyName, iss: 'cdp', uri })
    .setProtectedHeader({ alg: ALGORITHM, kid: coinbaseApiKeyName, nonce: randomNonce() })
    .setNotBefore(now)
    .setExpirationTime(now + JWT_TTL_SECONDS)
    .sign(privateKey)

  return { Authorization: `Bearer ${jwt}` }
}
