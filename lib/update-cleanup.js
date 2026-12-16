/**
 * Reclaim residue left behind by DeepSeek Harness desktop updates.
 *
 * The desktop updater (electron-updater) downloads release installers and
 * blockmaps into its own per-user cache directory. Once an update has been
 * installed those downloads stay on disk until the application is uninstalled;
 * the official uninstaller removes this same directory. The directory holds
 * only update downloads and metadata, never sessions, settings or attachments,
 * so it can be removed as a whole.
 *
 * Official documentation:
 * https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.zh.md
 *
 * @module dsh-scrub-kit/update-cleanup
 */

import { chmodSync, lstatSync, readdirSync } from 'node:fs'
import { lstat, readdir, rm, rmdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { withinSafetyPeriod } from './logic.js'
import { newestMtime } from './thirdparty.js'

/** Cache directory name used by the DSH desktop updater on every platform. */
export const UPDATE_CACHE_DIR = '@deepseek-aidsh-desktop-updater'

/**
 * Resolve the platform-specific DSH desktop update cache directory.
 *
 * Windows: `%LOCALAPPDATA%\\@deepseek-aidsh-desktop-updater`
 * macOS:   `~/Library/Caches/@deepseek-aidsh-desktop-updater`
 * Linux:   `$XDG_CACHE_HOME/@deepseek-aidsh-desktop-updater` (or `~/.cache/...`)
 *
 * @param options - optional environment/platform/home overrides for tests.
 * @returns absolute candidate cache paths (one per platform).
 */
export function updateCacheRoots(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA !== undefined && env.LOCALAPPDATA !== ''
      ? env.LOCALAPPDATA
      : join(home, 'AppData', 'Local')
    return [join(local, UPDATE_CACHE_DIR)]
  }
  if (platform === 'darwin') {
    return [join(home, 'Library', 'Caches', UPDATE_CACHE_DIR)]
  }
  const cacheRoot = env.XDG_CACHE_HOME !== undefined && env.XDG_CACHE_HOME !== ''
    ? env.XDG_CACHE_HOME
    : join(home, '.cache')
  return [join(cacheRoot, UPDATE_CACHE_DIR)]
}

/** lstat-based existence check: dangling symlinks still exist as links. */
function pathExists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

/**
 * The DSH updater treats its cache directory as one unit. If anything in it
 * was touched inside the safety period, the whole directory is left alone:
 * deleting only the old installer files would corrupt an update in progress.
 * An unreadable tree/mtime is also kept (fail closed).
 */
function heldBySafety(path, now, graceMs) {
  const mtimeMs = newestMtime(path)
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return true
  return withinSafetyPeriod(mtimeMs, now, graceMs)
}

/**
 * Measure one file or directory tree without following symbolic links.
 * @param path - absolute path to measure.
 * @param depth - recursion guard for pathological directory trees.
 * @returns `{ bytes, files }`; a symlink counts once with its own size.
 */
function measure(path, depth = 0) {
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return { bytes: 0, files: 0 }
  }
  if (stats.isSymbolicLink() || stats.isFile()) {
    return { bytes: stats.size, files: 1 }
  }
  if (!stats.isDirectory() || depth >= 64) return { bytes: 0, files: 0 }
  let bytes = 0
  let files = 0
  let entries
  try {
    entries = readdirSync(path, { withFileTypes: true })
  } catch {
    return { bytes, files }
  }
  for (const entry of entries) {
    const child = measure(join(path, entry.name), depth + 1)
    bytes += child.bytes
    files += child.files
  }
  return { bytes, files }
}

/**
 * Read-only scan of the update cache directories.
 * @param options - optional overrides; may include `roots` to override resolution.
 * @returns one entry per candidate: `{ path, exists, bytes, files }`.
 */
export function scanUpdateCaches(options = {}) {
  const roots = Array.isArray(options.roots) ? options.roots : updateCacheRoots(options)
  const graceMs = typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs > 0 ? options.graceMs : 0
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  return roots.map((path) => {
    const exists = pathExists(path)
    const { bytes, files } = exists ? measure(path) : { bytes: 0, files: 0 }
    const safetyProtected = exists ? heldBySafety(path, now, graceMs) : false
    return { path, exists, bytes, files, safetyProtected }
  })
}

/** Clear read-only/immutable attributes so Windows permits removal. */
function makeWritable(path) {
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return
  }
  if (stats.isSymbolicLink()) return
  if (stats.isDirectory()) {
    let entries = []
    try {
      entries = readdirSync(path)
    } catch {
      entries = []
    }
    for (const entry of entries) makeWritable(join(path, entry))
    try {
      chmodSync(path, 0o777)
    } catch {
      /* best effort */
    }
    return
  }
  try {
    chmodSync(path, 0o666)
  } catch {
    /* best effort */
  }
}

/** Whether a filesystem error is a transient Windows sharing/permission error. */
function isSharingError(error) {
  const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
}

