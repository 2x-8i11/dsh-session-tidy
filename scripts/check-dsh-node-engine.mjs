import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const PACKAGE_NAME = '@deepseek-ai/dsh'
export const REGISTRY_URL = 'https://registry.npmjs.org/@deepseek-ai%2fdsh'
export const FETCH_TIMEOUT_MS = 15000

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/
const COMPARATOR_RE = /^(>=|<=|>|<|=|\^|~)?(.+)$/

export function parseSemver(input) {
  if (typeof input !== 'string') return null
  const trimmed = input.trim().replace(/^v/, '')
  const match = SEMVER_RE.exec(trimmed)
  if (!match) return null
  const prerelease = match[4]
    ? match[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  }
}

export function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    const x = aPre[i]
    const y = bPre[i]
    if (x === y) continue
    const xNum = typeof x === 'number'
    const yNum = typeof y === 'number'
    if (xNum && yNum) return x - y
    if (xNum) return -1
    if (yNum) return 1
    return x < y ? -1 : 1
  }
  return aPre.length - bPre.length
}

function sameTuple(a, b) {
  return a.major === b.major && a.minor === b.minor && a.patch === b.patch
}

function parseComparator(token) {
  const match = COMPARATOR_RE.exec(token.trim())
  if (!match) {
    throw new Error(`无法解析的 SemVer 比较子句: "${token}"`)
  }
  const op = match[1] || '='
  const ver = parseSemver(match[2])
  if (!ver) {
    throw new Error(`无法解析的 SemVer 版本: "${token}"`)
  }
  return { op, ver }
}

function upperForCaret(ver) {
  if (ver.major > 0) return { major: ver.major + 1, minor: 0, patch: 0, prerelease: [0] }
  if (ver.minor > 0) return { major: 0, minor: ver.minor + 1, patch: 0, prerelease: [0] }
  return { major: 0, minor: 0, patch: ver.patch + 1, prerelease: [0] }
}

function upperForTilde(ver) {
  return { major: ver.major, minor: ver.minor + 1, patch: 0, prerelease: [0] }
}

function matchesComparator(ver, comp) {
  const cmp = compareSemver(ver, comp.ver)
  switch (comp.op) {
    case '=':
      return cmp === 0
    case '>':
      return cmp > 0
    case '>=':
      return cmp >= 0
    case '<':
      return cmp < 0
    case '<=':
      return cmp <= 0
    case '^':
      return cmp >= 0 && compareSemver(ver, upperForCaret(comp.ver)) < 0
    case '~':
      return cmp >= 0 && compareSemver(ver, upperForTilde(comp.ver)) < 0
    default:
      throw new Error(`不支持的 SemVer 操作符: "${comp.op}"`)
  }
}

export function satisfiesRange(versionStr, rangeStr) {
  const ver = parseSemver(versionStr)
  if (!ver) return false
  if (typeof rangeStr !== 'string' || !rangeStr.trim()) {
    throw new Error('engines.dsh 不能为空')
  }

  const orGroups = rangeStr.split('||').map((part) => part.trim()).filter(Boolean)
  if (orGroups.length === 0) {
    throw new Error(`无法解析的 SemVer 范围: "${rangeStr}"`)
  }

  for (const group of orGroups) {
    const tokens = group.split(/\s+/).filter(Boolean)
    const comparators = tokens.map(parseComparator)

    // 遵循 node-semver 预发布版本匹配规则：
    // 预发布版本仅在当前 AND 条件组存在相同 [major, minor, patch] 且带 prerelease 的子句时才允许匹配。
    if (ver.prerelease.length > 0) {
      const allowPrerelease = comparators.some(
        (comp) => comp.ver.prerelease.length > 0 && sameTuple(comp.ver, ver),
      )
      if (!allowPrerelease) continue
    }

    if (comparators.every((comp) => matchesComparator(ver, comp))) {
      return true
    }
  }

  return false
}

export function normalizeRange(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/\s+/g, ' ')
}

