// dsh-session-tidy — Analysis half.
//
// One analysis answers "what did this session produce, and what should happen to
// each file", without touching any conversation: the candidate set comes from the
// existing baseline ledger, the cheap half is decided by the workspace's own
// rules, and only the ambiguous rest is sent to the model through the host llm
// service. The model call uses a synthetic session id and writes no session
// event, so nothing enters that conversation's context.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { candidatesInWindow, captureBaseline, diffSnapshots } from './ledger.js'
import { dedupePaths, dshHome, hasBaseline, isSafeSessionId, moveToTrash, readBaseline } from './trash.js'
import { checkFixedRoute, readPreferences } from './preferences.js'
import { diagnostic } from './diagnostics.js'

const MAX_ENTRIES = 4000
const MAX_LLM_ENTRIES = 200
const REVIEW_SESSION_ID = 'cleanup-review'
// A baseline is only "late" when it was taken well after the session started:
// the plugin takes it on the first turn, which can legitimately follow session
// creation by a minute or two. Treating that gap as late would list every file
// the workspace already had.
const LATE_BASELINE_MS = 5 * 60 * 1000

const SYSTEM = [
  'You triage files a coding session produced in its workspace.',
  'Rules: keep = deliverable, long-term asset, or still referenced; purge = scratch, cache, build output, a superseded intermediate, or a duplicate; unsure = you cannot tell from the path and metadata alone.',
  'Judge only from the given path, size, age, rule hint and — when present — the attached session transcript excerpt. Never invent a path or an id.',
  'Answer with JSON only: {"items":[{"id":"<id>","verdict":"purge|keep|unsure","reason":"<short reason>"}],"note":"<overall advice>"}',
  'Write reasons and the note in the language of the request.',
].join('\n')

function toPosix(value) {
  return String(value).replace(/\\/g, '/')
}

/** Minimal glob: ** only crosses folders as a whole segment; * and ? stay inside one segment. */
export function matchGlob(pattern, relative) {
  if (typeof pattern !== 'string') return false
  const source = toPosix(pattern).trim()
  if (source === '') return false
  const segments = []
  for (const segment of source.split('/')) {
    if (segment === '**' && segments[segments.length - 1] === '**') continue
    segments.push(segment)
  }
  let regex = ''
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    const last = index === segments.length - 1
    const previous = index > 0 ? segments[index - 1] : null
    // A `**` segment matches zero or more complete segments; inside a segment
    // its stars are ordinary `*` wildcards and never cross a slash.
    if (segment === '**') {
      if (last) {
        regex += index === 0 ? '.*' : '/.*'
      } else {
        regex += index === 0 ? '(?:[^/]+/)*' : '/(?:[^/]+/)*'
      }
      continue
    }
    if (index > 0 && previous !== '**') regex += '/'
    for (let position = 0; position < segment.length; position += 1) {
      const char = segment[position]
      if (char === '*') {
        regex += '[^/]*'
        while (segment[position + 1] === '*') position += 1
      } else if (char === '?') {
        regex += '[^/]'
      } else {
        regex += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
      }
    }
  }
  const flags = process.platform === 'win32' ? 'i' : ''
  try {
    return new RegExp('^' + regex + '$', flags).test(toPosix(relative))
  } catch {
    return false
  }
}

/** The workspace's own keep/purge globs, when it declares them. */
export function readRules(root) {
  const file = path.join(root, '.dsh', 'cleanup.json')
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const list = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '') : [])
    return { source: 'cleanup.json', file, keep: list(parsed.keep), purge: list(parsed.purge) }
  } catch {
    return { source: 'structural', file, keep: [], purge: [] }
  }
}

const SCRATCH_SEGMENTS = new Set(['_tmp', 'tmp', 'temp', '.tmp', 'cache', '.cache', 'build', 'dist', 'out', 'target', '__pycache__', 'node_modules'])
// Root-level long-term documents: exact names, no substring or nested matches.
const ROOT_DOCUMENT_STEMS = ['readme', 'license', 'changelog', 'decisions']
const ROOT_DOCUMENT_EXTENSIONS = ['', '.md', '.txt', '.rst']
const ROOT_AGENT_DOCUMENTS = new Set(['agent.md', 'agents.md'])
const ROOT_PACKAGE_MANIFEST = 'package.json'

function isRootDocument(posix) {
  if (posix.includes('/')) return false
  const name = posix.toLowerCase()
  if (name === ROOT_PACKAGE_MANIFEST || ROOT_AGENT_DOCUMENTS.has(name)) return true
  return ROOT_DOCUMENT_STEMS.some((stem) => ROOT_DOCUMENT_EXTENSIONS.some((extension) => name === stem + extension))
}

/** The half of the decision that needs no model. */
export function classifyByRule(relative, size, rules) {
  const posix = toPosix(relative)
  for (const pattern of rules.keep) {
    if (matchGlob(pattern, posix)) return { verdict: 'keep', reason: '命中工作区规则 keep：' + pattern }
  }
  for (const pattern of rules.purge) {
    if (matchGlob(pattern, posix)) return { verdict: 'purge', reason: '命中工作区规则 purge：' + pattern }
  }
  const segments = posix.toLowerCase().split('/')
  const scratch = segments.slice(0, -1).find((segment) => SCRATCH_SEGMENTS.has(segment))
  if (scratch) return { verdict: 'purge', reason: '落在临时/产物目录 ' + scratch + '/' }
  if (/\.(log|bak|tmp|temp|swp|dmp)$/i.test(posix)) return { verdict: 'purge', reason: '临时、日志或备份类文件' }
  if (isRootDocument(posix)) {
    return { verdict: 'keep', reason: '根目录长期文档或工程清单' }
  }
  return { verdict: 'unsure', reason: '规则没有覆盖，需要模型判断' }
}

function sessionIdVariants(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return []
  const alt = sessionId.startsWith('session-') ? sessionId.slice('session-'.length) : 'session-' + sessionId
  return alt !== '' && alt !== sessionId ? [sessionId, alt] : [sessionId]
}

