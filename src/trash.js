// dsh-session-tidy — Recoverable trash.
//
// A purge never deletes: files move into a dated batch folder under the harness
// home with a manifest that records where they came from, so a restore can put
// them back. Retention checks the actual batch contents against the manifest
// before removing anything.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fingerprint, samePath, withinRoot } from './ledger.js'
import { diagnostic } from './diagnostics.js'

export function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** Everything this plugin keeps on disk, beside the harness state. */
export function pluginHome() {
  return path.join(dshHome(), 'session-tidy')
}

export function baselinesDir() {
  return path.join(pluginHome(), 'baselines')
}

const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\s*(?:\.|$))/i

/**
 * A session id names one baseline file, so it must stay a single ordinary
 * filename segment on every platform. There is no length cap: the filesystem's
 * own name limit applies. The "session-" prefix is not unwrapped here; each
 * spelling that is actually used for a session log folder is validated on its
 * own, because that path only drops the prefix once.
 */
export function isSafeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false
  if (sessionId === '' || sessionId === '.' || sessionId === '..') return false
  if (/[\/\\\u0000-\u001f<>:"|?*]/.test(sessionId)) return false
  if (sessionId.endsWith('.') || sessionId.endsWith(' ')) return false
  if (WINDOWS_RESERVED_NAME.test(sessionId)) return false
  return true
}

/** The one place a session id becomes a baseline file path. Null when unsafe. */
export function baselinePath(sessionId) {
  if (!isSafeSessionId(sessionId)) return null
  return path.join(baselinesDir(), sessionId + '.json')
}

/** Platform-aware key for comparing workspace-relative paths. */
function pathKey(value) {
  const text = String(value ?? '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

function dedupeKey(relative) {
  return pathKey(process.platform === 'win32' ? relative.replaceAll('\\', '/') : relative)
}

/**
 * Drop empty or non-string entries and deduplicate workspace-relative paths,
 * keeping the first spelling of each path. Never trims whitespace (a file with
 * leading or trailing spaces is a distinct legal name). On Windows separators
 * and case are folded so variants of the same path share one entry.
 */
export function dedupePaths(paths) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(paths) ? paths : []) {
    if (typeof raw !== 'string' || raw === '') continue
    const key = dedupeKey(raw)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(raw)
  }
  return out
}

/** A readable per-item reason for an IO error: missing and permission are distinct. */
function ioErrorReason(error) {
  return diagnostic(error)
}

/** Read a stored baseline; unsafe ids and unreadable or corrupt files read as absent. */
export function readBaseline(sessionId) {
  const file = baselinePath(sessionId)
  if (file === null) return null
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Create a baseline once. Unsafe ids and existing entries are ignored. */
export function writeBaseline(sessionId, snapshot) {
  const file = baselinePath(sessionId)
  if (file === null || lstat(file)) return false
  const dir = path.resolve(path.dirname(file))
  const stat = directory(dir, true)
  try {
    publishMetadata({ dir, stat }, path.resolve(file), JSON.stringify(snapshot), null, '.baseline-')
    return true
  } catch (error) {
    if ((error.code === 'EEXIST' || error.code === 'EISDIR') && lstat(file)) return false
    throw error
  }
}

/** Whether a safe session id has an entry at its baseline path. */
export function hasBaseline(sessionId) {
  const file = baselinePath(sessionId)
  if (file === null) return false
  try {
    return Boolean(lstat(file))
  } catch {
    return false
  }
}

export function trashRoot() {
  return path.resolve(pluginHome(), 'trash')
}

function lstat(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false })
}

function unsafePath(message) {
  return Object.assign(new Error(message), { code: 'UNSAFE_PATH' })
}

function checkRealPath(file, stat, ancestor = false, canonicalChild = false) {
  const linked = () => unsafePath('symbolic link or redirected path')
  if (stat.isSymbolicLink()) throw linked()
  let real
  try {
    real = fs.realpathSync.native(file)
  } catch (error) {
    if (process.platform !== 'win32' || !ancestor || error.code !== 'EPERM') throw error
    // Windows can deny opening a parent while allowing traversal to its children.
    real = fs.realpathSync(file)
  }
  if (canonicalChild) {
    const parent = fs.realpathSync.native(path.dirname(file))
    if (!samePath(real, path.join(parent, path.basename(file)))) throw linked()
    return
  }
  if (samePath(real, file)) return
  if (process.platform === 'win32') {
    const names = file.split(path.sep)
    const realNames = real.split(path.sep)
    if (names.length === realNames.length
      && names.every((name, index) => samePath(name, realNames[index]) || /^[^~]{1,6}~\d+(?:\.[^.]{1,3})?$/i.test(name))
      && sameEntry(stat, fs.lstatSync(real))) return
  }
  throw linked()
}

