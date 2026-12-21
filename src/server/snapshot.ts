/**
 * Saves the bot's history to one JSON file and restores it after a restart.
 * The in-memory IndexedDB behind the services is lost with the process, so
 * its stores are copied out, plus the recorders' localStorage keys and the
 * spot positions and results that Mean Reversion only keeps in memory.
 */

import { openDB } from 'idb'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { SpotPosition } from '@/types'
import { PERSISTED_KEYS } from './shims'

const DB_NAME = 'alphapolybot'

export interface SpotResult {
  t: number
  symbol: string
  pnl: number
  exitReason: string
}

export interface ServerState {
  spotPositions: SpotPosition[]
  spotResults: SpotResult[]
}

interface SnapshotFile extends ServerState {
  version: 1
  stores: Record<string, unknown[]>
  local: Record<string, string>
}

const fileIn = (dataDir: string) => path.join(dataDir, 'bot-state.json')

/** Read the snapshot, or null when there is none. An unreadable one is set aside, not overwritten. */
export async function readSnapshot(dataDir: string): Promise<SnapshotFile | null> {
  const file = fileIn(dataDir)
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  try {
    const parsed = JSON.parse(raw) as SnapshotFile
    if (parsed.version !== 1) throw new Error(`unknown version ${parsed.version}`)
    return parsed
  } catch (err) {
    const aside = `${file}.unreadable-${Date.now()}`
    await rename(file, aside)
    console.error(`[Snapshot] Could not read the saved state, starting empty. Kept it as ${aside}:`, err)
    return null
  }
}

/** Recorder samples: put back before the recorders first load */
export function restoreLocal(snap: SnapshotFile): void {
  for (const key of PERSISTED_KEYS) {
    if (typeof snap.local[key] === 'string') localStorage.setItem(key, snap.local[key])
  }
}

/** Database rows: call after the app has created the schema */
export async function restoreStores(snap: SnapshotFile): Promise<number> {
  const db = await openDB(DB_NAME)
  let rows = 0
  try {
    for (const [name, values] of Object.entries(snap.stores)) {
      if (!db.objectStoreNames.contains(name)) continue
      const tx = db.transaction(name, 'readwrite')
      for (const value of values) { void tx.store.put(value); rows++ }
      await tx.done
    }
  } finally {
    db.close()
  }
  return rows
}

export async function writeSnapshot(dataDir: string, state: ServerState): Promise<void> {
  const db = await openDB(DB_NAME)
  const stores: Record<string, unknown[]> = {}
  try {
    for (const name of db.objectStoreNames) stores[name] = await db.getAll(name)
  } finally {
    db.close()
  }
  const local: Record<string, string> = {}
  for (const key of PERSISTED_KEYS) {
    const value = localStorage.getItem(key)
    if (value != null) local[key] = value
  }
  const snap: SnapshotFile = { version: 1, stores, local, ...state }
  await mkdir(dataDir, { recursive: true })
  // Write beside, then rename: a crash mid-write cannot damage the last good copy
  const file = fileIn(dataDir)
  await writeFile(`${file}.tmp`, JSON.stringify(snap))
  await rename(`${file}.tmp`, file)
}