function nonEmptyPath(value) {
  return typeof value === 'string' && value.trim() !== '' ? path.resolve(value) : null
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value > 1e11 ? value : value * 1000
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function firstEpochMs(values) {
  for (const value of values) {
    const ms = toEpochMs(value)
    if (ms !== null) return ms
  }
  return null
}

function readProjCacheRecord(ctx, sessionId) {
  try {
    const table = optionalService(ctx, 'storageDomain')?.get?.('session_projcache')?.table?.('sessions')
    if (!table) return null
    const variants = sessionIdVariants(sessionId)
    if (typeof table.get === 'function') {
      for (const variant of variants) {
        const record = table.get(variant)
        if (record) return record
      }
    }
    if (typeof table.entries === 'function') {
      const wanted = new Set(variants)
      for (const [key, value] of table.entries()) {
        if (wanted.has(String(key))) return value
      }
    }
  } catch {
    /* projection cache absent or unreadable */
  }
  return null
}

async function readPersistedHeader(ctx, sessionId) {
  const persistence = optionalService(ctx, 'sessionPersistence')
  if (!persistence || typeof persistence.stat !== 'function') return null
  for (const variant of sessionIdVariants(sessionId)) {
    try {
      const snapshot = await persistence.stat(variant)
      const header = snapshot && snapshot.header
      if (header && (header.id === undefined || header.id === variant || header.id === sessionId)) {
        return header
      }
    } catch {
      /* missing or unreadable stored header */
    }
  }
  return null
}

function sessionLogFolderStartedAt(sessionId) {
  const safeVariants = sessionIdVariants(sessionId).filter((variant) => isSafeSessionId(variant))
  if (safeVariants.length === 0) return null
  let best = null
  for (const slug of sessionSlugDirs()) {
    for (const variant of safeVariants) {
      try {
        const stat = fs.statSync(path.join(slug, variant))
        const ms = stat.birthtimeMs > 1e11 ? stat.birthtimeMs : stat.ctimeMs
        if (Number.isFinite(ms) && ms > 1e11 && (best === null || ms < best)) best = ms
      } catch {
        /* not this slug */
      }
    }
  }
  return best
}

/**
 * Resolve one session's workspace root and start time using metadata only
 * (never opens or reads conversation logs): live session -> baseline ->
 * projection cache -> persisted session header -> workspace registry ->
 * session log folder timestamp.
 */
export async function resolveSessionMetadata(ctx, sessionId, liveSession = undefined) {
  const variants = sessionIdVariants(sessionId)
  let live = liveSession ?? undefined
  if (!live) {
    try {
      const sessions = optionalService(ctx, 'sessions')
      if (sessions && typeof sessions.get === 'function') {
        for (const variant of variants) {
          live = sessions.get(variant)
          if (live) break
        }
      }
    } catch {
      live = undefined
    }
  }

  const baseline = readBaseline(sessionId)
  const proj = readProjCacheRecord(ctx, sessionId)

  let root = nonEmptyPath(live?.header?.cwd)
    ?? nonEmptyPath(baseline?.root)
    ?? nonEmptyPath(proj?.identity?.cwd)

  let startedAt = firstEpochMs([live?.header?.createdAt, live?.createdAt, live?.header?.startedAt, live?.header?.time])
  let startSource = startedAt !== null ? 'session header' : null
  if (startedAt === null) {
    const cachedStart = toEpochMs(proj?.identity?.createdAt)
    if (cachedStart !== null) {
      startedAt = cachedStart
      startSource = 'projection cache'
    }
  }

  if (root === null || startedAt === null) {
    const persisted = await readPersistedHeader(ctx, sessionId)
    if (root === null) root = nonEmptyPath(persisted?.cwd)
    if (startedAt === null) {
      const persistedStart = firstEpochMs([persisted?.createdAt, persisted?.startedAt, persisted?.time])
      if (persistedStart !== null) {
        startedAt = persistedStart
        startSource = 'session header'
      }
    }
  }

  if (root === null) {
    try {
      const registry = optionalService(ctx, 'workspaceRegistry')
      const wanted = new Set(variants)
      for (const workspace of (registry && typeof registry.list === 'function' ? registry.list() : []) || []) {
        const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
        if (!ids.some((id) => wanted.has(String(id)))) continue
        const dir = nonEmptyPath(workspace?.path) ?? nonEmptyPath(workspace?.dir)
        if (dir !== null) {
          root = dir
          break
        }
      }
    } catch {
      /* registry absent */
    }
  }

  if (startedAt === null) {
    const folderStart = sessionLogFolderStartedAt(sessionId)
    if (folderStart !== null) {
      startedAt = folderStart
      startSource = 'session log folder'
    }
  }

  return { live, baseline, root, startedAt, startSource }
}

function requireSafeSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') throw Object.assign(new Error('sessionId is required'), { status: 400 })
  if (!isSafeSessionId(sessionId)) throw Object.assign(new Error('sessionId must be a single safe name segment'), { status: 400 })
  return sessionId
}

/** The files this session touched, with their rule verdict, before any model call. */
export async function collectCandidates(ctx, { sessionId, maxEntries = 200_000, budgetMs = 20_000, confirmation }) {
  requireSafeSessionId(sessionId)
  const { baseline, root, startedAt } = await resolveSessionMetadata(ctx, sessionId)
  if (root === null) throw new Error('this session has no known working directory')
  const identities = confirmation ? new Map() : undefined
  const current = await captureBaseline(root, { maxEntries, budgetMs, identities })

  let rows = []
  let approximate = false
  if (baseline === null) {
    approximate = true
    if (Number.isFinite(startedAt)) {
      rows = candidatesInWindow(current, startedAt, Number.POSITIVE_INFINITY).map((file) => ({ ...file, approx: true }))
    }
  } else {
    const diff = diffSnapshots(baseline, current)
    rows = [...diff.added, ...diff.modified].map((file) => ({ ...file, approx: false }))
    const capturedAt = Date.parse(baseline.capturedAt)
    if (Number.isFinite(startedAt) && Number.isFinite(capturedAt) && capturedAt - startedAt > LATE_BASELINE_MS) {
      const seen = new Set(rows.map((file) => file.path))
      rows.push(...candidatesInWindow(current, startedAt, capturedAt, seen).map((file) => ({ ...file, approx: true })))
      approximate = rows.some((file) => file.approx)
    }
  }

  rows.sort((left, right) => left.path.localeCompare(right.path))
  const truncated = rows.length > MAX_ENTRIES || current.truncated
  const visible = rows.slice(0, MAX_ENTRIES)
  const rules = readRules(root)
  const entries = visible.map((file, index) => {
    confirmation?.set(file.path, identities.get(file.path))
    const verdict = classifyByRule(file.path, file.size, rules)
    return {
      id: 'i' + (index + 1),
      path: file.path,
      size: file.size,
      mtimeMs: file.mtimeMs,
      approx: file.approx === true,
      verdict: verdict.verdict,
      reason: verdict.reason,
      by: 'rule',
    }
  })
  return {
    root,
    rules: { source: rules.source, file: rules.file, keep: rules.keep.length, purge: rules.purge.length },
    startedAt: Number.isFinite(startedAt) ? new Date(startedAt).toISOString() : null,
    baselineAt: baseline ? baseline.capturedAt : null,
    approximate,
    truncated,
    entries,
  }
}

function stripFences(text) {
  const trimmed = String(text || '').trim()
  const fenced = trimmed.match(/^\u0060\u0060\u0060(?:json)?\s*([\s\S]*?)\u0060\u0060\u0060$/i)
  if (fenced) return fenced[1].trim()
  return trimmed
}

