/**
 * Host half of `dsh-scrub-kit`.
 *
 * Scrubbing one session removes every local trace: the log directory, its
 * subagent descendants, scheduled tasks that reference it, its workspace
 * account entry, pin/archive entries, the projection cache document, and
 * per-session spill directories. The HTTP reply is sent as soon as those are
 * gone, so the browser row disappears immediately; the expensive attachment
 * sweep runs afterwards in the background and reports progress to the dialog.
 *
 * @module dsh-scrub-kit
 */

import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import {
  DEFAULTS,
  HOUR,
  applyCleanupPolicy,
  collectSessionDeletionSet,
  findOrphans,
  homeOf,
  isSessionLogPath,
  needsValuableConfirmation,
  parseConfig,
  parseScanCategories,
  pickAttachmentDigests,
  safePeriodMinutes,
  toEpochMs,
  withinSafetyPeriod,
  warningBag,
} from './logic.js'
import { newestMtime, resolveRoots, runThirdParty, summarizeThirdParty } from './thirdparty.js'
import { listBiliSessions, removeBiliSessions } from './bili-cli.js'
import {
  cleanUpdateCaches,
  scanUpdateCaches,
  summarizeUpdateClean,
  summarizeUpdateScan,
} from './update-cleanup.js'

/** Loader label. */
export const name = 'dsh-scrub-kit'

/** Services the Host half needs; schedule and the live stores are optional. */
export const inject = ['connection', 'webServer', 'sessionPersistence', 'sessionQuery', 'workspaceRegistry']

/** Authenticated scrub route the browser posts to (the connection channel is `/api`). */
const ROUTE = '/api/dsh-scrub-kit'

/** Authenticated progress route the dialog polls while the sweep runs. */
const STATUS_ROUTE = '/api/dsh-scrub-kit-status'

/** Authenticated route the settings page posts to for one manual scan-and-clean run. */
const SCAN_ROUTE = '/api/dsh-scrub-kit-scan'

/** Authenticated route the settings page posts selected cleanup keys to. */
const CLEAN_ROUTE = '/api/dsh-scrub-kit-clean'

/** Read-only route that reports DSH desktop update-cache leftovers. */
const UPDATE_SCAN_ROUTE = '/api/dsh-scrub-kit-update-scan'

/** Authenticated route that removes DSH desktop update-cache leftovers. */
const UPDATE_CLEAN_ROUTE = '/api/dsh-scrub-kit-update-clean'

/** Read-only route the settings page polls for real cleanup progress. */
const PROGRESS_ROUTE = '/api/dsh-scrub-kit-progress'

/** Read-only diagnostic route, mounted only when `diagnostics` is enabled. */
const PROBE = '/dsh-scrub-kit-probe'

/**
 * The package version, reported by the status and diagnostic routes so a stale
 * Host process is obvious. Read from the manifest instead of a literal so the
 * reported version can never drift from the released one.
 */
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
})()

/** A refusal the browser shows with its own localized wording. */
class Refusal extends Error {
  /**
   * @param code - stable failure code for the browser.
   * @param message - English fallback message.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ScrubKitRefusal'
    this.code = code
  }
}

/** Progress of the last background sweep, or of the last manual scan. */
const sweepStatus = {
  running: false,
  mode: '',
  startedAt: 0,
  finishedAt: 0,
  released: 0,
  kept: 0,
  failed: 0,
  bytes: 0,
  removedCache: 0,
  removedSpill: 0,
  graceMinutes: 0,
  imageCache: { state: 'absent', bytes: 0, error: '' },
  thirdParty: [],
  thirdPartyRemoved: 0,
  thirdPartyBytes: 0,
  thirdPartyCandidates: 0,
  thirdPartyStoreBytes: 0,
  error: '',
}

/** Whether a DSH update-cache cleanup is currently running. */
let updateCleanRunning = false

/** Whether a read-only scan or a selected-item cleanup is currently running. */
let maintenanceRunning = false

/** Whether a session scrub is currently running. */
let scrubRunning = false

/** Stages of a read-only scan; weights keep coarse stages from stalling the bar. */
const SCAN_STAGES = [
  { key: 'prepare', weight: 1 },
  { key: 'attachments', weight: 2 },
  { key: 'projcache', weight: 1 },
  { key: 'spill', weight: 1 },
  { key: 'image-cache', weight: 1 },
  { key: 'thirdparty', weight: 2 },
  { key: 'bili-list', weight: 1 },
]

/** Cleanup re-scans before removing, so it carries every scan stage plus removal. */
const CLEAN_STAGES = [...SCAN_STAGES, { key: 'remove', weight: 4 }]

/** One stage for the updater cache, driven by the files actually deleted. */
const UPDATE_STAGES = [{ key: 'update-remove', weight: 1 }]

/** Yield once so the progress route can answer while a long loop is running. */
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve))

/** Empty progress payload returned before any run has started. */
function emptyProgress() {
  return {
    running: false,
    operation: '',
    stage: '',
    stageIndex: 0,
    stageCount: 0,
    processed: 0,
    total: 0,
    current: '',
    bytes: 0,
    bytesTotal: 0,
    percent: 0,
    startedAt: 0,
    finishedAt: 0,
    error: '',
  }
}

/** Latest real progress for the maintenance flow and the update-cache flow. */
const progressState = {
  maintenance: emptyProgress(),
  update: emptyProgress(),
}

/**
 * Build a monotonic progress snapshot driven by real stage and item counts.
 * @param operation - `scan`, `clean` or `update`.
 * @param stages - ordered stage descriptors with numeric weights.
 */
function createProgressTracker(operation, stages) {
  const totalWeight = stages.reduce((sum, stage) => sum + stage.weight, 0)
  const snapshot = {
    ...emptyProgress(),
    running: true,
    operation,
    stage: stages[0]?.key ?? '',
    stageIndex: stages.length > 0 ? 1 : 0,
    stageCount: stages.length,
    startedAt: Date.now(),
  }
  let base = 0
  let weight = stages[0]?.weight ?? 0
  const clampPercent = (value) => Math.max(0, Math.min(99, Math.floor(value)))

  const setStage = (key) => {
    let offset = 0
    for (let index = 0; index < stages.length; index += 1) {
      if (stages[index].key === key) {
        snapshot.stage = key
        snapshot.stageIndex = index + 1
        snapshot.processed = 0
        snapshot.total = 0
        snapshot.current = ''
        base = offset
        weight = stages[index].weight
        return true
      }
      offset += stages[index].weight
    }
    return false
  }

  const update = (fields = {}) => {
    if (typeof fields.processed === 'number' && Number.isFinite(fields.processed)) {
      snapshot.processed = Math.max(0, Math.floor(fields.processed))
    }
    if (typeof fields.total === 'number' && Number.isFinite(fields.total)) {
      snapshot.total = Math.max(0, Math.floor(fields.total))
    }
    if (snapshot.total > 0) snapshot.processed = Math.min(snapshot.processed, snapshot.total)
    if (typeof fields.current === 'string') snapshot.current = fields.current
    if (typeof fields.bytes === 'number' && Number.isFinite(fields.bytes)) {
      snapshot.bytes = Math.max(0, Math.floor(fields.bytes))
    }
    if (typeof fields.bytesTotal === 'number' && Number.isFinite(fields.bytesTotal)) {
      snapshot.bytesTotal = Math.max(0, Math.floor(fields.bytesTotal))
    }
    if (snapshot.bytesTotal > 0) snapshot.bytes = Math.min(snapshot.bytes, snapshot.bytesTotal)
    if (totalWeight > 0) {
      const fraction = snapshot.total > 0 ? Math.min(1, snapshot.processed / snapshot.total) : 0
      const percent = clampPercent(((base + weight * fraction) / totalWeight) * 100)
      snapshot.percent = Math.max(snapshot.percent, percent)
    }
  }

  const completeStage = () => {
    if (totalWeight > 0) {
      snapshot.percent = Math.max(snapshot.percent, clampPercent(((base + weight) / totalWeight) * 100))
    }
  }

  const finish = (error) => {
    if (!snapshot.running) return
    snapshot.running = false
    snapshot.finishedAt = Date.now()
    if (error === undefined || error === null || error === '') snapshot.percent = 100
    else snapshot.error = error instanceof Error ? error.message : String(error)
  }

  return { snapshot, setStage, update, completeStage, finish }
}

/**
 * Report DSH desktop update-cache leftovers without touching disk.
 * @returns `{ present, bytes, files, roots }`.
 */
function updateGraceMs(request, config) {
  return safePeriodMinutes(request?.safeHours, config?.draftGraceMinutes ?? 60) * 60000
}

function updateScanPayload(request = {}, config = null) {
  const now = Date.now()
  const graceMs = updateGraceMs(request, config)
  const roots = scanUpdateCaches({ graceMs, now })
  const summary = summarizeUpdateScan(roots)
  const items = []
  for (const root of roots) {
    for (const entry of root.entries) {
      const candidate = applyCleanupPolicy(
        {
          key: `update:${entry.path}`,
          category: 'update-cache',
          kind: 'update-cache',
          target: 'update-cache',
          name: entry.relativePath,
          path: entry.path,
          sizeBytes: entry.bytes,
          meta: { owner: 'update-cache', mtimeMs: entry.mtimeMs },
          conversationIds: [],
          conversationTitles: {},
        },
        { mtimeMs: entry.mtimeMs, now, graceMs, valuable: false },
      )
      items.push(candidate)
    }
  }
  items.sort((left, right) => right.sizeBytes - left.sizeBytes)
  return {
    scannedAt: Date.now(),
    durationMs: 0,
    graceMinutes: Math.round(graceMs / 60000),
    items,
    totalBytes: summary.bytes,
    valuableCount: 0,
    safetyProtectedCount: items.filter((item) => item.safetyProtected).length,
    defaultSelectedCount: items.filter((item) => item.defaultSelected).length,
    categories: ['update-cache'],
    notes: [],
    notices: [],
    present: summary.present,
    bytes: summary.bytes,
    files: summary.files,
    protected: summary.protected,
    cleanableBytes: summary.cleanableBytes,
    cleanableFiles: summary.cleanableFiles,
    roots: summary.roots,
  }
}

/**
 * Remove only the selected files from the desktop updater's cache (old
 * installers, blockmaps and update metadata downloaded by electron-updater).
 * Never touches sessions, settings, attachments or the installation directory.
 * @param ctx - Host context for logging.
 * @param request - `{ keys: string[], safeHours? }`.
 * @returns `{ cleared, failed, skipped, bytes, files, results, roots }`.
 */