// Check from the volume root down, before inspecting or creating each child.
function directory(dir, create = false, boundary = dir, ancestor = false, allowMissing = false) {
  const parent = path.dirname(dir)
  if (parent !== dir && !directory(parent, create, boundary, true, allowMissing)) return
  let stat = lstat(dir)
  if (!stat && create) {
    try {
      fs.mkdirSync(dir)
      syncDirectory(parent)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    stat = fs.lstatSync(dir)
  }
  if (!stat && allowMissing) return
  if (!stat) throw Object.assign(new Error('missing directory: ' + dir), { code: 'ENOENT' })
  checkRealPath(dir, stat, ancestor, withinRoot(parent, boundary) && !samePath(dir, boundary))
  if (!stat.isDirectory()) throw unsafePath('not a directory')
  return stat
}

function regularFile(file, boundary, bigint = false) {
  directory(path.dirname(file), false, boundary)
  const stat = fs.lstatSync(file, { bigint })
  checkRealPath(file, stat, false, true)
  if (!stat.isFile() || stat.nlink !== (bigint ? 1n : 1)) throw unsafePath('not a regular file')
  return stat
}

function sameEntry(left, right) {
  return left && right && left.dev === right.dev && left.ino === right.ino
}

function sameFile(left, right) {
  return sameEntry(left, right) && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

function readRegularFile(file, read, flags = 'r', boundary = undefined) {
  const stat = regularFile(file, boundary)
  const fd = fs.openSync(file, flags)
  try {
    if (!sameFile(stat, fs.fstatSync(fd))) throw new Error('file changed: ' + file)
    const value = read?.(fd)
    if (!sameFile(stat, fs.fstatSync(fd))) throw new Error('file changed: ' + file)
    return { stat, value }
  } finally {
    fs.closeSync(fd)
  }
}

function reserveBatch() {
  const root = trashRoot()
  const rootStat = directory(root, true)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const maxAttempts = 16
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const id = stamp + '-' + crypto.randomBytes(2).toString('hex')
    try {
      if (!sameEntry(rootStat, directory(root))) throw new Error('trash root changed')
      const dir = path.join(root, id)
      fs.mkdirSync(dir)
      syncDirectory(root)
      return { dir, stat: directory(dir) }
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  throw new Error(`Could not reserve a unique trash batch directory after ${maxAttempts} attempts`)
}

// A synchronous purge gets a process-local sequence for ties in createdAt.
let batchSequence = 0

function relativeKey(relative) {
  if (typeof relative !== 'string' || /^[a-z]:/i.test(relative)) return null
  const portable = process.platform === 'win32' ? relative.replaceAll('\\', '/') : relative
  const segments = portable.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..'
    || /[\\\u0000]/.test(segment)
    || (process.platform === 'win32' && !isSafeSessionId(segment)))) return null
  return pathKey(portable)
}

function validSize(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function validTimestamp(value) {
  if (typeof value !== 'string') return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

function storedPathKey(relative) {
  return typeof relative === 'string' && !relative.includes('\\') ? relativeKey(relative) : null
}

function validManifestRoot(root) {
  return typeof root === 'string' && !root.includes('\0') && path.isAbsolute(root)
    && path.resolve(root) === root && !withinRoot(root, path.resolve(pluginHome()))
}

function validateManifest(manifest, id) {
  if (manifest?.version !== 1 || manifest.id !== id || !isSafeSessionId(id)
    || !validTimestamp(manifest.createdAt)
    || !validSize(manifest.sequence) || manifest.sequence === 0
    || typeof manifest.sessionId !== 'string'
    || (manifest.note !== null && typeof manifest.note !== 'string')
    || !validSize(manifest.bytes)
    || !Array.isArray(manifest.files)) return null

  const root = manifest.root
  if (!validManifestRoot(root)) return null

  let bytes = 0
  const files = new Map()
  const parents = new Set()
  for (const file of manifest.files) {
    const key = storedPathKey(file?.path)
    if (key === null || !validSize(file.size) || files.has(key) || parents.has(key)) return null
    const segments = key.split('/')
    while (segments.length > 1) {
      segments.pop()
      const parent = segments.join('/')
      if (files.has(parent)) return null
      parents.add(parent)
    }
    if (withinRoot(path.resolve(root, key), path.resolve(pluginHome()))) return null
    bytes += file.size
    if (!validSize(bytes)) return null
    files.set(key, file)
  }
  return bytes === manifest.bytes ? { bytes, files, parents } : null
}

function isRestoreConflict(error) {
  return !error?.code || ['ENOENT', 'ENOTDIR', 'ELOOP', 'UNSAFE_PATH', 'EEXIST', 'EISDIR'].includes(error.code)
}

function readBatch(dir, strict = false) {
  try {
    const stat = directory(dir, false, path.dirname(dir))
    const manifestFile = path.join(dir, 'manifest.json')
    const { stat: manifestStat, value: raw } = readRegularFile(manifestFile, (fd) => fs.readFileSync(fd, 'utf8'))
    const manifest = JSON.parse(raw)
    const validated = validateManifest(manifest, path.basename(dir))
    if (!validated || !sameEntry(stat, directory(dir))) return null
    return { dir, stat, manifestFile, manifestStat, raw, manifest, ...validated }
  } catch (error) {
    if (strict && !isRestoreConflict(error)) throw error
    return null
  }
}

function sameBatch(expected, current) {
  return current && sameEntry(expected.stat, current.stat)
    && sameFile(expected.manifestStat, current.manifestStat) && expected.raw === current.raw
}

function checkBatch(batch) {
  if (!sameEntry(batch.stat, directory(batch.dir)) || !sameFile(batch.manifestStat, regularFile(batch.manifestFile))) {
    throw new Error('trash batch changed')
  }
}

const UNSUPPORTED_DIR_SYNC = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'EROFS'])

function syncDirectory(dir) {
  // Node cannot open directories for flushing on Windows.
  if (process.platform === 'win32') return
  let fd
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch (error) {
    if (!UNSUPPORTED_DIR_SYNC.has(error?.code)) throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

const GUARD = /^\.operation-(\d+)-[a-f0-9-]{36}$/
const BUSY = 'trash operation is busy'
const PENDING = 'trash manifest update is awaiting verification'
const PREWRITE_FAILED = 'could not persist trash operation'

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

// Publish a unique contender before scanning. Two live contenders cannot both
// pass the scan. Dead names can be ignored without replacing another owner's lock.
function withTrashGuard(create, run, unavailable) {
  const root = trashRoot()
  let stat
  try {
    stat = directory(root, create)
  } catch (error) {
    if (create) throw error
    if (error.code === 'ENOENT') return unavailable(false)
    return unavailable(true, error)
  }
  const name = '.operation-' + process.pid + '-' + crypto.randomUUID()
  const guard = path.join(root, name)
  const parent = path.dirname(root)
  let parentStat
  let guardStat
  let acquired = false
  try {
    parentStat = directory(parent)
    fs.mkdirSync(guard)
    guardStat = directory(guard, false, root)
    for (const entry of fs.readdirSync(root)) {
      if (entry === name || !entry.startsWith('.operation-')) continue
      const owner = GUARD.exec(entry)
      if (!owner) continue
      if (processAlive(Number(owner[1]))) return unavailable(true)
      try {
        const stale = path.join(root, entry)
        directory(stale, false, root)
        fs.rmdirSync(stale)
      } catch {
        // Dead owners never prevent a later retry, even if cleanup fails.
      }
    }
    if (!sameEntry(stat, directory(root)) || !sameEntry(guardStat, directory(guard, false, root))) {
      return unavailable(true)
    }
    acquired = true
  } catch (error) {
    return unavailable(true, error)
  } finally {
    if (guardStat && !acquired) releaseGuard()
  }
  try {
    return run(verifyGuard)
  } finally {
    releaseGuard()
  }

  function verifyGuard(message = 'configuration read failed') {
    if (!sameEntry(parentStat, directory(parent))
      || !sameEntry(stat, directory(root))
      || !sameEntry(guardStat, directory(guard, false, root))) {
      throw new Error(message)
    }
  }

  function releaseGuard() {
    try {
      if (sameEntry(guardStat, directory(guard, false, root))) fs.rmdirSync(guard)
    } catch {
      // A dead owner can always be bypassed on the next startup.
    }
  }
}

function compareBatches(left, right) {
  return Date.parse(right.manifest.createdAt) - Date.parse(left.manifest.createdAt)
    || right.manifest.sequence - left.manifest.sequence
    || right.manifest.id.localeCompare(left.manifest.id)
}

/** Newest first, so a restore finds the file a later purge moved away. */
function readBatches() {
  let names
  const root = trashRoot()
  try {
    directory(root)
    names = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const batches = []
  for (const entry of names) {
    if (!entry.isDirectory() || !isSafeSessionId(entry.name)) continue
    const batch = readBatch(path.join(root, entry.name))
    if (batch) batches.push(batch)
  }
  batches.sort(compareBatches)
  return batches
}

export function listBatches() {
  return readBatches().map((batch) => batch.manifest)
}
/** Defaults: a month, or a gigabyte, whichever is reached first. */
export const DEFAULT_RETENTION = { maxDays: 30, maxBytes: 1024 * 1024 * 1024 }

/**
 * Retention limits, overridable without touching the plugin.
 *
 * `<plugin home>/config.json` may carry `{ "trash": { "maxDays": 30, "maxBytes": 1073741824 } }`;
 * a value of 0 disables that limit. The file is read on every sweep, so a change
 * applies the next time the trash is swept and needs no reload.
 */
export function retentionFile() {
  return path.join(pluginHome(), 'config.json')
}

function readConfigFile(verifyGuard) {
  const file = path.resolve(retentionFile())
  const parent = path.dirname(file)
  const parentStat = directory(parent, false, parent, false, !verifyGuard)
  if (!parentStat) return null
  const observed = lstat(file)
  if (!sameEntry(parentStat, directory(parent))) throw new Error('configuration read failed')
  if (!observed) {
    // A transiently missing path can also return ENOENT. Confirm absence independently.
    if (verifyGuard && fs.readdirSync(parent).some((name) => pathKey(name) === pathKey(path.basename(file)))) {
      throw new Error('configuration read failed')
    }
    verifyGuard?.()
    return null
  }
  const snapshot = readRegularFile(file, (fd) => fs.readFileSync(fd))
  if (!sameFile(observed, snapshot.stat) || !sameFile(snapshot.stat, regularFile(file))) {
    throw new Error('configuration read failed')
  }
  verifyGuard?.()
  return snapshot
}

function readConfig({ strict, verifyGuard }) {
  try {
    const snapshot = readConfigFile(verifyGuard)
    if (!snapshot) return { raw: {}, snapshot }
    let raw
    try {
      raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(snapshot.value))
    } catch {
      throw new Error('invalid configuration')
    }
    if (!configObject(raw)) throw new Error('invalid configuration')
    if (strict) {
      for (const key of ['panel', 'analysis']) {
        if (Object.hasOwn(raw, key) && !configObject(raw[key])) throw new Error('invalid configuration')
      }
      const trash = raw.trash
      if (Object.hasOwn(raw, 'trash') && (!configObject(trash)
        || !Object.hasOwn(trash, 'maxDays') || !Object.hasOwn(trash, 'maxBytes')
        || !usableLimit(trash.maxDays, 3650) || !usableLimit(trash.maxBytes, 1e13))) {
        throw new Error('invalid retention policy')
      }
    }
    return { raw, snapshot }
  } catch (error) {
    if (strict) throw error
  }
  return { raw: {}, snapshot: null }
}

export function readPluginConfig({ strict = false } = {}) {
  return readConfig({ strict }).raw
}

function configObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function usableLimit(value, maximum) {
  return Number.isInteger(value) && value >= 0 && value <= maximum
}

function retentionPolicy({ trash = DEFAULT_RETENTION }) {
  return { maxDays: trash.maxDays, maxBytes: trash.maxBytes }
}

export function readRetention() {
  return retentionPolicy(readPluginConfig({ strict: true }))
}

/**
 * Atomically update `<plugin home>/config.json` through a unique temporary
 * file, fsync, rename, and parent directory sync.
 * Validation runs inside `mutate(current)` before touching disk.
 */
export function updatePluginConfig(mutate) {
  const file = path.resolve(retentionFile())
  const parent = path.dirname(file)
  const current = readPluginConfig({ strict: true })
  const { next, result } = mutate(current)
  const parentStat = directory(parent, true)
  const raw = JSON.stringify(next, null, 2) + '\n'
  const temporary = path.join(parent, '.config-' + crypto.randomUUID() + '.tmp')
  const { stat } = writeExclusive(temporary, raw)
  try {
    if (!sameEntry(parentStat, directory(parent)) || !sameFile(stat, regularFile(temporary, parent))) {
      throw new Error('configuration read failed')
    }
    if (lstat(file)) regularFile(file, parent)
    fs.renameSync(temporary, file)
    syncDirectory(parent)
  } finally {
    removeFileIfUnchanged(temporary, stat, parent)
  }
  return result
}

/**
 * Replace the retention limits, keeping any other key the config file holds.
 * Written through a unique temporary file, fsync and rename so a crash cannot
 * leave a half-written policy behind; the next sweep reads it, so no reload is needed.
 * @throws RangeError when a limit is not a usable number.
 */
export function writeRetention({ maxDays, maxBytes }) {
  const day = Number(maxDays)
  const bytes = Number(maxBytes)
  if (!usableLimit(day, 3650)) throw new RangeError('maxDays must be an integer from 0 to 3650')
  if (!usableLimit(bytes, 1e13)) throw new RangeError('maxBytes must be an integer from 0 to 10 TB')
  return updatePluginConfig((current) => ({
    next: { ...current, trash: { ...current.trash, maxDays: day, maxBytes: bytes } },
    result: { maxDays: day, maxBytes: bytes },
  }))
}

function inspectBatchTree(batch) {
  const tree = []
  const seen = new Set()
  function visit(dir, prefix) {
    const stat = directory(dir, false, batch.dir)
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name)
      const key = relativeKey(prefix + name)
      if (batch.parents.has(key)) {
        visit(file, prefix + name + '/')
      } else if (batch.files.has(key) && !seen.has(key)) {
        const { stat: fileStat } = readRegularFile(file, undefined, 'r', batch.dir)
        const strong = regularFile(file, batch.dir, true)
        if (fileStat.size !== batch.files.get(key).size || Number(strong.size) !== fileStat.size) {
          throw new Error('trash copy size changed: ' + file)
        }
        if (Number(strong.dev) !== fileStat.dev || Number(strong.ino) !== fileStat.ino) {
          throw new Error('trash batch changed')
        }
        seen.add(key)
        tree.push({ file, stat: fileStat, identity: fingerprint(strong) })
      } else {
        throw new Error('unregistered batch entry: ' + file)
      }
    }
    tree.push({ dir, stat })
  }
  visit(path.join(batch.dir, 'files'), '')
  if (seen.size !== batch.files.size) throw new Error('a registered trash copy is missing')
  return tree
}

function inspectBatchContents(batch) {
  const names = fs.readdirSync(batch.dir)
  if (names.length !== 2 || !names.includes('manifest.json') || !names.includes('files')) {
    throw new Error('unexpected batch contents')
  }
  return inspectBatchTree(batch)
}

function verifiedBatchTree(batch) {
  if (!sameBatch(batch, readBatch(batch.dir))) throw new Error('trash batch changed')
  const tree = inspectBatchContents(batch)
  if (!sameBatch(batch, readBatch(batch.dir)) || fs.readdirSync(batch.dir).length !== 2) {
    throw new Error('trash batch changed')
  }
  return tree
}

function batchRevision(batch, tree) {
  const manifestStrong = fs.lstatSync(batch.manifestFile, { bigint: true })
  if (!manifestStrong.isFile() || manifestStrong.nlink !== 1n
      || Number(manifestStrong.dev) !== batch.manifestStat.dev
      || Number(manifestStrong.ino) !== batch.manifestStat.ino
      || Number(manifestStrong.size) !== batch.manifestStat.size) {
    throw new Error('trash batch changed')
  }
  const digest = crypto.createHash('sha256')
  digest.update('session-tidy-trash-revision-v1\0')
  digest.update(batch.raw)
  digest.update('\0')
  digest.update(JSON.stringify(fingerprint(manifestStrong)))
  const files = tree.filter((entry) => entry.file).map((entry) => ({
    path: path.relative(path.join(batch.dir, 'files'), entry.file).split(path.sep).join('/'),
    identity: entry.identity,
  })).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
  for (const entry of files) {
    digest.update('\0' + entry.path + '\0' + JSON.stringify(entry.identity))
  }
  return digest.digest('hex')
}

function canSweep(batch) {
  if (batch.files.size === 0) return false
  try {
    verifiedBatchTree(batch)
    return true
  } catch {
    return false
  }
}

function dropBatch(batch, verifyPolicy) {
  let bytes = 0
  let removedManifest = false
  try {
    const tree = verifiedBatchTree(batch)
    if (verifyPolicy && !verifyPolicy()) return null
    // Remove only the checked entries. rmdir leaves any newly added data alone.
    for (const { dir, file, stat } of tree) {
      if (dir) {
        if (!sameEntry(stat, directory(dir, false, batch.dir))) throw new Error('trash directory changed')
        fs.rmdirSync(dir)
      } else {
        if (!sameFile(stat, regularFile(file, batch.dir))) throw new Error('trash copy changed')
        if (process.platform === 'win32' && (stat.mode & 0o200) === 0) {
          fs.chmodSync(file, 0o600)
          const writable = regularFile(file, batch.dir)
          if (!sameEntry(stat, writable) || writable.size !== stat.size || writable.mtimeMs !== stat.mtimeMs) {
            throw new Error('trash copy changed')
          }
        }
        fs.unlinkSync(file)
        bytes += stat.size
      }
    }
    if (!sameBatch(batch, readBatch(batch.dir)) || fs.readdirSync(batch.dir).length !== 1) {
      throw new Error('trash batch changed')
    }
    fs.unlinkSync(batch.manifestFile)
    removedManifest = true
    fs.rmdirSync(batch.dir)
    return { bytes }
  } catch (error) {
    let detail = ioErrorReason(error)
    if (removedManifest) {
      try {
        if (!sameEntry(batch.stat, directory(batch.dir))) throw new Error('trash batch changed')
        publishManifest(batch, batch.raw)
      } catch (writeError) {
        detail += '. Could not retain the manifest: ' + ioErrorReason(writeError)
      }
    }
    return { bytes, error: detail }
  }
}

function reportedBytes(bytes) {
  return Number(bytes > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : bytes)
}

/**
 * Delete whole trash batches that outlive the retention window.
 *
 * Only nonempty batches with a complete, verified tree qualify. The newest
 * qualifying batch is kept. A failed removal stops the sweep.
 */
export function sweepTrash({ now = Date.now(), maxDays, maxBytes, logger } = {}) {
  return withTrashGuard(false, (verifyGuard) => {
    reportRecovery(reconcilePending(verifyGuard), logger)
    return sweepLocked({ now, maxDays, maxBytes }, verifyGuard)
  }, (blocked, error) => {
    if (blocked) reportRecovery(1, logger)
    return { ...sweepLocked({ now, maxDays, maxBytes }), ...(blocked && { blocked: error ? 'failed' : 'busy' }) }
  })
}

function sweepLocked({ now, maxDays, maxBytes }, verifyGuard) {
  let policy = null
  let policyError
  let policySource
  try {
    const { raw, snapshot } = readConfig({ strict: true, verifyGuard })
    policySource = snapshot
    const retention = retentionPolicy(raw)
    policy = {
      maxDays: Number.isFinite(maxDays) ? maxDays : retention.maxDays,
      maxBytes: Number.isFinite(maxBytes) ? maxBytes : retention.maxBytes,
    }
  } catch (error) {
    policyError = diagnostic(error, 'configuration read failed')
  }
  const batches = readBatches() // newest first
  const eligible = verifyGuard && policy ? batches.filter(canSweep) : []
  const { maxDays: days, maxBytes: bytes } = policy || { maxDays: 0, maxBytes: 0 }
  const dropped = []
  const failed = []
  let freed = 0n
  let eligibleBytes = eligible.reduce((sum, batch) => sum + BigInt(batch.bytes), 0n)
  const cap = BigInt(Math.max(0, Math.floor(bytes)))
  const removed = new Set()
  const verifyPolicy = () => {
    try {
      const current = readConfigFile(verifyGuard)
      if (policySource ? !current || !sameFile(policySource.stat, current.stat)
        || !policySource.value.equals(current.value) : current !== null) {
        throw new Error('configuration read failed')
      }
      return true
    } catch (error) {
      policyError = diagnostic(error, 'configuration read failed')
      policy = null
      return false
    }
  }
  const drop = (batch, reason) => {
    const result = dropBatch(batch, verifyPolicy)
    if (!result) return
    const report = { id: batch.manifest.id, bytes: result.bytes, reason }
    freed += BigInt(result.bytes)
    if (result.error) {
      failed.push({ ...report, error: result.error })
    } else {
      eligibleBytes -= BigInt(batch.bytes)
      dropped.push(report)
      removed.add(batch)
    }
  }

  const oldestFirst = eligible.slice(1).reverse()
  for (const batch of oldestFirst) {
    if (days > 0 && Date.parse(batch.manifest.createdAt) < now - days * 24 * 60 * 60 * 1000) {
      drop(batch, 'older than ' + days + ' day(s)')
      if (failed.length || policyError) break
    }
  }
  for (const batch of oldestFirst) {
    if (failed.length || policyError || bytes <= 0 || eligibleBytes <= cap) break
    if (!removed.has(batch)) drop(batch, 'over the ' + bytes + '-byte cap')
  }

  const remaining = failed.length ? readBatches() : batches.filter((batch) => !removed.has(batch))
  if (failed.length) {
    eligibleBytes = remaining.filter(canSweep).reduce((sum, batch) => sum + BigInt(batch.bytes), 0n)
  }
  return {
    dropped,
    failed,
    freed: reportedBytes(freed),
    remaining: remaining.length,
    remainingBytes: reportedBytes(remaining.reduce((sum, batch) => sum + BigInt(batch.bytes), 0n)),
    remainingEligibleBytes: reportedBytes(eligibleBytes),
    policy,
    ...(policyError && { policyError }),
  }
}

/** Remove every parent folder a moved file left empty, stopping at the root. */
export function pruneEmptyParents(root, relative) {
  const rootResolved = path.resolve(root)
  let current = path.dirname(path.resolve(rootResolved, relative))
  while (!samePath(current, rootResolved) && withinRoot(current, rootResolved)) {
    try {
      directory(current, false, rootResolved)
      fs.rmdirSync(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}

function pruneEmptyParentsStrict(root, relative, expectedDirs) {
  const rootResolved = path.resolve(root)
  let current = path.dirname(path.resolve(rootResolved, relative))
  while (!samePath(current, rootResolved) && withinRoot(current, rootResolved)) {
    let stat
    try {
      stat = directory(current, false, rootResolved)
    } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    const expected = expectedDirs.get(pathKey(current))
    if (!expected || !sameEntry(expected, stat)) throw new Error('trash batch changed')
    try {
      fs.rmdirSync(current)
    } catch (error) {
      if (error.code === 'ENOENT') return
      try {
        directory(current, false, rootResolved)
        if (fs.readdirSync(current).length > 0) return
      } catch {
        // The original removal error is more informative than a failed recheck.
      }
      throw error
    }
    syncDirectory(path.dirname(current))
    current = path.dirname(current)
  }
}

function workspacePath(root, relative) {
  if (relativeKey(relative) === null) throw unsafePath('path must be a canonical workspace-relative path')
  const absolute = path.resolve(root, relative)
  directory(root)
  const realRoot = fs.realpathSync.native(root)
  const realTarget = path.resolve(realRoot, relative)
  if (!withinRoot(absolute, root)
    || withinRoot(realTarget, fs.realpathSync.native(path.resolve(pluginHome())))) {
    throw unsafePath('path leaves the workspace or enters plugin storage')
  }
  return absolute
}

function removeFileIfUnchanged(file, stat, boundary = undefined) {
  try {
    if (sameFile(stat, regularFile(file, boundary))) fs.unlinkSync(file)
  } catch {
    // Retain any entry whose ownership or state cannot be verified.
  }
}

function writeAll(fd, buffer, position = null) {
  let offset = 0
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset, position === null ? null : position + offset)
    if (written <= 0) throw new Error('short write')
    offset += written
  }
}

function writeExclusive(file, raw) {
  const fd = fs.openSync(file, 'wx', 0o600)
  let stat
  try {
    try {
      fs.writeFileSync(fd, raw, 'utf8')
      fs.fsyncSync(fd)
    } finally {
      try {
        stat = fs.fstatSync(fd)
      } finally {
        fs.closeSync(fd)
      }
    }
    syncDirectory(path.dirname(file))
    return { stat, raw }
  } catch (error) {
    removeFileIfUnchanged(file, stat)
    throw error
  }
}

function readMetadata(file, boundary = undefined) {
  const { stat, value: raw } = readRegularFile(file, (fd) => fs.readFileSync(fd, 'utf8'), 'r', boundary)
  return { stat, raw }
}

function publishMetadata(batch, file, raw, expected, staging) {
  const temporary = path.join(batch.dir, staging + crypto.randomUUID() + '.tmp')
  const { stat } = writeExclusive(temporary, raw)
  try {
    if (!sameEntry(batch.stat, directory(batch.dir)) || !sameFile(stat, regularFile(temporary))) {
      throw new Error('trash batch changed')
    }
    if (expected) {
      const current = readMetadata(file)
      if (!sameFile(current.stat, expected.stat) || current.raw !== expected.raw) throw new Error('trash metadata changed')
      fs.renameSync(temporary, file)
    } else {
      // rename would replace an existing manifest. A same-directory link is
      // atomic and fails if the final filename is occupied.
      fs.linkSync(temporary, file)
      fs.unlinkSync(temporary)
    }
    syncDirectory(batch.dir)
  } finally {
    removeFileIfUnchanged(temporary, stat)
  }
}

function publishManifest(batch, raw, expected = null, staging = '.manifest-') {
  publishMetadata(batch, path.join(batch.dir, 'manifest.json'), raw, expected, staging)
}

const OPERATION = 'operation.json'
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const PREWRITE = '.prewrite-'
const COPY_BUFFER_SIZE = 64 * 1024
const COPY_PREFIX = '.copies-'
const COPY_SUFFIX = '.jsonl'
const WINDOWS_READONLY_EXDEV = 'read-only file cannot be moved across devices on Windows without modifying permissions'

function operationNames(names) {
  return names.filter((name) => name.toLowerCase() === OPERATION)
}

function isCopyReceipt(name) {
  return name.startsWith(COPY_PREFIX) && name.endsWith(COPY_SUFFIX)
    && UUID.test(name.slice(COPY_PREFIX.length, -COPY_SUFFIX.length))
}

function copyReceiptNames(names) {
  return names.filter((name) => name.toLowerCase().startsWith(COPY_PREFIX))
}

function validateCopyIdentity(copy, identity) {
  return validIdentity(copy, true) && copy.size === identity.size && copy.hash === identity.hash
}

function copyReceiptFile(batch, op) {
  const names = copyReceiptNames(fs.readdirSync(batch.dir))
  if (names.length === 0) return null
  const expected = COPY_PREFIX + op.token + COPY_SUFFIX
  if (names.length !== 1 || names[0] !== expected) throw new Error('unexpected trash copy receipt')
  return path.join(batch.dir, expected)
}

function readCopyReceipts(batch, op) {
  const file = copyReceiptFile(batch, op)
  if (!file) return { file: null, stat: null, raw: null, copies: new Map() }
  const { stat, raw } = readMetadata(file, batch.dir)
  const copies = new Map()
  if (raw === '' || !raw.endsWith('\n')) throw new Error('truncated trash copy receipt')
  const itemsByKey = new Map(op.items.map((item) => [relativeKey(item.path), item]))
  for (const line of raw.slice(0, -1).split('\n')) {
    const entry = JSON.parse(line)
    const key = relativeKey(entry?.path)
    const item = key === null ? null : itemsByKey.get(key)
    if (entry?.version !== 1 || entry.token !== op.token || entry.kind !== op.kind
        || !item || entry.path !== item.path || entry.target !== item.target
        || !validateCopyIdentity(entry.copy, item.identity) || copies.has(key)) {
      throw new Error('invalid trash copy receipt')
    }
    copies.set(key, entry.copy)
  }
  return { file, stat, raw, copies }
}

function appendCopyReceipt(batch, state, item, copyIdentity) {
  try {
    const op = state.operation
    verifyOperationDirectories(batch, op)
    const journal = operationPath(batch)
    if (!sameFile(state.stat, regularFile(journal, batch.dir))) throw new Error(PENDING)
    if (op.kind === 'restore') checkBatch(batch)
    const bytes = Buffer.from(JSON.stringify({
      version: 1,
      token: op.token,
      kind: op.kind,
      path: item.path,
      target: item.target,
      copy: copyIdentity,
    }) + '\n', 'utf8')
    if (!state.copyLog) {
      if (copyReceiptNames(fs.readdirSync(batch.dir)).length !== 0) throw new Error('unexpected trash copy receipt')
      const file = path.join(batch.dir, COPY_PREFIX + op.token + COPY_SUFFIX)
      const fd = fs.openSync(file, 'wx', 0o600)
      let stat
      try {
        writeAll(fd, bytes)
        fs.fsyncSync(fd)
        stat = fs.fstatSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      syncDirectory(batch.dir)
      if (!sameFile(stat, regularFile(file, batch.dir))) throw new Error('trash copy receipt changed')
      state.copyLog = { file, stat }
      return
    }
    const { file, stat: expected } = state.copyLog
    if (!sameFile(expected, regularFile(file, batch.dir))) throw new Error('trash copy receipt changed')
    const fd = fs.openSync(file, 'r+')
    let stat
    try {
      if (!sameFile(expected, fs.fstatSync(fd))) throw new Error('trash copy receipt changed')
      writeAll(fd, bytes, expected.size)
      fs.fsyncSync(fd)
      stat = fs.fstatSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    if (!sameFile(stat, regularFile(file, batch.dir))) throw new Error('trash copy receipt changed')
    state.copyLog.stat = stat
  } catch (error) {
    state.copyLogBroken = true
    throw error
  }
}

function operationPath(batch) {
  const names = operationNames(fs.readdirSync(batch.dir))
  if (names.length !== 1 || pathKey(names[0]) !== OPERATION) throw new Error('expected a single trash operation record')
  return path.join(batch.dir, OPERATION)
}

function isPrewrite(name) {
  return name.startsWith(PREWRITE) && name.endsWith('.tmp') && UUID.test(name.slice(PREWRITE.length, -4))
}

function dirIdentity(dir) {
  const before = directory(dir)
  const stat = fs.lstatSync(dir, { bigint: true })
  if (!stat.isDirectory() || Number(stat.dev) !== before.dev || Number(stat.ino) !== before.ino) {
    throw new Error('directory changed')
  }
  const { dev, ino, birthtimeNs } = fingerprint(stat)
  return { dev, ino, birthtimeNs }
}

function matchesIdentity(actual, expected, renamed = false) {
  return Object.keys(actual).every((key) => (renamed && key === 'ctimeNs') || actual[key] === expected[key])
}

function readFileDigest(fd) {
  const digest = crypto.createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  let count
  while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) {
    digest.update(buffer.subarray(0, count))
  }
  return digest.digest('hex')
}

function fileIdentity(file, boundary = undefined, expected) {
  return readRegularFile(file, (fd) => {
    const stat = fs.fstatSync(fd, { bigint: true })
    const before = fingerprint(stat)
    if (expected && (stat.nlink !== 1n || !matchesIdentity(before, expected))) throw staleConfirmation()
    const hash = readFileDigest(fd)
    if (!matchesIdentity(fingerprint(fs.fstatSync(fd, { bigint: true })), before)) {
      throw expected ? staleConfirmation() : new Error('file changed')
    }
    return { ...before, hash }
  }, 'r', boundary)
}

function validIdentity(value, file = false) {
  const directoryKeys = ['dev', 'ino', 'birthtimeNs']
  const keys = file ? [...directoryKeys, 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid'] : directoryKeys
  return value && keys.every((key) => typeof value[key] === 'string' && /^-?\d{1,24}$/.test(value[key]))
    && value.ino !== '0' && (!file || /^[a-f0-9]{64}$/.test(value.hash))
}

function validStatIdentity(value) {
  const keys = ['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid']
  return value && keys.every((key) => typeof value[key] === 'string' && /^-?\d{1,24}$/.test(value[key]))
    && value.ino !== '0'
}

function readOperation(batch, metadata = readMetadata(operationPath(batch))) {
  const operation = JSON.parse(metadata.raw)
  validateOperation(batch, operation)
  return { ...metadata, operation }
}

function validateOperation(batch, operation) {
  const id = path.basename(batch.dir)
  const { token, kind, base, before, beforeIdentity, items } = operation
  const validated = validateManifest(base, id)
  const isDelete = kind === 'delete'
  if (operation.version !== 1 || typeof token !== 'string' || !UUID.test(token) || !validated
      || !validIdentity(operation.batch) || !validIdentity(operation.files)
      || (isDelete ? operation.workspace !== null : !validIdentity(operation.workspace))
      || !matchesIdentity(dirIdentity(batch.dir), operation.batch)
      || !Array.isArray(items) || items.length === 0) throw new Error('invalid trash operation')
  if (kind === 'purge') {
    if (before !== null || beforeIdentity !== null || items.length !== validated.files.size) throw new Error('invalid purge record')
  } else if (kind === 'restore') {
    if (typeof before !== 'string' || !validIdentity(beforeIdentity, true)) throw new Error('invalid restore record')
    const original = JSON.parse(before)
    if (!validateManifest(original, id) || JSON.stringify(original) !== JSON.stringify(base)) {
      throw new Error('invalid restore manifest snapshot')
    }
  } else if (kind === 'delete') {
    if (typeof before !== 'string' || !validIdentity(beforeIdentity, true)) throw new Error('invalid delete record')
    const original = JSON.parse(before)
    if (!validateManifest(original, id) || JSON.stringify(original) !== JSON.stringify(base)) {
      throw new Error('invalid delete manifest snapshot')
    }
  } else {
    throw new Error('invalid operation kind')
  }
  const seen = new Set()
  const targets = new Set()
  for (const item of items) {
    const key = relativeKey(item.path)
    const targetKey = storedPathKey(item.target)
    const file = validated.files.get(key)
    const identityValid = isDelete ? validStatIdentity(item.identity) : validIdentity(item.identity, true)
    if (!file || 'copy' in item || item.path !== file.path || targetKey === null || seen.has(key) || targets.has(targetKey)
        || !identityValid || item.identity.size !== String(file.size)) {
      throw new Error('invalid operation item')
    }
    seen.add(key)
    targets.add(targetKey)
    if (kind === 'purge') {
      if (item.target !== item.path) {
        throw new Error('invalid purge target')
      }
    } else if (kind === 'restore') {
      if (item.target !== item.path && !isRestoreName(item.path, item.target)) {
        throw new Error('invalid restore target')
      }
    } else if (item.target !== item.path) {
      throw new Error('invalid delete target')
    }
  }
}

function isRestoreName(original, target) {
  if (path.posix.dirname(original) !== path.posix.dirname(target)) return false
  const [stem, extension] = splitName(path.posix.basename(original))
  const name = path.posix.basename(target)
  const prefix = stem + ' (restored '
  const suffix = ')' + extension
  return name.startsWith(prefix) && name.endsWith(suffix)
    && /^[1-9]\d{0,2}$/.test(name.slice(prefix.length, -suffix.length))
}

function splitName(base) {
  const dot = base.lastIndexOf('.')
  return dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, '']
}

function startOperation(batch, kind, base, items) {
  const existing = fs.readdirSync(batch.dir)
  if (operationNames(existing).length || copyReceiptNames(existing).length) throw new Error('trash operation already recorded')
  const original = kind === 'restore' || kind === 'delete' ? fileIdentity(batch.manifestFile) : null
  if (original && !sameFile(original.stat, batch.manifestStat)) throw new Error('original manifest changed')
  const operation = {
    version: 1, token: crypto.randomUUID(), kind, base, items,
    before: original ? batch.raw : null,
    beforeIdentity: original?.value ?? null,
    batch: dirIdentity(batch.dir),
    workspace: kind === 'delete' ? null : dirIdentity(base.root),
    files: dirIdentity(path.join(batch.dir, 'files')),
  }
  const file = path.join(batch.dir, OPERATION)
  const raw = JSON.stringify(operation)
  readOperation(batch, { stat: null, raw })
  publishMetadata(batch, file, raw, null, PREWRITE)
  const confirmed = readOperation(batch)
  if (confirmed.raw !== raw) throw new Error('published operation changed')
  return confirmed
}

function finishPrewrite(batch) {
  const file = path.join(batch.dir, OPERATION)
  const names = fs.readdirSync(batch.dir).filter(isPrewrite)
  if (names.length) {
    if (lstat(path.join(batch.dir, 'manifest.json')) && !readBatch(batch.dir)) {
      throw new Error('invalid manifest beside prewrite')
    }
    if (lstat(file)?.nlink === 1) readOperation(batch)
  }
  const stages = []
  for (const name of names) {
    if (!sameEntry(batch.stat, directory(batch.dir))) throw new Error('trash batch changed')
    const temporary = path.join(batch.dir, name)
    const stat = fs.lstatSync(temporary)
    checkRealPath(temporary, stat, false, true)
    if (!stat.isFile()) throw new Error('invalid prewrite staging file')
    if (stat.nlink === 2) {
      const published = fs.lstatSync(file)
      checkRealPath(file, published, false, true)
      if (!sameFile(stat, published)) throw new Error('unexpected prewrite links')
      const fd = fs.openSync(temporary, 'r')
      try {
        if (!sameFile(stat, fs.fstatSync(fd))) throw new Error('prewrite changed')
        readOperation(batch, { stat, raw: fs.readFileSync(fd, 'utf8') })
        if (!sameFile(stat, fs.fstatSync(fd)) || !sameFile(stat, fs.lstatSync(file))) throw new Error('prewrite changed')
      } finally {
        fs.closeSync(fd)
      }
    } else if (stat.nlink === 1) {
      const metadata = readMetadata(temporary, batch.dir)
      if (!sameFile(stat, metadata.stat)) throw new Error('prewrite changed')
      let operation
      try {
        operation = JSON.parse(metadata.raw)
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
      }
      // A complete record must be understood before any staging files are removed.
      if (operation !== undefined) validateOperation(batch, operation)
    } else {
      throw new Error('unexpected prewrite links')
    }
    stages.push({ temporary, stat })
  }
  for (const { temporary, stat } of stages) {
    // The temporary name alone never authorizes a transfer.
    if (!sameEntry(batch.stat, directory(batch.dir)) || !sameFile(stat, fs.lstatSync(temporary))) {
      throw new Error('prewrite changed')
    }
    fs.unlinkSync(temporary)
  }
  if (names.length) syncDirectory(batch.dir)
}

function verifyOperationDirectories(batch, op) {
  const filesDir = path.join(batch.dir, 'files')
  if (!matchesIdentity(dirIdentity(batch.dir), op.batch)
      || !matchesIdentity(dirIdentity(filesDir), op.files)
      || !matchesIdentity(dirIdentity(op.base.root), op.workspace)) throw new Error('operation directory changed')
  return filesDir
}

function endpoints(filesDir, op, item) {
  const workspace = workspacePath(op.base.root, item.target)
  const copy = path.resolve(filesDir, item.path)
  return op.kind === 'purge' ? [workspace, copy] : [copy, workspace]
}

function observe(file, identify = fileIdentity) {
  try {
    return identify(file).value
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function verifyObservations(observations) {
  for (const [file, expected, boundary] of observations) {
    const current = observe(file, (name) => readRegularFile(name, (fd) => fingerprint(fs.fstatSync(fd, { bigint: true })), 'r', boundary))
    if (Boolean(current) !== Boolean(expected) || (current && !matchesIdentity(current, expected))) {
      throw new Error('transfer evidence changed')
    }
  }
}

function manifestFor(base, files) {
  return { ...base, files, bytes: files.reduce((sum, file) => sum + file.size, 0) }
}

function syncEvidence(file, boundary, synced = new Set()) {
  if (process.platform === 'win32') return
  const limit = path.resolve(boundary)
  let current = path.dirname(path.resolve(file))
  while (withinRoot(current, limit)) {
    if (synced.has(current)) return
    if (lstat(current)) {
      directory(current, false, limit)
      syncDirectory(current)
    }
    synced.add(current)
    if (samePath(current, limit)) return
    const parent = path.dirname(current)
    if (parent === current) return
    current = parent
  }
}

function stagePrefix(op, kind) {
  return '.' + kind + '-' + op.token + '-'
}

// An interrupted initial publication can leave two names for the fsynced
// metadata inode. Only the exact expected body and its own staging name qualify.
function clearStaging(batch, op, desired) {
  const file = path.join(batch.dir, 'manifest.json')
  const manifest = lstat(file)
  const stages = []
  let paired = false
  for (const name of fs.readdirSync(batch.dir)) {
    const prefix = ['manifest', 'record'].map((kind) => stagePrefix(op, kind)).find((value) => name.startsWith(value))
    if (!prefix || !name.endsWith('.tmp') || !UUID.test(name.slice(prefix.length, -4))) continue
    const temporary = path.join(batch.dir, name)
    const stat = fs.lstatSync(temporary)
    checkRealPath(temporary, stat, false, true)
    if (!stat.isFile()) throw new Error('invalid operation staging file')
    if (stat.nlink !== 1) {
      if (paired || !prefix.startsWith('.manifest-') || stat.nlink !== 2 || !sameFile(stat, manifest)
          || desired === null) throw new Error('unexpected manifest links')
      checkRealPath(file, manifest, false, true)
      const fd = fs.openSync(temporary, 'r')
      try {
        if (!sameFile(stat, fs.fstatSync(fd)) || fs.readFileSync(fd, 'utf8') !== desired
            || !sameFile(stat, fs.fstatSync(fd)) || !sameFile(stat, fs.lstatSync(temporary))
            || !sameFile(manifest, fs.lstatSync(file))) throw new Error('manifest publication changed')
      } finally {
        fs.closeSync(fd)
      }
      paired = true
    } else if (!sameFile(stat, regularFile(temporary))) {
      throw new Error('operation staging changed')
    }
    stages.push({ temporary, stat })
  }
  if (manifest && manifest.nlink !== 1 && !paired) throw new Error('unexpected manifest links')
  if (stages.length && manifest?.nlink === 1) {
    const current = readMetadata(file)
    if (current.raw !== op.before && current.raw !== desired) throw new Error('unexpected manifest state')
  }
  for (const { temporary, stat } of stages) {
    if (!sameFile(stat, fs.lstatSync(temporary))) throw new Error('operation staging changed')
    fs.unlinkSync(temporary)
  }
}

function reconcileBatch(batch, record, copyLog = readCopyReceipts(batch, record.operation), expectedTransferred = null) {
  const op = record.operation
  const filesDir = verifyOperationDirectories(batch, op)
  const transferred = new Set()
  const synced = new Set()
  const observations = []
  const sourceBoundary = op.kind === 'purge' ? op.base.root : batch.dir
  const targetBoundary = op.kind === 'purge' ? batch.dir : op.base.root
  const sourceReadBoundary = op.kind === 'purge' ? op.base.root : filesDir
  const targetReadBoundary = op.kind === 'purge' ? filesDir : op.base.root
  for (const item of op.items) {
    const [source, target] = endpoints(filesDir, op, item)
    const copyIdentity = copyLog.copies.get(relativeKey(item.path))
    const left = observe(source, (name) => fileIdentity(name, sourceReadBoundary))
    const right = observe(target, (name) => fileIdentity(name, targetReadBoundary))
    observations.push([source, left, sourceReadBoundary], [target, right, targetReadBoundary])
    if (!copyIdentity && left && !right && matchesIdentity(left, item.identity)) continue
    if (left || !right || !matchesIdentity(right, copyIdentity || item.identity, !copyIdentity)) {
      throw new Error('uncertain file transfer')
    }
    transferred.add(item.path)
    syncEvidence(source, sourceBoundary, synced)
    syncEvidence(target, targetBoundary, synced)
  }
  if (expectedTransferred !== null
      && (transferred.size !== expectedTransferred.size || [...transferred].some((entry) => !expectedTransferred.has(entry)))) {
    throw new Error('transfer receipt mismatch')
  }
  const files = op.base.files.filter((file) => transferred.has(file.path) === (op.kind === 'purge'))
  const manifest = manifestFor(op.base, files)
  const raw = op.kind === 'purge' && files.length === 0 ? null
    : transferred.size === 0 ? op.before : JSON.stringify(manifest, null, 2)
  verifyOperationDirectories(batch, op)
  operationPath(batch)
  clearStaging(batch, op, raw)
  const file = path.join(batch.dir, 'manifest.json')
  const current = lstat(file) ? readMetadata(file) : null
  if (current && current.raw === op.before) {
    const original = fileIdentity(file)
    if (!sameFile(original.stat, current.stat) || !matchesIdentity(original.value, op.beforeIdentity)) {
      throw new Error('original manifest changed')
    }
  }
  if ((current?.raw ?? null) !== raw) {
    if ((current?.raw ?? null) !== op.before || raw === null) throw new Error('unexpected manifest state')
    verifyObservations(observations)
    publishManifest(batch, raw, current, stagePrefix(op, 'manifest'))
  }
  verifyOperationDirectories(batch, op)
  verifyObservations(observations)
  // Empty plugin-owned parents can be left by a restore or an unstarted purge.
  // Prune only paths this record named and only after the evidence was checked.
  for (const item of op.items) pruneEmptyParents(filesDir, item.path)
  syncDirectory(batch.dir)
  const journal = operationPath(batch)
  const latest = readMetadata(journal)
  if (!sameFile(record.stat, latest.stat) || latest.raw !== record.raw) throw new Error('operation record changed')
  const currentCopyFile = copyReceiptFile(batch, op)
  if (currentCopyFile !== copyLog.file) throw new Error('trash copy receipt changed')
  if (copyLog.file) {
    const latestCopy = readMetadata(copyLog.file, batch.dir)
    if (!sameFile(copyLog.stat, latestCopy.stat) || latestCopy.raw !== copyLog.raw) throw new Error('trash copy receipt changed')
  }
  fs.unlinkSync(journal)
  syncDirectory(batch.dir)
  if (copyLog.file) {
    const latestCopy = readMetadata(copyLog.file, batch.dir)
    if (!sameFile(copyLog.stat, latestCopy.stat) || latestCopy.raw !== copyLog.raw) throw new Error('trash copy receipt changed')
    fs.unlinkSync(copyLog.file)
    syncDirectory(batch.dir)
  }
  if (raw === null) discardEmpty(batch, filesDir)
  else if (files.length === 0 && transferred.size > 0) {
    const empty = readBatch(batch.dir)
    if (empty && sameEntry(batch.stat, empty.stat)) dropBatch(empty)
  }
}

function reconcileOrphanCopyReceipts(batch) {
  const names = fs.readdirSync(batch.dir)
  if (operationNames(names).length !== 0) throw new Error('operation record still present')
  const receipts = copyReceiptNames(names)
  if (receipts.length !== 1 || !isCopyReceipt(receipts[0])) throw new Error('unexpected trash copy receipt')
  if (names.length !== 3 || !names.includes('manifest.json') || !names.includes('files')) {
    throw new Error('unexpected batch contents')
  }
  const file = path.join(batch.dir, receipts[0])
  const token = receipts[0].slice(COPY_PREFIX.length, -COPY_SUFFIX.length)
  const meta = readMetadata(file, batch.dir)
  if (meta.raw === '' || !meta.raw.endsWith('\n')) throw new Error('truncated trash copy receipt')
  const currentBatch = readBatch(batch.dir)
  if (!currentBatch) throw new Error('missing batch manifest for copy receipt')
  const filesDir = path.join(batch.dir, 'files')
  directory(filesDir, false, batch.dir)
  directory(currentBatch.manifest.root)
  const seen = new Set()
  const targets = new Set()
  let kind = null
  for (const line of meta.raw.slice(0, -1).split('\n')) {
    const entry = JSON.parse(line)
    const key = storedPathKey(entry?.path)
    const targetKey = storedPathKey(entry?.target)
    if (entry?.version !== 1 || entry.token !== token
        || (entry.kind !== 'purge' && entry.kind !== 'restore')
        || (kind !== null && entry.kind !== kind)
        || key === null || targetKey === null || seen.has(key) || targets.has(targetKey)
        || !validIdentity(entry.copy, true)) {
      throw new Error('invalid orphan copy receipt')
    }
    kind = entry.kind
    seen.add(key)
    targets.add(targetKey)
    const workspace = workspacePath(currentBatch.manifest.root, entry.target)
    const trashCopy = path.resolve(filesDir, entry.path)
    if (kind === 'purge') {
      const recorded = currentBatch.files.get(key)
      if (entry.target !== entry.path || !recorded || String(recorded.size) !== entry.copy.size) {
        throw new Error('orphan copy receipt disagrees with manifest')
      }
      const left = observe(workspace, (name) => fileIdentity(name, currentBatch.manifest.root))
      const right = observe(trashCopy, (name) => fileIdentity(name, batch.dir))
      if (left || !right || !matchesIdentity(right, entry.copy)) throw new Error('uncertain orphan purge copy')
    } else {
      if ((entry.target !== entry.path && !isRestoreName(entry.path, entry.target)) || currentBatch.files.has(key)) {
        throw new Error('orphan copy receipt disagrees with manifest')
      }
      const left = observe(trashCopy, (name) => fileIdentity(name, batch.dir))
      const right = observe(workspace, (name) => fileIdentity(name, currentBatch.manifest.root))
      if (left || !right || !matchesIdentity(right, entry.copy)) throw new Error('uncertain orphan restore copy')
    }
  }
  if (!sameEntry(batch.stat, directory(batch.dir)) || !sameFile(meta.stat, regularFile(file, batch.dir))) {
    throw new Error('orphan copy receipt changed')
  }
  fs.unlinkSync(file)
  syncDirectory(batch.dir)
  if (kind === 'restore' && currentBatch.files.size === 0) {
    const empty = readBatch(batch.dir)
    if (empty && sameEntry(batch.stat, empty.stat)) dropBatch(empty)
  }
}

const GENERATED_BATCH = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{4}$/

function discardEmpty(batch, dir) {
  try {
    if (!sameEntry(batch.stat, directory(batch.dir))) return
    const names = fs.readdirSync(batch.dir)
    if (names.length !== 1 || names[0] !== path.basename(dir)) return
    fs.rmdirSync(dir)
    fs.rmdirSync(batch.dir)
  } catch {
    // An unexpected entry cannot be discarded.
  }
}

function discardEmptyUnstartedBatch(dir, root) {
  if (!GENERATED_BATCH.test(path.basename(dir))) return false
  try {
    const stat = directory(dir, false, root)
    const names = fs.readdirSync(dir)
    if (names.length !== 1 || names[0] !== 'files') return false
    const filesDir = path.join(dir, 'files')
    const dirs = []
    const collect = (current) => {
      const currentStat = directory(current, false, dir)
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) return false
        if (!collect(path.join(current, entry.name))) return false
      }
      dirs.push({ path: current, stat: currentStat })
      return true
    }
    if (!collect(filesDir)) return false
    for (const entry of dirs) {
      if (!sameEntry(entry.stat, directory(entry.path, false, dir))) return false
      fs.rmdirSync(entry.path)
    }
    if (!sameEntry(stat, directory(dir, false, root)) || fs.readdirSync(dir).length !== 0) return false
    fs.rmdirSync(dir)
    syncDirectory(root)
    return true
  } catch {
    return false
  }
}

function recoverStartFailure(batch, logger) {
  let names
  try {
    if (!sameEntry(batch.stat, directory(batch.dir))) throw new Error('trash batch changed')
    names = fs.readdirSync(batch.dir)
  } catch {
    reportRecovery(1, logger)
    return true
  }
  const recorded = operationNames(names).length !== 0
  const hasPrewrite = names.some(isPrewrite)
  if (!recorded && !hasPrewrite) return false
  try {
    if (recorded) operationPath(batch)
    finishPrewrite(batch)
    if (recorded) {
      const record = readOperation(batch)
      if (record.operation.kind === 'delete') throw new Error(PENDING)
      reconcileBatch(batch, record)
    }
    return false
  } catch {
    reportRecovery(1, logger)
    return true
  }
}

function pendingBatches(entries = fs.readdirSync(trashRoot(), { withFileTypes: true }), strict = false) {
  const root = trashRoot()
  const pending = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !isSafeSessionId(entry.name) || entry.name.startsWith('.operation-')) continue
    const dir = path.join(root, entry.name)
    try {
      const stat = directory(dir, false, root)
      const names = fs.readdirSync(dir)
      const recorded = operationNames(names).length !== 0
      const hasCopies = copyReceiptNames(names).length !== 0
      if (recorded || hasCopies || names.some(isPrewrite)) pending.push({ dir, stat, recorded, hasCopies })
    } catch (error) {
      if (strict && !isRestoreConflict(error)) throw error
      // An inaccessible batch might contain a record.
      pending.push({ dir })
    }
  }
  return pending
}

function reportRecovery(count, logger) {
  if (count) logger?.warn?.('session-tidy: trash operations awaiting verification (' + count + ')')
}

function reconcilePending(verifyGuard) {
  try {
    const root = trashRoot()
    const entries = fs.readdirSync(root, { withFileTypes: true })
    const pending = pendingBatches(entries)
    const pendingNames = new Set(pending.map(({ dir }) => path.basename(dir)))
    let blocked = 0
    for (const batch of pending) {
      try {
        verifyGuard?.(BUSY)
        if (!batch.stat) throw new Error('unavailable batch')
        if (batch.recorded) operationPath(batch)
        finishPrewrite(batch)
        if (batch.recorded) {
          const record = readOperation(batch)
          if (record.operation.kind === 'delete') throw new Error(PENDING)
          reconcileBatch(batch, record)
        }
        else if (batch.hasCopies) reconcileOrphanCopyReceipts(batch)
        else discardEmptyUnstartedBatch(batch.dir, root)
      } catch {
        blocked += 1
      }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || pendingNames.has(entry.name) || entry.name.startsWith('.operation-')) continue
      if (!GENERATED_BATCH.test(entry.name)) continue
      try {
        verifyGuard?.(BUSY)
        discardEmptyUnstartedBatch(path.join(root, entry.name), root)
      } catch {
        blocked += 1
      }
    }
    return blocked
  } catch {
    return 1
  }
}