/** The first balanced {...} in a string, ignoring braces inside strings. */
function firstJsonObject(body) {
  const start = body.indexOf('{')
  if (start === -1) return null
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < body.length; index += 1) {
    const char = body[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return body.slice(start, index + 1)
    }
  }
  return null
}

/** JSON with trailing commas and stray prose is common; try the obvious repairs. */
function tolerantParse(text) {
  try {
    return JSON.parse(text)
  } catch {
    try {
      return JSON.parse(text.replace(/,\s*([}\]])/g, '$1'))
    } catch {
      return null
    }
  }
}

const VERDICT_ALIASES = { purge: 'purge', keep: 'keep', unsure: 'unsure', 清理: 'purge', 保留: 'keep', 待定: 'unsure', delete: 'purge', remove: 'purge', retain: 'keep', ask: 'unsure' }

/**
 * Model answers arrive as prose more often than as JSON. Try the whole body, then
 * the first balanced object, then one object per line, and accept an array root.
 */
export function parseModelJson(text) {
  const body = stripFences(text)
  const seen = []
  const consider = (value) => {
    if (!value || typeof value !== 'object') return
    seen.push(value)
  }

  consider(tolerantParse(body))
  const object = firstJsonObject(body)
  if (object) consider(tolerantParse(object))
  // One object per line: a model that answers in JSONL has no wrapper object.
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim().replace(/,$/, '')
    if (!trimmed.startsWith('{')) continue
    consider(tolerantParse(trimmed))
  }

  const unique = new Map()
  for (const value of seen) unique.set(JSON.stringify(value), value)

  for (const value of unique.values()) {
    if (Array.isArray(value)) return { items: value }
    if (Array.isArray(value.items)) return value
    for (const key of ['decisions', 'verdicts', 'result', 'data']) {
      if (Array.isArray(value[key])) return { ...value, items: value[key] }
    }
    // A bare entry: {"id":"i1","verdict":"keep","reason":"…"}
    if (typeof value.id !== 'undefined' && typeof value.verdict !== 'undefined') return { items: [value] }
  }
  return null
}

/** One item as the model may have spelled it. */
export function normalizeVerdict(value) {
  const key = String(value ?? '').trim().toLowerCase()
  return VERDICT_ALIASES[key] || null
}

/**
 * Which model one analysis should use, and where that choice came from.
 *
 * `fixed` is resolved exactly as configured and is never silently replaced: a
 * route that cannot be routed is reported so the panel can say why the result
 * is rule-only. `follow` is resolved per analysis, because both the session's
 * own selection and the deployment default can change between runs.
 * @returns `{ route, source, requested?, error? }`; route is null when nothing
 *          usable was resolved.
 */
export async function resolveModelRoute(ctx, options = {}) {
  const pick = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')
  const override = options.override
  if (pick(override?.provider) && pick(override?.model)) {
    return { route: { provider: pick(override.provider), model: pick(override.model) }, source: 'override' }
  }
  const preferences = options.preferences || readPreferences()
  if (preferences.modelMode === 'fixed') {
    const provider = pick(preferences.provider)
    const model = pick(preferences.model)
    if (provider === '' || model === '') {
      return { route: null, source: 'fixed', error: '已配置「固定分析模型」，但设置里没有填 provider/model' }
    }
    let llm = undefined
    try {
      llm = ctx.get?.('llm')
    } catch {
      llm = undefined
    }
    const check = await checkFixedRoute(llm, provider, model)
    if (!check.ok) return { route: null, source: 'fixed', requested: { provider, model }, error: check.reason }
    return { route: { provider, model }, source: 'fixed' }
  }
  // Follow: the live session's own selection first (it can change mid-session),
  // then the deployment default for sessions that are not running.
  try {
    const agents = ctx.get?.('agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(options.sessionId) : undefined
    const current = agent && agent.model && typeof agent.model.current === 'function' ? agent.model.current() : null
    if (pick(current?.provider) && pick(current?.model)) {
      return { route: { provider: pick(current.provider), model: pick(current.model) }, source: 'session' }
    }
  } catch {
    /* fall through to the deployment default */
  }
  try {
    const current = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (pick(current?.provider) && pick(current?.model)) {
      return { route: { provider: pick(current.provider), model: pick(current.model) }, source: 'default' }
    }
  } catch {
    /* no default-model service */
  }
  return { route: null, source: 'follow', error: '没有可用模型：请在设置里选一个默认模型' }
}

async function askModel(ctx, { route, prompt, signal, maxTokens = 4096, timeoutMs = 90_000, graceMs = 5_000, onStage = () => {} }) {
  const llm = ctx.get?.('llm')
  if (!llm || typeof llm.prepareCall !== 'function') return { ok: false, reason: '宿主没有可用的模型服务（llm 未挂载）' }
  if (!route) return { ok: false, reason: '没有可用模型：请在设置里选一个默认模型' }
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', onAbort, { once: true })
  }
  const abortTimer = setTimeout(() => controller.abort(), timeoutMs)
  // The abort signal is a request, not a guarantee: a provider stream that
  // ignores it would leave the for-await pending forever and the job stuck in
  // "running". Race the work against a hard deadline so a call always settles.
  let settled = false
  const deadline = new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      controller.abort()
      resolve({ ok: false, reason: '模型调用超时（' + Math.round(timeoutMs / 1000) + 's 没有返回）', timedOut: true })
    }, timeoutMs + graceMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
  const work = (async () => {
    const call = await llm.prepareCall({ ...route, maxTokens }, controller.signal, (controls) => controls)
    onStage('prepared')
    const messages = [{ id: randomUUID(), role: 'user', content: [{ type: 'text', text: prompt }], source: { kind: 'session-tidy' } }]
    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    // Deltas and blocks are two views of the same answer, so they are kept apart:
    // appending both produced "{…}{…}", which no JSON parser accepts.
    let deltas = ''
    let blocks = ''
    for await (const chunk of call.stream({ ...call.config, messages, system: SYSTEM, sessionId: REVIEW_SESSION_ID, purpose: 'cleanup-analysis', signal: controller.signal })) {
      if (chunk?.type === 'usage' && chunk.usage) {
        usage.inputTokens += Number(chunk.usage.inputTokens) || 0
        usage.outputTokens += Number(chunk.usage.outputTokens) || 0
        usage.totalTokens += Number(chunk.usage.totalTokens) || 0
      } else if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') {
        if (deltas === '' && blocks === '') onStage('first-chunk')
        deltas += chunk.text
      } else if (chunk?.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        blocks += chunk.block.text
      } else if (chunk?.type === 'error') {
        return { ok: false, reason: '模型服务返回错误', usage }
      }
    }
    const text = deltas || blocks
    return { ok: true, text, usage, model: route }
  })().catch(() => ({ ok: false, reason: '模型调用失败' }))
  try {
    const result = await Promise.race([work, deadline])
    settled = true
    return result
  } finally {
    clearTimeout(abortTimer)
    if (signal) signal.removeEventListener('abort', onAbort)
    // The losing promise keeps running in the background; make sure a late
    // rejection cannot surface as an unhandled rejection.
    void work.catch(() => {})
  }
}

