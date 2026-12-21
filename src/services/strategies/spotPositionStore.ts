import type { SpotPosition } from '@/types'

/**
 * Keeps Coinbase spot positions, and orders whose outcome is not known yet, across page reloads.
 *
 * localStorage because its writes finish before the call returns: an order is recorded
 * before it is sent, so a reload at any moment can still find out what happened to it.
 */

const STORAGE_KEY = 'alphapolybot-spot-positions'

export interface PendingSpotOrder {
  symbol: string
  productId: string
  side: 'BUY' | 'SELL'
  clientOrderId: string
  /** Known once Coinbase has confirmed that it has the order */
  orderId?: string
  placedAt: number
  /** Price and signal strength at the decision, for the trade log */
  price: number
  confidence: number
  exitReason?: string
}

export interface SpotState {
  positions: SpotPosition[]
  pending: PendingSpotOrder[]
}

export function loadSpotState(): SpotState {
  const empty: SpotState = { positions: [], pending: [] }
  if (typeof localStorage === 'undefined') return empty // the hosted server keeps its own snapshot
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<SpotState> | null
    return { positions: saved?.positions ?? [], pending: saved?.pending ?? [] }
  } catch (error) {
    console.error('[SpotPositions] Saved positions could not be read:', error)
    return empty
  }
}

/** Returns false when nothing was saved, so a live buy can be held back */
export function saveSpotState(state: SpotState): boolean {
  if (typeof localStorage === 'undefined') return false
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
    return true
  } catch (error) {
    console.error('[SpotPositions] Positions could not be saved:', error)
    return false
  }
}
