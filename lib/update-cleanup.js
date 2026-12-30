/**
 * Reclaim residue left behind by DeepSeek Harness desktop updates.
 *
 * The desktop updater (electron-updater) downloads release installers,
 * blockmaps and metadata into its own per-user cache directory. The plugin
 * scans individual files (never traversing symbolic links) and removes only the
 * files the user explicitly selected. A file touched inside the safety period
 * is protected on its own, without hiding unrelated old files.
 *
 * Official documentation:
 * https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.zh.md
 *
 * @module dsh-scrub-kit/update-cleanup
 */

import { chmodSync, lstatSync, readdirSync } from 'node:fs'
import { lstat, readdir, rm, rmdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { withinSafetyPeriod } from './logic.js'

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
 * List every leaf below an update cache root without following symbolic links.
 * Safety is decided per file, using that file's own modification time. A
 * missing, future or unreadable timestamp is protected by withinSafetyPeriod.
 */
function listEntries(rootPath, now, graceMs, path = rootPath, depth = 0, output = []) {
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return output
  }
  if (stats.isSymbolicLink() || stats.isFile()) {
    const relativePath = relative(rootPath, path).replaceAll('\\', '/') || basename(path)
    output.push({
      path,
      rootPath,
      relativePath,
      bytes: stats.size,
      mtimeMs: stats.mtimeMs,
      safetyProtected: withinSafetyPeriod(stats.mtimeMs, now, graceMs),
    })
    return output
  }
  if (!stats.isDirectory() || depth >= 64) return output
  let children
  try {
    children = readdirSync(path, { withFileTypes: true })
  } catch {
    return output
  }
  children.sort((left, right) => left.name.localeCompare(right.name))
  for (const child of children) listEntries(rootPath, now, graceMs, join(path, child.name), depth + 1, output)
  return output
}

/**
 * Read-only scan of the update cache directories.
 * @param options - optional overrides; may include `roots`, `graceMs` and `now`.
 * @returns one entry per root: `{ path, exists, bytes, files, protectedFiles,
 *   cleanableFiles, cleanableBytes, safetyProtected, entries }`.
 */
export function scanUpdateCaches(options = {}) {
  const roots = Array.isArray(options.roots) ? options.roots : updateCacheRoots(options)
  const graceMs = typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs > 0 ? options.graceMs : 0
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  return roots.map((path) => {
    const exists = pathExists(path)
    const entries = exists ? listEntries(path, now, graceMs) : []
    const bytes = entries.reduce((sum, entry) => sum + entry.bytes, 0)
    const files = entries.length
    const protectedFiles = entries.filter((entry) => entry.safetyProtected).length
    const cleanableFiles = files - protectedFiles
    const cleanableBytes = entries.reduce((sum, entry) => sum + (entry.safetyProtected ? 0 : entry.bytes), 0)
    return {
      path,
      exists,
      bytes,
      files,
      protectedFiles,
      cleanableFiles,
      cleanableBytes,
      safetyProtected: exists && files > 0 && protectedFiles === files,
      entries,
    }
  })
}

/** Clear read-only attributes on one file so Windows permits removal. */
function makeWritable(path) {
  try {
    const stats = lstatSync(path)
    if (!stats.isSymbolicLink()) chmodSync(path, 0o666)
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
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100 + attempt * 100))
    }
  }
  throw new Error(`could not remove ${path}`)
}

/** Remove exactly one selected file (or symbolic link), never a directory tree. */
async function removeSelectedFile(path) {
  await withSharingRetry(path, async () => {
    await rm(path, { force: true })
    if (pathExists(path)) {
      throw Object.assign(new Error(`file still present after removal: ${path}`), { code: 'EBUSY' })
    }
  })
}

/** Best-effort removal of now-empty directories up to and including the cache root. */
async function pruneEmptyParents(filePath, rootPath) {
  const root = resolve(rootPath)
  let current = dirname(resolve(filePath))
  while (true) {
    const rel = relative(root, current)
    if (rel.startsWith('..') || isAbsolute(rel)) return
    try {
      if (readdirSync(current).length > 0) return
      await rmdir(current)
    } catch {
      return
    }
    if (current === root) return
    current = dirname(current)
  }
}