// ── deep strategy: bounded session transcript ───────────────────────────────
// The basic strategy never reads the conversation. The deep strategy (opt-in in
// settings) hands the analysis model a bounded excerpt of what was asked, which
// tools ran and what their results said. It is built here, sent through the same
// synthetic-session call, and never written back to the target session.
const DEEP_TRANSCRIPT_MAX_CHARS = 48_000
const DEEP_USER_CHARS = 4_000
const DEEP_ASSISTANT_CHARS = 2_400
const DEEP_TOOL_ARGS_CHARS = 800
const DEEP_TOOL_RESULT_CHARS = 1_200
const DEEP_CALLS_PER_MESSAGE = 6

/** Shorten a long value for the excerpt, keeping both ends when possible. */
function clipTranscript(text, max) {
  const value = String(text || '')
  if (value.length <= max) return value
  const tail = Math.min(200, Math.floor(max / 5))
  const head = Math.max(0, max - tail - 24)
  return value.slice(0, head).trimEnd() + '\n…[省略 ' + (value.length - head - tail) + ' 字]…\n' + value.slice(value.length - tail).trimStart()
}

/** One transcript line for a model message, or null when it carries nothing useful. */
function transcriptLine(message) {
  if (!message || !Array.isArray(message.content)) return null
  if (message.role === 'user') {
    // Only real human prompts. Injected context (skills, reminders, file-change
    // notices) is huge and is not "what was asked"; it would drown the excerpt.
    if (message.source && message.source.kind && message.source.kind !== 'user') return null
    const texts = []
    for (const block of message.content) {
      if (!block) continue
      if (block.type === 'text') texts.push(block.text || '')
      else if (block.type === 'image') texts.push('[图片]')
      else if (block.type === 'file') texts.push('[文件' + (block.name ? ' ' + block.name : '') + ']')
    }
    const text = clipTranscript(texts.join('\n').trim(), DEEP_USER_CHARS)
    return text ? '【用户】' + text : null
  }
  if (message.role === 'assistant') {
    const texts = []
    const calls = []
    for (const block of message.content) {
      if (!block) continue
      if (block.type === 'text' && block.text) texts.push(block.text)
      else if (block.type === 'tool-call') {
        calls.push('→ 调用 ' + (block.name || '?') + ' ' + clipTranscript(block.arguments || '', DEEP_TOOL_ARGS_CHARS))
      }
      // Reasoning blocks are private thinking, never needed to triage files.
    }
    const pieces = []
    const text = texts.join('\n').trim()
    if (text) pieces.push(clipTranscript(text, DEEP_ASSISTANT_CHARS))
    if (calls.length > 0) {
      const shown = calls.slice(0, DEEP_CALLS_PER_MESSAGE)
      pieces.push(shown.join('\n') + (calls.length > shown.length ? '\n…（另有 ' + (calls.length - shown.length) + ' 个工具调用未列出）' : ''))
    }
    return pieces.length > 0 ? '【助手】' + pieces.join('\n') : null
  }
  if (message.role === 'tool') {
    const texts = []
    for (const block of message.content) {
      if (block && block.type === 'text') texts.push(block.text || '')
      else if (block && block.type === 'image') texts.push('[图片]')
    }
    const body = clipTranscript(texts.join('\n').trim(), DEEP_TOOL_RESULT_CHARS)
    return '【工具结果' + (message.isError === true ? '（失败）' : '') + '】' + body
  }
  return null // system / developer messages are prompt plumbing, not conversation
}

/**
 * Turn messages into a bounded excerpt: newest lines first, then put the kept
 * lines back in chronological order. Returns the omission count so the prompt
 * can say plainly that older context was dropped.
 */
export function digestTranscript(messages, options = {}) {
  const maxChars = Number.isFinite(options.maxChars) && options.maxChars > 0 ? options.maxChars : DEEP_TRANSCRIPT_MAX_CHARS
  const lines = []
  for (const message of messages || []) {
    const line = transcriptLine(message)
    if (line) lines.push(line)
  }
  const kept = []
  let used = 0
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const extra = (kept.length > 0 ? 1 : 0) + lines[index].length
    if (used + extra > maxChars) break
    kept.unshift(lines[index])
    used += extra
  }
  if (kept.length === 0 && lines.length > 0) {
    // A single newest line larger than the whole budget still deserves a look.
    const clipped = clipTranscript(lines[lines.length - 1], maxChars)
    kept.push(clipped)
    used = clipped.length
  }
  return { text: kept.join('\n'), included: kept.length, omitted: lines.length - kept.length, chars: used, total: lines.length }
}

/**
 * Read the target session's current model-visible messages without writing to it.
 * A live session is read straight from the store (deriveMessages applies the
 * same surface/compaction rules the model sees). Otherwise the optional unified
 * sessionQuery service is asked for the current surface. Returns null when no
 * reader is mounted; the caller then falls back to the basic strategy.
 */
export async function readTranscript(ctx, sessionId) {
  const sessions = ctx.get?.('sessions')
  const live = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  if (live && typeof live.deriveMessages === 'function') {
    const messages = live.deriveMessages()
    if (Array.isArray(messages)) return { origin: 'live', messages }
  }

  const query = ctx.get?.('sessionQuery')
  if (query && typeof query.readSurface === 'function') {
    const snapshot = await query.readSurface(sessionId)
    const events = snapshot && Array.isArray(snapshot.events) ? snapshot.events : []
    const messages = []
    for (const event of events) {
      const data = event && event.data
      if (!data) continue
      if (event.type === 'user/message') messages.push({ role: 'user', content: data.content, source: data.source })
      else if (event.type === 'assistant/message') messages.push({ role: 'assistant', content: data.message && data.message.content })
      else if (event.type === 'tool/result') messages.push({ role: 'tool', content: data.message && data.message.content, isError: !!(data.message && data.message.isError) })
      else if (event.type === 'system/message') messages.push({ role: 'system', content: data.message && data.message.content })
      else if (event.type === 'developer/message') messages.push({ role: 'developer', content: data.message && data.message.content })
    }
    return { origin: 'query', messages }
  }
  return null
}