export function reconcileTrash({ logger } = {}) {
  const blocked = withTrashGuard(false, (verifyGuard) => reconcilePending(verifyGuard), (unavailable) => Number(unavailable))
  reportRecovery(blocked, logger)
  return blocked
}

// An otherwise unsupported manifest may scope a conflict without authorizing recovery.
function manifestConflictRoot(batch, strict) {
  if (!batch.stat) return null
  try {
    const file = path.join(batch.dir, 'manifest.json')
    const { raw, stat } = readMetadata(file, batch.dir)
    const manifest = JSON.parse(raw)
    if (manifest?.id !== path.basename(batch.dir) || !validManifestRoot(manifest.root)
        || !sameEntry(batch.stat, directory(batch.dir, false, trashRoot()))
        || !sameFile(stat, regularFile(file, batch.dir))) return null
    const root = canonicalWorkspace(manifest.root, strict)
    return validManifestRoot(root) ? root : null
  } catch (error) {
    if (strict && !isRestoreConflict(error)) throw error
    return null
  }
}

function pendingConflicts(strict = false) {
  const blocked = []
  const workspaces = []
  const unscoped = []
  for (const batch of pendingBatches(undefined, strict)) {
    if (batch.recorded === false && !batch.hasCopies) continue
    try {
      if (!batch.stat) throw new Error('unavailable batch')
      if (!batch.recorded) throw new Error('orphan copy receipt')
      const { operation: op } = readOperation(batch)
      if (op.kind === 'delete') continue
      const root = canonicalWorkspace(op.base.root, strict)
      for (const { path: original, target } of op.items) {
        blocked.push(path.resolve(root, original), path.resolve(root, target))
      }
    } catch (error) {
      if (strict && !isRestoreConflict(error)) throw error
      const roots = new Set()
      const root = manifestConflictRoot(batch, strict)
      if (root) roots.add(root)
      try {
        for (const name of operationNames(fs.readdirSync(batch.dir))) {
          try {
            const record = JSON.parse(readMetadata(path.join(batch.dir, name), batch.dir).raw)
            const root = record?.base?.root
            // Directory identities can scope a conflict even when the record cannot authorize recovery.
            if (record?.base?.id === path.basename(batch.dir) && validManifestRoot(root)
                && validIdentity(record.batch) && matchesIdentity(dirIdentity(batch.dir), record.batch)
                && validIdentity(record.workspace) && matchesIdentity(dirIdentity(root), record.workspace)) {
              roots.add(canonicalWorkspace(root, strict))
            }
          } catch (error) {
            if (strict && !isRestoreConflict(error)) throw error
            // A readable manifest or another record may still identify the workspace.
          }
        }
      } catch (error) {
        if (strict && !isRestoreConflict(error)) throw error
        // The batch directory may be inaccessible.
      }
      if (roots.size) workspaces.push(...roots)
      else unscoped.push(batch.dir)
    }
  }
  return (root, relative, candidate) => {
    if (!blocked.length && !workspaces.length && (!candidate || !unscoped.length)) return false
    const target = path.resolve(canonicalWorkspace(root, strict), relative)
    return workspaces.some((workspace) => withinRoot(target, workspace) || withinRoot(workspace, target))
      || blocked.some((file) => withinRoot(target, file) || withinRoot(file, target))
      || Boolean(candidate && unscoped.some((dir) => mayPrecedeUnknown(candidate, dir)))
  }
}