export function evaluatePackument(packument, { dshRange, nodeRange }) {
  const versionsObj = packument && typeof packument === 'object' ? packument.versions : null
  if (!versionsObj || typeof versionsObj !== 'object') {
    return {
      status: 'error',
      reason: 'npm Registry 响应缺少 versions 字段',
      dshRange: normalizeRange(dshRange),
      currentNodeRange: normalizeRange(nodeRange),
      compatibleCount: 0,
      latestCompatible: null,
      compatibleGroups: [],
      distTags: [],
      latestOverall: null,
    }
  }

  const allEntries = []
  for (const [version, meta] of Object.entries(versionsObj)) {
    const parsed = parseSemver(version)
    if (!parsed) continue
    const rawEngine = meta && meta.engines && typeof meta.engines.node === 'string'
      ? meta.engines.node
      : ''
    allEntries.push({
      version,
      parsed,
      nodeEngine: normalizeRange(rawEngine),
    })
  }
  allEntries.sort((a, b) => compareSemver(a.parsed, b.parsed))

  const latestOverallEntry = allEntries.length > 0 ? allEntries[allEntries.length - 1] : null
  const latestOverall = latestOverallEntry
    ? { version: latestOverallEntry.version, nodeEngine: latestOverallEntry.nodeEngine || null }
    : null

  const distTagsRaw = packument['dist-tags'] && typeof packument['dist-tags'] === 'object'
    ? packument['dist-tags']
    : {}
  const distTags = Object.entries(distTagsRaw).map(([tag, version]) => {
    const meta = versionsObj[version]
    const rawEngine = meta && meta.engines && typeof meta.engines.node === 'string'
      ? meta.engines.node
      : ''
    return {
      tag,
      version: typeof version === 'string' ? version : String(version),
      nodeEngine: normalizeRange(rawEngine) || null,
    }
  })

  const compatible = allEntries.filter((entry) => satisfiesRange(entry.version, dshRange))
  const currentNorm = normalizeRange(nodeRange)

  if (compatible.length === 0) {
    return {
      status: 'error',
      reason: '未在 npm Registry 找到满足当前 engines.dsh 范围的官方版本',
      dshRange: normalizeRange(dshRange),
      currentNodeRange: currentNorm,
      compatibleCount: 0,
      latestCompatible: null,
      compatibleGroups: [],
      distTags,
      latestOverall,
    }
  }

  const groupMap = new Map()
  for (const entry of compatible) {
    const key = entry.nodeEngine || '(未声明)'
    if (!groupMap.has(key)) groupMap.set(key, [])
    groupMap.get(key).push(entry.version)
  }
  const compatibleGroups = Array.from(groupMap.entries()).map(([engine, versions]) => ({
    nodeEngine: engine,
    count: versions.length,
    firstVersion: versions[0],
    lastVersion: versions[versions.length - 1],
  }))

  const latestCompatEntry = compatible[compatible.length - 1]
  const latestCompatible = {
    version: latestCompatEntry.version,
    nodeEngine: latestCompatEntry.nodeEngine || null,
  }

  const matches = Boolean(latestCompatEntry.nodeEngine) && latestCompatEntry.nodeEngine === currentNorm
  if (matches) {
    return {
      status: 'ok',
      reason: '兼容范围内最新官方版本的 engines.node 与本项目声明一致',
      dshRange: normalizeRange(dshRange),
      currentNodeRange: currentNorm,
      compatibleCount: compatible.length,
      latestCompatible,
      compatibleGroups,
      distTags,
      latestOverall,
    }
  }

  const reason = latestCompatEntry.nodeEngine
    ? `兼容范围内最新官方版本 ${latestCompatEntry.version} 的 engines.node 为 "${latestCompatEntry.nodeEngine}"，与本项目当前声明 "${currentNorm}" 不一致`
    : `兼容范围内最新官方版本 ${latestCompatEntry.version} 未声明 engines.node（本项目当前声明为 "${currentNorm}"）`

  return {
    status: 'changed',
    reason,
    dshRange: normalizeRange(dshRange),
    currentNodeRange: currentNorm,
    compatibleCount: compatible.length,
    latestCompatible,
    compatibleGroups,
    distTags,
    latestOverall,
  }
}

export function formatSummaryMarkdown(report) {
  const statusLabel = {
    ok: '无变化',
    changed: '检测到变化（需人工核对）',
    error: '检测执行失败',
  }[report.status] || report.status

  const lines = [
    '## DSH 官方 Node.js 要求检测报告',
    '',
    `- **检测状态**：${statusLabel}`,
    `- **目标包**：\`${PACKAGE_NAME}\``,
    `- **本项目 ` + '`engines.dsh`' + `**：\`${report.dshRange || '(未声明)'}\``,
    `- **本项目 ` + '`engines.node`' + `**：\`${report.currentNodeRange || '(未声明)'}\``,
  ]

  if (report.latestCompatible) {
    lines.push(
      `- **兼容范围内官方最新版本**：\`${report.latestCompatible.version}\`（` +
      `\`engines.node\`: \`${report.latestCompatible.nodeEngine || '(未声明)'}\`）`,
    )
  }

  lines.push(`- **说明**：${report.reason}`, '')

  if (report.compatibleGroups && report.compatibleGroups.length > 0) {
    lines.push('### 兼容版本 `engines.node` 分布', '')
    lines.push('| `engines.node` | 版本数 | 起始版本 | 最新版本 |')
    lines.push('| --- | ---: | --- | --- |')
    for (const group of report.compatibleGroups) {
      lines.push(
        `| \`${group.nodeEngine}\` | ${group.count} | \`${group.firstVersion}\` | \`${group.lastVersion}\` |`,
      )
    }
    lines.push('')
  }

  if (report.distTags.length > 0 || report.latestOverall) {
    lines.push('### 仅供参考（不触发告警）', '')
    if (report.latestOverall) {
      lines.push(
        `- 全量最高版本：\`${report.latestOverall.version}\`（` +
        `\`engines.node\`: \`${report.latestOverall.nodeEngine || '(未声明)'}\`）`,
      )
    }
    for (const entry of report.distTags) {
      lines.push(
        `- dist-tag \`${entry.tag}\`：\`${entry.version}\`（` +
        `\`engines.node\`: \`${entry.nodeEngine || '(未声明)'}\`）`,
      )
    }
    lines.push('')
  }

  if (report.status === 'changed') {
    lines.push(
      '### 需要人工核对的文件（本任务未自动修改任何文件）',
      '',
      '- `package.json`（`engines.node`）',
      '- `package-lock.json`（根包 `engines.node`）',
      '- `docs/DEVELOPMENT.md`（第 7 节依赖与宿主服务说明）',
      '- `.github/workflows/ci.yml`（测试矩阵）',
      '',
    )
  }

  return lines.join('\n')
}