function buildPrompt({ entries, rules, root, sessionId, startedAt, transcript = '' }) {
  const payload = entries.map((entry) => ({ id: entry.id, p: entry.path, b: entry.size, d: entry.mtimeMs, a: entry.approx === true, r: entry.verdict }))
  return [
    '会话：' + sessionId,
    '工作区：' + root,
    '会话起点：' + (startedAt || '未知'),
    '规则来源：' + (rules.source === 'cleanup.json' ? '.dsh/cleanup.json' : '无显式规则（仅结构信号）'),
    '字段：id=编号（原样复制）、p=相对路径、b=字节、d=修改时间(epoch ms)、a=true 表示时间近似、r=规则初判。',
    '对每一条给出 purge / keep / unsure 与一句理由；规则初判可以推翻，但要说明。',
    JSON.stringify(payload),
    ...(transcript
      ? [
        '',
        '下面是该会话的对话与工具调用摘录，用来说明哪些文件是本次会话的交付物、哪些只是中间产物/临时文件；较早内容可能被省略，工具参数与结果已截断。请据此判断并在理由中说明依据。',
        transcript,
      ]
      : []),
    '最后用 note 写整体建议，最多 400 字。只输出 JSON。',
  ].join('\n')
}

function digestOf(entries) {
  const input = entries.map((entry) => entry.path + '\u0000' + entry.size + '\u0000' + entry.mtimeMs).join('\n')
  let hash = 0
  for (let index = 0; index < input.length; index += 1) {
    hash = (hash * 31 + input.charCodeAt(index)) | 0
  }
  return 'd' + (hash >>> 0).toString(16)
}

/**
 * One analysis, from candidate set to a result the panel can render.
 * Exported for tests; production goes through createAnalyzer().
 */
export async function runAnalysis(ctx, { sessionId, note = '', strategy = 'basic', signal, onProgress = () => {}, onModelStage = () => {}, maxEntries, budgetMs, modelTimeoutMs, modelGraceMs, confirmation }) {
  const collected = await collectCandidates(ctx, { sessionId, maxEntries, budgetMs, confirmation })
  const entries = collected.entries
  const ambiguous = entries.filter((entry) => entry.verdict === 'unsure')
  onProgress({ phase: 'rules', done: entries.length, total: entries.length, ambiguous: ambiguous.length })

  let model = null
  let modelSource = null
  let modelError = null
  let verdictNote = ''
  let usage = null
  let degraded = null
  const strategyRequested = strategy === 'deep' ? 'deep' : 'basic'
  let strategyUsed = 'basic'
  let strategyNote = ''
  let transcript = null
  if (ambiguous.length > 0) {
    // Resolved once per analysis: switching the model in Settings applies to the
    // next run, and a retired fixed route is reported instead of replaced.
    const resolved = await resolveModelRoute(ctx, { sessionId })
    const route = resolved.route
    modelSource = resolved.source
    model = route || resolved.requested || null
    modelError = resolved.error || null
    const reviewed = ambiguous.slice(0, MAX_LLM_ENTRIES)
    // Deep strategy: attach a bounded excerpt of what the session actually did.
    // Any failure here falls back to the basic prompt and says why; it never
    // blocks the analysis, and it never writes to the target session.
    let transcriptText = ''
    if (strategyRequested === 'deep' && route) {
      try {
        const snapshot = await readTranscript(ctx, sessionId)
        if (!snapshot || !Array.isArray(snapshot.messages) || snapshot.messages.length === 0) {
          strategyNote = '深度分析：没有读到这个会话的对话内容，本次按基础策略判断。'
        } else {
          const digest = digestTranscript(snapshot.messages)
          if (!digest.text) {
            strategyNote = '深度分析：这个会话没有可用的对话或工具记录，本次按基础策略判断。'
          } else {
            transcriptText = digest.text
            transcript = { origin: snapshot.origin, included: digest.included, omitted: digest.omitted, chars: digest.chars, total: digest.total }
            strategyUsed = 'deep'
          }
        }
      } catch {
        strategyNote = '深度分析：读取会话内容失败，本次按基础策略判断。'
      }
    }
    const prompt = buildPrompt({ entries: reviewed, rules: collected.rules, root: collected.root, sessionId, startedAt: collected.startedAt, transcript: transcriptText })
    if (note) prompt += '\n用户补充说明：' + note
    onProgress({ phase: 'model', done: 0, total: reviewed.length })
    const applyAnswer = (parsed) => {
      const byId = new Map(entries.map((entry) => [entry.id, entry]))
      let applied = 0
      for (const item of parsed.items) {
        const target = byId.get(String(item?.id || ''))
        if (!target) continue
        const verdict = normalizeVerdict(item?.verdict)
        if (verdict === null) continue
        target.verdict = verdict
        target.reason = typeof item.reason === 'string' && item.reason.trim() !== '' ? item.reason.trim() : target.reason
        target.by = 'model'
        applied += 1
      }
      if (typeof parsed.note === 'string') verdictNote = parsed.note.trim()
      return applied
    }

    const budget = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    const addUsage = (value) => {
      if (!value) return
      budget.inputTokens += Number(value.inputTokens) || 0
      budget.outputTokens += Number(value.outputTokens) || 0
      budget.totalTokens += Number(value.totalTokens) || 0
    }

    // With no usable route the call is skipped: the reason is already known, and
    // pretending to wait on a model that will not be called only wastes time.
    let answer = route
      ? await askModel(ctx, { route, prompt, signal, timeoutMs: modelTimeoutMs, graceMs: modelGraceMs, onStage: onModelStage })
      : { ok: false, reason: resolved.error || '没有可用模型' }
    if (route) model = answer.model || route
    addUsage(answer.usage)
    let parsed = answer.ok ? parseModelJson(answer.text) : null

    // One retry with a stricter instruction: a model that answered in prose can
    // usually answer in JSON when told that its output was unreadable.
    if (answer.ok && !parsed) {
      const stricter = prompt + '\n\n上一次的输出不是可解析的 JSON。只输出一个 JSON 对象：不要解释、不要代码块、不要第二个对象。'
      const retry = await askModel(ctx, { route, prompt: stricter, signal, timeoutMs: modelTimeoutMs, graceMs: modelGraceMs, onStage: onModelStage, maxTokens: 6144 })
      addUsage(retry.usage)
      if (retry.ok) {
        parsed = parseModelJson(retry.text)
      }
      if (!parsed && !answer.ok) degraded = answer.reason
    }

    if (answer.ok && !parsed) {
      degraded = '模型的回答无法解析为判断，保留规则结果'
    } else if (answer.ok && parsed) {
      const applied = applyAnswer(parsed)
      if (applied === 0) degraded = '模型给出了回答，但没有一条能对应到本次清单，保留规则结果'
    } else if (!answer.ok) {
      degraded = answer.reason
    }
    usage = budget.totalTokens > 0 ? budget : answer.usage || null
    if (ambiguous.length > reviewed.length) {
      degraded = (degraded ? degraded + '；' : '') + '候选超过 ' + MAX_LLM_ENTRIES + ' 条，模型只复核了前 ' + reviewed.length + ' 条'
    }
  }

  if (!verdictNote) {
    verdictNote = degraded
      ? '模型未复核：' + degraded + '。以下判断全部来自工作区规则与结构信号。'
      : '按规则与结构信号判断：' + entries.filter((entry) => entry.verdict === 'purge').length + ' 条建议清理，'
        + entries.filter((entry) => entry.verdict === 'unsure').length + ' 条待定，其余建议保留。'
  }

  const counts = { purge: 0, keep: 0, unsure: 0 }
  for (const entry of entries) counts[entry.verdict] += 1
  return {
    sessionId,
    root: collected.root,
    startedAt: collected.startedAt,
    baselineAt: collected.baselineAt,
    rules: collected.rules,
    approximate: collected.approximate,
    truncated: collected.truncated,
    entries,
    counts,
    note: verdictNote,
    model: model ? { ...model, source: modelSource } : null,
    modelSource,
    modelError,
    usage,
    degraded,
    strategy: strategyUsed,
    strategyRequested,
    strategyNote,
    transcript,
    digest: digestOf(entries),
  }
}

