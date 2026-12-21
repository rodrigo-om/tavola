import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Last-read message seq per channel, plus display preferences, kept between runs in `~/.tavola/tui.json` (or
 * `$TAVOLA_DATA/tui.json`). Profiles are separate per daemon URL + handle. Local to the TUI:
 * the web UI keeps its own copy in the browser.
 */
export type ReadSeqs = Record<string, number>
export type Prefs = { alerts?: string; mouse?: boolean; sidebar?: boolean }
type StateFile = { version: 1; prefs: Prefs; profiles: Record<string, ReadSeqs> }

export const readStatePath = (): string => join(process.env.TAVOLA_DATA ?? join(homedir(), '.tavola'), 'tui.json')

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const readFile = (path: string): StateFile => {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (isRecord(raw)) {
      return {
        version: 1,
        prefs: isRecord(raw.prefs) ? raw.prefs : {},
        profiles: isRecord(raw.profiles) ? (raw.profiles as Record<string, ReadSeqs>) : {},
      }
    }
  } catch {
    // Missing or corrupt: start fresh.
  }
  return { version: 1, prefs: {}, profiles: {} }
}

const writeFile = (path: string, file: StateFile): void => {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}

export const loadPrefs = (path: string): Prefs => readFile(path).prefs

/** Changes only the given preferences; false when the file can't be written. */
export const savePrefs = (path: string, change: Prefs): boolean => {
  try {
    const file = readFile(path)
    writeFile(path, { ...file, prefs: { ...file.prefs, ...change } })
    return true
  } catch {
    return false
  }
}

/** Keeps valid entries only. Seqs beyond `latestSeq` come from a board that was since reset. */
const clean = (seqs: unknown, latestSeq: number): ReadSeqs =>
  isRecord(seqs)
    ? Object.fromEntries(
        Object.entries(seqs).filter((e): e is [string, number] => Number.isInteger(e[1]) && (e[1] as number) <= latestSeq),
      )
    : {}

/** Null when this profile has never been saved (first run). */
export const loadReadSeqs = (path: string, profile: string, latestSeq: number): ReadSeqs | null => {
  const { profiles } = readFile(path)
  return Object.hasOwn(profiles, profile) ? clean(profiles[profile], latestSeq) : null
}

/**
 * Merges with what is on disk (highest seq wins), so two TUIs open at once don't undo each
 * other. Best effort: an unwritable folder must never break the chat.
 */
export const saveReadSeqs = (path: string, profile: string, seqs: ReadonlyMap<string, number>, latestSeq: number): boolean => {
  try {
    const file = readFile(path)
    const stored = clean(file.profiles[profile], latestSeq)
    file.profiles[profile] = Object.fromEntries([...seqs].map(([id, seq]) => [id, Math.max(seq, stored[id] ?? 0)]))
    writeFile(path, file)
    return true
  } catch {
    return false
  }
}