/** Retry one removal step after transient sharing violations, clearing read-only bits. */
async function withSharingRetry(path, operation) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (!isSharingError(error) || attempt === 5) throw error
      if (attempt >= 2) makeWritable(path)
      await new Promise((resolve) => setTimeout(resolve, 100 + attempt * 100))
    }
  }
  throw new Error(`could not remove ${path}`)
}

/**
 * Remove a directory tree one leaf at a time, reporting every removed leaf so
 * the caller can show real progress. Symbolic links are removed as links and
 * are never followed.
 */
async function removeTree(path, onRemoved) {
  let stats
  try {
    stats = await lstat(path)
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    await withSharingRetry(path, async () => {
      await rm(path, { force: true })
    })
    onRemoved?.(stats.isSymbolicLink() || stats.isFile() ? stats.size : 0, path)
    return
  }
  let entries
  try {
    entries = await readdir(path)
  } catch (error) {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
  for (const entry of entries) await removeTree(join(path, entry), onRemoved)
  await withSharingRetry(path, async () => {
    try {
      await rmdir(path)
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return
      throw error
    }
  })
}

/**
 * Remove one updater cache directory, retrying transient sharing violations
 * (for example while the desktop updater still holds a downloaded installer).
 * @param path - absolute cache directory path.
 * @param onRemoved - optional `(bytes, path)` called after each leaf is removed.
 * @returns `{ path, state: 'cleared'|'absent'|'failed', bytes, files, error }`.
 */
async function cleanOne(path, onRemoved, graceMs) {
  if (!pathExists(path)) {
    return { path, state: 'absent', bytes: 0, files: 0, error: '', safetyProtected: false }
  }
  if (heldBySafety(path, Date.now(), graceMs)) {
    return { path, state: 'protected', bytes: 0, files: 0, error: '', safetyProtected: true }
  }
  let removedBytes = 0
  let removedFiles = 0
  try {
    await removeTree(path, (bytes, removedPath) => {
      removedFiles += 1
      removedBytes += bytes
      onRemoved?.(bytes, removedPath)
    })
    if (pathExists(path)) {
      throw Object.assign(new Error(`directory still present after removal: ${path}`), { code: 'EBUSY' })
    }
  } catch (error) {
    return {
      path,
      state: 'failed',
      bytes: removedBytes,
      files: removedFiles,
      error: error instanceof Error ? error.message : String(error),
      safetyProtected: false,
    }
  }
  return {
    path,
    state: 'cleared',
    bytes: removedBytes,
    files: removedFiles,
    error: '',
    safetyProtected: false,
  }
}

/**
 * Remove every resolved DSH desktop update cache directory.
 * @param options - optional overrides; may include `roots` and
 *   `onProgress({ files, bytes, current })`, called after every removed leaf.
 * @returns per-path `{ path, state, bytes, files, error }` results.
 */
export async function cleanUpdateCaches(options = {}) {
  const roots = Array.isArray(options.roots) ? options.roots : updateCacheRoots(options)
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const graceMs = typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs > 0 ? options.graceMs : 0
  const results = []
  let files = 0
  let bytes = 0
  for (const path of roots) {
    const result = await cleanOne(path, (removedBytes, removedPath) => {
      files += 1
      bytes += removedBytes
      try {
        onProgress?.({ files, bytes, current: removedPath })
      } catch {
        /* progress reporting must never abort a cleanup */
      }
    }, graceMs)
    results.push(result)
  }
  return results
}

/**
 * Aggregate scan results for the HTTP/UI layer.
 * @param results - `scanUpdateCaches` output.
 * @returns totals plus the per-path entries.
 */
export function summarizeUpdateScan(results) {
  let bytes = 0
  let files = 0
  let present = 0
  let protectedCount = 0
  let cleanableBytes = 0
  let cleanableFiles = 0
  for (const entry of results) {
    if (entry.exists) {
      present += 1
      bytes += entry.bytes
      files += entry.files
      if (entry.safetyProtected === true) {
        protectedCount += 1
      } else {
        cleanableBytes += entry.bytes
        cleanableFiles += entry.files
      }
    }
  }
  return { present, bytes, files, protected: protectedCount, cleanableBytes, cleanableFiles, roots: results }
}

/**
 * Aggregate clean results for the HTTP/UI layer.
 * @param results - `cleanUpdateCaches` output.
 * @returns totals plus the per-path entries.
 */
export function summarizeUpdateClean(results) {
  let bytes = 0
  let files = 0
  let cleared = 0
  let failed = 0
  let skipped = 0
  for (const entry of results) {
    bytes += entry.bytes ?? 0
    files += entry.files ?? 0
    if (entry.state === 'cleared') {
      cleared += 1
    } else if (entry.state === 'failed') {
      failed += 1
    } else if (entry.state === 'protected') {
      skipped += 1
    }
  }
  return { cleared, failed, skipped, bytes, files, roots: results }
}