/** Create the map of analyses a Session or the panel can ask about. */
export function createAnalyzer(ctx, options = {}) {
  const jobs = new Map()
  const maxAgeMs = options.maxAgeMs || 30 * 60 * 1000
  const modelTimeoutMs = options.modelTimeoutMs || 90_000
  const modelGraceMs = options.modelGraceMs || 5_000
  // Nothing may stay "running" forever: a stream that never ends, a provider
  // that stops answering, or an aborted call all settle here.
  const jobTimeoutMs = options.jobTimeoutMs || 5 * 60 * 1000

  const expired = (job, now) => job.state !== 'running' && now - job.finishedAt >= maxAgeMs
  const prune = () => {
    const now = Date.now()
    for (const [id, job] of jobs) {
      if (expired(job, now)) jobs.delete(id)
    }
  }
  const findJob = (analysisId) => {
    const id = String(analysisId || '')
    const job = jobs.get(id)
    if (job && expired(job, Date.now())) {
      jobs.delete(id)
      return undefined
    }
    return job
  }

  return {
    start({ sessionId, note = '', strategy } = {}) {
      prune()
      requireSafeSessionId(sessionId)
      // The Settings switch is global; read it with every start so saving it
      // applies to the very next analysis. A caller may override it for tests.
      const configuredStrategy = readPreferences().strategy === 'deep' ? 'deep' : 'basic'
      const chosenStrategy = strategy === 'basic' || strategy === 'deep' ? strategy : configuredStrategy
      const id = randomUUID()
      const controller = new AbortController()
      const confirmation = new Map()
      const job = { id, sessionId, state: 'running', startedAt: Date.now(), finishedAt: 0, progress: { phase: 'collecting' }, result: null, error: null, controller }
      jobs.set(id, job)
      const watchdog = setTimeout(() => {
        if (job.state !== 'running') return
        controller.abort()
        job.state = 'failed'
        job.error = '分析超时：没有在 ' + Math.round(jobTimeoutMs / 1000) + ' 秒内完成（模型可能没有返回）'
        job.finishedAt = Date.now()
        try { ctx.logger?.warn?.('session-tidy: analysis ' + id + ' timed out') } catch { /* logger absent */ }
      }, jobTimeoutMs)
      if (typeof watchdog.unref === 'function') watchdog.unref()

      void runAnalysis(ctx, {
        sessionId,
        note,
        strategy: chosenStrategy,
        signal: controller.signal,
        modelTimeoutMs,
        modelGraceMs,
        confirmation,
        onProgress: (progress) => {
          job.progress = progress
          if (progress && progress.phase === 'model' && !job.modelStartedAt) job.modelStartedAt = Date.now()
        },
        // Stage timing separates "the provider never answered" from "the answer
        // arrived but never finished", which a bare timeout cannot tell apart.
        onModelStage: (stage) => {
          job.modelStage = stage
          job.modelStageAt = Date.now()
        },
      }).then((result) => {
        clearTimeout(watchdog)
        // A settled job (cancelled, or killed by the watchdog) keeps its verdict.
        if (job.state !== 'running') return
        job.result = result
        job.confirmation = confirmation
        job.state = 'done'
        job.finishedAt = Date.now()
      }).catch((error) => {
        clearTimeout(watchdog)
        if (job.state !== 'running') return
        job.state = controller.signal.aborted ? 'cancelled' : 'failed'
        job.error = controller.signal.aborted ? 'cancelled' : diagnostic(error)
        job.finishedAt = Date.now()
      })
      return { analysisId: id }
    },
    get(analysisId) {
      const job = findJob(analysisId)
      if (!job) return null
      return {
        analysisId: job.id,
        sessionId: job.sessionId,
        state: job.state,
        progress: job.progress,
        modelStartedAt: job.modelStartedAt || null,
        modelStage: job.modelStage || null,
        modelStageAt: job.modelStageAt || null,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt || null,
        error: job.error,
        result: job.result,
      }
    },
    cancel(analysisId) {
      const job = findJob(analysisId)
      if (!job) return { cancelled: false, reason: 'no such analysis' }
      if (job.state !== 'running') return { cancelled: false, reason: 'analysis already settled' }
      // Settle at once rather than waiting for the model stream to notice the
      // abort: the panel must stop spinning the moment the user cancels.
      job.controller.abort()
      job.state = 'cancelled'
      job.error = 'cancelled by user'
      job.finishedAt = Date.now()
      return { cancelled: true }
    },
    /** Move the confirmed subset into the trash, refusing anything the analysis did not list. */
    purge({ analysisId, paths, digest } = {}) {
      const job = findJob(analysisId)
      if (!job) throw Object.assign(new Error('this analysis is unknown or has expired; run it again'), { status: 409 })
      if (job.state !== 'done' || !job.result) throw Object.assign(new Error('this analysis is not finished yet'), { status: 409 })
      if (typeof digest !== 'string' || digest !== job.result.digest) {
        throw Object.assign(new Error('the file list changed since this analysis; run it again'), { status: 409 })
      }
      const known = new Map(job.result.entries.map((entry) => [entry.path, entry]))
      if (!Array.isArray(paths) || paths.length === 0) {
        throw Object.assign(new Error('no paths selected'), { status: 400 })
      }
      const requested = [...new Set(paths)]
      if (requested.some((relative) => typeof relative !== 'string' || relative === '' || relative.trim() !== relative)) {
        throw Object.assign(new Error('selected paths must be nonempty strings without surrounding whitespace'), { status: 400 })
      }
      // The transfer layer deduplicates case variants on Windows. Reject the
      // entire request if distinct selected spellings would share one receipt.
      if (dedupePaths(requested).length !== requested.length) {
        throw Object.assign(new Error('selected paths conflict after case folding'), { status: 400 })
      }
      const refused = requested.filter((relative) => !known.has(relative))
      if (refused.length > 0) {
        throw Object.assign(new Error('paths are not in this analysis'), { status: 400 })
      }
      const outcome = moveToTrash({
        root: job.result.root, sessionId: job.sessionId, paths: requested, note: 'panel analysis', logger: ctx.logger,
        confirmation: job.confirmation,
      })
      // Only entries that actually moved leave the listing. Refused (policy)
      // and failed (IO) items keep their verdict, position and selection so the
      // caller can retry them once the cause is dealt with.
      const moved = Array.isArray(outcome.moved) ? outcome.moved : []
      const movedPaths = new Set(moved.map((file) => file.path))
      for (const relative of movedPaths) job.confirmation.delete(relative)
      const remaining = job.result.entries.filter((entry) => !movedPaths.has(entry.path))
      const digestAfter = digestOf(remaining)
      const counts = { purge: 0, keep: 0, unsure: 0 }
      for (const entry of remaining) counts[entry.verdict] = (counts[entry.verdict] || 0) + 1
      job.result.entries = remaining
      job.result.counts = counts
      job.result.approximate = remaining.some((entry) => entry.approx === true)
      job.result.digest = digestAfter
      return {
        manifest: outcome.manifest
          ? { id: outcome.manifest.id, bytes: outcome.manifest.bytes, files: moved.length }
          : null,
        moved,
        refused: Array.isArray(outcome.refused) ? outcome.refused : [],
        failed: Array.isArray(outcome.failed) ? outcome.failed : [],
        ...(outcome.pending && { pending: true }),
        digest: digestAfter,
      }
    },
  }
}

