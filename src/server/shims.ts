/**
 * Browser globals the trading services expect, for running them in Node.
 * Import this before anything from src/services or src/stores.
 *
 * localStorage is in memory except for the keys in PERSISTED_KEYS, which the
 * snapshot saves to disk. Settings are deliberately not among them, so nothing
 * that could hold a credential is ever written to the server's volume.
 */

import 'fake-indexeddb/auto'

export const PERSISTED_KEYS = ['apb:btc-signal-samples', 'apb:micro-signal-samples', 'alphapolybot:maker-fill-stats:v2']

export class MemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length(): number { return this.map.size }
  key(i: number): string | null { return [...this.map.keys()][i] ?? null }
  getItem(k: string): string | null { return this.map.get(k) ?? null }
  setItem(k: string, v: string): void { this.map.set(k, String(v)) }
  removeItem(k: string): void { this.map.delete(k) }
  clear(): void { this.map.clear() }
}

const g = globalThis as unknown as Record<string, unknown>
const define = (name: string, value: unknown) =>
  Object.defineProperty(g, name, { value, configurable: true, writable: true })

if (typeof document === 'undefined') {
  define('localStorage', new MemoryStorage())
  // Services call window.setTimeout / window.setInterval. No `document` is
  // defined, so libraries still see that this is not a browser.
  define('window', globalThis)
  // OpenRouter requests read window.location.origin for their Referer header
  define('location', new URL('http://localhost/'))
}