/**
 * Remove only explicitly selected files from the update cache. The disk is
 * re-scanned on entry, so a stale or forged path can never delete anything
 * outside the updater cache; each file's safety window is re-checked right
 * before removal. Directories and symlink targets are never traversed.
 *
 * @param options - `{ roots?, paths: string[], graceMs?, now?, onProgress? }`.
 *   Omitting `paths` removes nothing.
 * @returns per-path results `{ path, rootPath?, state: 'removed'|'missing'|'protected'|'failed', bytes, files, error }`.
 */
export async function cleanUpdateCaches(options = {}) {
  const roots = Array.isArray(options.roots) ? options.roots : updateCacheRoots(options)
  const requestedPaths = Array.isArray(options.paths)
    ? [...new Set(options.paths.filter((path) => typeof path === 'string' && path !== ''))]
    : []
  if (requestedPaths.length === 0) return []
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const graceMs = typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs > 0 ? options.graceMs : 0
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const scan = scanUpdateCaches({ roots, graceMs, now })
  const candidates = new Map()
  for (const root of scan) {
    for (const entry of root.entries) candidates.set(resolve(entry.path), entry)
  }
  const results = []
  let totalBytes = 0
  for (let index = 0; index < requestedPaths.length; index += 1) {
    const requested = requestedPaths[index]
    const candidate = candidates.get(resolve(requested))
    let result
    if (candidate === undefined) {
      result = { path: requested, state: 'missing', bytes: 0, files: 0, error: '' }
    } else {
      let stats
      try {
        stats = await lstat(candidate.path)
      } catch {
        stats = null
      }
      if (stats === null) {
        result = { path: candidate.path, rootPath: candidate.rootPath, state: 'missing', bytes: 0, files: 0, error: '' }
      } else if (!stats.isSymbolicLink() && !stats.isFile()) {
        result = { path: candidate.path, rootPath: candidate.rootPath, state: 'failed', bytes: 0, files: 0, error: 'selected path is no longer a regular file' }
      } else if (withinSafetyPeriod(stats.mtimeMs, now, graceMs)) {
        result = { path: candidate.path, rootPath: candidate.rootPath, state: 'protected', bytes: 0, files: candidate.bytes, error: '' }
      } else {
        try {
          await removeSelectedFile(candidate.path)
          await pruneEmptyParents(candidate.path, candidate.rootPath)
          result = { path: candidate.path, rootPath: candidate.rootPath, state: 'removed', bytes: candidate.bytes, files: 1, error: '' }
        } catch (error) {
          result = {
            path: candidate.path,
            rootPath: candidate.rootPath,
            state: 'failed',
            bytes: 0,
            files: 0,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }
    }
    totalBytes += result.bytes
    results.push(result)
    try {
      onProgress?.({ files: index + 1, bytes: totalBytes, current: candidate?.path ?? requested })
    } catch {
      /* progress reporting must never abort a cleanup */
    }
    if (index % 16 === 15) await new Promise((resolveYield) => setImmediate(resolveYield))
  }
  return results
}

/**
 * Aggregate scan results for the HTTP/UI layer.
 * @param results - `scanUpdateCaches` output.
 * @returns totals plus the per-root entries.
 */
export function summarizeUpdateScan(results) {
  let bytes = 0
  let files = 0
  let present = 0
  let protectedCount = 0
  let cleanableBytes = 0
  let cleanableFiles = 0
  for (const entry of results) {
    if (entry.exists) present += 1
    bytes += entry.bytes ?? 0
    files += entry.files ?? 0
    protectedCount += entry.protectedFiles ?? (entry.safetyProtected === true ? entry.files ?? 0 : 0)
    cleanableBytes += entry.cleanableBytes ?? (entry.safetyProtected === true ? 0 : entry.bytes ?? 0)
    cleanableFiles += entry.cleanableFiles ?? (entry.safetyProtected === true ? 0 : entry.files ?? 0)
  }
  return { present, bytes, files, protected: protectedCount, cleanableBytes, cleanableFiles, roots: results }
}

/**
 * Aggregate clean results for the HTTP/UI layer.
 * @param results - `cleanUpdateCaches` output.
 * @returns totals plus per-file results (`roots` kept as an alias).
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
    if (entry.state === 'removed' || entry.state === 'cleared') {
      cleared += 1
    } else if (entry.state === 'failed') {
      failed += 1
    } else if (entry.state === 'protected' || entry.state === 'missing' || entry.state === 'absent') {
      skipped += 1
    }
  }
  return { cleared, failed, skipped, bytes, files, results, roots: results }
}