/**
 * Session logs live under `<home>/sessions/<workspace-slug>/<session-id>/`.
 * A log file's mtime is the closest durable stand-in for "last active": the
 * projection cache carries no update timestamp, and scanning the JSONL log for
 * its last event would cost far more than the ordering is worth.
 */
function sessionSlugDirs() {
  const root = path.join(dshHome(), 'sessions')
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(root, entry.name))
  } catch {
    return []
  }
}

function newestLogMtime(folder) {
  let newest = null
  try {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      try {
        const stat = fs.statSync(path.join(folder, entry.name))
        if (Number.isFinite(stat.mtimeMs) && stat.mtimeMs > 1e11 && (newest === null || stat.mtimeMs > newest)) {
          newest = stat.mtimeMs
        }
      } catch {
        /* one unreadable log must not hide the folder */
      }
    }
  } catch {
    return null
  }
  return newest
}

/** Folder name -> newest log mtime, built once per listing instead of per row. */
function collectActivityIndex() {
  const index = new Map()
  for (const slug of sessionSlugDirs()) {
    let entries
    try {
      entries = fs.readdirSync(slug, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const at = newestLogMtime(path.join(slug, entry.name))
      if (at !== null) index.set(entry.name, at)
    }
  }
  return index
}

function activityOf(index, sessionId) {
  const variants = new Set([sessionId])
  if (sessionId.startsWith('session-')) variants.add(sessionId.slice('session-'.length))
  else variants.add('session-' + sessionId)
  for (const variant of variants) {
    if (!isSafeSessionId(variant)) continue
    const at = index.get(variant)
    if (typeof at === 'number') return at
  }
  return null
}

function workspaceNameOf(workspace, dir) {
  for (const value of [workspace?.title, workspace?.name]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  if (typeof dir !== 'string' || dir === '') return null
  return path.basename(dir) || dir
}

/** Accepted `archive` filters for the session list; the first is the default. */
export const ARCHIVE_MODES = ['unarchived', 'archived', 'all']

/**
 * Archive membership is keyed by lifecycle id. The host's workspace registry
 * stores `session-<uuid>` while older projection rows and registries can keep
 * the bare spelling, so both sides are compared without the `session-` prefix.
 */
function archiveIdKey(sessionId) {
  const value = typeof sessionId === 'string' ? sessionId.trim() : ''
  return value.startsWith('session-') ? value.slice('session-'.length) : value
}

/**
 * The registry-global archive set. The installed host exposes it as the
 * read-only `workspaceRegistry.archivedSessionIds` getter (WorkspaceRegistry
 * in @deepseek-ai/dsh-workspace). A missing service or set means nothing is
 * known to be archived: no title, running state or baseline is ever used to
 * guess archived status.
 */
function archivedIdKeys(ctx) {
  try {
    const registry = ctx.get?.('workspaceRegistry')
    const raw = registry && registry.archivedSessionIds
    if (!Array.isArray(raw) && !(raw instanceof Set)) return new Set()
    const keys = new Set()
    for (const value of raw) {
      const key = archiveIdKey(typeof value === 'string' ? value : '')
      if (key !== '') keys.add(key)
    }
    return keys
  } catch {
    return new Set()
  }
}

/**
 * Whether a session row matches a metadata search. Only the title, the
 * workspace path and the lifecycle id take part. The query is trimmed and
 * compared as a case-insensitive substring, so regex punctuation stays literal.
 */
function sessionMatchesQuery(row, query) {
  const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
  if (needle === '') return true
  return [row && row.title, row && row.cwd, row && row.sessionId]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))
}

/**
 * One page of the session list, most recently active first. Archive and
 * metadata-query filtering run over every row in scope before `limit` is
 * applied, so a match older than the newest 100 rows is still returned. The
 * result also carries the full match count (total) and whether more rows
 * exist beyond the returned page. Only metadata already read for the list is
 * consulted: no conversation log is opened, read or written, and the archive
 * set is only read.
 */