async function cleanUpdateResidue(ctx, request = {}, config = null) {
  if (updateCleanRunning) {
    throw new Refusal('update-clean-running', 'an update-cache cleanup run is still in progress')
  }
  const rawKeys = Array.isArray(request?.keys) ? request.keys : []
  const keys = [...new Set(rawKeys.filter((key) => typeof key === 'string' && key !== ''))]
  if (keys.length === 0) throw new Refusal('empty-selection', 'no items were selected')
  updateCleanRunning = true
  const tracker = createProgressTracker('update', UPDATE_STAGES)
  progressState.update = tracker.snapshot
  try {
    const graceMs = updateGraceMs(request, config)
    const initial = updateScanPayload(request, config)
    const candidates = new Map(initial.items.map((item) => [item.key, item]))
    const selected = []
    const missing = []
    for (const key of keys) {
      const item = candidates.get(key)
      if (item === undefined) {
        missing.push({ key, path: '', state: 'missing', bytes: 0, files: 0, error: 'selection is no longer a scanned update-cache file' })
      } else {
        selected.push(item)
      }
    }
    const selectedBytes = selected.reduce((sum, item) => sum + item.sizeBytes, 0)
    tracker.update({ processed: 0, total: keys.length, bytes: 0, bytesTotal: selectedBytes })
    await yieldToLoop()
    const results = await cleanUpdateCaches({
      graceMs,
      paths: selected.map((item) => item.path),
      onProgress: (event) => {
        tracker.update({
          processed: Math.min(keys.length, event.files + missing.length),
          total: keys.length,
          bytes: event.bytes,
          bytesTotal: selectedBytes,
          current: event.current,
        })
      },
    })
    const keyByPath = new Map(selected.map((item) => [resolve(item.path), item.key]))
    const keyedResults = results.map((entry) => ({ ...entry, key: keyByPath.get(resolve(entry.path)) ?? `update:${entry.path}` }))
    const summary = summarizeUpdateClean([...keyedResults, ...missing])
    if (summary.cleared > 0) {
      const clearedPaths = keyedResults.filter((entry) => entry.state === 'removed').map((entry) => entry.path)
      ctx.logger.info(
        `dsh-scrub-kit: 客户端更新下载缓存已清理（${String(summary.files)} 个文件，${String(summary.bytes)} 字节）：${clearedPaths.join(', ')}`,
      )
    }
    if (summary.failed > 0) {
      const details = keyedResults
        .filter((entry) => entry.state === 'failed')
        .map((entry) => `${entry.path}: ${entry.error}`)
        .join('; ')
      ctx.logger.warn(`dsh-scrub-kit: 客户端更新下载缓存清理失败：${details}`)
    }
    tracker.update({ processed: keys.length, total: keys.length, bytes: summary.bytes, bytesTotal: selectedBytes })
    tracker.finish()
    return summary
  } catch (error) {
    tracker.finish(error)
    throw error
  } finally {
    updateCleanRunning = false
  }
}

/** JSON Fetch response with no caching. */
function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Every session snapshot, in no promised order.
 *
 * DSH 0.3.0 turned `sessionPersistence.list()` into an async method, so every
 * caller must await this. Awaiting a plain array (the old signature) still works.
 */
async function snapshotsOf(ctx) {
  return ctx.sessionPersistence.list()
}

/**
 * Resolve the harness home directory: a stored session log path is
 * authoritative, `DSH_HOME` is the fallback.
 *
 * @param ctx - Host context.
 * @param snapshots - already-read session snapshots, when the caller has them.
 * @returns the harness home directory.
 * @throws Refusal `home-unknown` when neither source is available.
 */
async function harnessHome(ctx, snapshots) {
  const list = snapshots ?? (await snapshotsOf(ctx))
  const withPath = list.find((snapshot) => snapshot.location?.path !== undefined)
  const home = withPath !== undefined ? homeOf(withPath.location.path) : process.env.DSH_HOME
  if (home === undefined || home === '') throw new Refusal('home-unknown', 'cannot resolve the harness home directory')
  return home
}

/** Read the raw workspace document (authoritative membership, not the filtered projection). */
function readWorkspaceState(home) {
  const file = join(home, 'storages', 'workspace.json')
  const members = new Set()
  if (!existsSync(file)) return { members, archived: new Set(), pinned: new Set(), ok: false }
  let doc
  try {
    doc = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { members, archived: new Set(), pinned: new Set(), ok: false }
  }
  if (doc === null || typeof doc !== 'object' || doc.tables === null || typeof doc.tables !== 'object') {
    return { members, archived: new Set(), pinned: new Set(), ok: false }
  }
  const workspaces = doc.tables.workspaces
  if (workspaces === null || typeof workspaces !== 'object' || Array.isArray(workspaces)) {
    return { members, archived: new Set(), pinned: new Set(), ok: false }
  }
  const addIds = (set, ids) => {
    if (!Array.isArray(ids)) return
    for (const id of ids) {
      if (typeof id === 'string' && id !== '') set.add(id)
    }
  }
  for (const record of Object.values(workspaces)) {
    addIds(members, record?.sessionIds)
  }
  // Archived and pinned sessions are still undeleted conversations. DSH keeps
  // these flags in the registry's `global` section, not on the workspace row;
  // omitting them made their generated files look ownerless/orphaned.
  const archived = new Set()
  const pinned = new Set()
  const global = doc.global !== null && typeof doc.global === 'object' ? doc.global : {}
  addIds(archived, global.archivedSessionIds)
  addIds(pinned, global.pinnedSessionIds)
  for (const id of [...archived, ...pinned]) members.add(id)
  // An unreadable registry must never look like "nobody owns anything": the
  // orphan sweep is skipped entirely unless this read succeeded.
  return { members, archived, pinned, ok: true }
}

/**
 * Newest evidence that a session is still being used: any timestamp in its log
 * directory or in the snapshot header. The directory entry itself is not
 * enough on Windows — writing a child file does not update its parent's mtime.
 */
function sessionActivityMs(snapshot, home) {
  let newest = 0
  const header = snapshot?.header ?? {}
  for (const key of ['updatedAt', 'lastUpdatedAt', 'lastActivityAt', 'lastMessageAt', 'createdAt']) {
    const stamp = toEpochMs(header[key])
    if (Number.isFinite(stamp) && stamp > newest) newest = stamp
  }
  const logPath = snapshot?.location?.path
  if (typeof logPath === 'string' && isSessionLogPath(home, logPath)) {
    try {
      const filesNewest = newestMtime(dirname(logPath))
      if (Number.isFinite(filesNewest) && filesNewest > newest) newest = filesNewest
    } catch {
      // Unknown activity is handled conservatively below.
    }
  }
  return newest
}

/**
 * A session is protected when its latest evidence of use is inside the safety
 * period. Missing/unknown timestamps also keep it, never the other way round.
 */
function sessionWithinSafetyPeriod(snapshot, home, now, graceMs) {
  if (typeof graceMs !== 'number' || !Number.isFinite(graceMs) || graceMs <= 0) return false
  const newest = sessionActivityMs(snapshot, home)
  if (!Number.isFinite(newest) || newest <= 0) return true
  return withinSafetyPeriod(newest, now, graceMs)
}

/**
 * Sessions whose attachment references must be consulted. Normally
 * `sessionPersistence.list()` already contains archived sessions; any ID that
 * the registry still accounts for but the list omitted is added explicitly.
 * If one of those sessions cannot be read, the caller aborts its delete pass
 * instead of treating its attachments as unreferenced.
 */
function attachmentReferenceHolders(ctx, home, snapshots) {
  const state = readWorkspaceState(home)
  if (!state.ok) throw new Error('workspace registry is unreadable; cannot prove which attachments are in use')
  const known = new Set(snapshots.map((snapshot) => snapshot.header.id))
  const extra = [...state.members].filter((id) => !known.has(id)).map((id) => ({ header: { id, origin: 'workspace-member' } }))
  return [...snapshots, ...extra]
}

/** Last non-empty session/title event in a conversation. */
function sessionTitleFromEvents(events) {
  let title = ''
  for (const event of events) {
    if (event?.type !== 'session/title') continue
    if (typeof event.data?.title !== 'string') continue
    const next = event.data.title.trim()
    if (next !== '') title = next
  }
  return title
}

/** Complete raw events of one Session, serialized for reference scanning. */
async function sessionContent(ctx, id) {
  const query = ctx.sessionQuery
  let events = null
  if (typeof query.readSession === 'function') {
    const snapshot = await query.readSession(id)
    if (Array.isArray(snapshot?.events)) events = snapshot.events
  }
  if (events === null && typeof query.listEvents === 'function') events = await query.listEvents(id)
  if (!Array.isArray(events)) throw new Error('this Harness exposes no readable session interface')
  return { text: JSON.stringify(events), title: sessionTitleFromEvents(events) }
}

/** Run one read with a small retry ladder. */
async function withRetry(operation) {
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, [200, 1000][attempt] ?? 1000))
    }
  }
  throw lastError
}

/** Clear immutable/read-only attributes so Windows allows a removal. */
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

/**
 * Remove one path tree. Attachment objects are published read-only, so a plain
 * removal can fail with EPERM; attributes are cleared and the removal retried.
 * @param path - absolute path.
 */
function removePath(path) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 2 })
    return
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error
  }
  makeWritable(path)
  rmSync(path, { recursive: true, force: true, maxRetries: 3 })
}

