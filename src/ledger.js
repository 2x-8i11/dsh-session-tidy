// dsh-session-tidy — Baseline ledger.
//
// The harness keeps no per-session file ledger, so "what did this session
// produce" can only come from a snapshot taken before the session wrote
// anything: a turn/start hook records every file as path -> size + mtime, and a
// later diff reports what appeared or changed since. This module owns the walk,
// the diff, and the two safety checks a purge needs before it touches a path.
import fs from 'node:fs'
import path from 'node:path'

/** Directories never descended into: dependency stores, VCS metadata, caches. */
export const IGNORED_DIRS = new Set([
  'node_modules', 'bower_components', '.git', '.hg', '.svn', '.pnpm', '.yarn',
  '.venv', 'venv', '__pycache__', '.mypy_cache', '.pytest_cache', '.ruff_cache',
  '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache', '.gradle',
  '.idea', '.vscode', '$RECYCLE.BIN', 'System Volume Information',
])

const IGNORED_DIRS_LOWER = new Set([...IGNORED_DIRS].map((name) => name.toLowerCase()))
const IGNORED_FILE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const IGNORED_FILE_SUFFIXES = ['.swp', '.swo']
const IGNORED_FILE_PREFIXES = ['~$']

export function ignoredEntry(name, isDirectory) {
  const lower = String(name ?? '').toLowerCase()
  if (isDirectory) return IGNORED_DIRS_LOWER.has(lower)
  if (IGNORED_FILE_NAMES.has(lower)) return true
  for (const prefix of IGNORED_FILE_PREFIXES) if (lower.startsWith(prefix)) return true
  for (const suffix of IGNORED_FILE_SUFFIXES) if (lower.endsWith(suffix)) return true
  return false
}

/** Forward slashes and no leading "./", so keys compare across platforms. */
export function normalizeKey(relative) {
  return relative.split(path.sep).join('/')
}

export function samePath(left, right) {
  if (left === right) return true
  return process.platform === 'win32' && left.toLowerCase() === right.toLowerCase()
}

/**
 * The real path behind a name, or null when the path does not exist.
 *
 * The native resolver is required: the JavaScript fallback leaves a Windows
 * junction unresolved, so a directory junction would look like a plain folder
 * while its contents actually live somewhere else.
 */
function realOrNull(absolute) {
  try {
    const resolve = fs.realpathSync.native || fs.realpathSync
    return resolve(absolute)
  } catch {
    return null
  }
}

/**
 * Windows junctions are directory reparse points: their Dirent says "directory"
 * and lstat does not call them links, yet descending into one leaves the
 * workspace. Comparing the target's real path catches them, and ordinary
 * POSIX symlinks too, without a platform switch.
 */
function leavesRoot(realRoot, absolute) {
  const real = realOrNull(absolute)
  if (real === null) return false
  return !withinRoot(real, realRoot)
}

/** Is `absolute` the root itself or strictly inside it (both already resolved)? */
export function withinRoot(absolute, root) {
  if (samePath(absolute, root)) return true
  const prefix = root.endsWith(path.sep) ? root : root + path.sep
  return samePath(absolute.slice(0, prefix.length), prefix)
}

/**
 * Turn a workspace-relative path from the model into an absolute one, refusing
 * anything that could leave the workspace: absolute paths, "..", and any
 * existing ancestor that is a link or resolves outside the root.
 */
export function resolveInside(root, relative) {
  const clean = String(relative ?? '').replace(/\\/g, '/')
  if (clean === '' || clean.startsWith('/') || /^[a-zA-Z]:/.test(clean)) {
    throw new Error('path must be relative to the workspace root')
  }
  const rootResolved = path.resolve(root)
  const target = path.resolve(rootResolved, clean)
  if (!withinRoot(target, rootResolved)) throw new Error('path leaves the workspace')
  const realRoot = realOrNull(rootResolved) ?? rootResolved
  let current = rootResolved
  const segments = path.relative(rootResolved, target).split(path.sep).filter(Boolean)
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment)
    let stat
    try {
      stat = fs.lstatSync(current)
    } catch (error) {
      if (error?.code === 'ENOENT') return target // the parent does not exist yet; nothing to traverse through
      throw error
    }
    if (stat.isSymbolicLink()) throw new Error('a parent folder is a symbolic link')
    if (leavesRoot(realRoot, current)) throw new Error('a parent folder resolves outside the workspace')
    current = realOrNull(current) ?? current
  }
  return target
}

/**
 * Snapshot every file under `root` as key -> size + mtime.
 * Links are neither recorded nor followed; the walk is bounded by entry count
 * and by wall-clock budget so a huge workspace cannot stall the session.
 */