export function listSessionsPage(ctx, { limit = 100, archive = 'unarchived', q = '' } = {}) {
  if (!ARCHIVE_MODES.includes(archive)) {
    throw new RangeError('archive must be one of: ' + ARCHIVE_MODES.join(', '))
  }
  const rows = new Map()
  const upsert = (sessionId, patch) => {
    const id = String(sessionId || '')
    if (id === '') return
    const current = rows.get(id) || { sessionId: id, title: null, cwd: null, createdAt: null, running: false, hasBaseline: false, workspaceName: null, lastActiveAt: null, archived: false }
    rows.set(id, { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== null && value !== undefined)) })
  }

  try {
    const table = ctx.get?.('storageDomain')?.get?.('session_projcache')?.table?.('sessions')
    if (table && typeof table.entries === 'function') {
      for (const [id, record] of table.entries()) {
        const title = record?.rows?.title?.val
        const identity = record?.identity
        upsert(id, {
          title: typeof title === 'string' && title !== '' ? title : null,
          createdAt: typeof identity?.createdAt === 'number' ? identity.createdAt : null,
          cwd: typeof identity?.cwd === 'string' && identity.cwd !== '' ? identity.cwd : null,
        })
      }
    }
  } catch {
    /* no projection cache: the live list below still works */
  }

  try {
    const live = ctx.get?.('sessions')
    const list = live && typeof live.list === 'function' ? live.list() : []
    for (const session of list || []) {
      const header = session?.header || {}
      const id = session?.id || header.id
      upsert(id, { title: typeof header.title === 'string' ? header.title : null, cwd: header.cwd, createdAt: header.createdAt, running: true })
    }
  } catch {
    /* sessions service absent */
  }

  try {
    const registry = ctx.get?.('workspaceRegistry')
    for (const workspace of (registry && typeof registry.list === 'function' ? registry.list() : []) || []) {
      const dir = typeof workspace?.path === 'string' && workspace.path !== '' ? workspace.path : workspace?.dir
      const name = workspaceNameOf(workspace, dir)
      for (const id of workspace?.sessionIds || []) {
        // Some stores keep a bare uuid while the registry keeps `session-<uuid>`.
        // Match either spelling so a renamed workspace still names those rows.
        const key = String(id)
        const target = rows.has(key) ? key : (key.startsWith('session-') ? key.slice('session-'.length) : 'session-' + key)
        // The registry names the project; the session header keeps the more
        // specific directory, so the registry only fills a missing cwd.
        const patch = { workspaceName: name }
        if (!rows.get(target)?.cwd) patch.cwd = dir
        upsert(rows.has(target) ? target : key, patch)
      }
    }
  } catch {
    /* registry absent */
  }

  const activity = collectActivityIndex()
  const archivedKeys = archivedIdKeys(ctx)
  const out = []
  for (const row of rows.values()) {
    if (!isSafeSessionId(row.sessionId)) continue
    if (!row.cwd) row.cwd = readBaseline(row.sessionId)?.root || null
    row.hasBaseline = hasBaseline(row.sessionId)
    row.lastActiveAt = activityOf(activity, row.sessionId) || row.createdAt || null
    if (!row.workspaceName) row.workspaceName = workspaceNameOf(null, row.cwd)
    row.archived = archivedKeys.has(archiveIdKey(row.sessionId))
    out.push(row)
  }
  out.sort((left, right) => (right.lastActiveAt || right.createdAt || 0) - (left.lastActiveAt || left.createdAt || 0))
  // The archive state and the metadata query filter the whole list before the
  // 100-row cap: a quiet archived or older matching session is still reachable.
  const scoped = archive === 'all' ? out : out.filter((row) => (archive === 'archived' ? row.archived : !row.archived))
  const needle = typeof q === 'string' ? q.trim() : ''
  const matched = needle === '' ? scoped : scoped.filter((row) => sessionMatchesQuery(row, needle))
  const total = matched.length
  return { sessions: matched.slice(0, limit), hasMore: total > limit, total }
}

/**
 * Every conversation this profile knows, most recently active first. Kept as
 * the array-returning API used by existing callers; `listSessionsPage` is the
 * same listing with its full match count and more-rows flag.
 */
export function listSessions(ctx, options = {}) {
  return listSessionsPage(ctx, options).sessions
}

function titleText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function optionalService(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/**
 * The sidebar's title for one session id, read from metadata only. The live
 * title projection is preferred; a session that is not live is looked up by
 * its persisted header (`stat`, no log read) and the projection cache under
 * that exact lifecycle. The in-memory `session_projcache` row is the fallback
 * when the projection registry or persistence service is not mounted. No
 * session list, log, directory walk or conversation content is read.
 * Returns the full id with a null title whenever the title is blank or absent.
 */
export async function resolveSessionTitle(ctx, sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (id === '') return { sessionId: '', title: null, source: null }

  const projections = optionalService(ctx, 'sessionProjections')
  let live
  try {
    const sessions = optionalService(ctx, 'sessions')
    live = sessions && typeof sessions.get === 'function' ? sessions.get(id) : undefined
  } catch {
    live = undefined
  }

  if (live) {
    // The title projection is what the sidebar lists. If it is readable and
    // says this live session has no title yet, do not borrow a cache row: it
    // could belong to another lifecycle that happened to use the same id.
    if (projections && typeof projections.getProjections === 'function') {
      try {
        const snapshot = projections.getProjections(live, ['title'])
        if (snapshot && !snapshot.error) {
          const title = titleText(snapshot.values && snapshot.values.title)
          if (title) return { sessionId: id, title, source: 'live' }
          // A present `title` value that is null means the registered title
          // unit has folded this live session and it has no title yet. If the
          // key is absent the unit is not registered here; fall through to the
          // metadata/cache sources instead of treating that as an answer.
          if (snapshot.values && Object.prototype.hasOwnProperty.call(snapshot.values, 'title')) {
            const headerTitle = titleText(live.header && live.header.title)
            if (headerTitle) return { sessionId: id, title: headerTitle, source: 'header' }
            return { sessionId: id, title: null, source: null }
          }
        }
      } catch {
        /* projection unavailable: try the metadata fallbacks below */
      }
    }
    const headerTitle = titleText(live.header && live.header.title)
    if (headerTitle) return { sessionId: id, title: headerTitle, source: 'header' }
  }

  let header = live && live.header ? live.header : null
  if (!header) {
    const persistence = optionalService(ctx, 'sessionPersistence')
    if (persistence && typeof persistence.stat === 'function') {
      try {
        const snapshot = await persistence.stat(id)
        if (snapshot && snapshot.header && snapshot.header.id === id) header = snapshot.header
      } catch {
        /* a missing or unreadable stored header leaves the cache fallback below */
      }
    }
  }

  let cacheChecked = false
  if (header && projections && typeof projections.getProjectionsFromCache === 'function') {
    cacheChecked = true
    try {
      const cached = projections.getProjectionsFromCache(header, ['title'])
        || projections.getProjectionsFromCache(header, ['title'], { acceptLowerFormatVersion: true })
      const title = titleText(cached && cached.values && cached.values.title)
      if (title) return { sessionId: id, title, source: 'cache' }
      if (cached && cached.values && Object.prototype.hasOwnProperty.call(cached.values, 'title')) {
        return { sessionId: id, title: null, source: null }
      }
      // The projection registry answered without a title unit: let the raw
      // cache-row fallback below try, rather than treating it as 'no title'.
      if (!cached) cacheChecked = true
      else cacheChecked = false
    } catch {
      cacheChecked = false
    }
  }

  if (!cacheChecked) {
    try {
      const table = optionalService(ctx, 'storageDomain')?.get?.('session_projcache')?.table?.('sessions')
      let record
      if (table && typeof table.get === 'function') {
        record = table.get(id)
      } else if (table && typeof table.entries === 'function') {
        for (const [key, value] of table.entries()) {
          if (String(key) === id) { record = value; break }
        }
      }
      const title = titleText(record && record.rows && record.rows.title && record.rows.title.val)
      if (title) return { sessionId: id, title, source: 'cache' }
    } catch {
      /* cache absent or unreadable */
    }
  }
  return { sessionId: id, title: null, source: null }
}
