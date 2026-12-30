/**
 * dsh-session-tidy — Host half.
 *
 * The feature the user sees is one header button in the browser bundle: it
 * admits the cleanup procedure into the current Session as a normal user
 * message. This row carries two Host duties of its own so that procedure does
 * not depend on another plugin being installed:
 *
 *   baseline  on turn/start, the session's working directory is snapshotted as
 *             path -> size + mtime under the harness home, before that turn's
 *             tools can write anything;
 *   tool      `cleanup_files` diffs the directory against that snapshot, lists
 *             what this session created or changed, and moves the selection the
 *             user confirmed into a recoverable trash batch.
 *
 * No HTTP route is registered: the browser already has an authenticated channel
 * (`remote.session.prompt`, see src/client/), so a private route would only
 * repeat admission work this plugin cannot get right for free.
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { candidatesInWindow, captureBaseline, diffSnapshots } from './ledger.js'
import { DEFAULT_RETENTION, dedupePaths, deleteTrashBatch, dshHome, hasBaseline, isSafeSessionId, listRestorableBatches, moveToTrash, readRetention, reconcileTrash, restoreFromTrash, restoreTrashBatch, sweepTrash, trashRoot, trashSummary, writeBaseline, writeRetention } from './trash.js'
import { diagnostic, diagnosticText, displayRelativePath, sweepNotice, trashStatsText, verifyCopies } from './diagnostics.js'
import { ARCHIVE_MODES, createAnalyzer, listSessionsPage, resolveSessionMetadata, resolveSessionTitle } from './analyze.js'
import { DEFAULT_PREFERENCES, readModelCatalog, readPreferences, writePreferences } from './preferences.js'

export const name = 'session-tidy'

/** No Host services are needed at load time; `tools` is optional by design. */
export const inject = []

const DEFAULTS = { maxEntries: 200_000, budgetMs: 20_000 }

function readConfig(raw) {
  const config = { ...DEFAULTS }
  if (raw && typeof raw === 'object') {
    for (const key of Object.keys(DEFAULTS)) {
      const value = raw[key]
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) config[key] = value
    }
  }
  return config
}

/**
 * Open one folder in the platform file manager. The target is always a path this
 * plugin owns, never request input, so this cannot be used to browse elsewhere.
 * `explorer.exe` exits non-zero even on success, so only a failure to spawn the
 * command is treated as an error.
 */
function revealFolder(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const [command] = process.platform === 'win32'
    ? ['explorer.exe']
    : process.platform === 'darwin'
      ? ['open']
      : ['xdg-open']
  return new Promise((resolve, reject) => {
    let settled = false
    let child
    try {
      child = spawn(command, [dir], { detached: true, stdio: 'ignore' })
    } catch (error) {
      reject(error)
      return
    }
    child.once('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolve()
    })
  })
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return (unit === 0 ? String(value) : value.toFixed(1)) + ' ' + units[unit]
}

/** Tool parameters arrive as a shorthand; the registry forwards them verbatim. */
function toJsonSchema(parameters) {
  if (!parameters || typeof parameters !== 'object') return undefined
  const properties = {}
  const required = []
  for (const [field, spec] of Object.entries(parameters)) {
    const { required: isRequired, ...rest } = spec
    properties[field] = rest
    if (isRequired === true) required.push(field)
  }
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false }
}

/** The live Session behind a tool call, whichever shape the execution carries. */
function executionSession(exec) {
  for (const candidate of [exec?.session, exec?.agent?.session, exec?.context?.session]) {
    if (candidate && typeof candidate === 'object') return candidate
  }
  return null
}

function sessionIdOf(session) {
  if (!session) return null
  if (typeof session.id === 'string' && session.id !== '') return session.id
  if (session.header && typeof session.header.id === 'string' && session.header.id !== '') return session.header.id
  return null
}

function sessionRoot(session) {
  const cwd = session && session.header ? session.header.cwd : undefined
  if (typeof cwd !== 'string' || cwd === '') return null
  return path.resolve(cwd)
}