function appendStepSummary(markdown, env = process.env, errorLog = console.error) {
  const summaryPath = env.GITHUB_STEP_SUMMARY
  if (!summaryPath) return
  try {
    fs.appendFileSync(summaryPath, markdown + '\n', 'utf8')
  } catch (err) {
    errorLog(`写入 GITHUB_STEP_SUMMARY 失败: ${err instanceof Error ? err.message : String(err)}`)
  }
}

function emitWarningAnnotation(title, message, env = process.env, log = console.log) {
  if (env.GITHUB_ACTIONS !== 'true') return
  const cleanMsg = String(message).replace(/[\r\n]+/g, ' ')
  log(`::warning title=${title}::${cleanMsg}`)
}

async function fetchPackument(fetchImpl = fetch) {
  const response = await fetchImpl(REGISTRY_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`)
  }
  return await response.json()
}

export function isEntrypoint(argv1, metaUrl = import.meta.url) {
  if (!argv1) return false
  const normalizeHref = (href) => (process.platform === 'win32' ? href.toLowerCase() : href)
  try {
    const argvReal = fs.realpathSync(path.resolve(argv1))
    const metaReal = fs.realpathSync(fileURLToPath(metaUrl))
    return normalizeHref(pathToFileURL(argvReal).href) === normalizeHref(pathToFileURL(metaReal).href)
  } catch {
    return normalizeHref(pathToFileURL(path.resolve(argv1)).href) === normalizeHref(metaUrl)
  }
}

export async function main(options = {}) {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const {
    pkgPath = path.join(rootDir, 'package.json'),
    fetchImpl = fetch,
    env = process.env,
    log = console.log,
    error = console.error,
  } = options

  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    error(`读取 package.json 失败: ${err instanceof Error ? err.message : String(err)}`)
    return 1
  }

  const dshRange = pkg && pkg.engines ? pkg.engines.dsh : ''
  const nodeRange = pkg && pkg.engines ? pkg.engines.node : ''
  if (!normalizeRange(dshRange) || !normalizeRange(nodeRange)) {
    const msg = 'package.json 缺少 engines.dsh 或 engines.node，无法执行检测'
    error(`检测执行失败：${msg}`)
    appendStepSummary(`## DSH 官方 Node.js 要求检测报告\n\n- **检测状态**：检测执行失败\n- **说明**：${msg}\n`, env, error)
    return 1
  }

  let packument
  try {
    packument = await fetchPackument(fetchImpl)
  } catch (err) {
    const msg = `查询 npm Registry 失败（${REGISTRY_URL}）：${err instanceof Error ? err.message : String(err)}`
    error(`检测执行失败：${msg}`)
    appendStepSummary(`## DSH 官方 Node.js 要求检测报告\n\n- **检测状态**：检测执行失败\n- **说明**：${msg}\n`, env, error)
    return 1
  }

  let report
  try {
    report = evaluatePackument(packument, { dshRange, nodeRange })
  } catch (err) {
    const msg = `分析官方版本信息失败：${err instanceof Error ? err.message : String(err)}`
    error(`检测执行失败：${msg}`)
    appendStepSummary(`## DSH 官方 Node.js 要求检测报告\n\n- **检测状态**：检测执行失败\n- **说明**：${msg}\n`, env, error)
    return 1
  }

  const summary = formatSummaryMarkdown(report)
  log(summary)
  appendStepSummary(summary, env, error)

  if (report.status === 'ok') {
    return 0
  }

  if (report.status === 'changed') {
    emitWarningAnnotation('DSH 官方 Node.js 要求已变化', report.reason, env, log)
    return 2
  }

  return 1
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  process.exitCode = await main()
}