export async function captureBaseline(root, { maxEntries = 200_000, budgetMs = 20_000, identities } = {}) {
  const startedAt = Date.now()
  const realRoot = realOrNull(path.resolve(root)) ?? path.resolve(root)
  const visited = new Set([process.platform === 'win32' ? realRoot.toLowerCase() : realRoot])
  const files = Object.create(null)
  const pending = ['']
  let count = 0
  let truncated = false
  let sinceYield = 0

  while (pending.length > 0) {
    if (count >= maxEntries || Date.now() - startedAt > budgetMs) {
      truncated = true
      break
    }
    const relative = pending.pop()
    const absolute = relative === '' ? root : path.join(root, relative)
    let entries
    try {
      entries = fs.readdirSync(absolute, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = relative === '' ? entry.name : path.join(relative, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (ignoredEntry(entry.name, true)) continue
        // A junction looks like a directory; descending would scan (and later
        // offer to purge) whatever it points at. An internal junction pointing
        // back to an ancestor would otherwise loop forever.
        const realChild = realOrNull(path.join(root, child))
        if (realChild === null || !withinRoot(realChild, realRoot)) continue
        const key = process.platform === 'win32' ? realChild.toLowerCase() : realChild
        if (visited.has(key)) continue
        visited.add(key)
        pending.push(child)
        continue
      }
      if (!entry.isFile() || ignoredEntry(entry.name, false)) continue
      try {
        const key = normalizeKey(child)
        const stat = fs.lstatSync(path.join(root, child), { bigint: Boolean(identities) })
        if (!stat.isFile()) continue
        // Convert seconds and the fractional second separately, as Node does
        // for number Stats, before rounding to the baseline's milliseconds.
        let mtimeMs = stat.mtimeMs
        if (identities) {
          const nsPerSecond = 1_000_000_000n
          const nanos = (stat.mtimeNs % nsPerSecond + nsPerSecond) % nsPerSecond
          mtimeMs = Number((stat.mtimeNs - nanos) / nsPerSecond) * 1000 + Number(nanos) / 1e6
        }
        files[key] = [Number(stat.size), Math.round(mtimeMs)]
        identities?.set(key, fingerprint(stat))
        count += 1
      } catch {
        /* a path that vanished mid-walk is simply not in the snapshot */
      }
      // A turn is about to run: keep the host responsive instead of walking a
      // large workspace in one blocking pass.
      sinceYield += 1
      if (sinceYield >= 512) {
        sinceYield = 0
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
  }

  return {
    capturedAt: new Date().toISOString(),
    root: path.resolve(root),
    fileCount: count,
    truncated,
    files,
  }
}

/** Shared metadata fingerprint from one BigInt stat. */
export function fingerprint(stat) {
  return Object.fromEntries(['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid']
    .map((key) => [key, String(stat[key])]))
}

/**
 * What appeared or changed between two snapshots.
 * @returns added and modified candidates, plus how many files disappeared.
 */
export function diffSnapshots(baseline, current) {
  const added = []
  const modified = []
  for (const [key, value] of Object.entries(current.files || {})) {
    const before = (baseline.files || {})[key]
    if (before === undefined) {
      added.push({ path: key, size: value[0], mtimeMs: value[1] })
      continue
    }
    if (before[0] !== value[0] || before[1] !== value[1]) {
      modified.push({ path: key, size: value[0], mtimeMs: value[1] })
    }
  }
  let removed = 0
  for (const key of Object.keys(baseline.files || {})) {
    if (current.files[key] === undefined) removed += 1
  }
  added.sort((left, right) => left.path.localeCompare(right.path))
  modified.sort((left, right) => left.path.localeCompare(right.path))
  return { added, modified, removed }
}

/**
 * Files whose own timestamp says they were touched inside a window.
 *
 * This is the anchor a missing or late baseline needs: a snapshot taken after the
 * session already wrote a file records that file as pre-existing, so the diff can
 * never see it. The file's mtime still does, as long as we know when the session
 * started (and, for a late snapshot, when the snapshot was taken).
 * @param snapshot - a walk result.
 * @param sinceMs - the session start, in epoch milliseconds.
 * @param untilMs - the end of the window; the baseline capture time when there is one.
 * @param skip - keys already reported as created or changed.
 */
export function candidatesInWindow(snapshot, sinceMs, untilMs, skip = new Set()) {
  const found = []
  for (const [key, value] of Object.entries(snapshot.files || {})) {
    if (skip.has(key)) continue
    const mtime = value[1]
    if (!Number.isFinite(mtime)) continue
    if (mtime + 2000 < sinceMs) continue // 2s of slack for filesystem timestamp granularity
    if (Number.isFinite(untilMs) && mtime - 2000 > untilMs) continue
    found.push({ path: key, size: value[0], mtimeMs: mtime })
  }
  found.sort((left, right) => left.path.localeCompare(right.path))
  return found
}

/** Symbolic links are reported, never moved; junctions behave the same way. */
export function isLink(absolute) {
  try {
    return fs.lstatSync(absolute).isSymbolicLink()
  } catch {
    return false
  }
}

export function fileSize(absolute) {
  try {
    return fs.statSync(absolute).size
  } catch {
    return 0
  }
}