export function apply(ctx, rawConfig) {
  reconcileTrash({ logger: ctx.logger })
  const config = readConfig(rawConfig)
  // Tests pass their own opener so a route test never opens a real window.
  const openTrashFolder = typeof rawConfig?.openTrash === 'function' ? rawConfig.openTrash : revealFolder
  /** Sessions whose baseline this process already claimed. */
  const captured = new Set()

  const captureFor = async (session) => {
    const sessionId = sessionIdOf(session)
    const root = sessionRoot(session)
    if (sessionId === null || !isSafeSessionId(sessionId) || root === null) return
    if (hasBaseline(sessionId)) return
    try {
      const snapshot = await captureBaseline(root, { maxEntries: config.maxEntries, budgetMs: config.budgetMs })
      writeBaseline(sessionId, { ...snapshot, sessionId })
    } catch (error) {
      ctx.logger?.warn?.('session-tidy: baseline for ' + sessionId + ' failed: ' + diagnostic(error))
    }
  }

  // Baselines are taken when a turn starts, before that turn's tools can write.
  ctx.on('session/event', (session, event) => {
    if (!session || event?.type !== 'turn/start') return
    const sessionId = sessionIdOf(session)
    if (sessionId === null || !isSafeSessionId(sessionId) || captured.has(sessionId)) return
    captured.add(sessionId)
    void captureFor(session)
  })

  ctx.effect(() => () => {
    captured.clear()
  })

  // Sweep expired trash once the host has settled.
  const incompleteSweepWarning = (count) => 'trash sweep incomplete for ' + count + ' batch(es)'
  let recentSweep = null
  const runSweep = () => {
    try {
      const swept = sweepTrash({ logger: ctx.logger })
      recentSweep = swept.policyError
        ? { status: 'policy-unavailable' }
        : swept.blocked ? { status: swept.blocked }
          : swept.failed.length > 0 ? { status: 'incomplete', count: swept.failed.length } : null
      if (swept.policyError) {
        ctx.logger?.warn?.('session-tidy: ' + sweepNotice(recentSweep) + ' ' + diagnosticText(swept.policyError))
      }
      if (swept.dropped.length > 0) {
        ctx.logger?.info?.('session-tidy: dropped ' + swept.dropped.length + ' expired trash batch(es)')
      }
      if (swept.failed.length > 0) {
        ctx.logger?.warn?.('session-tidy: ' + incompleteSweepWarning(swept.failed.length))
      }
      return swept.dropped.length
    } catch {
      recentSweep = { status: 'failed' }
      ctx.logger?.warn?.('session-tidy: trash sweep failed')
      return null
    }
  }
  const sweepTimer = setTimeout(runSweep, 3000)
  if (typeof sweepTimer.unref === 'function') sweepTimer.unref()
  ctx.effect(() => () => clearTimeout(sweepTimer))

  const plan = async (sessionId, session) => {
    const { root, baseline, startedAt, startSource } = await resolveSessionMetadata(ctx, sessionId, session)
    if (root === null) throw new Error('this session has no known working directory')
    const start = { ms: startedAt, source: startSource }
    const current = await captureBaseline(root, { maxEntries: config.maxEntries, budgetMs: config.budgetMs })
    const truncated = current.truncated
    const startInfo = { startedAt: start.ms === null ? null : new Date(start.ms).toISOString(), startSource: start.source }

    if (baseline === null) {
      // No snapshot at all: the session's own start time is the only anchor left.
      const approximate = start.ms === null ? [] : candidatesInWindow(current, start.ms, Number.POSITIVE_INFINITY)
      return { sessionId, root, baseline: null, added: [], modified: [], approximate, removed: 0, truncated, ...startInfo }
    }

    const diff = diffSnapshots(baseline, current)
    const capturedAtMs = Date.parse(baseline.capturedAt)
    const seen = new Set([...diff.added, ...diff.modified].map((file) => file.path))
    // A snapshot taken long after the session started already contains what the
    // session wrote before it, so the diff can never report those files. Their
    // mtime still can, and the window ends where the snapshot was taken.
    const late = start.ms !== null
      && Number.isFinite(capturedAtMs)
      && capturedAtMs - start.ms > 60_000
    const approximate = late ? candidatesInWindow(current, start.ms, capturedAtMs, seen) : []
    return {
      sessionId,
      root,
      baseline: { capturedAt: baseline.capturedAt, fileCount: baseline.fileCount, truncated: baseline.truncated === true },
      added: diff.added,
      modified: diff.modified,
      approximate,
      removed: diff.removed,
      truncated,
      capturedDelayMs: Number.isFinite(capturedAtMs) ? capturedAtMs - start.ms : null,
      ...startInfo,
    }
  }

  const renderListing = (result) => {
    const approximate = result.approximate || []
    const lines = ['session: ' + result.sessionId]
    if (result.baseline === null) {
      lines.push('baseline captured: never')
      lines.push('session started: ' + (result.startedAt || 'unknown') + (result.startSource ? ' (from the ' + result.startSource + ')' : ''))
      if (approximate.length === 0) {
        lines.push('created: 0, changed: 0, before-snapshot: 0')
        lines.push(result.startedAt === null
          ? 'No baseline exists and the session start could not be dated, so its produced files cannot be identified here. Fall back to git status --porcelain and say that this is the fallback.'
          : 'No baseline exists and no file is newer than the session start, so there is nothing to clean up from this session.')
        return lines.join('\n')
      }
      lines.push('created: 0, changed: 0, before-snapshot: ' + approximate.length + ', ' + formatBytes(approximate.reduce((total, file) => total + (file.size || 0), 0)))
      lines.push('The plugin was loaded after this session started, so no snapshot was taken before the session wrote. The ? entries below are a time-based approximation: every file touched since ' + result.startedAt + '. A file that existed before the session but was edited during it looks the same as one the session created.')
    } else {
      const bytes = [...result.added, ...result.modified].reduce((total, file) => total + (file.size || 0), 0)
      lines.push('baseline captured: ' + result.baseline.capturedAt)
      if (result.startedAt) lines.push('session started: ' + result.startedAt)
      lines.push('created: ' + result.added.length + ', changed: ' + result.modified.length
        + (approximate.length > 0 ? ', before-snapshot: ' + approximate.length : '')
        + ', ' + formatBytes(bytes) + (result.removed > 0 ? ', removed: ' + result.removed : ''))
      if (approximate.length > 0) {
        const minutes = Math.round((result.capturedDelayMs || 0) / 60000)
        lines.push('The baseline was taken about ' + minutes + ' minute(s) after the session started, so it already contained what the session wrote before that. The ? entries below predate the snapshot and come from their mtime instead; a file that existed before the session but was edited during it looks the same as one the session created.')
      }
    }
    if (result.truncated || (result.baseline && result.baseline.truncated)) lines.push('warning: the walk hit its budget; this list may be incomplete')
    for (const file of result.added.slice(0, 200)) lines.push('+ ' + toolPath(file.path) + ' (' + file.size + ' bytes)')
    for (const file of result.modified.slice(0, 200)) lines.push('~ ' + toolPath(file.path) + ' (' + file.size + ' bytes)')
    for (const file of approximate.slice(0, 200)) lines.push('? ' + toolPath(file.path) + ' (' + file.size + ' bytes, modified ' + new Date(file.mtimeMs).toISOString() + ')')
    const total = result.added.length + result.modified.length + approximate.length
    if (total > 400) lines.push('(the list is cut at 400 entries; narrow the workspace or clean up in batches)')
    return lines.join('\n')
  }

  const toolPath = (relative) => displayRelativePath(process.platform === 'win32' ? relative.replaceAll('\\', '/') : relative) ?? '（路径未显示）'
  const itemLine = (tag, file) => '  ' + tag + ': ' + toolPath(file.path) + '（' + diagnosticText(file.error) + '）'
  const unlistedLine = (relative) => '  refused: ' + toolPath(relative) + ' (not listed) 未列入本会话清单'
  const transferStatus = (count, problems, pending) => pending
    ? (count ? '已确认转移 ' + count + ' 项，回收站清单待核实。' : '没有确认转移的文件，回收站清单待核实。') + verifyCopies
    : count ? (problems ? '部分成功' : '全部成功') + '，已转移 ' + count + ' 项。' : '本次未转移文件。'

  ctx.inject(['tools'], (sub) => {
    sub.effect(() => sub.tools.register({
      name: 'cleanup_files',
      description:
        'List or clean up the files one session of this workbench produced, using this plugin\'s own baseline snapshot. mode "list" reports the files the session created or changed since its baseline was taken at the first turn; a session whose baseline is missing or was taken late also reports entries marked ?, which come from the session start time instead and are approximations. mode "purge" moves the given paths into a recoverable trash batch (never deletes them at purge time); mode "restore" puts previously purged paths back; mode "trash" reports what the trash holds and the retention policy. Trash batches expire by age and by total size (30 days / 1 GiB by default, configurable, the newest batch is always kept). Only paths which mode "list" reported for the same session can be purged. Symbolic links are listed but never moved.',
      parameters: toJsonSchema({
        mode: { type: 'string', required: false, description: '"list" (default), "purge", "restore", or "trash".' },
        paths: {
          type: 'array',
          required: false,
          items: { type: 'string' },
          description: 'For "purge" and "restore": workspace-relative paths, forward slashes, exactly as mode "list" reported them.',
        },
        sessionId: { type: 'string', required: false, description: 'The session id; defaults to the session that called the tool.' },
      }),
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value ?? '') }],
      },
      async execute(toolArgs, exec) {
        const args = toolArgs || {}
        const session = executionSession(exec)
        const sessionId = typeof args.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : sessionIdOf(session)
        if (sessionId === null) throw new Error('no session id: pass sessionId explicitly')
        if (!isSafeSessionId(sessionId)) throw new Error('invalid session id: it must be a single safe name segment')
        try {
          return await executeCleanup(args, session, sessionId)
        } catch (error) {
          return 'error: ' + diagnosticText(error, '操作结果无法确认，请先核对文件与清单')
        }
      },
    }))
  })

  async function executeCleanup(args, session, sessionId) {
    const mode = typeof args.mode === 'string' && args.mode !== '' ? args.mode : 'list'

    if (mode === 'trash') {
      const trash = trashSummary()
      const lines = ['trash: ' + trashStatsText(trash, formatBytes)]
      try {
        const policy = readRetention()
        lines.push('retention: 保留天数 ' + (policy.maxDays ? policy.maxDays + ' 天' : '不限')
          + '，容量上限 ' + (policy.maxBytes ? formatBytes(policy.maxBytes) : '不限'))
        if (trash.eligibleBytes > policy.maxBytes && policy.maxBytes > 0) {
          lines.push('计入上限的容量已超出 ' + formatBytes(trash.eligibleBytes - policy.maxBytes) + '，最新有效批次受保护。')
        }
      } catch (error) {
        lines.push('retention: 无法读取保留策略，自动清退已暂停（' + diagnosticText(error, '配置文件无法读取') + '）。')
      }
      if (recentSweep) lines.push(sweepNotice(recentSweep))
      return lines.join('\n')
    }

    const toolLookupKey = (relative) => {
      const normalized = process.platform === 'win32' ? relative.replaceAll('\\', '/') : relative
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized
    }
    const partitionPaths = (rawPaths) => {
      const stringPaths = []
      let invalidCount = 0
      for (const item of Array.isArray(rawPaths) ? rawPaths : []) {
        if (typeof item === 'string' && item !== '') stringPaths.push(item)
        else invalidCount += 1
      }
      return { stringPaths, invalidCount }
    }
    const result = await plan(sessionId, session)
    if (mode === 'restore') {
      const { stringPaths, invalidCount } = partitionPaths(args.paths)
      const paths = dedupePaths(stringPaths)
      if (paths.length === 0) {
        return invalidCount > 0 ? 'restore: 所选路径须为非空字符串，已拒绝。' : 'restore: 未指定恢复路径'
      }
      const outcome = restoreFromTrash({ root: result.root, paths, logger: ctx.logger })
      const header = outcome.pending
        ? (outcome.restored.length === 0
          ? 'restore: transfer awaiting verification'
          : 'moved back (trash manifest awaiting verification): ' + outcome.restored.length)
        : 'restored: ' + outcome.restored.length
      return [
        header,
        transferStatus(outcome.restored.length, outcome.failed.length + invalidCount, outcome.pending),
        ...outcome.restored.map((file) => '  back: ' + toolPath(file.path) + ' → '
          + toolPath(path.relative(result.root, file.to).split(path.sep).join('/'))),
        ...outcome.failed.map((file) => itemLine('failed', file)),
        ...(invalidCount > 0 ? ['  failed: （路径未显示）（需要规范的工作区相对路径，已拒绝移动）'] : []),
      ].join('\n')
    }

    if (mode !== 'purge') return renderListing(result)

    // Never trim whitespace or coerce non-strings before matching against the
    // listing: a name with leading/trailing spaces is a distinct file. On win32
    // separators and case are folded so variants deduplicate; the listing
    // spelling is still the only path that may be moved.
    const { stringPaths, invalidCount } = partitionPaths(args.paths)
    const requested = dedupePaths(stringPaths)
    if (requested.length === 0 && invalidCount === 0) return 'purge: 未指定清理路径'
    const listedByKey = new Map()
    for (const file of [...result.added, ...result.modified, ...(result.approximate || [])]) {
      const key = toolLookupKey(file.path)
      if (!listedByKey.has(key)) listedByKey.set(key, file.path)
    }
    const selected = []
    const selectedSet = new Set()
    const unknown = []
    const unknownSeen = new Set()
    for (const relative of requested) {
      const key = toolLookupKey(relative)
      const real = listedByKey.get(key)
      if (real !== undefined) {
        if (!selectedSet.has(real)) {
          selectedSet.add(real)
          selected.push(real)
        }
      } else if (!unknownSeen.has(key)) {
        unknownSeen.add(key)
        unknown.push(relative)
      }
    }
    if (selected.length === 0) {
      return [
        'purge: 所选路径均未列入本会话清单，全部拒绝。',
        ...unknown.map(unlistedLine),
        ...(invalidCount > 0 ? ['  refused: （路径未显示） (not listed) 未列入本会话清单'] : []),
      ].join('\n')
    }
    const outcome = moveToTrash({ root: result.root, sessionId, paths: selected, note: 'agent tool', logger: ctx.logger })
    const lines = []
    if (outcome.moved.length === 0) {
      lines.push(outcome.pending ? 'purge: transfer awaiting verification' : 'moved into trash: 0')
    } else {
      const bytes = outcome.moved.reduce((total, file) => total + file.size, 0)
      lines.push('moved into trash: ' + outcome.moved.length + ' (' + formatBytes(bytes) + ')')
      if (outcome.pending) lines.push('warning: trash manifest awaiting verification')
    }
    lines.push(transferStatus(outcome.moved.length, outcome.refused.length + outcome.failed.length + unknown.length + invalidCount, outcome.pending))
    for (const file of outcome.moved) lines.push('  moved: ' + toolPath(file.path))
    if (outcome.manifest && !outcome.failed.some((file) => file.error === 'trash manifest update is awaiting verification')) {
      lines.push('需要时可用 cleanup_files 的 restore 模式及已移入的路径恢复。')
    }
    if (outcome.manifest) {
      const dropped = runSweep()
      if (dropped > 0) lines.push('自动清退已处理 ' + dropped + ' 批。')
      if (recentSweep) lines.push('warning: ' + sweepNotice(recentSweep))
    }
    for (const file of outcome.refused) lines.push(itemLine('refused', file))
    for (const file of outcome.failed) lines.push(itemLine('failed', file))
    for (const relative of unknown) lines.push(unlistedLine(relative))
    if (invalidCount > 0) lines.push('  refused: （路径未显示） (not listed) 未列入本会话清单')
    return lines.join('\n')
  }

  ctx.effect(() => () => {
    /* Nothing to tear down: the tool rides the injected context above. */
  })

  // --- settings API ---------------------------------------------------------
  //
  // The Settings page in the browser cannot read or write files, so the two
  // retention numbers travel through one small route pair. Admission is the
  // harness's own: the Connection service answers per request, and the
  // same-origin fallback below covers a composition without it.
  const API_BASE = '/plugins/dsh-session-tidy'

  const headerValue = (req, name) => {
    const headers = req && req.headers
    if (!headers || typeof headers !== 'object') return undefined
    const value = headers[name]
    return typeof value === 'string' ? value : Array.isArray(value) ? value[0] : undefined
  }

  /** Reject a browser-shaped request that is not same-origin ours. */
  const fallbackRejection = (req) => {
    if (headerValue(req, 'sec-fetch-site') === 'cross-site') return 403
    const host = headerValue(req, 'host')
    if (host === undefined || host === '') return 403
    const origin = headerValue(req, 'origin')
    if (origin !== undefined) {
      try {
        if (new URL(origin).host !== host) return 403
      } catch {
        return 403
      }
    }
    const hostname = host.replace(/:\d+$/, '').toLowerCase()
    const loopback = hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname)
    if (!loopback) return 403
    return undefined
  }

  const rejectionFor = (req) => {
    try {
      const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
      if (connection && typeof connection.requestRejection === 'function') return connection.requestRejection(req)
    } catch {
      /* fall through to the local fence */
    }
    return fallbackRejection(req)
  }

  const sendJSON = (res, status, body) => {
    if (res.writableEnded || res.headersSent) return
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-length': Buffer.byteLength(text),
    })
    res.end(text)
  }

  const readJsonBody = (req) => new Promise((resolve, reject) => {
    if (req.method !== 'POST') {
      reject(Object.assign(new Error('POST required'), { status: 405 }))
      return
    }
    if (headerValue(req, 'content-type')?.toLowerCase().startsWith('application/json') !== true) {
      reject(Object.assign(new Error('application/json required'), { status: 415 }))
      return
    }
    const chunks = []
    let size = 0
    let settled = false
    let oversized = false
    let drained = 0
    const MAX_DRAIN_BYTES = 16 * 1024 * 1024
    const MAX_DRAIN_MS = 10_000
    let drainTimer = null
    const clearDrainTimer = () => {
      if (!drainTimer) return
      clearTimeout(drainTimer)
      drainTimer = null
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    req.on('data', (chunk) => {
      if (oversized) {
        drained += chunk.length
        if (drained > MAX_DRAIN_BYTES && !req.destroyed) req.destroy()
        return
      }
      size += chunk.length
      if (size > 64 * 1024) {
        oversized = true
        finish(reject, Object.assign(new Error('body too large'), { status: 413 }))
        if (typeof req.resume === 'function') req.resume()
        drainTimer = setTimeout(() => {
          drainTimer = null
          if (!req.complete && !req.destroyed) req.destroy()
        }, MAX_DRAIN_MS)
        if (typeof drainTimer.unref === 'function') drainTimer.unref()
        req.once('end', clearDrainTimer)
        req.once('close', clearDrainTimer)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      clearDrainTimer()
      if (settled || oversized) return
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish(reject, Object.assign(new Error('body is not JSON'), { status: 400 }))
          return
        }
        finish(resolve, parsed)
      } catch {
        finish(reject, Object.assign(new Error('body is not JSON'), { status: 400 }))
      }
    })
    req.on('error', (error) => {
      clearDrainTimer()
      finish(reject, error)
    })
  })

  const retentionView = (policy) => {
    const trash = trashSummary()
    return { policy, defaults: DEFAULT_RETENTION, trash, file: 'config.json', sweep: recentSweep }
  }

  const preferencesView = () => ({
    preferences: readPreferences(),
    defaults: DEFAULT_PREFERENCES,
    file: 'config.json',
  })

  /** One host service, or undefined when this composition does not mount it. */
  const service = (name) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  const analyzer = createAnalyzer(ctx)

  ctx.inject(['webServer'], (sub) => {
    const web = (typeof sub.get === 'function' ? sub.get('webServer') : undefined) ?? sub.webServer
    if (!web || typeof web.register !== 'function') {
      ctx.logger?.warn?.('session-tidy: no webServer, the retention route is unavailable')
      return
    }
    const route = (path, fn) => sub.effect(() => web.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        const rejection = rejectionFor(req)
        if (rejection !== undefined) {
          if (!res.writableEnded && !res.headersSent) {
            res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          }
          return
        }
        try {
          await fn(req, res)
        } catch (error) {
          const reason = diagnostic(error)
          sendJSON(res, reason !== 'operation failed' && error?.status || 500, { error: reason })
        }
      },
    }), 'session-tidy: ' + path)

    route(API_BASE + '/sessions', async (req, res) => {
      const url = new URL(String(req.url || ''), 'http://127.0.0.1')
      const requested = url.searchParams.get('archive')
      const archive = requested === null || requested === '' ? 'unarchived' : requested
      if (!ARCHIVE_MODES.includes(archive)) {
        sendJSON(res, 400, { error: 'archive must be unarchived, archived or all' })
        return
      }
      // Optional metadata search: the host matches the whole archive scope
      // (title, cwd, sessionId; trimmed, case-insensitive substring) before
      // taking the newest 100 matching rows. `total` is the full match count,
      // so the client can show the scope and how many rows were left out.
      const q = String(url.searchParams.get('q') || '')
      const page = listSessionsPage(ctx, { archive, q, limit: 100 })
      sendJSON(res, 200, { sessions: page.sessions, hasMore: page.hasMore, total: page.total })
    })

    // The detail panel names its target with the sidebar's title. This is a
    // metadata-only read for one id: it works without opening the session list
    // (whose 100-row limit could hide the target) and never walks the session
    // folders or reads a conversation log.
    route(API_BASE + '/session-title', async (req, res) => {
      const url = new URL(String(req.url || ''), 'http://127.0.0.1')
      const sessionId = String(url.searchParams.get('id') || '').trim()
      if (sessionId === '') {
        sendJSON(res, 400, { error: 'id is required' })
        return
      }
      sendJSON(res, 200, await resolveSessionTitle(ctx, sessionId))
    })

    // Starts the analysis and returns at once: the model call can take a while,
    // and the panel polls /analysis until the job settles.
    route(API_BASE + '/analyze', async (req, res) => {
      const body = await readJsonBody(req)
      sendJSON(res, 200, analyzer.start({ sessionId: body.sessionId, note: typeof body.note === 'string' ? body.note : '' }))
    })

    route(API_BASE + '/analysis', async (req, res) => {
      const url = new URL(String(req.url || ''), 'http://127.0.0.1')
      const job = analyzer.get(url.searchParams.get('id') || '')
      if (!job) {
        sendJSON(res, 404, { error: 'no such analysis' })
        return
      }
      if (job.result) {
        const { rules, ...result } = job.result
        sendJSON(res, 200, { ...job, result: { ...result, rules: { source: rules.source } } })
        return
      }
      sendJSON(res, 200, job)
    })

    route(API_BASE + '/analysis/cancel', async (req, res) => {
      const body = await readJsonBody(req)
      sendJSON(res, 200, analyzer.cancel(body.analysisId))
    })

    route(API_BASE + '/purge', async (req, res) => {
      const body = await readJsonBody(req)
      sendJSON(res, 200, analyzer.purge({ analysisId: body.analysisId, paths: body.paths, digest: body.digest }))
    })

    // Read-only trash batch listing for the restore browser. It never sweeps,
    // reconciles, or creates the trash directory.
    route(API_BASE + '/trash-batches', async (req, res) => {
      if (req.method !== 'GET') {
        sendJSON(res, 405, { error: 'GET required' })
        return
      }
      const inventory = listRestorableBatches()
      if (inventory.available === false) {
        sendJSON(res, 500, { error: diagnostic(inventory.error) })
        return
      }
      sendJSON(res, 200, { batches: inventory.batches, summary: inventory.summary })
    })

    // Restore an exact selection from one explicitly named batch. The body is
    // validated before touching the trash, and receipts expose only whitelisted
    // fields and diagnostics.
    route(API_BASE + '/restore', async (req, res) => {
      const body = await readJsonBody(req)
      const receipt = restoreTrashBatch({
        batchId: body.batchId,
        root: body.root,
        paths: body.paths,
        logger: ctx.logger,
      })
      sendJSON(res, 200, {
        batchId: receipt.batchId,
        restored: receipt.restored.map(({ path: p, to }) => ({ path: p, to })),
        failed: receipt.failed.map(({ path: p, error }) => ({ path: p, error: diagnostic(error) })),
        pending: Boolean(receipt.pending),
      })
    })

    // Permanently delete exact copies from one explicitly named batch. The
    // request is validated against the listed revision before any unlink, and
    // the receipt exposes only whitelisted fields and diagnostics.
    route(API_BASE + '/trash-delete', async (req, res) => {
      const body = await readJsonBody(req)
      const receipt = deleteTrashBatch({
        batchId: body.batchId,
        root: body.root,
        paths: body.paths,
        revision: body.revision,
        logger: ctx.logger,
      })
      sendJSON(res, 200, {
        batchId: receipt.batchId,
        deleted: receipt.deleted.map(({ path: p, size }) => ({ path: p, size })),
        failed: receipt.failed.map(({ path: p, error }) => ({ path: p, error: diagnostic(error) })),
        pending: receipt.pending.map(({ path: p, error }) => ({ path: p, error: diagnostic(error) })),
        freedBytes: receipt.freedBytes,
      })
    })

    route(API_BASE + '/retention', async (req, res) => {
      if (req.method === 'GET' || req.method === 'HEAD') {
        const url = new URL(String(req.url || ''), 'http://127.0.0.1')
        const policy = readRetention()
        sendJSON(res, 200, url.searchParams.get('policyOnly') === '1' ? { policy } : retentionView(policy))
        return
      }
      const body = await readJsonBody(req)
      let policy
      try {
        policy = writeRetention({ maxDays: body.maxDays, maxBytes: body.maxBytes })
      } catch (error) {
        sendJSON(res, error instanceof RangeError ? 400 : 500, { error: diagnostic(error) })
        return
      }
      sendJSON(res, 200, { saved: true, ...retentionView(policy) })
    })

    // Panel and analysis preferences share config.json with the trash policy,
    // so one writer per section and each keeps the other sections intact.
    route(API_BASE + '/preferences', async (req, res) => {
      if (req.method === 'GET' || req.method === 'HEAD') {
        sendJSON(res, 200, preferencesView())
        return
      }
      const body = await readJsonBody(req)
      try {
        writePreferences({
          autoAnalyze: body.autoAnalyze,
          modelMode: body.modelMode,
          provider: body.provider,
          model: body.model,
          strategy: body.strategy,
        })
      } catch (error) {
        sendJSON(res, error instanceof TypeError || error instanceof RangeError ? 400 : 500, { error: diagnostic(error) })
        return
      }
      sendJSON(res, 200, { saved: true, ...preferencesView() })
    })

    // The settings page cannot reach the host llm service, so the live model
    // directory is mirrored here. It is read-only and reports per-provider errors.
    route(API_BASE + '/models', async (_req, res) => {
      sendJSON(res, 200, await readModelCatalog(service('llm')))
    })
    // Open the plugin's own trash root. No path comes from the request: the
    // browser can ask for this one folder and nothing else.
    route(API_BASE + '/reveal-trash', async (req, res) => {
      await readJsonBody(req)
      try {
        const dir = trashRoot()
        await openTrashFolder(dir)
        sendJSON(res, 200, { opened: true })
      } catch (error) {
        sendJSON(res, 500, { error: diagnostic(error) })
      }
    })
  })
}