/** Total byte size of a file or directory tree; symlinks are not followed. */
function sizeOf(path, depth = 0) {
  let stats
  try {
    stats = lstatSync(path)
  } catch {
    return 0
  }
  if (stats.isSymbolicLink()) return 0
  if (stats.isFile()) return stats.size
  if (!stats.isDirectory() || depth >= 64) return 0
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

/** Every attachment file under one object area. */
function objectFiles(home, area) {
  const root = join(home, 'attachments', 'v1', area)
  const files = []
  let buckets
  try {
    buckets = readdirSync(root, { withFileTypes: true })
  } catch {
    return files
  }
  for (const bucket of buckets) {
    if (!bucket.isDirectory()) continue
    let entries
    try {
      entries = readdirSync(join(root, bucket.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      files.push({ path: join(root, bucket.name, entry.name), digest: entry.name })
    }
  }
  return files
}

/**
 * Attachment digests still cited by any surviving session.
 * @param onProgress - optional `(processed, total)` called after each session.
 */
async function referencedDigests(ctx, snapshots, onProgress, onTitle = null) {
  const referenced = new Map()
  for (let index = 0; index < snapshots.length; index += 1) {
    const snapshot = snapshots[index]
    const id = snapshot.header.id
    const content = await withRetry(() => sessionContent(ctx, id))
    if (content.title !== '') {
      try {
        onTitle?.(id, content.title)
      } catch {
        /* title attribution must never abort a scan */
      }
    }
    for (const digest of pickAttachmentDigests(content.text)) {
      let owners = referenced.get(digest)
      if (owners === undefined) {
        owners = new Set()
        referenced.set(digest, owners)
      }
      owners.add(id)
    }
    try {
      onProgress?.(index + 1, snapshots.length)
    } catch {
      /* progress reporting must never abort a scan */
    }
    if (index % 16 === 15) await yieldToLoop()
  }
  return referenced
}

/**
 * Remove one attachment object, retrying the transient sharing violations a
 * running Host produces while it still serves images from those files.
 * @param path - absolute object path.
 */
async function removeObjectWithRetry(path) {
  const delays = [200, 800, 2000]
  for (let attempt = 0; ; attempt += 1) {
    try {
      removePath(path)
      return
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined
      if (attempt >= delays.length || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]))
    }
  }
}

/**
 * Reclaim the derived request-image cache.
 *
 * `request-images` holds only resized or re-encoded variants of durable
 * attachment objects; DSH regenerates a variant on the next read, so once the
 * safety period has passed the whole tree is disposable. A running Host may
 * still hold one of these files open while it serves an image, hence the
 * shared removal retry ladder.
 *
 * The cache is one shared tree and is therefore cleared atomically only when
 * its newest entry is outside the safety period. If any variant was generated
 * inside the window the whole tree is kept (`state: 'kept'`).
 *
 * @param home - harness home.
 * @param options - `{ graceMs?, now? }`; the safety window and a clock hook.
 * @returns `{ state: 'cleared'|'absent'|'kept'|'failed', bytes, error }`.
 */
async function clearImageCache(home, options = {}) {
  const requestImages = join(home, 'cache', 'attachments', 'request-images')
  if (!existsSync(requestImages)) return { state: 'absent', bytes: 0, error: '' }
  const graceMs =
    typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs >= 0
      ? options.graceMs
      : 0
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const mtimeMs = newestMtime(requestImages)
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0 || withinSafetyPeriod(mtimeMs, now, graceMs)) {
    return { state: 'kept', bytes: 0, error: '' }
  }
  const bytes = sizeOf(requestImages)
  try {
    await removeObjectWithRetry(requestImages)
    return { state: 'cleared', bytes, error: '' }
  } catch (error) {
    return { state: 'failed', bytes: 0, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Per-session spill directories across every `dsh-spill-*` root in the OS temp dir. */
function spillDirsOf(id) {
  const hashed = createHash('sha256').update(id).digest('hex').slice(0, 12)
  const dirs = []
  let roots
  try {
    roots = readdirSync(tmpdir(), { withFileTypes: true })
  } catch {
    return dirs
  }
  for (const entry of roots) {
    if (!entry.isDirectory() || !/^dsh-spill-[A-Za-z0-9]{6}$/.test(entry.name)) continue
    const candidate = join(tmpdir(), entry.name, `session-${hashed}`)
    if (existsSync(candidate)) dirs.push(candidate)
  }
  return dirs
}

/**
 * Sweep the residue other plugins leave behind: their caches, their logs, the
 * per-session session sidecars of the sessions this run deleted, and the
 * renderer temp directories nobody references any more. Never throws: a failed
 * target is recorded in its report instead.
 *
 * @param ctx - Host context.
 * @param config - resolved plugin config (carries the age thresholds).
 * @param removedIds - ids of the sessions removed by the current run.
 * @param graceMs - the user's safety window, enforced as a floor under every
 * age-based third-party rule.
 * @returns one report per target, or `[]` when nothing could be resolved.
 */
function sweepThirdPartyResidue(ctx, config, removedIds, graceMs = 0) {
  let roots
  try {
    roots = resolveRoots()
  } catch (error) {
    ctx.logger.warn(`dsh-scrub-kit: third-party roots unreadable: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
  try {
    const results = runThirdParty(roots, config, { removedIds: removedIds ?? [], graceMs })
    const totals = summarizeThirdParty(results)
    if (totals.removed > 0) {
      ctx.logger.info(
        `dsh-scrub-kit: third-party residue removed ${String(totals.removed)} item(s) (${String(totals.bytes)} bytes)`,
      )
    }
    return results
  } catch (error) {
    ctx.logger.warn(`dsh-scrub-kit: third-party sweep failed: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
}

/**
 * Remove artifacts whose session no longer exists: projection-cache documents
 * and per-session spill directories, plus the derived request-image cache and
 * the residue other plugins leave behind (see `thirdparty.js`).
 *
 * @param ctx - Host context.
 * @param home - harness home.
 * The safety period is honoured for every derived artifact, not only for
 * attachments: an orphan projection/spill doc or cache entry touched inside the
 * window is left for a later pass. The shared request-image cache is kept as a
 * whole while any of its entries is that new.
 *
 * @param options - `{ imageCache?, thirdParty?, config?, removedIds?, graceMs? }`:
 * skip the image cache or the third-party pass, the resolved config those rules
 * need, and the safety window in ms. When `graceMs` is omitted the configured
 * draft grace applies, so there is no unprotected back door.
 * @returns how many documents, spill directories and bytes were reclaimed.
 */
async function cleanOrphanArtifacts(ctx, home, options = {}) {
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now()
  const graceMs =
    typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs >= 0
      ? options.graceMs
      : safePeriodMinutes(undefined, options.config?.draftGraceMinutes ?? 60) * 60000
  let removedCache = 0
  let removedSpill = 0
  let bytes = 0
  // The request-image cache is a pure derivative of attachment objects: reclaim
  // it on every pass, like the documents and spill directories below, instead
  // of waiting for a run that happens to release an attachment.
  const imageCache = options.imageCache === false ? null : await clearImageCache(home, { graceMs, now })
  if (imageCache !== null) bytes += imageCache.bytes
  const thirdParty =
    options.thirdParty === false || options.config === undefined || options.config.thirdPartySweep !== true
      ? null
      : sweepThirdPartyResidue(ctx, options.config, options.removedIds, graceMs)
  const thirdPartyBytes = thirdParty === null ? 0 : summarizeThirdParty(thirdParty).bytes
  bytes += thirdPartyBytes
  let liveIds
  try {
    liveIds = new Set((await snapshotsOf(ctx)).map((snapshot) => snapshot.header.id))
  } catch {
    return { removedCache: 0, removedSpill: 0, bytes, imageCache, thirdParty }
  }
  // Archived and pinned undeleted conversations still own their projection
  // cache and spill directories. If the registry cannot be read, skip these
  // ownership-based deletions rather than treating every owner as gone.
  const ownerRegistry = readWorkspaceState(home)
  if (!ownerRegistry.ok) return { removedCache: 0, removedSpill: 0, bytes, imageCache, thirdParty }
  for (const id of ownerRegistry.members) liveIds.add(id)
  const projDir = join(home, 'storages', 'session_projcache', 'sessions')
  try {
    for (const fileName of readdirSync(projDir)) {
      if (!fileName.endsWith('.json')) continue
      const id = fileName.slice(0, -'.json'.length)
      if (liveIds.has(id)) continue
      try {
        const file = join(projDir, fileName)
        const stats = lstatSync(file)
        if (!stats.isFile()) continue
        if (
          !Number.isFinite(stats.mtimeMs) ||
          stats.mtimeMs <= 0 ||
          withinSafetyPeriod(stats.mtimeMs, Date.now(), graceMs)
        ) continue
        const size = stats.size
        removePath(file)
        bytes += size
        removedCache += 1
      } catch {
        /* next run */
      }
    }
  } catch {
    /* no cache directory */
  }
  const hashed = new Set([...liveIds].map((id) => createHash('sha256').update(id).digest('hex').slice(0, 12)))
  let roots = []
  try {
    roots = readdirSync(tmpdir(), { withFileTypes: true })
  } catch {
    roots = []
  }
  for (const root of roots) {
    if (!root.isDirectory() || !/^dsh-spill-[A-Za-z0-9]{6}$/.test(root.name)) continue
    const rootPath = join(tmpdir(), root.name)
    let subs = []
    try {
      subs = readdirSync(rootPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subs) {
      const match = /^session-([0-9a-f]{12})$/.exec(sub.name)
      if (match === null || hashed.has(match[1])) continue
      try {
        const dir = join(rootPath, sub.name)
        const mtimeMs = newestMtime(dir)
        if (!Number.isFinite(mtimeMs) || mtimeMs <= 0 || withinSafetyPeriod(mtimeMs, Date.now(), graceMs)) continue
        const size = sizeOf(dir)
        removePath(dir)
        bytes += size
        removedSpill += 1
      } catch {
        /* next run */
      }
    }
  }
  if (removedCache > 0 || removedSpill > 0 || imageCache?.state === 'cleared') {
    ctx.logger.info(
      `dsh-scrub-kit: orphan artifacts removed (projcache ${String(removedCache)}, spill ${String(removedSpill)}, image cache ${imageCache?.state ?? 'skipped'})`,
    )
  }
  return { removedCache, removedSpill, bytes, imageCache, thirdParty }
}

/**
 * Attachment sweep: delete objects no surviving session cites and that are
 * older than the safety window. Failures are counted, never thrown — the
 * caller reports them.
 *
 * @param ctx - Host context.
 * @param home - harness home.
 * @param config - resolved plugin config.
 * @param options - `{ graceMs?, mode?, orphan? }`: safety window, progress
 * label, and the derived-artifact counters this run folds into its report.
 * @returns the counters this run finished with.
 */
async function sweepAttachments(ctx, home, config, options = {}) {
  const startedAt = Date.now()
  const budgetMs = config.sweepBudgetSeconds * 1000
  const graceMs =
    typeof options.graceMs === 'number' && options.graceMs >= 0 ? options.graceMs : config.draftGraceMinutes * 60 * 1000
  const mode = typeof options.mode === 'string' && options.mode !== '' ? options.mode : 'scrub'
  // Derived artifacts reclaimed just before this sweep are folded into the same
  // status object: the dialog reads the attachment half and the artifact half
  // from one place, and the image cache no longer depends on `released`.
  const orphan = options.orphan
  const imageCache = orphan?.imageCache ?? { state: 'absent', bytes: 0, error: '' }
  const thirdParty = orphan?.thirdParty ?? []
  const thirdPartyTotals = summarizeThirdParty(thirdParty)
  Object.assign(sweepStatus, {
    running: true,
    mode,
    startedAt,
    finishedAt: 0,
    released: 0,
    kept: 0,
    failed: 0,
    bytes: orphan?.bytes ?? 0,
    removedCache: orphan?.removedCache ?? 0,
    removedSpill: orphan?.removedSpill ?? 0,
    graceMinutes: Math.round(graceMs / 60000),
    imageCache,
    thirdParty,
    thirdPartyRemoved: thirdPartyTotals.removed,
    thirdPartyBytes: thirdPartyTotals.bytes,
    thirdPartyCandidates: thirdPartyTotals.candidates,
    thirdPartyStoreBytes: thirdPartyTotals.storeBytes,
    error: '',
  })
  try {
    // Every session that still has a log counts as a reference holder —
    // including sessions that are open right now.
    const snapshots = await snapshotsOf(ctx)
    // Includes archived/pinned sessions even when the snapshot list omitted
    // one, and throws rather than guessing if those references cannot be read.
    const holders = attachmentReferenceHolders(ctx, home, snapshots)
    const referenced = await referencedDigests(ctx, holders)
    let released = 0
    let kept = 0
    let failed = 0
    outer: for (const area of ['objects', 'file-objects']) {
      for (const file of objectFiles(home, area)) {
        if (Date.now() - startedAt > budgetMs) {
          ctx.logger.warn(
            'dsh-scrub-kit: attachment sweep hit its time budget; remaining objects wait for the next run',
          )
          break outer
        }
        if (referenced.has(file.digest)) {
          kept += 1
          sweepStatus.kept = kept
          continue
        }
        let stats
        try {
          stats = lstatSync(file.path)
        } catch {
          continue
        }
        if (!stats.isFile()) continue
        // Re-read the clock for every object; a long reference scan must never
        // let a file touched during this sweep fall through an old cutoff.
        if (
          !Number.isFinite(stats.mtimeMs) ||
          stats.mtimeMs <= 0 ||
          withinSafetyPeriod(stats.mtimeMs, Date.now(), graceMs)
        ) {
          kept += 1
          sweepStatus.kept = kept
          continue
        }
        try {
          await removeObjectWithRetry(file.path)
          released += 1
          sweepStatus.bytes += stats.size
          sweepStatus.released = released
        } catch {
          failed += 1
          sweepStatus.failed = failed
        }
      }
    }
    ctx.logger.info(
      `dsh-scrub-kit: attachment sweep released ${String(released)}, kept ${String(kept)}, failed ${String(failed)}, imageCache=${imageCache.state}`,
    )
  } catch (error) {
    sweepStatus.error = error instanceof Error ? error.message : String(error)
    ctx.logger.warn(`dsh-scrub-kit: attachment sweep failed: ${sweepStatus.error}`)
  } finally {
    sweepStatus.finishedAt = Date.now()
    sweepStatus.running = false
  }
  return {
    released: sweepStatus.released,
    kept: sweepStatus.kept,
    failed: sweepStatus.failed,
    bytes: sweepStatus.bytes,
    removedCache: sweepStatus.removedCache,
    removedSpill: sweepStatus.removedSpill,
    imageCache: sweepStatus.imageCache,
    thirdParty: sweepStatus.thirdParty,
    thirdPartyRemoved: sweepStatus.thirdPartyRemoved,
    thirdPartyBytes: sweepStatus.thirdPartyBytes,
    thirdPartyCandidates: sweepStatus.thirdPartyCandidates,
    thirdPartyStoreBytes: sweepStatus.thirdPartyStoreBytes,
    cacheState: sweepStatus.imageCache.state,
    cacheCleared: sweepStatus.imageCache.state === 'cleared',
  }
}

/**
 * Delete the requested session and its orphan seeds through DSH 0.4's
 * `workspaceRegistry.deleteSession`. That API owns log removal, project-cache
 * cleanup, workspace/archive/pin bookkeeping and removal notices. It does not
 * let callers hold back individual descendants, so every member of the
 * official deletion closure is checked before the root is handed over.
 *
 * Exported for tests. This helper never starts the background hygiene pass.
 *
 * @param ctx - Host context exposing sessions, agents, persistence and the registry.
 * @param options - preflight state from `scrubSessionUnlocked`.
 * @returns deleted entries, removed ids and seeds whose registry call failed.
 */
async function deleteSessionsWithRegistry(
  ctx,
  { requested, currentSessionId, snapshots, state, liveIds, seeds, home, graceMs, now, warnings },
) {
  const registry = ctx.workspaceRegistry
  if (registry === undefined || typeof registry.deleteSession !== 'function') {
    throw new Error('this Harness build does not expose workspaceRegistry.deleteSession')
  }

  // Stored snapshots describe the UI-visible sessions; live-only sessions can
  // still exist in memory or be children in the official closure. Include both
  // when mirroring the registry's graph.
  const byId = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
  const headerById = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot.header]))
  const liveSessions = ctx.get('sessions')?.list() ?? []
  for (const session of liveSessions) {
    const header = typeof session?.header?.id === 'string' ? session.header : session?.id !== undefined ? session : undefined
    if (typeof header?.id !== 'string' || header.id === '') continue
    if (!headerById.has(header.id)) headerById.set(header.id, header)
  }
  const headers = [...headerById.values()]

  const bytesOf = (id) => {
    const snapshot = byId.get(id)
    let bytes = 0
    const logPath = snapshot?.location?.path
    if (typeof logPath === 'string') bytes += sizeOf(dirnameOf(logPath))
    bytes += sizeOf(join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`))
    for (const spillDir of spillDirsOf(id)) bytes += sizeOf(spillDir)
    return bytes
  }
  const protectedDescendant = (id) => {
    if (currentSessionId !== undefined && id === currentSessionId) return 'open'
    const agent = ctx.get('agents')?.get?.(id)
    if (agent !== undefined && agent.status === 'running') return 'running'
    if (liveIds.has(id)) return 'live'
    if (state.members.has(id)) return 'registered in a workspace'
    const snapshot = byId.get(id)
    if (snapshot === undefined) return 'not represented by a readable stored snapshot'
    if (sessionWithinSafetyPeriod(snapshot, home, now, graceMs)) return 'inside the safety period'
    return undefined
  }
  const capabilities =
    typeof ctx.sessionPersistence?.capabilities === 'function' ? ctx.sessionPersistence.capabilities() : undefined
  const registryCanDelete = capabilities?.delete !== false

  const deleted = []
  const removedIds = []
  const reported = new Set()
  const failed = new Set()
  const covered = new Set()

  const recordDeleted = (id) => {
    if (reported.has(id)) return
    reported.add(id)
    const header = headerById.get(id)
    let kind = seeds.get(id)
    if (kind === undefined) kind = header?.origin === 'side' ? 'side' : 'subagent'
    deleted.push({ id, kind, bytes: bytesOf(id) })
    removedIds.push(id)
  }

  const stillPresent = async (id) => {
    if (typeof ctx.sessionPersistence?.stat !== 'function') return undefined
    try {
      const stat = await ctx.sessionPersistence.stat(id)
      return stat !== undefined && stat !== null
    } catch {
      return undefined
    }
  }

  for (const [seed, kind] of seeds) {
    if (covered.has(seed) || reported.has(seed)) continue
    if (!registryCanDelete) {
      if (seed === requested) {
        throw new Refusal('session-delete-unsupported', 'this session store cannot delete sessions')
      }
      failed.add(seed)
      if (warnings !== undefined) {
        warnings.push(`Session ${seed} was kept because this session store cannot delete sessions.`, 'session-delete-unsupported')
      }
      continue
    }

    const header = headerById.get(seed)
    const rootHasKnownParent =
      header?.origin === 'subagent' &&
      typeof header.parentSession === 'string' &&
      header.parentSession !== '' &&
      headerById.has(header.parentSession)
    if (rootHasKnownParent) {
      if (seed === requested) {
        throw new Refusal(
          'session-origin',
          'this subagent still belongs to an existing parent session; delete the parent session instead',
        )
      }
      if (warnings !== undefined) {
        warnings.push(`Session ${seed} was kept because its parent session still exists.`, 'session-parent-present')
      }
      continue
    }

    const family = collectSessionDeletionSet(seed, headers)
    const remainingFamily = family.filter((id) => !covered.has(id) && !reported.has(id))
    let blocked
    for (const id of remainingFamily) {
      if (id === seed) continue
      const reason = protectedDescendant(id)
      if (reason === undefined) continue
      blocked = { id, reason }
      break
    }
    if (blocked !== undefined) {
      if (seed === requested) {
        throw new Refusal(
          'session-family-protected',
          `a related session (${blocked.id}) is still protected (${blocked.reason}); nothing was deleted`,
        )
      }
      if (warnings !== undefined) {
        warnings.push(
          `Orphan session ${seed} was kept because related session ${blocked.id} is still protected (${blocked.reason}).`,
          'session-family-protected',
          { id: blocked.id },
        )
      }
      continue
    }

    try {
      const returned = await registry.deleteSession(seed)
      if (!Array.isArray(returned) || !returned.includes(seed)) {
        throw new Error('deleteSession did not report the requested session as deleted')
      }
      for (const id of returned) {
        if (typeof id !== 'string') continue
        recordDeleted(id)
      }
      covered.add(seed)
      for (const id of family) covered.add(id)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failed.add(seed)
      // The official deletion is descendants-first and is not transactional.
      // Ask persistence what vanished before deciding whether anything changed.
      const gone = []
      for (const id of remainingFamily) {
        if ((await stillPresent(id)) === false) gone.push(id)
      }
      if (seed === requested && gone.length === 0) {
        throw new Refusal('session-delete-failed', `the Harness could not delete the session: ${message}`)
      }
      for (const id of gone) recordDeleted(id)
      for (const id of gone) covered.add(id)
      if (warnings !== undefined) {
        warnings.push(
          gone.length > 0
            ? `Session ${seed}: the official deletion stopped after removing ${String(gone.length)} session(s): ${message}`
            : `Session ${seed}: the official deletion failed: ${message}`,
          gone.length > 0 ? 'session-delete-partial' : 'session-delete-failed',
          { removed: gone.length },
        )
      }
    }
  }

  return { deleted, removedIds, failed }
}

/**
 * Scrub one session set.
 * @param ctx - Host context.
 * @param request - `{ sessionId, currentSessionId }`.
 * @param config - resolved plugin config.
 * @returns the payload the browser renders.
 */
async function scrubSession(ctx, request, config) {
  if (scrubRunning || maintenanceRunning || sweepStatus.running) {
    throw new Refusal('scan-running', 'another cleanup operation is in progress')
  }
  scrubRunning = true
  try {
    return await scrubSessionUnlocked(ctx, request, config)
  } finally {
    scrubRunning = false
  }
}

async function scrubSessionUnlocked(ctx, request, config) {
  const snapshots = await snapshotsOf(ctx)
  const byId = new Map(snapshots.map((snapshot) => [snapshot.header.id, snapshot]))
  const requested = typeof request.sessionId === 'string' ? request.sessionId : ''
  if (requested === '') throw new Refusal('bad-request', 'no session id was supplied')
  if (byId.get(requested) === undefined) throw new Refusal('session-missing', 'the session no longer exists')
  // Only genuinely running work is refused: a session merely loaded into this
  // process (opened earlier, now idle) must stay deletable.
  const agent = ctx.get('agents')?.get?.(requested)
  if (agent !== undefined && agent.status === 'running') throw new Refusal('session-running', 'the session is running')
  if (request.currentSessionId === requested) throw new Refusal('session-open', 'the session is open in the conversation view')

  const home = await harnessHome(ctx, snapshots)
  const graceMs = safePeriodMinutes(request.safeHours, config.draftGraceMinutes) * 60000
  const now = Date.now()
  // The session-menu action is an explicit deletion, but it must not become a
  // way around the same safety period that protects the scan list and the
  // background sweeps. Recent activity is read from the log files themselves,
  // so long conversations remain protected while they are still being used.
  if (sessionWithinSafetyPeriod(byId.get(requested), home, now, graceMs)) {
    throw new Refusal(
      'safety-period',
      `this session was used inside the safety period (${String(Math.round(graceMs / 60000))} minute(s)); nothing was deleted`,
    )
  }

  const state = readWorkspaceState(home)
  const live = new Set((ctx.get('sessions')?.list() ?? []).map((session) => session.id))

  // Seeds: the requested session plus — when enabled — every session nobody owns.
  const skippedSafety = []
  const seeds = new Map([[requested, 'session']])
  const orphanCandidates =
    config.orphanSweep && state.ok
      ? findOrphans(snapshots, state.members, live, new Set(seeds.keys()), config.orphanMinimumAgeHours * HOUR)
      : []
  for (const orphan of orphanCandidates) {
    const snapshot = byId.get(orphan.id)
    if (snapshot !== undefined && sessionWithinSafetyPeriod(snapshot, home, now, graceMs)) {
      skippedSafety.push(orphan.id)
      continue
    }
    seeds.set(orphan.id, orphan.kind)
  }

  const warnings = warningBag()
  const deleted = []
  const deletedTasks = []
  if (config.orphanSweep && !state.ok) {
    warnings.push('Workspace registry unreadable: orphan sweep skipped for this run.', 'workspace-unreadable')
  }
  const registry = ctx.workspaceRegistry
  const registryDeletion = registry !== undefined && typeof registry.deleteSession === 'function'
  const failed = new Set()

  if (registryDeletion) {
    // DSH 0.4+ owns the whole session-deletion lifecycle. Its API removes all
    // subagent/side descendants atomically from the caller's point of view, so
    // the family is preflighted inside the helper before it calls the registry.
    if (skippedSafety.length > 0) {
      warnings.push(
        `Safety period: ${String(skippedSafety.length)} orphan session(s) were recently used and were not cleaned.`,
        'safety-skipped',
        { count: skippedSafety.length },
      )
    }
    const outcome = await deleteSessionsWithRegistry(ctx, {
      requested,
      currentSessionId: request.currentSessionId,
      snapshots,
      state,
      liveIds: live,
      seeds,
      home,
      graceMs,
      now,
      warnings,
    })
    deleted.push(...outcome.deleted)
    for (const id of outcome.failed) failed.add(id)
  } else {
    // Legacy DSH builds: cascade subagent descendants manually. Fork children
    // carry no parentSession, so they are never swept by this.
    const skippedLive = []
    const deletion = new Set(seeds.keys())
    let grew = true
    while (grew) {
      grew = false
      for (const snapshot of snapshots) {
        const header = snapshot.header
        if (deletion.has(header.id)) continue
        if (header.origin !== 'subagent') continue
        if (header.parentSession === undefined || !deletion.has(header.parentSession)) continue
        if (state.members.has(header.id)) continue
        if (live.has(header.id)) {
          skippedLive.push(header.id)
          continue
        }
        if (sessionWithinSafetyPeriod(snapshot, home, now, graceMs)) {
          skippedSafety.push(header.id)
          continue
        }
        deletion.add(header.id)
        grew = true
      }
    }

    for (const id of skippedLive) warnings.push(`Subagent ${id} is running and was skipped.`, 'subagent-running')
    if (skippedSafety.length > 0) {
      warnings.push(
        `Safety period: ${String(skippedSafety.length)} orphan/subagent session(s) were recently used and were not cleaned.`,
        'safety-skipped',
        { count: skippedSafety.length },
      )
    }

    for (const id of deletion) {
      const snapshot = byId.get(id)
      const logPath = snapshot?.location?.path
      let bytes = 0
      let logGone = logPath === undefined
      try {
        if (logPath !== undefined) {
          if (!isSessionLogPath(home, logPath)) throw new Error('stored log path is outside the session store')
          const dir = dirnameOf(logPath)
          bytes += sizeOf(dir)
          try {
            removePath(dir)
          } catch (error) {
            if (existsSync(logPath)) throw error
            warnings.push(`Session ${id}: directory leftovers could not be removed.`, 'session-leftovers')
          }
          logGone = !existsSync(logPath)
        }
        const projected = join(home, 'storages', 'session_projcache', 'sessions', `${id}.json`)
        bytes += sizeOf(projected)
        removePath(projected)
        for (const spillDir of spillDirsOf(id)) {
          bytes += sizeOf(spillDir)
          removePath(spillDir)
        }
        if (!logGone) throw new Error('session log still present')
        deleted.push({ id, kind: seeds.get(id) ?? 'subagent', bytes })
      } catch (error) {
        failed.add(id)
        warnings.push(`Session ${id}: ${error instanceof Error ? error.message : String(error)}`, 'session-cleanup-failed')
      }
    }
  }

  // 2. Scheduled tasks that reference a removed session go with it (after the
  //    logs), so a failed file removal never destroys a live reminder.
  const removedIds = new Set(deleted.map((entry) => entry.id))
  const schedule = ctx.get('schedule')
  if (schedule !== undefined && typeof schedule.catalog === 'function') {
    let tasks = []
    try {
      tasks = await schedule.catalog()
    } catch (error) {
      warnings.push(`Scheduled tasks unreadable: ${error instanceof Error ? error.message : String(error)}`, 'schedule-unreadable')
    }
    for (const task of tasks) {
      const involved = new Set(
        [
          ...(task.involvedSessionIds ?? []),
          task.target?.sessionId,
          task.lastDelivery?.targetSessionId,
          task.pendingDelivery?.targetSessionId,
        ].filter((value) => typeof value === 'string'),
      )
      if (![...involved].some((id) => removedIds.has(id))) continue
      try {
        await schedule.edit({ id: task.id, action: 'delete' })
        deletedTasks.push({ id: task.id, title: task.title ?? '' })
      } catch (error) {
        warnings.push(`Scheduled task ${task.id} could not be removed.`, 'schedule-item-failed')
      }
    }
  }

  const removedList = [...removedIds]
  if (!registryDeletion) {
    // 3/4 (legacy DSH only). Official deleteSession already detached the
    // workspace slot, cleared archive/pin entries and announced removal.
    for (const id of removedIds) {
      for (const entity of registry.list()) {
        if (typeof entity.detachSession !== 'function') {
          warnings.push('This Harness build does not expose workspace detachSession; the row may reappear after a reload.', 'detach-unsupported')
          break
        }
        try {
          await entity.detachSession(id)
        } catch (error) {
          warnings.push(`Workspace account could not be detached (the row may remain): ${error instanceof Error ? error.message : String(error)}`, 'detach-failed')
          break
        }
      }
      await registry.unarchiveSession(id).catch(() => {
        warnings.push(`Archive entry cleanup failed (${id}).`, 'archive-cleanup-failed')
      })
      await registry.unpinSession(id).catch(() => {
        warnings.push(`Pin entry cleanup failed (${id}).`, 'pin-cleanup-failed')
      })
    }

    for (const id of removedList) {
      try {
        ctx.emit('api-session/removed', id)
      } catch (error) {
        warnings.push(`Browser removal notice failed (${id}).`, 'browser-notice-failed')
      }
    }
  }

  // 5. Background hygiene runs after this reply. The lock is handed over
  //    synchronously so a scan/clean request cannot slip in before the
  //    background sweep starts.
  maintenanceRunning = true
  const immediate = setImmediate(() => {
    const background = async () => {
      try {
        const orphan = await cleanOrphanArtifacts(ctx, home, { config, removedIds: removedList, graceMs })
        if (config.attachmentSweep) {
          await sweepAttachments(ctx, home, config, { graceMs, mode: 'scrub', orphan })
        }
      } catch (error) {
        ctx.logger?.warn?.(
          `dsh-scrub-kit: background hygiene failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      } finally {
        maintenanceRunning = false
        const timer = setTimeout(() => {
          if (maintenanceRunning || scrubRunning || sweepStatus.running) return
          maintenanceRunning = true
          // A second pass only re-checks the projection cache: clearing the image
          // cache twice within 15 s would throw away variants generated in between,
          // and re-running the third-party pass would only re-read the same dirs.
          void cleanOrphanArtifacts(ctx, home, { imageCache: false, thirdParty: false, graceMs })
            .catch((error) => {
              ctx.logger?.warn?.(
                `dsh-scrub-kit: follow-up hygiene failed: ${error instanceof Error ? error.message : String(error)}`,
              )
            })
            .finally(() => {
              maintenanceRunning = false
            })
        }, 15000)
        if (typeof timer.unref === 'function') timer.unref()
      }
    }
    void background()
  })
  if (typeof immediate.unref === 'function') immediate.unref()

  return {
    deleted,
    deletedTasks,
    orphansDeleted: deleted.filter(
      (entry) => entry.id !== requested && entry.kind !== 'subagent' && seeds.get(entry.id) !== undefined,
    ),
    removedIds: removedList,
    partialFailure: failed.size > 0,
    attachmentsDeferred: config.attachmentSweep,
    graceMinutes: Math.round(graceMs / 60000),
    warnings: warnings.list(),
    notices: warnings.notices(),
  }
}

/** Directory of one file path. */
function dirnameOf(path) {
  return dirname(path)
}

/** Whether `child` is the root itself or sits below it (case-insensitive on Windows). */
function insideRoot(root, child) {
  if (typeof root !== 'string' || typeof child !== 'string') return false
  const base = resolve(root)
  const target = resolve(child)
  const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const a = normalize(base)
  const b = normalize(target)
  if (a === b) return true
  return b.startsWith(a.endsWith(sep) ? a : a + sep)
}

/** Re-check that one re-scanned candidate still points inside its allowed root. */
function itemPathAllowed(home, roots, item) {
  const path = typeof item?.path === 'string' ? item.path : ''
  if (path === '') return false
  switch (item.kind) {
    case 'attachment': {
      const area = item.meta?.area
      if (area !== 'objects' && area !== 'file-objects') return false
      const root = join(home, 'attachments', 'v1', area)
      return insideRoot(root, path) && basename(path) === item.meta?.digest
    }
    case 'projcache':
      return insideRoot(join(home, 'storages', 'session_projcache', 'sessions'), path) && path.endsWith('.json')
    case 'spill': {
      const rel = relative(tmpdir(), path)
      return /^dsh-spill-[A-Za-z0-9]{6}[\\/]session-[0-9a-f]{12}$/.test(rel)
    }
    case 'image-cache':
      return resolve(path) === resolve(join(home, 'cache', 'attachments', 'request-images'))
    case 'thirdparty': {
      if (roots === null || roots === undefined) return false
      const rootOf = {
        'bili-cache': roots.biliCache,
        'bili-logs': roots.biliState,
        'modlens-cache': roots.modlens,
        'wen-temp': roots.temp,
        'temp-logs': roots.temp,
        'orphan-temp': roots.temp,
      }
      const root = rootOf[item.target]
      if (typeof root !== 'string') return false
      return insideRoot(root, path) && resolve(path) !== resolve(root)
    }
    default:
      return false
  }
}

/**
 * Read-only collection of every cleanup candidate shown in the settings page.
 *
 * Session logs are never candidates: deleting a session stays a deliberate
 * per-session action. billion-context session archives are listed through its
 * official CLI, never by touching its SQLite files.
 *
 * @param ctx - Host context.
 * @param request - `{ safeHours? }`.
 * @param config - resolved plugin config.
 * @param progress - optional progress tracker; updated with real stage/item counts.
 * @returns `{ items, totalBytes, keptAttachments, notes, ... }`.
 */
async function collectMaintenanceItems(ctx, request, config, progress = null) {
  const startedAt = Date.now()
  progress?.setStage?.('prepare')
  progress?.update?.({ processed: 0, total: 0, current: 'sessions' })
  await yieldToLoop()
  const home = await harnessHome(ctx)
  const snapshots = await snapshotsOf(ctx)
  progress?.completeStage?.()
  progress?.setStage?.('attachments')
  progress?.update?.({ processed: 0, total: 0, current: 'session references' })
  await yieldToLoop()
  const liveIds = new Set(snapshots.map((snapshot) => snapshot.header.id))
  // Workspace membership includes archived and pinned (but not deleted)
  // sessions. Their projections and spill directories belong to conversations
  // even if a snapshot listing implementation omits archived rows.
  const workspace = readWorkspaceState(home)
  if (workspace.ok) for (const id of workspace.members) liveIds.add(id)
  const graceMs = safePeriodMinutes(request?.safeHours, config.draftGraceMinutes) * 60000
  const now = Date.now()
  const sessionTitles = new Map()
  const titleAttempts = new Set()
  for (const snapshot of snapshots) {
    const id = snapshot.header?.id
    const title = snapshot.header?.title
    if (typeof id === 'string' && typeof title === 'string' && title.trim() !== '') sessionTitles.set(id, title.trim())
  }
  const rememberTitle = (id, title) => {
    if (typeof id !== 'string' || id === '' || typeof title !== 'string' || title.trim() === '') return
    titleAttempts.add(id)
    sessionTitles.set(id, title.trim())
  }
  const ensureTitle = async (id) => {
    if (sessionTitles.has(id) || titleAttempts.has(id)) return sessionTitles.get(id) ?? ''
    titleAttempts.add(id)
    try {
      const content = await withRetry(() => sessionContent(ctx, id))
      if (content.title !== '') sessionTitles.set(id, content.title)
    } catch {
      // An unreadable title never discards a candidate; its conversation ID is still shown.
    }
    return sessionTitles.get(id) ?? ''
  }
  const conversationFields = (ids) => {
    const conversationIds = [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))]
    const conversationTitles = {}
    for (const id of conversationIds) {
      const title = sessionTitles.get(id)
      if (typeof title === 'string' && title !== '') conversationTitles[id] = title
    }
    return { conversationIds, conversationTitles }
  }
  // The configured orphan minimum age is an additional retention floor for
  // ownerless projection/spill artifacts. It is independent of the safety
  // period: even with a short (or zero) safety window, an orphan is not
  // auto-ticked until it is old enough. Unknown/future mtimes fail closed
  // through the same `withinSafetyPeriod` predicate.
  const orphanHours =
    typeof config.orphanMinimumAgeHours === 'number' &&
    Number.isFinite(config.orphanMinimumAgeHours) &&
    config.orphanMinimumAgeHours >= 0
      ? config.orphanMinimumAgeHours
      : DEFAULTS.orphanMinimumAgeHours
  const orphanRetentionMs = Math.max(graceMs, orphanHours * HOUR)
  const policy = (item, options = {}) => applyCleanupPolicy(item, { now, graceMs, ...options })
  const categories = parseScanCategories(request?.categories)
  if (categories.length === 0) throw new Refusal('empty-categories', 'no scan categories were selected')
  const selected = new Set(categories)
  const items = []
  const notes = []
  let keptAttachments = 0

  if (selected.has('attachments')) {
  try {
    const holders = attachmentReferenceHolders(ctx, home, snapshots)
    const referenced = await referencedDigests(ctx, holders, (processed, total) => {
      progress?.update?.({ processed, total, current: 'session references' })
    }, rememberTitle)
    const files = [
      ...objectFiles(home, 'objects').map((file) => ({ ...file, area: 'objects' })),
      ...objectFiles(home, 'file-objects').map((file) => ({ ...file, area: 'file-objects' })),
    ]
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index]
      try {
        let stats
        try {
          stats = lstatSync(file.path)
        } catch {
          continue
        }
        if (!stats.isFile()) continue
        const owners = referenced.get(file.digest) ?? new Set()
        const inUse = owners.size > 0
        const candidate = policy(
          {
            key: `attachment:${file.area}:${file.digest}`,
            category: 'attachments',
            kind: 'attachment',
            target: 'attachment',
            name: `${file.area}/${file.digest}`,
            path: file.path,
            sizeBytes: stats.size,
            meta: { area: file.area, digest: file.digest },
            ...conversationFields([...owners]),
          },
          {
            mtimeMs: stats.mtimeMs,
            valuable: inUse,
            valuableReason: inUse ? 'conversation-attachment' : '',
          },
        )
        items.push(candidate)
        if (inUse || candidate.safetyProtected) {
          keptAttachments += 1
        }
      } finally {
        progress?.update?.({
          processed: index + 1,
          total: files.length,
          current: `${file.area}/${file.digest}`,
        })
        if (index % 32 === 31) await yieldToLoop()
      }
    }
  } catch (error) {
    notes.push(`attachments: ${error instanceof Error ? error.message : String(error)}`)
  }
  }
  progress?.completeStage?.()

  const projDir = join(home, 'storages', 'session_projcache', 'sessions')
  progress?.setStage?.('projcache')
  let projFiles = []
  if (selected.has('projcache')) {
  try {
    projFiles = readdirSync(projDir).filter((fileName) => fileName.endsWith('.json'))
    for (let index = 0; index < projFiles.length; index += 1) {
      const fileName = projFiles[index]
      try {
        const id = fileName.slice(0, -'.json'.length)
        const path = join(projDir, fileName)
        let stats
        try {
          stats = lstatSync(path)
        } catch {
          continue
        }
        if (!stats.isFile()) continue
        // Ownership of projection files comes from snapshots plus the
        // workspace registry (archived/pinned included). If that registry is
        // unreadable we cannot prove an owner is gone, so keep the file as an
        // unverified conversation artifact instead of default-selecting it.
        const provenOwner = liveIds.has(id)
        const inUse = provenOwner || !workspace.ok
        if (provenOwner) await ensureTitle(id)
        const reason = provenOwner
          ? 'conversation-projection'
          : workspace.ok
            ? ''
            : 'conversation-projection-unverified'
        items.push(
          policy(
            {
              key: `projcache:${fileName}`,
              category: 'projcache',
              kind: 'projcache',
              target: 'projcache',
              name: fileName,
              path,
              sizeBytes: stats.size,
              meta: { id, owner: provenOwner ? 'conversation' : workspace.ok ? 'orphan' : 'unverified' },
              ...conversationFields(provenOwner ? [id] : []),
            },
            {
              mtimeMs: stats.mtimeMs,
              valuable: inUse,
              valuableReason: reason,
              // Only a proven ownerless projection gets the extra minimum-age
              // floor; live/archived/pinned or unverified artifacts keep the
              // ordinary safety window and the valuable-file protection.
              graceMs: inUse ? graceMs : orphanRetentionMs,
            },
          ),
        )
      } finally {
        progress?.update?.({ processed: index + 1, total: projFiles.length, current: fileName })
        if (index % 32 === 31) await yieldToLoop()
      }
    }
  } catch {
    /* no projection-cache directory */
  }
  }
  progress?.update?.({ processed: projFiles.length, total: projFiles.length, current: 'projection cache' })
  progress?.completeStage?.()

  progress?.setStage?.('spill')
  progress?.update?.({ processed: 0, total: 0, current: 'spill directories' })
  const hashed = selected.has('spill')
    ? new Map([...liveIds].map((id) => [createHash('sha256').update(id).digest('hex').slice(0, 12), id]))
    : new Map()
  let spillRoots = []
  if (selected.has('spill')) {
  try {
    spillRoots = readdirSync(tmpdir(), { withFileTypes: true })
  } catch {
    spillRoots = []
  }
  }
  const spillCandidates = []
  for (const root of spillRoots) {
    if (!root.isDirectory() || !/^dsh-spill-[A-Za-z0-9]{6}$/.test(root.name)) continue
    const rootPath = join(tmpdir(), root.name)
    let subs = []
    try {
      subs = readdirSync(rootPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subs) {
      if (!sub.isDirectory()) continue
      const match = /^session-([0-9a-f]{12})$/.exec(sub.name)
      if (match === null) continue
      const path = join(rootPath, sub.name)
      const ownerId = hashed.get(match[1])
      spillCandidates.push({
        path,
        rootName: root.name,
        subName: sub.name,
        ownerId,
        owned: ownerId !== undefined,
        unverified: !workspace.ok && ownerId === undefined,
      })
    }
  }
  for (let index = 0; index < spillCandidates.length; index += 1) {
    const { path, rootName, subName, ownerId, owned, unverified } = spillCandidates[index]
    const isOwned = owned || unverified
    if (owned) await ensureTitle(ownerId)
    items.push(
      policy(
        {
          key: `spill:${path}`,
          category: 'spill',
          kind: 'spill',
          target: 'spill',
          name: `${rootName}/${subName}`,
          path,
          sizeBytes: sizeOf(path),
          meta: { owner: owned ? 'conversation' : unverified ? 'unverified' : 'orphan' },
          ...conversationFields(owned ? [ownerId] : []),
        },
        {
          mtimeMs: newestMtime(path),
          valuable: isOwned,
          valuableReason: owned ? 'conversation-spill' : unverified ? 'conversation-spill-unverified' : '',
          graceMs: isOwned ? graceMs : orphanRetentionMs,
        },
      ),
    )
    progress?.update?.({ processed: index + 1, total: spillCandidates.length, current: `${rootName}/${subName}` })
    if (index % 8 === 7) await yieldToLoop()
  }
  progress?.completeStage?.()

  progress?.setStage?.('image-cache')
  progress?.update?.({ processed: 0, total: 1, current: 'cache/attachments/request-images' })
  await yieldToLoop()
  const requestImages = join(home, 'cache', 'attachments', 'request-images')
  if (selected.has('image-cache') && existsSync(requestImages)) {
    items.push(
      policy({
        key: 'image-cache',
        category: 'image-cache',
        kind: 'image-cache',
        target: 'image-cache',
        name: 'cache/attachments/request-images',
        path: requestImages,
        sizeBytes: sizeOf(requestImages),
        meta: { owner: 'derived-cache' },
        ...conversationFields([]),
      }, { mtimeMs: newestMtime(requestImages) }),
    )
  }
  progress?.update?.({ processed: 1, total: 1, current: 'image cache' })
  progress?.completeStage?.()

  const thirdPartyCategories = [
    'bili-cache',
    'bili-logs',
    'modlens-cache',
    'wen-temp',
    'temp-logs',
    'orphan-temp',
  ].filter((id) => selected.has(id))
  progress?.setStage?.('thirdparty')
  progress?.update?.({ processed: 0, total: thirdPartyCategories.length, current: 'third-party rules' })
  await yieldToLoop()
  if (config.thirdPartySweep && thirdPartyCategories.length > 0) {
    try {
      const roots = resolveRoots()
      const results = runThirdParty(roots, config, {
        apply: false,
        graceMs,
        only: thirdPartyCategories,
        onProgress: (event) => {
          progress?.update?.({
            processed: event.processed,
            total: event.total,
            current: event.current,
          })
        },
      })
      for (const result of results) {
        if (result.id === 'bili-sessions') continue
        if (result.id === 'orphan-temp' && config.orphanTempSweep === false) continue
        for (const entry of result.entries ?? []) {
          if (entry.state !== 'stale' && entry.state !== 'candidate') continue
          if (typeof entry.path !== 'string') continue
          items.push(
            policy(
              {
                key: `thirdparty:${result.id}:${entry.path}`,
                category: result.id,
                kind: 'thirdparty',
                target: result.id,
                name: entry.path,
                path: entry.path,
                sizeBytes: entry.bytes ?? 0,
                meta: { owner: 'third-party-residue' },
                ...conversationFields([]),
              },
              { mtimeMs: entry.mtimeMs },
            ),
          )
        }
      }
    } catch (error) {
      // Third-party plugins are optional. A missing or broken integration is
      // treated the same as having no leftovers for that plugin.
      if (config.diagnostics) notes.push(`third-party: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  progress?.update?.({
    processed: thirdPartyCategories.length,
    total: thirdPartyCategories.length,
    current: 'third-party rules',
  })
  progress?.completeStage?.()

  progress?.setStage?.('bili-list')
  progress?.update?.({ processed: 0, total: 1, current: 'billion-context CLI' })
  await yieldToLoop()
  if (selected.has('bili-sessions')) {
  try {
    const listing = await listBiliSessions(home)
    if (!listing.available) {
      // The billion-context plugin is optional. If it is not installed, or its
      // CLI is broken/unavailable, simply show no archive candidates instead of
      // surfacing an error or a diagnostic note in the normal settings UI.
      if (config.diagnostics) notes.push(`billion-context CLI: ${listing.error}`)
    } else {
      for (const session of listing.sessions) {
        if (liveIds.has(session.id)) await ensureTitle(session.id)
        items.push(
          policy(
            {
              key: `bili-session:${session.id}`,
              category: 'bili-sessions',
              kind: 'bili-session',
              target: 'bili-session',
              name: session.label,
              path: null,
              sizeBytes: session.bytes,
              meta: {
                id: session.id,
                status: session.status,
                lastUpdated: session.lastUpdated,
                dshSession: liveIds.has(session.id) ? 'present' : 'absent',
              },
              ...conversationFields(liveIds.has(session.id) ? [session.id] : []),
            },
            {
              mtimeMs: toEpochMs(session.lastUpdated),
              valuable: true,
              // Unmatched archives stay protected: a deleted-session row may
              // be stale or an archive may belong to a conversation this DSH
              // listing did not expose. Never turn uncertainty into an
              // auto-selected deletion.
              valuableReason: liveIds.has(session.id)
                ? 'conversation-archive'
                : 'conversation-archive-unverified',
            },
          ),
        )
      }
    }
  } catch (error) {
    // Same fallback as above: an optional CLI failure must never fail a scan.
    if (config.diagnostics) notes.push(`billion-context CLI: ${error instanceof Error ? error.message : String(error)}`)
  }
  }
  progress?.update?.({ processed: 1, total: 1, current: 'billion-context CLI' })
  progress?.completeStage?.()

  const order = { attachment: 0, projcache: 1, spill: 2, 'image-cache': 3, thirdparty: 4, 'bili-session': 5 }
  items.sort((left, right) => {
    const byKind = (order[left.kind] ?? 99) - (order[right.kind] ?? 99)
    return byKind !== 0 ? byKind : right.sizeBytes - left.sizeBytes
  })

  return {
    scannedAt: Date.now(),
    durationMs: Date.now() - startedAt,
    graceMinutes: Math.round(graceMs / 60000),
    items,
    totalBytes: items.reduce((sum, item) => sum + item.sizeBytes, 0),
    keptAttachments,
    valuableCount: items.filter((item) => item.valuable).length,
    safetyProtectedCount: items.filter((item) => item.safetyProtected).length,
    defaultSelectedCount: items.filter((item) => item.defaultSelected).length,
    categories,
    notes,
    notices: notes.length > 0 ? [{ code: 'scan-incomplete', params: { count: notes.length } }] : [],
  }
}

/**
 * Read-only scan for the settings page. Never removes a file.
 * @param ctx - Host context.
 * @param request - `{ safeHours? }`.
 * @param config - resolved plugin config.
 * @returns the candidate list payload.
 */
async function scanMaintenance(ctx, request, config) {
  if (sweepStatus.running || maintenanceRunning || scrubRunning) {
    throw new Refusal('scan-running', 'another scan or cleanup run is still in progress')
  }
  maintenanceRunning = true
  const tracker = createProgressTracker('scan', SCAN_STAGES)
  progressState.maintenance = tracker.snapshot
  try {
    const result = await collectMaintenanceItems(ctx, request ?? {}, config, tracker)
    tracker.finish()
    return result
  } catch (error) {
    tracker.finish(error)
    throw error
  } finally {
    maintenanceRunning = false
  }
}

/**
 * Remove only the candidates the user selected. The list is re-scanned on the
 * Host first, so a stale or forged key can never delete anything outside the
 * allowed roots; a missing key is reported as skipped instead of failing.
 *
 * @param ctx - Host context.
 * @param request - `{ keys: string[], safeHours? }`.
 * @param config - resolved plugin config.
 * @returns per-key results and totals.
 */
async function cleanMaintenance(ctx, request, config) {
  if (sweepStatus.running || maintenanceRunning || scrubRunning) {
    throw new Refusal('scan-running', 'another scan or cleanup run is still in progress')
  }
  const rawKeys = Array.isArray(request?.keys) ? request.keys : []
  const keys = [...new Set(rawKeys.filter((key) => typeof key === 'string' && key !== ''))]
  if (keys.length === 0) throw new Refusal('empty-selection', 'no items were selected')
  maintenanceRunning = true
  const startedAt = Date.now()
  const tracker = createProgressTracker('clean', CLEAN_STAGES)
  progressState.maintenance = tracker.snapshot
  try {
    const scan = await collectMaintenanceItems(ctx, request, config, tracker)
    const candidates = new Map(scan.items.map((item) => [item.key, item]))
    // Never trust the browser's checkboxes or its claim that the risk warning
    // was shown. Re-classify on the Host and refuse the whole selection before
    // touching anything if a useful conversation file lacks the second ack.
    const valuableSelection = keys.map((key) => candidates.get(key)).filter((item) => item?.valuable === true)
    if (needsValuableConfirmation(valuableSelection) && request?.acknowledgeValuable !== true) {
      throw new Refusal(
        'valuable-confirmation-required',
        'selected useful conversation files require the second risk confirmation',
      )
    }
    const home = await harnessHome(ctx)
    let thirdPartyRoots = null
    try {
      thirdPartyRoots = resolveRoots()
    } catch {
      thirdPartyRoots = null
    }
    const results = []
    const biliEntries = []
    const graceMs = safePeriodMinutes(request?.safeHours, config.draftGraceMinutes) * 60000
    let removed = 0
    let failed = 0
    let skipped = 0
    let bytes = 0
    let progressDone = 0
    tracker.setStage('remove')
    tracker.update({ processed: 0, total: keys.length, current: 'selected items' })
    await yieldToLoop()
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]
      const item = candidates.get(key)
      if (item === undefined) {
        skipped += 1
        results.push({ key, state: 'missing', bytes: 0, error: '' })
        progressDone += 1
        tracker.update({ processed: progressDone, total: keys.length, bytes, current: key })
        continue
      }
      if (item.safetyProtected === true) {
        // The safety window was widened between scan and clean, or a caller
        // forged a key. A protected candidate is reported, never removed.
        skipped += 1
        results.push({ key, state: 'protected', bytes: 0, error: '' })
        progressDone += 1
        tracker.update({ processed: progressDone, total: keys.length, bytes, current: item.name })
        continue
      }
      if (item.kind === 'bili-session') {
        biliEntries.push({ key, item })
        continue
      }
      // Re-check the safety window against the clock and the filesystem right
      // before removal: the fresh scan above can be slow, and a candidate that
      // was touched since then must survive this run.
      let freshMtime
      try {
        freshMtime =
          item.kind === 'spill' || item.kind === 'image-cache' || item.kind === 'thirdparty'
            ? newestMtime(item.path)
            : lstatSync(item.path).mtimeMs
      } catch (error) {
        const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined
        if (code === 'ENOENT') {
          skipped += 1
          results.push({ key, state: 'missing', bytes: 0, error: '' })
        } else {
          failed += 1
          results.push({
            key,
            state: 'failed',
            bytes: 0,
            error: error instanceof Error ? error.message : String(error),
          })
        }
        progressDone += 1
        tracker.update({ processed: progressDone, total: keys.length, bytes, current: item.name })
        continue
      }
      if (
        !Number.isFinite(freshMtime) ||
        freshMtime <= 0 ||
        withinSafetyPeriod(freshMtime, Date.now(), graceMs)
      ) {
        skipped += 1
        results.push({ key, state: 'protected', bytes: 0, error: '' })
        progressDone += 1
        tracker.update({ processed: progressDone, total: keys.length, bytes, current: item.name })
        continue
      }
      try {
        if (!itemPathAllowed(home, thirdPartyRoots, item)) {
          throw new Error('candidate path is no longer allowed')
        }
        if (item.kind === 'attachment') {
          const size = lstatSync(item.path).size
          await removeObjectWithRetry(item.path)
          removed += 1
          bytes += size
          results.push({ key, state: 'removed', bytes: size, error: '' })
        } else if (item.kind === 'image-cache') {
          const size = sizeOf(item.path)
          await removeObjectWithRetry(item.path)
          removed += 1
          bytes += size
          results.push({ key, state: 'removed', bytes: size, error: '' })
        } else {
          const size = sizeOf(item.path)
          removePath(item.path)
          removed += 1
          bytes += size
          results.push({ key, state: 'removed', bytes: size, error: '' })
        }
      } catch (error) {
        const code =
          error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined
        if (code === 'ENOENT') {
          skipped += 1
          results.push({ key, state: 'missing', bytes: 0, error: '' })
        } else {
          failed += 1
          results.push({
            key,
            state: 'failed',
            bytes: 0,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        progressDone += 1
        tracker.update({
          processed: progressDone,
          total: keys.length,
          bytes,
          current: item.name,
        })
        if (progressDone % 8 === 0) await yieldToLoop()
      }
    }
    if (biliEntries.length > 0) {
      tracker.update({ processed: progressDone, total: keys.length, bytes, current: 'billion-context CLI' })
      await yieldToLoop()
      // Re-list the archives immediately before asking billion-context to
      // delete anything. A session written to since the scan, or one whose
      // timestamp is missing/unparseable, stays on disk.
      let removal = { results: [], error: '' }
      const eligible = []
      let freshListing = null
      let listingError = ''
      let unavailableError = ''
      try {
        freshListing = await listBiliSessions(home)
      } catch (error) {
        listingError = error instanceof Error ? error.message : String(error)
      }
      if (freshListing?.available === true) {
        const byId = new Map(freshListing.sessions.map((session) => [session.id, session]))
        for (const entry of biliEntries) {
          const id = entry.item.meta?.id
          const fresh = byId.get(id)
          if (fresh === undefined) {
            skipped += 1
            results.push({ key: entry.key, state: 'missing', bytes: 0, error: '' })
            progressDone += 1
            tracker.update({ processed: progressDone, total: keys.length, bytes, current: entry.item.name })
            continue
          }
          const lastUpdated = toEpochMs(fresh.lastUpdated)
          if (!Number.isFinite(lastUpdated) || lastUpdated <= 0 || withinSafetyPeriod(lastUpdated, Date.now(), graceMs)) {
            skipped += 1
            results.push({ key: entry.key, state: 'protected', bytes: 0, error: '' })
            progressDone += 1
            tracker.update({ processed: progressDone, total: keys.length, bytes, current: entry.item.name })
            continue
          }
          eligible.push(entry)
        }
      } else {
        unavailableError = listingError || 'billion-context CLI is unavailable; archive safety could not be re-checked'
      }
      if (eligible.length > 0) {
        try {
          removal = await removeBiliSessions(
            eligible.map((entry) => entry.item.meta?.id),
            {
              home,
              onProgress: (processed, total, id) => {
                tracker.update({
                  processed: progressDone + processed,
                  total: keys.length,
                  bytes,
                  current: `billion-context: ${id}`,
                })
              },
            },
          )
        } catch (error) {
          removal = {
            results: [],
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }
      const removalError = unavailableError || (typeof removal.error === 'string' ? removal.error : '')
      const byId = new Map(removal.results.map((entry) => [entry.id, entry]))
      for (const { key, item } of unavailableError ? biliEntries : eligible) {
        const result = byId.get(item.meta?.id)
        if (result?.ok === true || result?.state === 'removed') {
          removed += 1
          bytes += item.sizeBytes ?? 0
          results.push({ key, state: 'removed', bytes: item.sizeBytes ?? 0, error: '' })
        } else if (result?.state === 'missing') {
          skipped += 1
          results.push({ key, state: 'missing', bytes: 0, error: result.error ?? '' })
        } else {
          // The CLI can disappear between the scan and the removal, or fail
          // while the archive is still on disk. Report that as a real failure
          // so the browser keeps the item and the user can retry.
          failed += 1
          results.push({
            key,
            state: 'failed',
            bytes: 0,
            error: result?.error || removalError || 'billion-context CLI did not remove the session',
          })
        }
      }
      tracker.update({ processed: keys.length, total: keys.length, bytes, current: 'billion-context CLI' })
    }
    ctx.logger.info(
      `dsh-scrub-kit: selected cleanup removed ${String(removed)} item(s) (${String(bytes)} bytes), failed ${String(failed)}, skipped ${String(skipped)}`,
    )
    tracker.update({ processed: keys.length, total: keys.length, bytes, current: 'done' })
    const payload = {
      selected: keys.length,
      removed,
      failed,
      skipped,
      bytes,
      results,
      durationMs: Date.now() - startedAt,
      graceMinutes: scan.graceMinutes,
    }
    tracker.finish()
    return payload
  } catch (error) {
    tracker.finish(error)
    throw error
  } finally {
    maintenanceRunning = false
  }
}

/**
 * Mount the routes.
 * @param ctx - Host context.
 * @param rawConfig - Loader config.
 */
export function apply(ctx, rawConfig) {
  const config = parseConfig(rawConfig)
  if (config.diagnostics) {
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'exact',
          path: PROBE,
          handler: (req, res) => {
            res.statusCode = 200
            res.setHeader('content-type', 'application/json; charset=utf-8')
            res.setHeader('cache-control', 'no-store')
            res.end(JSON.stringify({ version: VERSION, config }))
          },
        }),
      `dsh-scrub-kit: probe ${PROBE}`,
    )
  }
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: PROGRESS_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => json(200, { ok: true, value: progressState }),
      }),
    `dsh-scrub-kit: GET ${PROGRESS_ROUTE}`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: STATUS_ROUTE,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () =>
          json(200, {
            ok: true,
            version: VERSION,
            running: sweepStatus.running,
            mode: sweepStatus.mode,
            released: sweepStatus.released,
            kept: sweepStatus.kept,
            failed: sweepStatus.failed,
            bytes: sweepStatus.bytes,
            removedCache: sweepStatus.removedCache,
            removedSpill: sweepStatus.removedSpill,
            graceMinutes: sweepStatus.graceMinutes,
            cacheState: sweepStatus.imageCache.state,
            imageCacheBytes: sweepStatus.imageCache.bytes,
            cacheCleared: sweepStatus.imageCache.state === 'cleared',
            thirdParty: sweepStatus.thirdParty,
            thirdPartyRemoved: sweepStatus.thirdPartyRemoved,
            thirdPartyBytes: sweepStatus.thirdPartyBytes,
            thirdPartyCandidates: sweepStatus.thirdPartyCandidates,
            thirdPartyStoreBytes: sweepStatus.thirdPartyStoreBytes,
            error: sweepStatus.error,
            startedAt: sweepStatus.startedAt,
            finishedAt: sweepStatus.finishedAt,
          }),
      }),
    `dsh-scrub-kit: GET ${STATUS_ROUTE}`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body
          try {
            body = await request.json()
          } catch {
            return json(400, { ok: false, error: { code: 'bad-request', message: 'body is not JSON' } })
          }
          if (body === null || typeof body !== 'object') {
            return json(400, { ok: false, error: { code: 'bad-request', message: 'body is not an object' } })
          }
          try {
            return json(200, { ok: true, value: await scrubSession(ctx, body, config) })
          } catch (error) {
            if (error instanceof Refusal) {
              return json(409, { ok: false, error: { code: error.code, message: error.message } })
            }
            ctx.logger.warn(`dsh-scrub-kit: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
            return json(500, { ok: false, error: { code: 'internal', message: error instanceof Error ? error.message : String(error) } })
          }
        },
      }),
    `dsh-scrub-kit: POST ${ROUTE}`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: SCAN_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body = {}
          try {
            const parsed = await request.json()
            if (parsed !== null && typeof parsed === 'object') body = parsed
          } catch {
            // An empty body means "defaults"; the settings page always sends
            // its safety period, other callers may not.
          }
          try {
            return json(200, { ok: true, value: await scanMaintenance(ctx, body, config) })
          } catch (error) {
            if (error instanceof Refusal) {
              return json(409, { ok: false, error: { code: error.code, message: error.message } })
            }
            ctx.logger.warn(
              `dsh-scrub-kit: scan failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
            )
            return json(500, {
              ok: false,
              error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
            })
          }
        },
      }),
    `dsh-scrub-kit: POST ${SCAN_ROUTE}`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: CLEAN_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body = {}
          try {
            const parsed = await request.json()
            if (parsed !== null && typeof parsed === 'object') body = parsed
          } catch {
            // Without a body there is no selection to clean.
          }
          try {
            return json(200, { ok: true, value: await cleanMaintenance(ctx, body, config) })
          } catch (error) {
            if (error instanceof Refusal) {
              return json(409, { ok: false, error: { code: error.code, message: error.message } })
            }
            ctx.logger.warn(
              `dsh-scrub-kit: clean failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
            )
            return json(500, {
              ok: false,
              error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
            })
          }
        },
      }),
    `dsh-scrub-kit: POST ${CLEAN_ROUTE}`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: UPDATE_SCAN_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body = {}
          try {
            const parsed = await request.json()
            if (parsed !== null && typeof parsed === 'object') body = parsed
          } catch {
            // An empty body keeps the configured safety period.
          }
          try {
            return json(200, { ok: true, value: updateScanPayload(body, config) })
          } catch (error) {
            if (error instanceof Refusal) {
              return json(409, { ok: false, error: { code: error.code, message: error.message } })
            }
            ctx.logger.warn(
              `dsh-scrub-kit: update cache scan failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
            )
            return json(500, {
              ok: false,
              error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
            })
          }
        },
      }),
    `dsh-scrub-kit: POST ${UPDATE_SCAN_ROUTE}`,
  )
  ctx.effect(
    () =>
      ctx.connection.fetch.register({
        path: UPDATE_CLEAN_ROUTE,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          let body = {}
          try {
            const parsed = await request.json()
            if (parsed !== null && typeof parsed === 'object') body = parsed
          } catch {
            // An empty or invalid body keeps the configured safety period.
          }
          try {
            return json(200, { ok: true, value: await cleanUpdateResidue(ctx, body, config) })
          } catch (error) {
            if (error instanceof Refusal) {
              return json(409, { ok: false, error: { code: error.code, message: error.message } })
            }
            ctx.logger.warn(
              `dsh-scrub-kit: update cache cleanup failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`,
            )
            return json(500, {
              ok: false,
              error: { code: 'internal', message: error instanceof Error ? error.message : String(error) },
            })
          }
        },
      }),
    `dsh-scrub-kit: POST ${UPDATE_CLEAN_ROUTE}`,
  )
}

/** Internal helpers exported for the test suite; not part of the plugin API. */
export {
  cleanMaintenance,
  cleanOrphanArtifacts,
  clearImageCache,
  cleanUpdateResidue,
  collectMaintenanceItems,
  createProgressTracker,
  deleteSessionsWithRegistry,
  progressState,
  readWorkspaceState,
  scrubSession,
  scanMaintenance,
  sessionActivityMs,
  sessionWithinSafetyPeriod,
  sweepAttachments,
  updateScanPayload,
}
