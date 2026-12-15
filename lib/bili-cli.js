/**
 * Thin bridge to billion-context's own maintenance commands.
 *
 * The plugin never opens or deletes billion-context's SQLite files directly:
 * every read and removal goes through the CLI shipped in the user's profile
 * (`sessions ls --json`, `sessions rm <id> --no-vacuum --json`). The CLI keeps
 * its own writer locking, WAL bookkeeping and media cleanup in charge.
 *
 * @module dsh-scrub-kit/bili-cli
 */

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const MAX_STDOUT = 64 * 1024 * 1024
const MAX_STDERR = 4 * 1024 * 1024

/** Candidate CLI scripts, most likely installation first. */
function candidateScripts(home) {
  const candidates = []
  for (const name of ['DSH_SCRUB_KIT_BILI_CLI', 'DSH_SESSION_SCRUB_BILI_CLI']) {
    const explicit = process.env[name]
    if (typeof explicit === 'string' && explicit !== '') {
      candidates.push(explicit)
      break
    }
  }
  if (typeof home === 'string' && home !== '') {
    const profiles = join(home, 'profiles')
    let names = []
    try {
      names = readdirSync(profiles)
    } catch {
      names = []
    }
    names.sort((left, right) => {
      if (left === 'desktop' && right !== 'desktop') return -1
      if (right === 'desktop' && left !== 'desktop') return 1
      return left.localeCompare(right)
    })
    for (const name of names) {
      candidates.push(join(profiles, name, 'node_modules', 'billion-context', 'dist', 'index.js'))
    }
    candidates.push(join(home, 'node_modules', 'billion-context', 'dist', 'index.js'))
  }
  let current = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    candidates.push(join(current, 'node_modules', 'billion-context', 'dist', 'index.js'))
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return [...new Set(candidates)]
}

/** Locate the installed billion-context CLI script. */
function findCliScript(home) {
  for (const candidate of candidateScripts(home)) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Run the CLI as a child of the current executable, collecting stdout/stderr. */
function runCli(script, args, timeoutMs = 120000) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let truncated = false
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error('billion-context CLI timed out'))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.length > MAX_STDOUT) {
        truncated = true
        child.kill()
      }
    })
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR) stderr += chunk
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ code, signal, stdout, stderr, truncated })
    })
  })
}

/** The last meaningful line of stderr, for an actionable error message. */
function tailLine(stderr) {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
  return lines.length > 0 ? lines[lines.length - 1].slice(0, 300) : ''
}

/** Parse `sessions ls --json`; tolerate either a bare array or `{ sessions }`. */
function parseList(stdout) {
  let parsed
  try {
    parsed = JSON.parse(stdout)
  } catch (error) {
    throw new Error(`unexpected billion-context CLI output: ${error instanceof Error ? error.message : String(error)}`)
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed !== null && typeof parsed === 'object' && Array.isArray(parsed.sessions)
      ? parsed.sessions
      : null
  if (rows === null) throw new Error('unexpected billion-context CLI output')
  const sessions = []
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || typeof row.id !== 'string' || row.id === '') continue
    const sizeBytes = Number.isFinite(row.sizeBytes)
      ? row.sizeBytes
      : Number.isFinite(row.size)
        ? row.size
        : 0
    sessions.push({
      id: row.id,
      label: typeof row.label === 'string' && row.label !== '' ? row.label : row.id,
      bytes: Math.max(0, sizeBytes),
      status: typeof row.status === 'string' ? row.status : 'unknown',
      lastUpdated: row.lastUpdated ?? row.updatedAt ?? null,
    })
  }
  return sessions
}

/**
 * List billion-context session archives through its official CLI.
 * @param home - DSH home directory (contains `profiles/`).
 * @returns `{ available, sessions, error?, script? }`.
 */
export async function listBiliSessions(home = join(homedir(), '.dsh')) {
  const script = findCliScript(home)
  if (script === null) {
    return { available: false, sessions: [], error: 'billion-context CLI was not found' }
  }
  try {
    const result = await runCli(script, ['sessions', 'ls', '--json'])
    if (result.truncated) throw new Error('billion-context CLI output was too large')
    if (result.code !== 0) {
      throw new Error(tailLine(result.stderr) || `billion-context CLI exited with ${String(result.code)}`)
    }
    const sessions = parseList(result.stdout)
    return { available: true, sessions, script }
  } catch (error) {
    return {
      available: false,
      sessions: [],
      script,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Remove selected billion-context sessions with `sessions rm` and skip the
 * online VACUUM (`--no-vacuum`): the running proxy owns the database, so the
 * shrink would be refused anyway. SQLite frees those pages for reuse.
 *
 * @param ids - session ids shown by `listBiliSessions`.
 * @param options - `{ home?, onProgress? }`; `onProgress(done, total, id)` is
 *   called after each session has been handled so callers can report real progress.
 * @returns `{ ok, results: [{ id, ok, state, error }], error? }`.
 */
export async function removeBiliSessions(ids, options = {}) {
  const home = typeof options.home === 'string' ? options.home : join(homedir(), '.dsh')
  const list = Array.isArray(ids)
    ? [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))]
    : []
  if (list.length === 0) return { ok: true, results: [] }
  const script = findCliScript(home)
  if (script === null) {
    return {
      ok: false,
      results: list.map((id) => ({ id, ok: false, state: 'failed', error: 'billion-context CLI was not found' })),
      error: 'billion-context CLI was not found',
    }
  }
  const results = []
  for (let index = 0; index < list.length; index += 1) {
    const id = list[index]
    try {
      const result = await runCli(script, ['sessions', 'rm', id, '--no-vacuum', '--json'])
      let parsed = null
      try {
        parsed = JSON.parse(result.stdout)
      } catch {
        parsed = null
      }
      if (parsed !== null && typeof parsed === 'object' && parsed.found === false) {
        results.push({ id, ok: false, state: 'missing', error: 'session was not found' })
      } else if (result.code === 0) {
        results.push({ id, ok: true, state: 'removed', error: '' })
      } else {
        const message = tailLine(result.stderr) || `billion-context CLI exited with ${String(result.code)}`
        results.push({ id, ok: false, state: 'failed', error: message })
      }
    } catch (error) {
      results.push({
        id,
        ok: false,
        state: 'failed',
        error: error instanceof Error ? error.message : String(error),
      })
    }
    try {
      if (typeof options.onProgress === 'function') options.onProgress(index + 1, list.length, id)
    } catch {
      /* progress reporting must never abort a cleanup */
    }
  }
  const failed = results.filter((entry) => !entry.ok).length
  return { ok: failed === 0, results }
}
