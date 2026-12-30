/**
 * Third-party residue: what plugins *other* than this one leave behind.
 *
 * Every rule here follows one of two judgements:
 *
 *  - **age** — the data is a cache or a log, regenerable by its owner, and old
 *    enough that no running process can plausibly still be using it;
 *  - **session association** — the data is named after one session, and that
 *    session is being deleted right now.
 *
 * Deletion is always bounded by a root the caller passes in: no path is ever
 * taken from a name that resolves outside its root, symlinks are never
 * followed, and the SQLite database billion-context keeps is never edited
 * file-by-file (it has one writer; its own tooling owns compaction). What this
 * module does for billion-context is limited to regenerable cache files, its
 * rotated log archives, its proxy logs and the per-session sidecars of sessions
 * being deleted.
 *
 * @module dsh-scrub-kit/thirdparty
 */

import { lstatSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { withinSafetyPeriod } from './logic.js'

/** Milliseconds in one day. */
export const DAY = 24 * 60 * 60 * 1000

/** Milliseconds in one hour. */
export const HOUR = 60 * 60 * 1000

/** Third-party defaults; `parseConfig` folds these into the plugin config. */
export const THIRD_PARTY_DEFAULTS = Object.freeze({
  thirdPartySweep: true,
  thirdPartyAgeDays: 7,
  thirdPartyTempHours: 24,
  orphanTempDays: 7,
  orphanTempSweep: true,
})

/**
 * Directory-name prefixes a plugin-owned temporary directory may carry. Only
 * names that start with one of these are ever considered "ownerless temp".
 */
export const ORPHAN_TEMP_PREFIXES = Object.freeze([
  'dsh-office-',
  'dsh-wen-',
  'modlens-',
  'bili-',
  'dsh-scrub-kit-',
  'dsh-scrub-reforged-',
  'dsh-session-scrub-reforged-',
])

/** `dsh-wen` render/OCR directories, handled with their own short age gate. */
const WEN_TEMP = /^dsh-office-(?:pdfgate(?:-[A-Za-z0-9_-]+)?|ocr)$/

/** The `dsh-wen` OCR scratch dir whose *children* are pruned individually. */
const WEN_OCR = 'dsh-office-ocr'

/** billion-context proxy logs left in the OS temp dir. */
const BILI_TEMP_LOG = /^bili-proxy-\d+\.log$/

/** Rotated billion-context logs; the live `bili.log` is never touched. */
const BILI_LOG_ARCHIVE = /^bili\.log\.[A-Za-z0-9_-]+$/

/** Regenerable probe cache written by `@liustack/modlens`. */
const MODLENS_CACHE = /^auto-cache\.json$/

/** The billion-context SQLite database and its companions: never touched. */
const BILI_DATABASE = /^(?:index\.db(?:-wal|-shm|\.chk)?|\.lock)$/

const DEPTH_LIMIT = 6

/** Absolute path from an XDG variable, or a fallback under the user profile. */
function xdg(env, name, homeDir, fallback) {
  const raw = env[name]
  if (typeof raw === 'string' && raw.trim() !== '') return resolve(raw.trim())
  return join(homeDir, ...fallback)
}

/**
 * Where the third-party data lives on this machine.
 *
 * Every path is derived the same way its owner derives it: XDG variables first
 * (billion-context uses `xdg()` itself, which honours them even on Windows),
 * then the profile-relative fallback.
 *
 * @param options - `{ homeDir?, env?, temp? }` injection points for tests.
 * @returns the roots the sweep is allowed to touch.
 */
export function resolveRoots({ homeDir = homedir(), env = process.env, temp = tmpdir() } = {}) {
  const cache = xdg(env, 'XDG_CACHE_HOME', homeDir, ['.cache'])
  const state = xdg(env, 'XDG_STATE_HOME', homeDir, ['.local', 'state'])
  const data = xdg(env, 'XDG_DATA_HOME', homeDir, ['.local', 'share'])
  const sessions =
    typeof env.BILI_SESSIONS_DIR === 'string' && env.BILI_SESSIONS_DIR.trim() !== ''
      ? resolve(env.BILI_SESSIONS_DIR.trim())
      : join(data, 'billion-context', 'sessions')
  return {
    homeDir,
    temp,
    biliCache: join(cache, 'billion-context'),
    biliState: join(state, 'billion-context'),
    biliSessions: sessions,
    modlens: join(homeDir, '.modlens'),
  }
}

/** Whether `child` is the root itself or sits below it (case-insensitive). */
function inside(root, child) {
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const base = fold(resolve(root))
  const target = fold(resolve(child))
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep)
}