function canonicalWorkspace(root, strict = false) {
  try {
    return fs.realpathSync.native(root)
  } catch (error) {
    if (strict && !isRestoreConflict(error)) throw error
    return path.resolve(root)
  }
}

function mayPrecedeUnknown(batch, dir) {
  // Generated IDs carry UTC milliseconds. A missing or tied ordering cannot
  // justify falling back to another batch with a matching path.
  const match = /^(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z-[a-f0-9]{4}$/.exec(path.basename(dir))
  if (!match) return true
  const created = Date.parse(match[1] + ':' + match[2] + ':' + match[3] + '.' + match[4] + 'Z')
  return !Number.isFinite(created) || Date.parse(batch.manifest.createdAt) <= created
}

function copyFileVerified(source, target, sourceStat, expectedIdentity, { sourceBoundary, targetBoundary, privateTarget, onTransferStarted, sourceParent, targetParent }) {
  if (onTransferStarted) verifySourceIdentity(source, sourceBoundary, expectedIdentity)
  else if (!sameFile(sourceStat, regularFile(source, sourceBoundary))) throw new Error('source changed')
  if (sourceParent && !sameEntry(sourceParent, directory(path.dirname(source), false, sourceBoundary))) {
    throw new Error('source changed')
  }
  const currentTargetParent = directory(path.dirname(target), false, targetBoundary)
  if (targetParent && !sameEntry(targetParent, currentTargetParent)) {
    throw new Error('destination parent changed')
  }
  let srcFd = -1
  let dstFd = -1
  let dstCreatedStat = null
  let lastKnownDstStat = null
  let failed = false
  try {
    try {
      srcFd = fs.openSync(source, 'r')
    } catch (error) {
      if (onTransferStarted && isStaleSource(error)) throw staleConfirmation()
      throw error
    }
    if (!sameFile(sourceStat, fs.fstatSync(srcFd))
        || !matchesIdentity(fingerprint(fs.fstatSync(srcFd, { bigint: true })), expectedIdentity)) {
      throw onTransferStarted ? staleConfirmation() : new Error('source changed')
    }
    const finalMode = sourceStat.mode & 0o777
    const writableMode = finalMode | 0o200
    dstFd = fs.openSync(target, 'wx+', writableMode)
    onTransferStarted?.()
    dstCreatedStat = fs.fstatSync(dstFd)
    lastKnownDstStat = dstCreatedStat
    const buffer = Buffer.allocUnsafe(COPY_BUFFER_SIZE)
    const srcDigest = crypto.createHash('sha256')
    let copied = 0
    let count
    while ((count = fs.readSync(srcFd, buffer, 0, buffer.length, null)) !== 0) {
      copied += count
      if (copied > sourceStat.size) throw new Error('source changed during copy')
      srcDigest.update(buffer.subarray(0, count))
      writeAll(dstFd, buffer.subarray(0, count))
    }
    if (copied !== sourceStat.size
        || srcDigest.digest('hex') !== expectedIdentity.hash
        || !sameFile(sourceStat, fs.fstatSync(srcFd))
        || !matchesIdentity(fingerprint(fs.fstatSync(srcFd, { bigint: true })), expectedIdentity)) {
      throw new Error('source changed during copy')
    }
    // Sync contents while the writable copy descriptor is still open.
    fs.fsyncSync(dstFd)
    try {
      fs.futimesSync(dstFd, sourceStat.atime, sourceStat.mtime)
    } catch (error) {
      if (!error || !['ENOSYS', 'ENOTSUP', 'EPERM'].includes(error.code)) throw error
    }
    let fallbackChmod = false
    if ((fs.fstatSync(dstFd).mode & 0o777) !== finalMode) {
      try {
        fs.fchmodSync(dstFd, finalMode)
      } catch (error) {
        if (!error || (error.code !== 'ENOSYS' && error.code !== 'ENOTSUP')) throw error
        fallbackChmod = true
      }
    }
    fs.fsyncSync(dstFd)
    lastKnownDstStat = fs.fstatSync(dstFd)
    const dstToClose = dstFd
    dstFd = -1
    fs.closeSync(dstToClose)
    const srcToClose = srcFd
    srcFd = -1
    fs.closeSync(srcToClose)
    if (fallbackChmod) {
      const beforeChmod = regularFile(target, targetBoundary)
      if (!sameEntry(dstCreatedStat, beforeChmod) || !sameFile(lastKnownDstStat, beforeChmod)) {
        throw new Error('copy verification failed')
      }
      fs.chmodSync(target, finalMode)
      const afterChmod = regularFile(target, targetBoundary)
      if (!sameEntry(dstCreatedStat, afterChmod)) {
        throw new Error('copy verification failed')
      }
      lastKnownDstStat = afterChmod
    }
    const { stat: copyStat, value: copyIdentity } = fileIdentity(target, targetBoundary)
    if (!sameEntry(dstCreatedStat, copyStat)
        || !sameFile(lastKnownDstStat, copyStat)
        || copyStat.size !== sourceStat.size
        || copyIdentity.size !== expectedIdentity.size
        || copyIdentity.hash !== expectedIdentity.hash) {
      throw new Error('copy verification failed')
    }
    if (!sameFile(sourceStat, regularFile(source, sourceBoundary))) {
      throw new Error('source changed during copy')
    }
    if (targetParent && !sameEntry(targetParent, directory(path.dirname(target), false, targetBoundary))) {
      throw new Error('copy verification failed')
    }
    if (sourceParent && !sameEntry(sourceParent, directory(path.dirname(source), false, sourceBoundary))) {
      throw new Error('source changed during copy')
    }
    syncEvidence(target, targetBoundary)
    return { stat: copyStat, value: copyIdentity }
  } catch (error) {
    failed = true
    throw error
  } finally {
    if (srcFd >= 0) {
      try { fs.closeSync(srcFd) } catch { /* ignore close error */ }
    }
    if (dstFd >= 0) {
      if (failed && privateTarget) {
        try { lastKnownDstStat = fs.fstatSync(dstFd) } catch { /* keep last known stat */ }
      }
      try { fs.closeSync(dstFd) } catch { /* ignore close error */ }
    }
    // An open descriptor cannot establish exclusive ownership of a workspace
    // target. Leave both endpoints for reconciliation if a restore copy fails.
    if (failed && privateTarget && dstCreatedStat && lastKnownDstStat) {
      try {
        const current = regularFile(target, targetBoundary)
        if (sameEntry(dstCreatedStat, current) && sameFile(lastKnownDstStat, current)) {
          if (process.platform === 'win32' && (lastKnownDstStat.mode & 0o200) === 0) {
            fs.chmodSync(target, 0o600)
          }
          fs.unlinkSync(target)
        }
      } catch {
        // Retain any incomplete target whose identity cannot be confirmed.
      }
    }
  }
}

function copyTransfer(source, target, sourceStat, expectedIdentity, { sourceBoundary, targetBoundary, privateTarget, onCopied, onTransferStarted, sourceParent, targetParent }) {
  if (process.platform === 'win32' && (sourceStat.mode & 0o200) === 0) {
    throw new Error(WINDOWS_READONLY_EXDEV)
  }
  let copied
  try {
    copied = copyFileVerified(source, target, sourceStat, expectedIdentity, {
      sourceBoundary, targetBoundary, privateTarget, onTransferStarted, sourceParent, targetParent,
    })
  } catch (copyError) {
    if (copyError.status === 409) throw copyError
    throw new Error(diagnostic(copyError, 'cross-device copy failed'))
  }
  onCopied(copied.value)
  if (onTransferStarted) {
    verifyTransferred(() => {
      verifySourceIdentity(target, targetBoundary, copied.value)
      verifySourceIdentity(source, sourceBoundary, expectedIdentity)
    })
  } else if (targetParent || sourceParent) {
    verifyTransferred(() => {
      if ((targetParent && !sameEntry(targetParent, directory(path.dirname(target), false, targetBoundary)))
          || (sourceParent && !sameEntry(sourceParent, directory(path.dirname(source), false, sourceBoundary)))
          || !sameFile(copied.stat, regularFile(target, targetBoundary))
          || !sameFile(sourceStat, regularFile(source, sourceBoundary))
          || !matchesIdentity(fingerprint(regularFile(source, sourceBoundary, true)), expectedIdentity)) {
        throw new Error(PENDING)
      }
    })
  } else if (!sameFile(copied.stat, regularFile(target, targetBoundary)) || !sameFile(sourceStat, regularFile(source, sourceBoundary))) {
    throw new Error('source or destination changed during copy')
  }
  fs.unlinkSync(source)
}

const RESTORE_COPY_ERRORS = new Set(['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])

function linkedRestoreStat(file, boundary, parent, expected) {
  if (!sameEntry(parent, directory(path.dirname(file), false, boundary))) throw new Error(PENDING)
  const stat = fs.lstatSync(file, { bigint: true })
  checkRealPath(file, stat, false, true)
  if (!stat.isFile() || stat.nlink !== 2n || !matchesIdentity(fingerprint(stat), expected, true)) {
    throw new Error(PENDING)
  }
  return stat
}

function publishRestoreFile(source, target, sourceStat, expected, { sourceBoundary, targetBoundary, onCopied, parentStat }) {
  const sourceParent = directory(path.dirname(source), false, sourceBoundary)
  const targetParent = directory(path.dirname(target), false, targetBoundary)
  if (parentStat && !sameEntry(parentStat, targetParent)) throw new Error('destination parent changed')
  if (!matchesIdentity(fingerprint(regularFile(source, sourceBoundary, true)), expected)) {
    throw new Error('source changed')
  }
  try {
    fs.linkSync(source, target)
  } catch (error) {
    if (!RESTORE_COPY_ERRORS.has(error?.code)) throw error
    verifyTransferred(() => {
      if (!sameEntry(targetParent, directory(path.dirname(target), false, targetBoundary))
          || !sameEntry(sourceParent, directory(path.dirname(source), false, sourceBoundary))
          || !sameFile(sourceStat, regularFile(source, sourceBoundary))
          || !matchesIdentity(fingerprint(regularFile(source, sourceBoundary, true)), expected)
          || lstat(target)) {
        throw new Error(PENDING)
      }
    })
    copyTransfer(source, target, sourceStat, expected, {
      sourceBoundary, targetBoundary, privateTarget: false, onCopied, sourceParent, targetParent,
    })
    return
  }

  verifyTransferred(() => {
    const linked = fingerprint(linkedRestoreStat(target, targetBoundary, targetParent, expected))
    const verifyLinked = (file, boundary, parent) => {
      if (!matchesIdentity(fingerprint(linkedRestoreStat(file, boundary, parent, expected)), linked)) {
        throw new Error(PENDING)
      }
    }
    verifyLinked(source, sourceBoundary, sourceParent)
    const fd = fs.openSync(source, 'r')
    try {
      const opened = fs.fstatSync(fd, { bigint: true })
      if (opened.nlink !== 2n || !matchesIdentity(fingerprint(opened), linked)
          || readFileDigest(fd) !== expected.hash) throw new Error(PENDING)
    } finally {
      fs.closeSync(fd)
    }
    syncEvidence(target, targetBoundary)
    verifyLinked(target, targetBoundary, targetParent)
    verifyLinked(source, sourceBoundary, sourceParent)
    fs.unlinkSync(source)
  })
}

function moveFile(source, target, sourceStat, expectedIdentity, { sourceBoundary, targetBoundary, privateTarget, onCopied, onTransferStarted, verifyBeforeFirstTransfer } = {}) {
  directory(path.dirname(target), false, targetBoundary)
  const fd = fs.openSync(target, 'wx')
  let reservation
  try {
    reservation = fs.fstatSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  try {
    if (!sameFile(reservation, regularFile(target, targetBoundary))) {
      throw new Error('source or destination changed')
    }
    if (verifyBeforeFirstTransfer) verifyBeforeFirstTransfer()
    else if (onTransferStarted) verifySourceIdentity(source, sourceBoundary, expectedIdentity)
    else if (!sameFile(sourceStat, regularFile(source, sourceBoundary))) throw new Error('source or destination changed')
    fs.renameSync(source, target)
  } catch (error) {
    removeFileIfUnchanged(target, reservation, targetBoundary)
    if (!onCopied || error?.code !== 'EXDEV') throw error
    copyTransfer(source, target, sourceStat, expectedIdentity, {
      sourceBoundary, targetBoundary, privateTarget, onCopied, onTransferStarted,
    })
    return
  }
  if (onTransferStarted) {
    onTransferStarted()
    verifyTransferred(() => {
      const { value } = fileIdentity(target, targetBoundary)
      if (!matchesIdentity(value, expectedIdentity, true)) throw new Error(PENDING)
    })
  }
}

function verifyTransferred(check) {
  try {
    check()
  } catch {
    throw Object.assign(new Error(PENDING), { code: 'TRANSFER_UNCERTAIN' })
  }
}

function settleOperation(batch, state, logger, expectedTransferred = null) {
  // The second pass also handles a publication that succeeded before its
  // final flush reported an error. Never report a pending transfer as undone.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (state.copyLogBroken) throw new Error('trash copy receipt failed')
      const record = readOperation(batch)
      if (record.operation.token !== state.operation.token || record.raw !== state.raw) {
        throw new Error('operation record changed')
      }
      const copyLog = readCopyReceipts(batch, record.operation)
      if (state.copyLog && (copyLog.file !== state.copyLog.file || !sameFile(copyLog.stat, state.copyLog.stat))) {
        throw new Error('trash copy receipt changed')
      }
      reconcileBatch(batch, record, copyLog, expectedTransferred)
      return true
    } catch {
      // Retry while the same owner still excludes other mutations.
    }
  }
  reportRecovery(1, logger)
  return false
}

function runTransfer(batch, state, plan, onMoved, failed, logger, verifyGuard, confirmationContext = null) {
  const op = state.operation
  const confirmed = Boolean(confirmationContext)
  const expectedTransferred = new Set()
  let started = false
  const onTransferStarted = confirmed ? () => { started = true } : undefined
  for (const [index, { item, stat, parentStat }] of plan.entries()) {
    try {
      verifyGuard?.(BUSY)
      if (confirmed && started) verifySourceIdentity(path.resolve(op.base.root, item.path), op.base.root, item.identity)
      const filesDir = verifyOperationDirectories(batch, op)
      const [source, target] = endpoints(filesDir, op, item)
      const sourceBoundary = op.kind === 'purge' ? op.base.root : filesDir
      const targetBoundary = op.kind === 'purge' ? filesDir : op.base.root
      const journal = operationPath(batch)
      if (!sameFile(state.stat, regularFile(journal, batch.dir))) throw new Error(PENDING)
      if (state.copyLogBroken) throw new Error(PENDING)
      if (!confirmed) {
        const { stat: currentSource, value } = readRegularFile(source, (fd) => fingerprint(fs.fstatSync(fd, { bigint: true })), 'r', sourceBoundary)
        if (!sameFile(stat, currentSource) || !matchesIdentity(value, item.identity)) throw new Error('source changed')
      }
      if (op.kind === 'restore') {
        checkBatch(batch)
        directory(path.dirname(target), !parentStat, op.base.root)
      }
      const verifyBeforeFirstTransfer = confirmed && !started
        ? () => {
          verifyConfirmation(op.base.root, confirmationContext.paths, confirmationContext.confirmation, item.path)
          verifySourceIdentity(source, sourceBoundary, item.identity)
        }
        : undefined
      const onCopied = (copyIdentity) => appendCopyReceipt(batch, state, item, copyIdentity)
      if (op.kind === 'restore') {
        publishRestoreFile(source, target, stat, item.identity, { sourceBoundary, targetBoundary, onCopied, parentStat })
      } else {
        moveFile(source, target, stat, item.identity, {
          sourceBoundary, targetBoundary, privateTarget: true, onTransferStarted, verifyBeforeFirstTransfer, onCopied,
        })
      }
      expectedTransferred.add(item.path)
      onMoved(item, target)
    } catch (error) {
      if (confirmed && error.status === 409) {
        if (!started) {
          abortUnstartedPurge(batch, state, verifyGuard, logger)
          throw error
        }
        const reason = ioErrorReason(error)
        for (const { item: remaining } of plan.slice(index)) {
          failed.push({ path: remaining.path, error: reason })
        }
        break
      }
      failed.push({ path: item.path, error: ioErrorReason(error) })
      if (error.code === 'TRANSFER_UNCERTAIN') {
        for (const { item: unattempted } of plan.slice(index + 1)) {
          failed.push({ path: unattempted.path, error: PENDING })
        }
        reportRecovery(1, logger)
        return false
      }
    }
  }
  return settleOperation(batch, state, logger, expectedTransferred)
}

function staleConfirmation() {
  return Object.assign(new Error('the file list changed since this analysis; run it again'), { status: 409 })
}

function isStaleSource(error) {
  return error.status === 409 || ['ENOENT', 'ENOTDIR', 'ELOOP', 'UNSAFE_PATH'].includes(error.code)
    || error.message.startsWith('file changed:')
}

function verifySourceIdentity(file, boundary, expected) {
  try {
    const stat = regularFile(file, boundary, true)
    if (expected && matchesIdentity(fingerprint(stat), expected)) return
  } catch {
    // Confirmation requires affirmative evidence, including when stat fails.
  }
  throw staleConfirmation()
}

function verifyConfirmation(root, paths, confirmation, skipRelative = null) {
  const skipKey = skipRelative === null ? null : relativeKey(skipRelative)
  for (const relative of paths) {
    const key = relativeKey(relative)
    if (key === null || (skipKey !== null && key === skipKey)) continue
    try {
      verifySourceIdentity(workspacePath(root, relative), root, confirmation.get(relative))
    } catch {
      throw staleConfirmation()
    }
  }
}

function abortUnstartedPurge(batch, state, verifyGuard, logger) {
  // The guard still excludes other plugin transfers, and this journal has no moves.
  try {
    verifyGuard?.(BUSY)
    if (!sameEntry(batch.stat, directory(batch.dir))) throw new Error(PENDING)
    const journal = operationPath(batch)
    const latest = readMetadata(journal, batch.dir)
    if (!sameFile(latest.stat, state.stat) || latest.raw !== state.raw) throw new Error(PENDING)
    fs.unlinkSync(journal)
    syncDirectory(batch.dir)
    discardEmptyUnstartedBatch(batch.dir, trashRoot())
  } catch {
    reportRecovery(1, logger)
  }
}

export function moveToTrash({ root, sessionId, paths, note = null, logger, confirmation }) {
  if (note !== null && typeof note !== 'string') throw new TypeError('note must be a string or null')
  const wanted = dedupePaths(paths)
  return withTrashGuard(true, (verifyGuard) => moveIntoBatch(path.resolve(root), String(sessionId), wanted, note, logger, verifyGuard, confirmation),
    (_blocked, error) => ({
      manifest: null, moved: [], refused: [], failed: wanted.map((file) => ({ path: file, error: error ? ioErrorReason(error) : BUSY })),
    }))
}

function moveIntoBatch(root, sessionId, paths, note, logger, verifyGuard, confirmation) {
  try {
    verifyGuard?.(BUSY)
  } catch (error) {
    return {
      manifest: null, moved: [], refused: [], failed: paths.map((file) => ({ path: file, error: ioErrorReason(error) })),
    }
  }
  if (confirmation) verifyConfirmation(root, paths, confirmation)
  const conflicts = pendingConflicts()
  const batch = reserveBatch()
  const dir = path.join(batch.dir, 'files')
  directory(dir, true, batch.dir)
  const moved = []
  const refused = []
  const failed = []
  const plan = []
  const seen = new Set()
  let bytes = 0
  for (const relative of paths) {
    try {
      const key = relativeKey(relative)
      const absolute = workspacePath(root, relative)
      if (seen.has(key)) continue
      seen.add(key)
      if (conflicts(root, relative)) throw new Error(PENDING)
      let source
      try {
        source = fileIdentity(absolute, root, confirmation?.get(relative))
      } catch (error) {
        if (confirmation && isStaleSource(error)) throw staleConfirmation()
        throw error
      }
      const { stat, value: identity } = source
      if (!validSize(stat.size) || !validSize(bytes + stat.size)) throw new Error('batch size exceeds safe integer range')
      const portable = relative.replaceAll('\\', '/')
      directory(path.dirname(path.resolve(dir, portable)), true, dir)
      plan.push({ stat, item: { path: portable, target: portable, identity } })
      bytes += stat.size
    } catch (error) {
      if (confirmation && error.status === 409) {
        discardEmptyUnstartedBatch(batch.dir, trashRoot())
        throw error
      }
      const result = error.code === 'UNSAFE_PATH' ? refused : failed
      result.push({ path: relative, error: ioErrorReason(error) })
    }
  }

  const base = {
    version: 1, id: path.basename(batch.dir), createdAt: new Date().toISOString(), sequence: ++batchSequence,
    sessionId, root, note, bytes, files: plan.map(({ item, stat }) => ({ path: item.path, size: stat.size })),
  }
  let pending = false
  if (plan.length) {
    let state
    try {
      verifyGuard?.(BUSY)
      state = startOperation(batch, 'purge', base, plan.map(({ item }) => item))
    } catch (error) {
      pending = recoverStartFailure(batch, logger)
      const reason = pending ? PENDING : (error?.message === BUSY ? BUSY : PREWRITE_FAILED)
      logger?.warn?.('session-tidy: ' + reason)
      for (const { item } of plan) failed.push({ path: item.path, error: reason })
    }
    if (state) {
      pending = !runTransfer(batch, state, plan, (item) => {
        moved.push({ path: item.path, size: Number(item.identity.size) })
      }, failed, logger, verifyGuard, confirmation ? { paths, confirmation } : null)
      for (const { path: relative } of moved) pruneEmptyParents(root, relative)
    }
  }
  if (moved.length === 0 && !pending) {
    for (const { item } of plan) pruneEmptyParents(dir, item.path)
    discardEmpty(batch, dir)
  }
  const manifest = moved.length && !pending ? manifestFor(base, moved) : null
  return { manifest, moved, refused, failed, ...(pending && { pending, batchId: base.id }) }
}

function freeTarget(absolute, reserved) {
  const stat = lstat(absolute)
  if (!stat && !reserved.has(pathKey(absolute))) return absolute
  if (stat) checkRealPath(absolute, stat)
  const dir = path.dirname(absolute)
  const [stem, extension] = splitName(path.basename(absolute))
  for (let index = 1; index < 1000; index += 1) {
    const candidate = path.join(dir, stem + ' (restored ' + index + ')' + extension)
    if (!reserved.has(pathKey(candidate)) && !lstat(candidate)) return candidate
  }
  throw new Error('no free restore name')
}

function restoreBatchError(status, message) {
  return Object.assign(new Error(message), { status })
}

function restoreBatchConflict(error) {
  if (!isRestoreConflict(error)) return restoreBatchError(500, 'operation failed')
  return restoreBatchError(409, diagnostic(error, 'trash batch changed'))
}

function verifyRestoreDestinations(plan, manifestRoot, reserved) {
  for (const { item, parentStat } of plan) {
    const absolute = path.resolve(manifestRoot, item.target)
    let parent = path.dirname(absolute)
    while (!samePath(parent, manifestRoot)) {
      if (reserved.has(pathKey(parent))) throw new Error('destination already exists')
      parent = path.dirname(parent)
    }
    let currentParent = null
    try {
      currentParent = directory(path.dirname(absolute), false, manifestRoot)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    if (parentStat ? !currentParent || !sameEntry(parentStat, currentParent) : currentParent) {
      throw new Error('destination parent changed')
    }
    if (lstat(absolute)) throw new Error('destination already exists')
  }
}

function validateRestoreSelection(batchId, root, paths) {
  if (!isSafeSessionId(batchId)) throw restoreBatchError(400, 'batchId must be a single safe name segment')
  if (!validManifestRoot(root)) throw restoreBatchError(400, 'root must be an absolute workspace path')
  if (!Array.isArray(paths) || paths.length === 0) throw restoreBatchError(400, 'paths must be a nonempty array')
  const seen = new Set()
  for (const relative of paths) {
    if (typeof relative !== 'string' || relative === '' || relative.trim() !== relative
      || relative.includes('\\') || relativeKey(relative) === null) {
      throw restoreBatchError(400, 'paths must be canonical workspace-relative paths')
    }
    const key = relative.toLowerCase()
    if (seen.has(key)) throw restoreBatchError(400, 'selected paths contain duplicates or case collisions')
    seen.add(key)
  }
}

function preflightRestoreBatch(batch, selected, verifyGuard) {
  const conflicts = pendingConflicts(true)
  const tree = inspectBatchContents(batch)
  const files = new Map(tree.filter((entry) => entry.file).map(({ file, stat }) => [pathKey(file), stat]))
  const root = batch.manifest.root
  const planned = new Set()
  const reserved = new Set()
  const plan = selected.map(({ fileKey, file }) => {
    const entry = planRestoreFile(batch, fileKey, file, root, planned, reserved, conflicts)
    const source = path.join(batch.dir, 'files', file.path)
    if (!sameFile(files.get(pathKey(source)), entry.stat)) throw new Error('trash batch changed')
    return entry
  })

  const current = readBatch(batch.dir, true)
  if (!sameBatch(batch, current) || !sameFile(batch.stat, current.stat)) throw new Error('trash batch changed')
  // Confirm the snapshot without walking the tree a second time. Directory
  // changes also invalidate the snapshot if an unregistered entry appeared.
  for (const { dir, file, stat } of tree) {
    const live = dir ? directory(dir, false, batch.dir) : regularFile(file, batch.dir)
    if (!sameFile(stat, live)) throw new Error('trash batch changed')
  }
  verifyRestoreDestinations(plan, root, reserved)
  verifyGuard?.(BUSY)
  return plan
}

export function restoreTrashBatch({ batchId, root, paths, logger }) {
  validateRestoreSelection(batchId, root, paths)
  const result = withTrashGuard(false, (verifyGuard) => {
    let batch
    try {
      batch = readBatch(path.join(trashRoot(), batchId), true)
    } catch (error) {
      throw restoreBatchConflict(error)
    }
    if (!batch || batch.manifest.id !== batchId) throw restoreBatchError(409, 'trash batch is no longer available')
    if (!samePath(batch.manifest.root, root)) {
      throw restoreBatchError(409, 'trash batch belongs to a different workspace')
    }
    const manifestRoot = batch.manifest.root
    const selected = paths.map((relative) => {
      const fileKey = relativeKey(relative)
      const file = batch.files.get(fileKey)
      if (file?.path !== relative) throw restoreBatchError(400, 'selected path is not in this trash batch')
      return { fileKey, file }
    })
    let plan
    try {
      plan = preflightRestoreBatch(batch, selected, verifyGuard)
    } catch (error) {
      throw restoreBatchConflict(error)
    }
    const outcome = executeRestoreBatch(batch, plan, logger, verifyGuard, true)
    return {
      batchId,
      restored: outcome.restored.map((entry) => ({
        path: entry.path,
        to: path.relative(manifestRoot, entry.to).split(path.sep).join('/'),
      })),
      failed: outcome.failed,
      pending: Boolean(outcome.pending),
    }
  }, (blocked, error) => {
    if (error && !isRestoreConflict(error)) return restoreBatchError(500, 'operation failed')
    return restoreBatchError(409, blocked && !error ? BUSY : 'trash batch is no longer available')
  })
  if (result instanceof Error) throw result
  return result
}

function deleteBatchConflict(error) {
  if (error?.status === 400) return error
  if (!isRestoreConflict(error)) return restoreBatchError(500, 'operation failed')
  return restoreBatchError(409, diagnostic(error, 'trash batch changed'))
}

function validateDeleteSelection(batchId, root, paths, revision) {
  validateRestoreSelection(batchId, root, paths)
  if (typeof revision !== 'string' || revision === '' || revision.trim() !== revision) {
    throw restoreBatchError(400, 'trash batch changed')
  }
}

function verifyDeleteOperationDirectories(batch, op) {
  const filesDir = path.join(batch.dir, 'files')
  if (!matchesIdentity(dirIdentity(batch.dir), op.batch)
      || !matchesIdentity(dirIdentity(filesDir), op.files)) {
    throw new Error('operation directory changed')
  }
  return filesDir
}

function preflightDeleteBatch(batch, paths, expectedRevision, verifyGuard) {
  const tree = inspectBatchContents(batch)
  if (batchRevision(batch, tree) !== expectedRevision) throw new Error('trash batch changed')
  const current = readBatch(batch.dir, true)
  if (!current || !sameBatch(batch, current) || !sameFile(batch.stat, current.stat)
      || fs.readdirSync(batch.dir).length !== 2) {
    throw new Error('trash batch changed')
  }
  const selected = paths.map((relative) => {
    const fileKey = relativeKey(relative)
    const file = batch.files.get(fileKey)
    if (file?.path !== relative) throw restoreBatchError(400, 'selected path is not in this trash batch')
    return { fileKey, file }
  })
  const entries = new Map(tree.filter((entry) => entry.file).map((entry) => [pathKey(entry.file), entry]))
  const plan = selected.map(({ fileKey, file }) => {
    const copy = path.resolve(batch.dir, 'files', file.path)
    const entry = entries.get(pathKey(copy))
    if (!entry || !entry.identity || Number(entry.identity.size) !== file.size) {
      throw new Error('trash batch changed')
    }
    const parentStat = directory(path.dirname(copy), false, batch.dir)
    return {
      fileKey,
      item: { path: file.path, target: file.path, identity: entry.identity },
      copy,
      parentStat,
      size: file.size,
    }
  })
  for (const entry of tree) {
    if (entry.dir) {
      if (!sameFile(entry.stat, directory(entry.dir, false, batch.dir))) throw new Error('trash batch changed')
    } else if (!sameFile(entry.stat, regularFile(entry.file, batch.dir))
        || JSON.stringify(fingerprint(regularFile(entry.file, batch.dir, true))) !== JSON.stringify(entry.identity)) {
      throw new Error('trash batch changed')
    }
  }
  const latest = readBatch(batch.dir, true)
  if (!latest || !sameBatch(batch, latest) || !sameFile(batch.stat, latest.stat)
      || fs.readdirSync(batch.dir).length !== 2) {
    throw new Error('trash batch changed')
  }
  verifyGuard?.(BUSY)
  const dirStats = new Map(tree.filter((entry) => entry.dir).map((entry) => [pathKey(entry.dir), entry.stat]))
  return { plan, dirStats }
}

function hasDeleteRecordLayout(batch) {
  const names = fs.readdirSync(batch.dir)
  if (names.length !== 3) return false
  const expected = ['files', 'manifest.json', 'operation.json'].sort()
  return JSON.stringify(names.map((name) => pathKey(name)).sort()) === JSON.stringify(expected)
}

function removeDeleteJournal(batch, state, journal) {
  const latest = readMetadata(journal, batch.dir)
  if (!sameFile(state.stat, latest.stat) || latest.raw !== state.raw) throw new Error(PENDING)
  fs.unlinkSync(journal)
  try {
    syncDirectory(batch.dir)
  } catch (error) {
    try {
      publishMetadata(batch, journal, state.raw, null, PREWRITE)
    } catch {
      // Preserve the original synchronization failure.
    }
    throw error
  }
}

function executeDeleteBatch(batch, plan, dirStats, logger, verifyGuard) {
  const failed = []
  let state
  try {
    verifyGuard?.(BUSY)
    state = startOperation(batch, 'delete', batch.manifest, plan.map(({ item }) => item))
  } catch {
    recoverStartFailure(batch, logger)
    throw restoreBatchError(500, 'operation failed')
  }
  const op = state.operation
  const filesDir = path.join(batch.dir, 'files')
  const journal = operationPath(batch)
  const unlinked = []
  const settlePending = () => ({
    batchId: batch.manifest.id,
    deleted: [],
    failed: [],
    pending: plan.map(({ item }) => ({ path: item.path, error: PENDING })),
    freedBytes: 0,
  })

  for (let index = 0; index < plan.length; index += 1) {
    const entry = plan[index]
    const expected = entry.copy
    let attempted = false
    try {
      verifyGuard?.(BUSY)
      verifyDeleteOperationDirectories(batch, op)
      const latestJournal = readMetadata(journal, batch.dir)
      if (!sameFile(state.stat, latestJournal.stat) || latestJournal.raw !== state.raw) {
        throw new Error(PENDING)
      }
      checkBatch(batch)
      if (!batch.files.has(relativeKey(entry.item.path)) || !samePath(expected, path.resolve(filesDir, entry.item.path))
          || !withinRoot(expected, filesDir)) {
        throw new Error('trash batch changed')
      }
      const parent = directory(path.dirname(expected), false, batch.dir)
      if (!sameEntry(entry.parentStat, parent)) throw new Error('trash batch changed')
      if (!matchesIdentity(fingerprint(regularFile(expected, batch.dir, true)), entry.item.identity)) {
        throw new Error('trash batch changed')
      }
      attempted = true
      fs.unlinkSync(expected)
      unlinked.push(entry.item)
    } catch (error) {
      if (attempted) {
        let unchanged = false
        try {
          unchanged = matchesIdentity(fingerprint(regularFile(expected, batch.dir, true)), entry.item.identity)
        } catch {
          unchanged = false
        }
        if (unchanged) {
          const reason = ioErrorReason(error)
          for (const remaining of plan.slice(index)) {
            failed.push({ path: remaining.item.path, error: reason })
          }
          break
        }
      }
      return settlePending()
    }
  }

  if (unlinked.length === 0) {
    try {
      verifyGuard?.(BUSY)
      verifyDeleteOperationDirectories(batch, op)
      checkBatch(batch)
      removeDeleteJournal(batch, state, journal)
    } catch {
      return settlePending()
    }
    return { batchId: batch.manifest.id, deleted: [], failed, pending: [], freedBytes: 0 }
  }

  const unlinkedKeys = new Set(unlinked.map((item) => relativeKey(item.path)))
  const remainingFiles = batch.manifest.files.filter((file) => !unlinkedKeys.has(relativeKey(file.path)))
  if (remainingFiles.length > 0) {
    const nextRaw = JSON.stringify(manifestFor(batch.manifest, remainingFiles), null, 2)
    try {
      verifyGuard?.(BUSY)
      verifyDeleteOperationDirectories(batch, op)
      checkBatch(batch)
      let latestJournal = readMetadata(journal, batch.dir)
      if (!sameFile(state.stat, latestJournal.stat) || latestJournal.raw !== state.raw) throw new Error(PENDING)
      for (const item of unlinked) pruneEmptyParentsStrict(filesDir, item.path, dirStats)
      verifyGuard?.(BUSY)
      verifyDeleteOperationDirectories(batch, op)
      checkBatch(batch)
      latestJournal = readMetadata(journal, batch.dir)
      if (!sameFile(state.stat, latestJournal.stat) || latestJournal.raw !== state.raw) throw new Error(PENDING)
      publishManifest(batch, nextRaw, { stat: batch.manifestStat, raw: batch.raw }, stagePrefix(op, 'manifest'))
      const updated = readBatch(batch.dir, true)
      if (!updated || !sameEntry(batch.stat, updated.stat) || updated.raw !== nextRaw) {
        throw new Error('trash batch changed')
      }
      if (!hasDeleteRecordLayout(batch)) throw new Error('trash batch changed')
      inspectBatchTree(updated)
      verifyDeleteOperationDirectories(batch, op)
      removeDeleteJournal(batch, state, journal)
    } catch {
      return settlePending()
    }
    const deleted = unlinked.map((item) => ({ path: item.path, size: Number(item.identity.size) }))
    return {
      batchId: batch.manifest.id,
      deleted,
      failed,
      pending: [],
      freedBytes: deleted.reduce((sum, item) => sum + item.size, 0),
    }
  }

  try {
    verifyGuard?.(BUSY)
    verifyDeleteOperationDirectories(batch, op)
    checkBatch(batch)
    let latestJournal = readMetadata(journal, batch.dir)
    if (!sameFile(state.stat, latestJournal.stat) || latestJournal.raw !== state.raw) throw new Error(PENDING)
    for (const item of unlinked) pruneEmptyParentsStrict(filesDir, item.path, dirStats)
    if (!hasDeleteRecordLayout(batch)) throw new Error('trash batch changed')
    if (fs.readdirSync(filesDir).length !== 0) throw new Error(PENDING)
    verifyDeleteOperationDirectories(batch, op)
    checkBatch(batch)
    if (!sameEntry(batch.stat, directory(batch.dir))) throw new Error(PENDING)
    fs.unlinkSync(batch.manifestFile)
    verifyDeleteOperationDirectories(batch, op)
    if (fs.readdirSync(filesDir).length !== 0) throw new Error(PENDING)
    fs.rmdirSync(filesDir)
    const names = fs.readdirSync(batch.dir)
    if (names.length !== 1 || pathKey(names[0]) !== pathKey(OPERATION)) throw new Error(PENDING)
    syncDirectory(batch.dir)
    removeDeleteJournal(batch, state, journal)
    fs.rmdirSync(batch.dir)
  } catch {
    try {
      if (sameEntry(batch.stat, directory(batch.dir)) && !lstat(journal)) {
        publishMetadata(batch, journal, state.raw, null, PREWRITE)
      }
    } catch {
      // Never re-register removed copies without a surviving operation record.
    }
    return settlePending()
  }
  const deleted = unlinked.map((item) => ({ path: item.path, size: Number(item.identity.size) }))
  return {
    batchId: batch.manifest.id,
    deleted,
    failed,
    pending: [],
    freedBytes: deleted.reduce((sum, item) => sum + item.size, 0),
  }
}

export function deleteTrashBatch({ batchId, root, paths, revision, logger } = {}) {
  validateDeleteSelection(batchId, root, paths, revision)
  const result = withTrashGuard(false, (verifyGuard) => {
    let batch
    try {
      batch = readBatch(path.join(trashRoot(), batchId), true)
    } catch (error) {
      throw deleteBatchConflict(error)
    }
    if (!batch || batch.manifest.id !== batchId) throw restoreBatchError(409, 'trash batch is no longer available')
    if (!samePath(batch.manifest.root, root)) {
      throw restoreBatchError(409, 'trash batch belongs to a different workspace')
    }
    let preflight
    try {
      preflight = preflightDeleteBatch(batch, paths, revision, verifyGuard)
    } catch (error) {
      throw deleteBatchConflict(error)
    }
    return executeDeleteBatch(batch, preflight.plan, preflight.dirStats, logger, verifyGuard)
  }, (blocked, error) => {
    if (error && !isRestoreConflict(error)) return restoreBatchError(500, 'operation failed')
    return restoreBatchError(409, blocked && !error ? BUSY : 'trash batch is no longer available')
  })
  if (result instanceof Error) throw result
  return result
}

export function restoreFromTrash({ root, paths, logger }) {
  const wanted = dedupePaths(paths)
  return withTrashGuard(false, (verifyGuard) => restoreBatches(path.resolve(root), wanted, logger, verifyGuard), (blocked, error) => {
    const reason = error ? ioErrorReason(error) : blocked ? BUSY : 'no trash batch holds this path'
    return {
      restored: [], failed: wanted.map((file) => ({
        path: file, error: relativeKey(file) === null && !blocked ? 'path must be a canonical workspace-relative path' : reason,
      })),
    }
  })
}

function matchingBatch(batches, relative, planned = new Set(), planningBatch = null) {
  const key = relativeKey(relative)
  if (key === null) return null
  return batches.find((batch) => batch.files.keys().some((file) =>
    (batch !== planningBatch || !planned.has(file)) && (file === key || file.startsWith(key + '/'))))
}

function planRestoreFile(batch, fileKey, file, root, planned, reserved, conflicts) {
  const dir = path.join(batch.dir, 'files')
  const { stat, value: identity } = fileIdentity(path.resolve(dir, file.path), dir)
  if (stat.size !== file.size) throw new Error('trash copy size changed')
  const absolute = workspacePath(root, file.path)
  let parentStat = null
  try {
    parentStat = directory(path.dirname(absolute), false, root)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const destination = freeTarget(absolute, reserved)
  const target = path.relative(root, destination).split(path.sep).join('/')
  if (conflicts(root, file.path, batch) || conflicts(root, target, batch)) throw new Error(PENDING)
  reserved.add(pathKey(destination))
  planned.add(fileKey)
  return { stat, item: { path: file.path, target, identity }, parentStat }
}

function executeRestoreBatch(batch, plan, logger, verifyGuard, preflightComplete = false) {
  const restored = []
  const failed = []
  let state
  try {
    if (!preflightComplete) {
      verifyGuard?.(BUSY)
      checkBatch(batch)
    }
    state = startOperation(batch, 'restore', batch.manifest, plan.map(({ item }) => item))
  } catch (error) {
    const unresolved = recoverStartFailure(batch, logger)
    const reason = unresolved ? PENDING : (error?.message === BUSY ? BUSY : PREWRITE_FAILED)
    logger?.warn?.('session-tidy: ' + reason)
    for (const { item } of plan) failed.push({ path: item.path, error: reason })
    return { restored, failed, pending: unresolved, settled: false }
  }
  const settled = runTransfer(batch, state, plan, (item, target) => {
    restored.push({ path: item.path, to: target })
  }, failed, logger, verifyGuard)
  return { restored, failed, pending: !settled, settled }
}

function restoreBatches(root, wanted, logger, verifyGuard) {
  const batches = readBatches().filter(({ manifest }) => samePath(manifest.root, root))
  const restored = []
  const failed = []
  let pending = false
  let conflicts = pendingConflicts()
  for (let index = 0; index < wanted.length; index += 1) {
    const relative = wanted[index]
    try {
      verifyGuard?.(BUSY)
    } catch (error) {
      failed.push({ path: relative, error: ioErrorReason(error) })
      continue
    }
    const key = relativeKey(relative)
    if (key === null || conflicts(root, relative)) {
      failed.push({ path: relative, error: key === null ? 'path must be a canonical workspace-relative path' : PENDING })
      continue
    }
    const batch = matchingBatch(batches, relative)
    if (!batch) {
      failed.push({ path: relative, error: 'no trash batch holds this path' })
      continue
    }
    if (conflicts(root, relative, batch)) {
      failed.push({ path: relative, error: PENDING })
      continue
    }
    const plan = []
    const planned = new Set()
    const reserved = new Set()
    // Combine adjacent requests for this batch, preserving the rule that an
    // overlapping request can fall through to an older batch after success.
    do {
      const request = relativeKey(wanted[index])
      for (const [fileKey, file] of batch.files) {
        if (planned.has(fileKey) || (fileKey !== request && !fileKey.startsWith(request + '/'))) continue
        try {
          checkBatch(batch)
          plan.push(planRestoreFile(batch, fileKey, file, root, planned, reserved, conflicts))
        } catch (error) {
          failed.push({ path: file.path, error: error.code === 'ENOENT' ? 'the trash copy is gone' : ioErrorReason(error) })
        }
      }
      const next = wanted[index + 1]
      if (next === undefined || conflicts(root, next, batch) || matchingBatch(batches, next, planned, batch) !== batch) break
      index += 1
    } while (true)
    if (!plan.length) continue
    const outcome = executeRestoreBatch(batch, plan, logger, verifyGuard)
    for (const entry of outcome.restored) restored.push(entry)
    for (const entry of outcome.failed) failed.push(entry)
    if (outcome.pending) pending = true
    if (!outcome.settled) {
      conflicts = pendingConflicts()
    } else {
      const updated = readBatch(batch.dir)
      const position = batches.indexOf(batch)
      if (updated) batches[position] = updated
      else batches.splice(position, 1)
    }
  }
  return { restored, failed, ...(pending && { pending }) }
}


export function listRestorableBatches() {
  const scan = scanTrashInventory()
  if (!scan.available) return { available: false, error: scan.error }
  return {
    available: true,
    batches: scan.batches.map(({ manifest, revision }) => ({
      batchId: manifest.id,
      createdAt: manifest.createdAt,
      root: manifest.root,
      sessionId: manifest.sessionId,
      bytes: manifest.bytes,
      files: manifest.files.map((file) => ({ path: file.path, size: file.size })),
      revision,
    })),
    summary: {
      batches: scan.batches.length,
      files: scan.files,
      bytes: scan.bytes,
      abnormal: scan.abnormal,
      pending: scan.pending,
    },
  }
}

function scanTrashInventory() {
  const root = trashRoot()
  let entries = []
  try {
    if (lstat(root)) {
      directory(root)
      entries = fs.readdirSync(root, { withFileTypes: true })
    }
  } catch (error) {
    return { available: false, error: diagnostic(error) }
  }
  const pendingNames = new Set(pendingBatches(entries).map(({ dir }) => path.basename(dir)))
  const candidates = entries.filter((entry) => !GUARD.test(entry.name))
  const batches = []
  let files = 0
  let bytes = 0n
  for (const entry of candidates) {
    if (pendingNames.has(entry.name) || !entry.isDirectory() || !isSafeSessionId(entry.name)) continue
    const batch = readBatch(path.join(root, entry.name))
    if (!batch || batch.files.size === 0) continue
    let tree
    try {
      tree = verifiedBatchTree(batch)
    } catch {
      continue
    }
    let revision
    try {
      revision = batchRevision(batch, tree)
    } catch {
      continue
    }
    batches.push({ ...batch, revision })
    files += batch.manifest.files.length
    bytes += BigInt(batch.manifest.bytes)
  }
  batches.sort(compareBatches)
  return {
    available: true,
    batches,
    files,
    bytes: reportedBytes(bytes),
    abnormal: candidates.length - batches.length,
    pending: pendingNames.size,
  }
}

/** Read-only snapshot. Pending entries are a subset of abnormal entries. */
export function trashSummary() {
  const scan = scanTrashInventory()
  if (!scan.available) return { available: false, error: scan.error }
  return {
    available: true,
    batches: scan.batches.length,
    files: scan.files,
    bytes: scan.bytes,
    abnormal: scan.abnormal,
    pending: scan.pending,
    eligibleBatches: scan.batches.length,
    eligibleBytes: scan.bytes,
  }
}