/** Recursive byte size, never following symlinks, bounded by {@link DEPTH_LIMIT}. */
function sizeOf(path, depth = 0) {
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return 0
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) return stats.isFile() ? stats.size : 0
  if (depth >= DEPTH_LIMIT) return 0
  let total = 0
  let entries
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) total += sizeOf(join(path, entry.name), depth + 1)
  return total
}

/** Newest mtime of a tree (0 for an unreadable path). */
export function newestMtime(path, depth = 0) {
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return 0
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) return stats.mtimeMs
  if (depth >= DEPTH_LIMIT) return stats.mtimeMs
  let newest = stats.mtimeMs
  let entries
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    return newest
  }
  for (const entry of entries) newest = Math.max(newest, newestMtime(join(path, entry.name), depth + 1))
  return newest
}

/** Flat list of files under `root`, symlinks skipped. */
function filesUnder(root, depth = 0, out = [], maxDepth = DEPTH_LIMIT) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      if (depth + 1 < maxDepth) filesUnder(path, depth + 1, out, maxDepth)
      continue
    }
    if (entry.isFile()) out.push({ path, name: entry.name })
  }
  return out
}

/** Remove a file or a whole tree; throws on failure. */
function removePath(path) {
  const stats = lstatSync(path)
  if (stats.isDirectory() && !stats.isSymbolicLink()) rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
  else unlinkSync(path)
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Whether a residue artifact must stay. This covers both its own rule age and
 * the user's safety-period floor, and fails closed when the mtime cannot be
 * trusted. Every third-party rule goes through this predicate, whether it is
 * automatic cleanup or the scan-first maintenance flow.
 */
function tooFresh(mtimeMs, maxAgeMs, now, graceMs) {
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return true
  if (now - mtimeMs <= maxAgeMs) return true
  return withinSafetyPeriod(mtimeMs, now, graceMs)
}

function emptyResult(id, path) {
  return { id, path, state: 'absent', removed: 0, bytes: 0, candidates: 0, storeBytes: 0, entries: [], error: '' }
}

/**
 * Regenerable cache files older than the age gate.
 * @returns one target result.
 */
function sweepStaleFiles({ id, path, accept, now, maxAgeMs, graceMs, apply, maxDepth = DEPTH_LIMIT }) {
  const result = emptyResult(id, path)
  const files = filesUnder(path, 0, [], maxDepth)
  let stale = 0
  for (const file of files) {
    if (!accept(file.name)) continue
    if (!inside(path, file.path)) continue
    let stats
    try {
      stats = lstatSync(file.path)
    } catch {
      continue
    }
    if (tooFresh(stats.mtimeMs, maxAgeMs, now, graceMs)) continue
    stale += 1
    if (!apply) {
      result.entries.push({ path: file.path, state: 'stale', bytes: stats.size, mtimeMs: stats.mtimeMs })
      continue
    }
    try {
      removePath(file.path)
      result.removed += 1
      result.bytes += stats.size
    } catch (error) {
      result.error = messageOf(error)
      result.entries.push({ path: file.path, state: 'failed', bytes: stats.size })
    }
  }
  if (result.error !== '') result.state = 'failed'
  else if (result.removed > 0) result.state = 'cleared'
  else if (stale > 0) result.state = 'skipped'
  result.candidates = stale
  return result
}

/**
 * Per-session sidecars of sessions being deleted, plus a read-only size report
 * of the billion-context store. The SQLite database itself is never touched:
 * one writer owns it, and compaction is its own tooling's job.
 *
 * @param roots - resolved roots.
 * @param ids - session ids being deleted.
 * @param apply - false for a dry run.
 * @returns one target result (`storeBytes` carries the reported store size).
 */
function sweepBiliSessions({ roots, ids, apply }) {
  const result = emptyResult('bili-sessions', roots.biliSessions)
  let entries
  try {
    entries = readdirSync(roots.biliSessions, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    result.storeBytes += sizeOf(join(roots.biliSessions, entry.name))
  }
  result.state = result.storeBytes > 0 ? 'report' : 'absent'
  if (ids.length === 0) return result
  const wanted = new Set(ids)
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (BILI_DATABASE.test(entry.name)) continue
    const dot = entry.name.indexOf('.')
    if (dot <= 0) continue
    if (!wanted.has(entry.name.slice(0, dot))) continue
    const path = join(roots.biliSessions, entry.name)
    if (!inside(roots.biliSessions, path)) continue
    const bytes = sizeOf(path)
    if (!apply) {
      result.entries.push({ path, state: 'stale', bytes })
      continue
    }
    try {
      removePath(path)
      result.removed += 1
      result.bytes += bytes
      result.state = 'cleared'
    } catch (error) {
      result.error = messageOf(error)
      result.state = 'failed'
    }
  }
  return result
}

/**
 * `dsh-wen` render and OCR scratch directories. The OCR dir keeps one child
 * per run, so its children are aged individually; the render directories are
 * aged as a whole.
 */
function sweepWenTemp({ temp, now, maxAgeMs, graceMs, apply }) {
  const result = emptyResult('wen-temp', temp)
  let entries
  try {
    entries = readdirSync(temp, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !WEN_TEMP.test(entry.name)) continue
    const dir = join(temp, entry.name)
    if (!inside(temp, dir)) continue
    if (entry.name === WEN_OCR) {
      let children = []
      try {
        children = readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const child of children) {
        const childPath = join(dir, child.name)
        const mtimeMs = newestMtime(childPath)
        if (tooFresh(mtimeMs, maxAgeMs, now, graceMs)) continue
        if (!apply) {
          result.candidates += 1
          result.entries.push({ path: childPath, state: 'stale', bytes: sizeOf(childPath), mtimeMs })
          continue
        }
        try {
          const bytes = sizeOf(childPath)
          removePath(childPath)
          result.removed += 1
          result.bytes += bytes
        } catch (error) {
          result.error = messageOf(error)
        }
      }
      const dirMtime = newestMtime(dir)
      if (children.length === 0 && !tooFresh(dirMtime, maxAgeMs, now, graceMs)) {
        try {
          if (apply) {
            removePath(dir)
          } else {
            result.candidates += 1
            result.entries.push({ path: dir, state: 'candidate', bytes: sizeOf(dir), mtimeMs: dirMtime })
          }
        } catch (error) {
          result.error = messageOf(error)
        }
      }
      continue
    }
    const mtimeMs = newestMtime(dir)
    if (tooFresh(mtimeMs, maxAgeMs, now, graceMs)) continue
    const bytes = sizeOf(dir)
    if (!apply) {
      result.candidates += 1
      result.entries.push({ path: dir, state: 'stale', bytes, mtimeMs })
      continue
    }
    try {
      removePath(dir)
      result.removed += 1
      result.bytes += bytes
    } catch (error) {
      result.error = messageOf(error)
    }
  }
  if (result.error !== '') result.state = 'failed'
  else if (result.removed > 0) result.state = 'cleared'
  else if (result.candidates > 0) result.state = 'skipped'
  return result
}

/** Ownerless temporary directories carrying a plugin-owned prefix. */
function sweepOrphanTemp({ temp, now, maxAgeMs, graceMs, apply }) {
  const result = emptyResult('orphan-temp', temp)
  let entries
  try {
    entries = readdirSync(temp, { withFileTypes: true })
  } catch {
    return result
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (WEN_TEMP.test(entry.name)) continue
    if (!ORPHAN_TEMP_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue
    const dir = join(temp, entry.name)
    if (!inside(temp, dir)) continue
    const mtimeMs = newestMtime(dir)
    if (tooFresh(mtimeMs, maxAgeMs, now, graceMs)) continue
    const bytes = sizeOf(dir)
    if (!apply) {
      result.candidates += 1
      result.entries.push({ path: dir, state: 'candidate', bytes, mtimeMs })
      continue
    }
    try {
      removePath(dir)
      result.removed += 1
      result.bytes += bytes
    } catch (error) {
      result.error = messageOf(error)
    }
  }
  if (result.error !== '') result.state = 'failed'
  else if (result.removed > 0) result.state = 'cleared'
  else if (result.candidates > 0) result.state = 'skipped'
  return result
}

/**
 * Run every third-party rule.
 *
 * @param roots - {@link resolveRoots} output.
 * @param config - resolved plugin config.
 * `graceMs` is a hard safety-period floor in addition to every rule's own age
 * gate: nothing younger than the user's safety window is reported as stale or
 * removed, even when a per-rule threshold is shorter. It does not apply to
 * `bili-sessions`, whose named sidecars belong to sessions the user explicitly
 * asked to scrub.
 *
 * @param options - `{ now?, apply?, removedIds?, onProgress?, graceMs? }`.
 * @returns one result per rule, in a stable order.
 */
export function runThirdParty(roots, config, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now()
  const apply = options.apply !== false
  const only =
    options.only === undefined || options.only === null
      ? null
      : new Set(Array.isArray(options.only) ? options.only : [...options.only])
  const removedIds = Array.isArray(options.removedIds)
    ? options.removedIds.filter((id) => typeof id === 'string' && id !== '')
    : []
  const days = (value, fallback) => {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
  }
  const requestedGrace = Number(options.graceMs)
  const graceMs = Number.isFinite(requestedGrace) && requestedGrace > 0 ? requestedGrace : 0
  const ageMs = Math.max(days(config.thirdPartyAgeDays, THIRD_PARTY_DEFAULTS.thirdPartyAgeDays) * DAY, graceMs)
  const tempMs = Math.max(days(config.thirdPartyTempHours, THIRD_PARTY_DEFAULTS.thirdPartyTempHours) * HOUR, graceMs)
  const orphanMs = Math.max(days(config.orphanTempDays, THIRD_PARTY_DEFAULTS.orphanTempDays) * DAY, graceMs)
  const tasks = [
    {
      id: 'bili-cache',
      run: () => sweepStaleFiles({ id: 'bili-cache', path: roots.biliCache, accept: () => true, now, maxAgeMs: ageMs, graceMs, apply }),
    },
    {
      id: 'bili-logs',
      run: () =>
        sweepStaleFiles({
          id: 'bili-logs',
          path: roots.biliState,
          accept: (name) => BILI_LOG_ARCHIVE.test(name),
          now,
          maxAgeMs: ageMs,
          graceMs,
          apply,
        }),
    },
    { id: 'bili-sessions', run: () => sweepBiliSessions({ roots, ids: removedIds, apply }) },
    {
      id: 'modlens-cache',
      run: () =>
        sweepStaleFiles({
          id: 'modlens-cache',
          path: roots.modlens,
          accept: (name) => MODLENS_CACHE.test(name),
          now,
          maxAgeMs: ageMs,
          graceMs,
          apply,
        }),
    },
    { id: 'wen-temp', run: () => sweepWenTemp({ temp: roots.temp, now, maxAgeMs: tempMs, graceMs, apply }) },
    {
      id: 'temp-logs',
      run: () =>
        sweepStaleFiles({
          id: 'temp-logs',
          path: roots.temp,
          accept: (name) => BILI_TEMP_LOG.test(name),
          now,
          maxAgeMs: tempMs,
          graceMs,
          apply,
          maxDepth: 1,
        }),
    },
    {
      id: 'orphan-temp',
      run: () => {
        const orphan = sweepOrphanTemp({
          temp: roots.temp,
          now,
          maxAgeMs: orphanMs,
          graceMs,
          apply: apply && config.orphanTempSweep !== false,
        })
        // A run with orphan sweeping switched off still *reports* the candidates: the
        // dialog must be able to say "there is something, but you disabled this".
        if (config.orphanTempSweep === false && apply) {
          orphan.candidates = orphan.entries.length
          orphan.removed = 0
          orphan.bytes = 0
          orphan.state = orphan.candidates > 0 ? 'skipped' : 'absent'
        }
        return orphan
      },
    },
  ]
  const activeTasks = only === null ? tasks : tasks.filter((task) => only.has(task.id))
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const results = []
  for (let index = 0; index < activeTasks.length; index += 1) {
    const task = activeTasks[index]
    try {
      onProgress?.({ processed: index, total: activeTasks.length, current: task.id })
    } catch {
      /* progress reporting must never abort a cleanup */
    }
    results.push(task.run())
    try {
      onProgress?.({ processed: index + 1, total: activeTasks.length, current: task.id })
    } catch {
      /* progress reporting must never abort a cleanup */
    }
  }
  return results
}

/** Fold one run into the totals the dialog shows. */
export function summarizeThirdParty(results) {
  const totals = { removed: 0, bytes: 0, candidates: 0, storeBytes: 0, failed: 0 }
  for (const result of results) {
    totals.removed += result.removed
    totals.bytes += result.bytes
    totals.candidates += result.candidates
    totals.storeBytes = Math.max(totals.storeBytes, result.storeBytes ?? 0)
    if (result.state === 'failed') totals.failed += 1
  }
  return totals
}
