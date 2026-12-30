import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

import {
  DSH_VERSION,
  EXPECTED_VERSION,
  PACKAGE_NAME,
  assertContainedPath,
  assertSafeSegment,
  captureEnvironmentBoundary,
  createIsolatedEnvironment,
  pathInside,
  pathsOverlap,
  samePath,
  type IsolatedEnvironment,
} from './environment.ts'
import { DshBrowser, DshInstance, DshStartupError, dshVersionFromPackage, installCandidateIntoProfile, writeWorkspaceDocumentsPatch } from './dsh-runtime.ts'
import { ensureScreenshotDirectory, finalizePlatformEvidence, requiredEvidenceFilesPresent } from './collect-evidence.ts'
import { writeJsonFile, writeTextFile } from './evidence.ts'
import type { CaseResult, CaseStatus } from './evidence.ts'
import { computeSha256, extractTarGz, validateCandidateDirectory, verifyCandidateHash } from './validation.ts'
import { isProcessAlive, ProcessRegistry, runNpm, runProcess } from './process-utils.ts'
import {
  assertNoPluginRuntimeErrors,
  cancelTrashDeleteDialog,
  closePluginSettings,
  collectClientBundleEvidence,
  confirmTrashDeleteDialog,
  findPluginRuntimeErrors,
  monitorTrashDeleteRequests,
  openAnalysisPanel,
  openPluginSettings,
  openSyntheticSession,
  openSyntheticSessionTrash,
  openTrashDeleteDialog,
  readTrashBatchUi,
  readTrashSelectionState,
  selectAllTrashBatchFiles,
  selectTrashFile,
  setAutoAnalyze,
  verifyTrashEmptyState,
  waitForTrashDeleteReceipt,
  type BrowserDiagnostic,
  type ClientBundleEvidence,
  type TrashDeleteExchange,
  type TrashDeleteMonitor,
} from './verify-client.ts'
import { fetchSameOriginJson, verifyPluginHttp, validateRetentionPayload, PREFERENCES_ENDPOINT, RETENTION_VIEW_ENDPOINT, type HttpMeta } from './verify-host.ts'
import { buildMinimalDshEnv } from './dsh-runtime.ts'
import { sanitizeText } from './sanitize.ts'
import { HostLogCollector, analyzeHostOutput } from './host-log.ts'
import { evaluateColdStartPreconditions, performColdStartHandoff, runCleanupSteps, waitForLoopbackPortClosed } from './lifecycle.ts'

interface Config {
  platform: 'windows' | 'linux'
  candidateSha: string
  sourceSha: string
  workflowSha: string
  runId: string
  runAttempt: string
  artifactDir: string
  evidenceDir: string
  repoRoot: string
  toolDir: string
  candidateSourceDir: string
  expectedVersion: string
  expectedDshVersion: string
}

const PROTECTED_HASHES: Record<string, string> = {
  'test/typecheck.test.ts': '8DA115D4D0D144F0BEACFECAC2EB74351F94DA74B1820D8E25C90A42987A6BF1'.toLowerCase(),
  'dist/client.js': 'F107D3F64F9049EE60F515F9A7C61F9F7B7947BB6FC71AE9263D52F1363D55D6'.toLowerCase(),
  'src/client/panel/restoreSelection.ts': 'C901BC48A25D013662D99EAF8F3337995584DFC8C049FEA86F82C4ACBDEB7054'.toLowerCase(),
  'src/client/panel/restoreTooltip.ts': 'A9D8843EDD6C40437A2CB4699FB5CA0FDA5BD8FD200B95D24637BA0602EB179A'.toLowerCase(),
}

const CASE_ORDER_BY_PLATFORM: Record<'windows' | 'linux', string[]> = {
  windows: ['A02', 'A04', 'A05', 'C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'D01', 'D02', 'D03', 'D04', 'D05', 'D06', 'D07', 'E01', 'E02', 'E03', 'F01', 'F02', 'F03'],
  linux: ['A03', 'A04', 'A05', 'C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'D01', 'D02', 'D03', 'D04', 'D05', 'D06', 'D07', 'E01', 'E02', 'E03', 'F01', 'F02', 'F03'],
}

function caseNames(platform: 'windows' | 'linux'): Record<string, string> {
  const platformCase = platform === 'windows' ? 'A02' : 'A03'
  return {
    [platformCase]: platform === 'windows' ? 'Windows 平台、架构、Node.js、npm、DSH 版本符合要求' : 'Linux 平台、架构、Node.js、npm、DSH 版本符合要求',
    A04: '数据目录、profile、工作区完全隔离',
    A05: '进程、端口及运行时环境完全隔离',
    C01: '从指定候选包成功安装到隔离 DSH profile',
    C02: 'DSH 识别正确的插件包名及 0.9.1 版本',
    C03: 'session-tidy 宿主 bundle 正常注册且无重复项',
    C04: '真实 DSH 执行插件初始化成功且无加载错误',
    C05: 'cleanup_files 工具在真实宿主中注册成功',
    C06: '插件只读 HTTP 接口正常响应且协议形状正确',
    C07: '宿主启动就绪至少 10 秒后仍正常',
    C08: '停止实例后使用同一隔离 profile 冷启动复验成功',
    D01: 'DSH 正常提供并加载候选包客户端 bundle',
    D02: '客户端模块正常注册且无插件运行时异常',
    D03: '会话清扫设置页能够打开并读取隔离配置',
    D04: '分析面板能够打开并显示关闭自动分析后的空状态',
    D05: '回收站页签能够进入并显示有效空状态',
    D06: '真实 UI 取消与确认永久删除单个回收站副本并核对清单与容量更新',
    D07: '真实 UI 删除本批剩余副本并在重启同一隔离宿主后复验空态、容量与磁盘',
    E01: '插件自身不存在运行时 npm 依赖',
    E02: '实际加载路径来自候选包安装目录而非源码仓库',
    E03: '无需为插件安装 TypeScript、esbuild 或现场构建',
    F01: '测试实例全部退出且测试端口释放',
    F02: '正式 DSH 环境和用户实际数据未被修改',
    F03: 'Git 状态、受保护文件及测试证据完整性符合要求',
  }
}

function assertHash256(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new Error(`${label} must be a lowercase SHA-256 digest`)
  return value
}

function assertCommit(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) throw new Error(`${label} must be a 40-character lowercase commit SHA`)
  return value
}

function parseConfig(): Config {
  const platformValue = process.env.PLATFORM ?? ''
  if (platformValue !== 'windows' && platformValue !== 'linux') throw new Error('PLATFORM must be windows or linux')
  const evidenceDir = path.resolve(process.env.EVIDENCE_DIR ?? '')
  const artifactDir = path.resolve(process.env.ARTIFACT_DIR ?? '')
  const repoRoot = path.resolve(process.env.REPO_ROOT ?? '')
  const toolDir = path.resolve(process.env.TOOL_DIR ?? path.join(repoRoot, 'test', 'integration'))
  const sourceSha = assertCommit(process.env.CANDIDATE_SOURCE_SHA ?? process.env.PLUGIN_SHA, 'candidate source SHA')
  const pluginSha = process.env.PLUGIN_SHA
  if (pluginSha && pluginSha !== sourceSha) throw new Error('CANDIDATE_SOURCE_SHA does not match requested PLUGIN_SHA')
  return {
    platform: platformValue,
    candidateSha: assertHash256(process.env.CANDIDATE_SHA256, 'trusted candidate SHA-256'),
    sourceSha,
    workflowSha: assertCommit(process.env.WORKFLOW_SHA, 'workflow commit SHA'),
    runId: assertSafeSegment(process.env.RUN_ID ?? 'local', 'run id'),
    runAttempt: assertSafeSegment(process.env.RUN_ATTEMPT ?? '1', 'run attempt'),
    artifactDir,
    evidenceDir,
    repoRoot,
    toolDir,
    candidateSourceDir: process.env.CANDIDATE_SOURCE_DIR ? path.resolve(process.env.CANDIDATE_SOURCE_DIR) : '',
    expectedVersion: process.env.EXPECTED_VERSION ?? EXPECTED_VERSION,
    expectedDshVersion: process.env.EXPECTED_DSH_VERSION ?? DSH_VERSION,
  }
}

class Recorder {
  readonly platform: string
  readonly order: string[]
  readonly names: Record<string, string>
  private readonly results = new Map<string, CaseResult>()

  constructor(platform: 'windows' | 'linux') {
    this.platform = platform
    this.order = CASE_ORDER_BY_PLATFORM[platform]
    this.names = caseNames(platform)
  }

  record(
    id: string,
    status: CaseStatus,
    input: { operation: string; expected: string; actual: string; startedAt: string; exitCode?: number | null; statusCode?: number | null; evidence?: string[]; error?: string },
  ): CaseResult {
    const name = this.names[id] ?? id
    const result: CaseResult = {
      id, name, platform: this.platform,
      startedAt: input.startedAt,
      endedAt: new Date().toISOString(),
      operation: input.operation,
      expected: input.expected,
      actual: input.actual,
      status,
      exitCode: input.exitCode ?? null,
      statusCode: input.statusCode ?? null,
      evidence: input.evidence ?? [],
    }
    if (input.error) result.error = input.error
    this.results.set(id, result)
    return result
  }

  pass(id: string, input: Omit<Parameters<Recorder['record']>[2], 'startedAt' | 'status'> & { startedAt?: string }): CaseResult {
    return this.record(id, 'PASS', { ...input, startedAt: input.startedAt ?? new Date().toISOString() })
  }

  fail(id: string, input: Omit<Parameters<Recorder['record']>[2], 'startedAt' | 'status'> & { startedAt?: string }): CaseResult {
    return this.record(id, 'FAIL', { ...input, startedAt: input.startedAt ?? new Date().toISOString() })
  }

  has(id: string): boolean {
    return this.results.has(id)
  }

  passed(id: string): boolean {
    return this.results.get(id)?.status === 'PASS'
  }

  fillMissing(reason: string): void {
    for (const id of this.order) {
      if (!this.results.has(id)) {
        this.record(id, 'BLOCKED', {
          operation: 'not reached',
          expected: 'required check executes and passes',
          actual: sanitizeText(reason),
          startedAt: new Date().toISOString(),
        })
      }
    }
  }

  ordered(): CaseResult[] {
    return this.order.map((id) => this.results.get(id)).filter((item): item is CaseResult => Boolean(item))
  }

  overall(): 'PASS' | 'FAIL' {
    const cases = this.ordered()
    return cases.length === this.order.length && cases.every((item) => item.status === 'PASS') ? 'PASS' : 'FAIL'
  }
}

function writeEnvironment(evidenceDir: string, config: Config, data: Record<string, unknown>): void {
  const runnerOs = process.platform === 'win32' ? 'Windows' : process.platform === 'linux' ? 'Linux' : process.platform
  writeJsonFile(path.join(evidenceDir, 'environment.json'), {
    schema: 1,
    kind: 'platform-evidence',
    generatedAt: new Date().toISOString(),
    runMode: config.runId === 'local' ? 'local' : 'github-actions',
    runId: config.runId,
    runAttempt: config.runAttempt,
    workflowSha: config.workflowSha,
    candidateSourceSha: config.sourceSha,
    candidateSha256: config.candidateSha,
    packageName: PACKAGE_NAME,
    packageVersion: config.expectedVersion,
    dshVersion: config.expectedDshVersion,
    platform: config.platform,
    processPlatform: process.platform,
    runnerOs,
    ...data,
  })
}

function writeIsolationLog(evidenceDir: string, env: IsolatedEnvironment, config: Config, browserDirs: string[], diagnostics: string[]): void {
  const lines = [
    `generatedAt=${new Date().toISOString()}`,
    `platform=${config.platform}`,
    `processPlatform=${process.platform}`,
    `arch=${process.arch}`,
    `isolatedRoot=${env.root}`,
    `repoRoot=${config.repoRoot}`,
    '--- path containment ---',
    ...[env.dshHome, env.profileDir, env.home, env.appData, env.localAppData, env.tempDir, env.workspace, env.documents,
      env.browserData, env.patchFile, env.xdgConfigHome, env.xdgCacheHome, env.xdgDataHome, env.xdgStateHome, env.npmCache, env.pnpmHome]
      .map((item) => `${pathInside(env.root, item) ? 'INSIDE' : 'OUTSIDE'} ${item}`),
    '--- browser profile roots ---',
    ...(browserDirs.length > 0 ? browserDirs : ['(no profile directory observed; Chromium launched with isolated temp root)']),
    '--- runtime environment allowlist ---',
    Object.keys(buildMinimalDshEnv(env, config.toolDir)).sort().join(','),
    '--- checks ---',
    ...diagnostics,
  ]
  writeTextFile(path.join(evidenceDir, 'isolation-check.log'), lines.join('\n') + '\n')
}

function nodeSatisfies(version: string, range: string): boolean {
  const parsed = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version)
  if (!parsed) return false
  const current = [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])]
  const compare = (left: number[], right: number[]): number => {
    for (let index = 0; index < 3; index += 1) {
      const diff = (left[index] ?? 0) - (right[index] ?? 0)
      if (diff !== 0) return diff
    }
    return 0
  }
  for (const rawComparator of range.split('||').map((item) => item.trim()).filter(Boolean)) {
    if (rawComparator.startsWith('^')) {
      const base = rawComparator.slice(1).split('.').map((item) => Number.parseInt(item, 10))
      if (base.length !== 3 || base.some((item) => !Number.isFinite(item))) continue
      const upper = [base[0] + 1, 0, 0]
      if (compare(current, base) >= 0 && compare(current, upper) < 0) return true
    } else if (rawComparator.startsWith('>=')) {
      const base = rawComparator.slice(2).split('.').map((item) => Number.parseInt(item, 10))
      if (base.length === 3 && base.every((item) => Number.isFinite(item)) && compare(current, base) >= 0) return true
    } else {
      const exact = rawComparator.split('.').map((item) => Number.parseInt(item, 10))
      if (exact.length === 3 && compare(current, exact) === 0) return true
    }
  }
  return false
}

async function gitStatus(repoRoot: string): Promise<{ clean: boolean; text: string; exitCode: number | null }> {
  const result = await runProcess('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: repoRoot,
    allowNonZero: true,
    timeoutMs: 30_000,
    label: 'git status',
  })
  return { clean: result.exitCode === 0 && result.stdout.trim() === '', text: result.stdout.trim(), exitCode: result.exitCode }
}

function verifyProtectedFiles(root: string, requireTypecheckTest: boolean): string[] {
  const errors: string[] = []
  for (const [relative, expected] of Object.entries(PROTECTED_HASHES)) {
    if (!requireTypecheckTest && relative === 'test/typecheck.test.ts') continue
    const file = path.join(root, ...relative.split('/'))
    if (!fs.existsSync(file)) {
      errors.push(`protected file missing: ${relative}`)
      continue
    }
    const actual = computeSha256(file)
    if (actual !== expected) errors.push(`protected file hash mismatch: ${relative}`)
  }
  return errors
}

function findSessionFiles(root: string, current = ''): string[] {
  const directory = current === '' ? root : path.join(root, ...current.split('/'))
  if (!fs.existsSync(directory)) return []
  const results: string[] = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = current === '' ? entry.name : current + '/' + entry.name
    if (entry.isDirectory()) results.push(...findSessionFiles(root, relative))
    else if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') results.push(path.join(root, ...relative.split('/')))
  }
  return results
}

function readJsonLines(file: string): Record<string, unknown>[] {
  const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').map((line) => JSON.parse(line) as Record<string, unknown>)
}

interface SyntheticSessionInfo {
  sessionId: string
  file: string
  method: string
  reason: string
  priorEvents: number
  appendedEvents: string[]
  cacheEntriesRemoved: string[]
}

function createSyntheticNonBlankSession(env: IsolatedEnvironment): SyntheticSessionInfo {
  assertContainedPath(env.root, env.dshHome, 'isolated DSH_HOME')
  const workspaceFile = assertContainedPath(env.dshHome, path.join(env.dshHome, 'storages', 'workspace.json'), 'synthetic workspace metadata')
  const sessionsRoot = assertContainedPath(env.dshHome, path.join(env.dshHome, 'sessions'), 'synthetic session root')
  const files = findSessionFiles(sessionsRoot)
  if (files.length === 0) throw new Error('no DSH session file was created by the blank UI session')
  const workspace = JSON.parse(fs.readFileSync(workspaceFile, 'utf8')) as { tables?: { workspaces?: Record<string, { sessionIds?: string[] }> } }
  const sessionIds = new Set<string>()
  for (const workspaceEntry of Object.values(workspace.tables?.workspaces ?? {})) {
    for (const id of workspaceEntry.sessionIds ?? []) sessionIds.add(id)
  }
  const candidates = files.map((file) => {
    const lines = readJsonLines(file)
    const header = lines[0]
    const id = typeof header?.id === 'string' ? header.id : path.basename(path.dirname(file))
    return { file, lines, id, mtime: fs.statSync(file).mtimeMs }
  }).filter((item) => item.lines.length > 0 && item.lines[0]?.type === 'session' && sessionIds.has(item.id))
    .filter((item) => !item.lines.some((line) => line.type === 'turn/start'))
    .sort((left, right) => right.mtime - left.mtime)
  if (candidates.length === 0) throw new Error('no blank session referenced by the isolated workspace is available for a minimal synthetic fixture')
  const chosen = candidates[0]
  if (!chosen) throw new Error('synthetic session candidate selection failed')
  const chosenFile = assertContainedPath(env.dshHome, chosen.file, 'synthetic session file')
  const header = chosen.lines[0]
  if (!header) throw new Error('session header is missing')
  const now = Date.now()
  const maxSeq = chosen.lines.reduce((max, line) => Math.max(max, typeof line.seq === 'number' ? line.seq : -1), -1)
  const events = [
    { type: 'turn/start', seq: maxSeq + 1, time: now, data: { turn: 1 } },
    { type: 'turn/end', seq: maxSeq + 2, time: now + 1, data: { turn: 1, reason: { kind: 'interrupted' } } },
  ]
  const headerLine = JSON.stringify(header) + '\n'
  const rest = [...chosen.lines.slice(1), ...events].map((line) => JSON.stringify(line)).join('\n') + '\n'
  fs.writeFileSync(assertContainedPath(env.dshHome, chosenFile, 'synthetic session write target'), Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(headerLine)),
    zlib.zstdCompressSync(Buffer.from(rest)),
  ]))
  const removed: string[] = []
  const projection = path.join(env.dshHome, 'storages', 'session_projcache', 'sessions', chosen.id + '.json')
  if (fs.existsSync(projection)) {
    fs.rmSync(assertContainedPath(env.dshHome, projection, 'synthetic projection cache'), { force: true })
    removed.push('storages/session_projcache/sessions/' + chosen.id + '.json')
  }
  const searchCache = path.join(env.dshHome, 'cache', 'session-search')
  if (fs.existsSync(searchCache)) {
    fs.rmSync(assertContainedPath(env.dshHome, searchCache, 'synthetic search cache'), { recursive: true, force: true })
    removed.push('cache/session-search')
  }
  return {
    sessionId: chosen.id,
    file: chosen.file,
    method: 'UI 点击新会话创建空白会话后，在隔离 DSH_HOME 中为该会话追加 turn/start(turn=1) 与 turn/end(interrupted) 最小合成事件，并清理投影缓存；未发送会话消息、未调用模型。',
    reason: '为验证非空白会话中的真实分析面板入口与空分析状态，测试为隔离 DSH_HOME 中的新会话写入最小合成轮次标记。',
    priorEvents: chosen.lines.length - 1,
    appendedEvents: ['turn/start', 'turn/end'],
    cacheEntriesRemoved: removed,
  }
}

const SYNTHETIC_TRASH_SPECS = [
  { path: 'tidy-alpha.txt', copyContent: 'trash-copy-alpha-v1\n', originalContent: 'workspace-original-alpha-v1\n' },
  { path: 'nested/deep/tidy-beta.txt', copyContent: 'trash-copy-beta-nested-v1-longer\n', originalContent: 'workspace-original-beta-v1-longer\n' },
] as const

type SyntheticTrashFile = typeof SYNTHETIC_TRASH_SPECS[number] & {
  copySize: number
  originalSize: number
  copySha256: string
  originalSha256: string
}

interface SyntheticTrashFixture {
  batchId: string
  batchDir: string
  manifestPath: string
  trashRoot: string
  root: string
  createdAt: string
  sequence: number
  sessionId: string
  bytes: number
  files: SyntheticTrashFile[]
}

type DiskFileState = { exists: boolean; sha256: string; size: number }

interface SyntheticTrashDiskState {
  manifestExists: boolean
  manifestRaw: string
  batchEntries: string[]
  trashEntries: string[]
  copies: Record<string, DiskFileState>
  originals: Record<string, DiskFileState>
}

function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function ensureFixtureDirectory(root: string, target: string, label: string, allowExisting: boolean): string {
  let resolved = assertContainedPath(root, target, label)
  const existing = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (existing) {
    if (!allowExisting) throw new Error(`${label} already exists; refusing to overwrite`)
    if (!existing.isDirectory() || existing.isSymbolicLink()) throw new Error(`${label} is not a regular directory`)
    return assertContainedPath(root, resolved, label)
  }
  fs.mkdirSync(resolved)
  const created = fs.lstatSync(resolved)
  if (!created.isDirectory() || created.isSymbolicLink()) throw new Error(`${label} is not a regular directory after creation`)
  resolved = assertContainedPath(root, resolved, label)
  return resolved
}

function writeSyntheticExclusiveFile(root: string, relative: string, content: string, label: string): string {
  const segments = relative.split('/')
  assertCondition(segments.length > 0 && segments.every((segment) => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\')), `${label} has an unsafe relative path`)
  let current = root
  for (const segment of segments.slice(0, -1)) {
    const next = path.join(current, segment)
    const resolved = assertContainedPath(root, next, label)
    const stat = fs.lstatSync(resolved, { throwIfNoEntry: false })
    if (!stat) {
      fs.mkdirSync(resolved)
      const created = fs.lstatSync(resolved)
      assertCondition(created.isDirectory() && !created.isSymbolicLink(), `${label} parent is not a regular directory`)
      current = assertContainedPath(root, resolved, label)
    } else {
      assertCondition(stat.isDirectory() && !stat.isSymbolicLink(), `${label} traverses a non-directory or link`)
      current = resolved
    }
  }
  const leaf = segments[segments.length - 1]
  assertCondition(leaf !== undefined, `${label} path has no file name`)
  const target = assertContainedPath(root, path.join(current, leaf), label)
  fs.writeFileSync(target, content, { encoding: 'utf8', flag: 'wx' })
  const stat = fs.lstatSync(target)
  assertCondition(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, `${label} is not a regular exclusive file`)
  return target
}

function createSyntheticTrashBatch(env: IsolatedEnvironment, sessionId: string): SyntheticTrashFixture {
  assertContainedPath(env.root, env.dshHome, 'isolated DSH_HOME for synthetic trash')
  const pluginHome = ensureFixtureDirectory(env.root, path.join(env.dshHome, 'session-tidy'), 'isolated plugin home', true)
  assertContainedPath(env.dshHome, pluginHome, 'isolated plugin home boundary')
  const trashRoot = ensureFixtureDirectory(env.root, path.join(pluginHome, 'trash'), 'synthetic trash root', true)
  assertContainedPath(env.dshHome, trashRoot, 'synthetic trash root boundary')
  const existing = fs.readdirSync(trashRoot)
  assertCondition(existing.length === 0, 'synthetic trash root already contains entries; refusing to overwrite')
  const now = new Date()
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  let batchId = ''
  let batchDir = ''
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidateId = `${stamp}-fixture-${crypto.randomBytes(2).toString('hex')}`
    const candidate = assertContainedPath(trashRoot, path.join(trashRoot, candidateId), 'synthetic trash batch directory')
    try {
      fs.mkdirSync(candidate)
      batchId = candidateId
      batchDir = assertContainedPath(trashRoot, candidate, 'synthetic trash batch directory')
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw error
    }
  }
  assertCondition(batchId !== '' && batchDir !== '', 'could not exclusively create a synthetic trash batch directory')
  const filesDir = ensureFixtureDirectory(env.root, path.join(batchDir, 'files'), 'synthetic trash files directory', false)
  assertContainedPath(batchDir, filesDir, 'synthetic trash files directory boundary')
  const files: SyntheticTrashFile[] = []
  for (const spec of SYNTHETIC_TRASH_SPECS) {
    const copyTarget = writeSyntheticExclusiveFile(filesDir, spec.path, spec.copyContent, 'synthetic trash copy')
    const originalTarget = writeSyntheticExclusiveFile(env.workspace, spec.path, spec.originalContent, 'synthetic workspace original')
    const copySize = Buffer.byteLength(spec.copyContent, 'utf8')
    const originalSize = Buffer.byteLength(spec.originalContent, 'utf8')
    files.push({
      ...spec,
      copySize,
      originalSize,
      copySha256: computeSha256(copyTarget),
      originalSha256: computeSha256(originalTarget),
    })
  }
  assertCondition(files.length === 2 && files[0]?.copySize !== files[1]?.copySize, 'synthetic trash copies must have known distinct sizes')
  const bytes = files.reduce((sum, file) => sum + file.copySize, 0)
  const manifest = {
    version: 1,
    id: batchId,
    createdAt: now.toISOString(),
    sequence: 1,
    sessionId,
    root: env.workspace,
    note: null,
    bytes,
    files: files.map((file) => ({ path: file.path, size: file.copySize })),
  }
  const manifestPath = assertContainedPath(batchDir, path.join(batchDir, 'manifest.json'), 'synthetic trash manifest')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
  const batchEntries = fs.readdirSync(batchDir).sort()
  assertCondition(JSON.stringify(batchEntries) === JSON.stringify(['files', 'manifest.json']), 'synthetic trash batch has unexpected entries')
  assertCondition(fs.readdirSync(trashRoot).length === 1, 'synthetic trash root must contain only the new batch')
  return {
    batchId,
    batchDir,
    manifestPath,
    trashRoot,
    root: env.workspace,
    createdAt: now.toISOString(),
    sequence: 1,
    sessionId,
    bytes,
    files,
  }
}

function readDiskFileState(boundaryRoot: string, target: string, label: string): DiskFileState {
  const resolved = assertContainedPath(boundaryRoot, target, label)
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false })
  if (!stat) return { exists: false, sha256: '', size: 0 }
  assertCondition(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, `${label} is not a regular non-link file`)
  return { exists: true, sha256: computeSha256(resolved), size: Number(stat.size) }
}

function readSyntheticTrashDiskState(env: IsolatedEnvironment, fixture: SyntheticTrashFixture): SyntheticTrashDiskState {
  const batchStat = fs.lstatSync(fixture.batchDir, { throwIfNoEntry: false })
  let manifestExists = false
  let manifestRaw = ''
  let batchEntries: string[] = []
  if (batchStat) {
    assertContainedPath(fixture.trashRoot, fixture.batchDir, 'synthetic batch state')
    assertCondition(batchStat.isDirectory() && !batchStat.isSymbolicLink(), 'synthetic batch path is not a regular directory')
    batchEntries = fs.readdirSync(fixture.batchDir).sort()
    const manifestStat = fs.lstatSync(fixture.manifestPath, { throwIfNoEntry: false })
    if (manifestStat) {
      const manifestResolved = assertContainedPath(fixture.batchDir, fixture.manifestPath, 'synthetic manifest state')
      const stat = fs.lstatSync(manifestResolved)
      assertCondition(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1, 'synthetic manifest is not a regular non-link file')
      manifestRaw = fs.readFileSync(manifestResolved, 'utf8')
      manifestExists = true
    }
  }
  const copies: Record<string, DiskFileState> = {}
  const originals: Record<string, DiskFileState> = {}
  for (const file of fixture.files) {
    const copyTarget = path.join(fixture.batchDir, 'files', ...file.path.split('/'))
    const originalTarget = path.join(env.workspace, ...file.path.split('/'))
    copies[file.path] = batchStat
      ? readDiskFileState(fixture.batchDir, copyTarget, 'synthetic trash copy state')
      : { exists: false, sha256: '', size: 0 }
    originals[file.path] = readDiskFileState(env.workspace, originalTarget, 'synthetic workspace original state')
  }
  let trashEntries: string[] = []
  const trashStat = fs.lstatSync(fixture.trashRoot, { throwIfNoEntry: false })
  if (trashStat) {
    assertContainedPath(env.root, fixture.trashRoot, 'synthetic trash root state')
    assertCondition(trashStat.isDirectory() && !trashStat.isSymbolicLink(), 'synthetic trash root is not a regular directory')
    trashEntries = fs.readdirSync(fixture.trashRoot).sort()
  }
  return { manifestExists, manifestRaw, batchEntries, trashEntries, copies, originals }
}

function assertSyntheticOriginalsUnchanged(state: SyntheticTrashDiskState, fixture: SyntheticTrashFixture): void {
  for (const file of fixture.files) {
    const original = state.originals[file.path]
    assertCondition(original?.exists === true && original.size === file.originalSize
      && original.sha256 === file.originalSha256, `workspace original ${file.path} changed`)
  }
}

interface TrashListView {
  batches: Array<{
    batchId: string
    createdAt: string
    root: string
    sessionId: string
    bytes: number
    files: Array<{ path: string; size: number }>
    revision: string
  }>
  summary: Record<'batches' | 'files' | 'bytes' | 'abnormal' | 'pending', number>
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireInteger(value: unknown, label: string): number {
  assertCondition(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, `${label} must be a non-negative integer`)
  return value
}

function parseTrashListView(value: unknown): TrashListView {
  assertCondition(isRecordValue(value), 'trash-batches response must be a JSON object')
  const batchesRaw = value.batches
  const summaryRaw = value.summary
  assertCondition(Array.isArray(batchesRaw) && isRecordValue(summaryRaw), 'trash-batches response is missing batches or summary')
  const batches: TrashListView['batches'] = batchesRaw.map((item, index) => {
    const label = `trash-batches.batches[${index}]`
    assertCondition(isRecordValue(item), `${label} must be an object`)
    assertCondition(typeof item.batchId === 'string' && item.batchId !== '', `${label}.batchId is invalid`)
    assertCondition(typeof item.createdAt === 'string' && item.createdAt !== '', `${label}.createdAt is invalid`)
    assertCondition(typeof item.root === 'string' && item.root !== '', `${label}.root is invalid`)
    assertCondition(typeof item.sessionId === 'string', `${label}.sessionId is invalid`)
    assertCondition(typeof item.revision === 'string' && /^[0-9a-f]{64}$/.test(item.revision), `${label}.revision is invalid`)
    const bytes = requireInteger(item.bytes, `${label}.bytes`)
    assertCondition(Array.isArray(item.files), `${label}.files must be an array`)
    const files = item.files.map((file, fileIndex) => {
      assertCondition(isRecordValue(file), `${label}.files[${fileIndex}] must be an object`)
      assertCondition(typeof file.path === 'string' && file.path !== '', `${label}.files[${fileIndex}].path is invalid`)
      return { path: file.path, size: requireInteger(file.size, `${label}.files[${fileIndex}].size`) }
    })
    return { batchId: item.batchId, createdAt: item.createdAt, root: item.root, sessionId: item.sessionId, bytes, files, revision: item.revision }
  })
  const summary = Object.fromEntries((['batches', 'files', 'bytes', 'abnormal', 'pending'] as const)
    .map((key) => [key, requireInteger(summaryRaw[key], `trash-batches.summary.${key}`)])) as TrashListView['summary']
  return { batches, summary }
}

const TRASH_COUNTER_KEYS = ['batches', 'files', 'bytes', 'abnormal', 'pending', 'eligibleBatches', 'eligibleBytes'] as const
type TrashCounters = Record<typeof TRASH_COUNTER_KEYS[number], number>

function trashCounters(payload: Record<string, unknown>, label: string): TrashCounters {
  const trash = payload.trash
  assertCondition(isRecordValue(trash), `${label}.trash must be an object`)
  return Object.fromEntries(TRASH_COUNTER_KEYS.map((key) => [key, requireInteger(trash[key], `${label}.trash.${key}`)])) as TrashCounters
}

interface PhaseStopResult {
  browserClose: Awaited<ReturnType<DshBrowser['close']>>
  stop: Awaited<ReturnType<DshInstance['stop']>>
  portClosed: boolean
  browserPidAlive: boolean
  dshPidAlive: boolean
  registryEmpty: boolean
  cleanupErrors: string[]
  hostLogAnalysis: ReturnType<typeof analyzeHostOutput>
  cleanupPass: boolean
}

async function stopPhaseHost(
  browserInstance: DshBrowser,
  dshInstance: DshInstance,
  hostLog: HostLogCollector | undefined,
  registry: ProcessRegistry,
): Promise<PhaseStopResult> {
  hostLog?.observe('pre-stop', `readyAt=${dshInstance.readyAt}\n${dshInstance.logOutput}`)
  let browserClose: Awaited<ReturnType<DshBrowser['close']>>
  try {
    browserClose = await browserInstance.close()
  } catch (error) {
    browserClose = {
      browserPid: browserInstance.state.browserPid, browserClosed: false, contextClosed: false, serverClosed: false,
      tempDirsRemaining: [], errors: [errorText(error)], tempCleanupErrors: [],
    }
  }
  let stop: Awaited<ReturnType<DshInstance['stop']>>
  try {
    stop = await dshInstance.stop()
  } catch (error) {
    stop = {
      pid: dshInstance.pid, wasAlive: true, exited: false, stillAlive: isProcessAlive(dshInstance.pid),
      exitCode: dshInstance.exitCode, signal: dshInstance.signal, error: errorText(error),
    }
  }
  const portClosed = await waitForLoopbackPortClosed(dshInstance.port)
  const browserPidAlive = isProcessAlive(browserClose.browserPid)
  const dshPidAlive = isProcessAlive(dshInstance.pid)
  const registryEmpty = registry.size === 0
  hostLog?.observe('post-stop', `readyAt=${dshInstance.readyAt}\nexitCode=${String(stop.exitCode)} signal=${String(stop.signal)}\n${JSON.stringify({ stop, portClosed, browserClose })}\n${dshInstance.logOutput}`)
  const hostLogAnalysis = analyzeHostOutput(hostLog?.render() ?? dshInstance.logOutput)
  const cleanupErrors = [...browserClose.errors, ...browserClose.tempCleanupErrors]
  const cleanupPass = browserClose.browserClosed && browserClose.tempDirsRemaining.length === 0
    && cleanupErrors.length === 0 && stop.exited && !browserPidAlive && !dshPidAlive && portClosed
    && registryEmpty && hostLogAnalysis.ok
  return { browserClose, stop, portClosed, browserPidAlive, dshPidAlive, registryEmpty, cleanupErrors, hostLogAnalysis, cleanupPass }
}

function cmdPath(relative: string): string {
  return relative.split('/').join(path.sep)
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.stack ?? error.message : String(error)
}

function writeDiagnosticsLog(evidenceDir: string, runLabel: string, state: { diagnostics: BrowserDiagnostic[]; pluginResponses: Array<{ url: string; status: number; contentType: string }> }): void {
  const file = path.join(evidenceDir, 'browser-console.log')
  const lines: string[] = []
  if (fs.existsSync(file)) lines.push(fs.readFileSync(file, 'utf8').trimEnd())
  lines.push(`--- run=${runLabel} diagnostics=${state.diagnostics.length} pluginResponses=${state.pluginResponses.length} ---`)
  for (const diagnostic of state.diagnostics) {
    const pluginErrors = findPluginRuntimeErrors([diagnostic], PACKAGE_NAME)
    lines.push(`${JSON.stringify({ kind: diagnostic.kind, type: diagnostic.type ?? null, text: diagnostic.text, url: diagnostic.url ?? null, pluginError: pluginErrors.length > 0 })}`)
  }
  if (state.diagnostics.length === 0) lines.push('(no console messages, page errors or failed requests)')
  lines.push(`pluginResponses=${JSON.stringify(state.pluginResponses)}`)
  writeTextFile(file, lines.filter((line) => line !== '').join('\n') + '\n')
}

async function main(): Promise<void> {
  const config = parseConfig()
  if (fs.existsSync(config.evidenceDir) && fs.readdirSync(config.evidenceDir).length > 0) {
    throw new Error(`refusing to overwrite existing evidence directory: ${config.evidenceDir}`)
  }
  fs.mkdirSync(config.evidenceDir, { recursive: true })
  ensureScreenshotDirectory(config.evidenceDir)
  if (pathInside(config.repoRoot, config.evidenceDir)) throw new Error('evidence directory must be outside the checked-out repository')
  const originalBoundary = captureEnvironmentBoundary(process.env)
  const recorder = new Recorder(config.platform)
  const startedAt = new Date().toISOString()
  let env: IsolatedEnvironment | undefined
  let registry = new ProcessRegistry(`run-${config.runId}-${config.runAttempt}`)
  let dsh: DshInstance | undefined
  let coldDsh: DshInstance | undefined
  let browser: DshBrowser | undefined
  let coldBrowser: DshBrowser | undefined
  let fatalReason = ''
  const environmentData: Record<string, unknown> = { startedAt, evidenceDir: config.evidenceDir }
  let httpResults: Record<string, unknown> = {
    schema: 1,
    kind: 'http-results',
    runId: config.runId,
    runAttempt: config.runAttempt,
    workflowSha: config.workflowSha,
    candidateSourceSha: config.sourceSha,
    candidateSha256: config.candidateSha,
    platform: config.platform,
    processPlatform: process.platform,
  }
  let observerFirst: unknown
  let observerCold: unknown
  let installLogWritten = false
  let coldVerify: Awaited<ReturnType<typeof verifyPluginHttp>> | undefined
  let firstVerify: Awaited<ReturnType<typeof verifyPluginHttp>> | undefined
  let bundleEvidence: ClientBundleEvidence | undefined
  let syntheticInfo: SyntheticSessionInfo | undefined
  let gitBefore: { clean: boolean; text: string; exitCode: number | null } | undefined
  let gitAfter: { clean: boolean; text: string; exitCode: number | null } | undefined
  let protectedErrors: string[] = []
  let f01Recorded = false
  let firstHostLog: HostLogCollector | undefined
  let coldHostLog: HostLogCollector | undefined
  let trashDsh: DshInstance | undefined
  let trashBrowser: DshBrowser | undefined
  let trashHostLog: HostLogCollector | undefined
  let restartDsh: DshInstance | undefined
  let restartBrowser: DshBrowser | undefined
  let restartHostLog: HostLogCollector | undefined
  let restartLogBase = ''
  const coldRestartTail: string[] = []
  let runtimeCredentialKeys: string[] = []
  const allDiagnostics: BrowserDiagnostic[] = []
  let observerTrash: unknown
  let observerRestart: unknown
  const flushedNewBrowsers = new WeakSet<DshBrowser>()
  const persistedHostLogs = new WeakSet<HostLogCollector>()

  const writeCurrentEnvironment = () => {
    if (!env) return
    writeEnvironment(config.evidenceDir, config, {
      ...environmentData,
      isolatedRoot: env.root,
      dshHome: env.dshHome,
      profileDir: env.profileDir,
      workspace: env.workspace,
      home: env.home,
      documents: env.documents,
      browserTempRoot: env.browserData,
      dshPackageVersion: environmentData.dshVersion ?? config.expectedDshVersion,
    })
  }
  const writeHttpResults = () => {
    writeJsonFile(path.join(config.evidenceDir, 'http-results.json'), httpResults)
  }
  const writePlatformResults = (cases: CaseResult[]) => {
    writeJsonFile(path.join(config.evidenceDir, 'results.json'), {
      schema: 1,
      kind: 'platform-results',
      runId: config.runId,
      runAttempt: config.runAttempt,
      workflowSha: config.workflowSha,
      candidateSourceSha: config.sourceSha,
      candidateSha256: config.candidateSha,
      packageVersion: config.expectedVersion,
      dshVersion: config.expectedDshVersion,
      platform: config.platform,
      generatedAt: new Date().toISOString(),
      overallStatus: recorder.overall(),
      cases,
    })
  }
  const writeColdRestartLog = () => {
    if (restartLogBase === '') return
    const tail = coldHostLog ? '\n--- cold host log ---\n' + coldHostLog.render() : ''
    writeTextFile(path.join(config.evidenceDir, 'restart.log'), restartLogBase + tail
      + (coldRestartTail.length > 0 ? '\n' + coldRestartTail.join('\n') + '\n' : ''))
  }
  const persistHostLog = (label: string, collector: HostLogCollector | undefined) => {
    if (!collector || persistedHostLogs.has(collector)) return
    persistedHostLogs.add(collector)
    appendText(path.join(config.evidenceDir, 'restart.log'), `\n--- ${label} host log ---\n` + collector.render())
  }
  const flushNewBrowserDiagnostics = (label: string, browserInstance: DshBrowser | undefined) => {
    if (!browserInstance || flushedNewBrowsers.has(browserInstance)) return
    flushedNewBrowsers.add(browserInstance)
    writeDiagnosticsLog(config.evidenceDir, label, browserInstance.state)
    allDiagnostics.push(...browserInstance.state.diagnostics)
  }
  const evaluateD02 = (label: string): boolean => {
    const started = new Date().toISOString()
    try {
      const combined = allDiagnostics
      const pluginErrors = findPluginRuntimeErrors(combined, PACKAGE_NAME)
      assertNoPluginRuntimeErrors(combined, PACKAGE_NAME)
      recorder.pass('D02', {
        operation: 'classify all Chromium console messages, pageerror and requestfailed events for plugin relevance',
        expected: 'no plugin-related runtime error or failed plugin resource; unrelated host warnings recorded separately',
        actual: `${label}; all runs diagnostics=${combined.length}; pluginErrors=${pluginErrors.length}; unrelated host warnings kept separate`,
        startedAt: started,
        evidence: ['browser-console.log'],
      })
      return true
    } catch (error) {
      recorder.fail('D02', {
        operation: 'classify Chromium diagnostics for plugin errors',
        expected: 'zero plugin-related runtime errors',
        actual: `${label}; ${errorText(error)}`,
        startedAt: started,
        evidence: ['browser-console.log'],
        error: errorText(error),
      })
      return false
    }
  }
  const blockD06D07 = (reason: string) => {
    const started = new Date().toISOString()
    for (const id of ['D06', 'D07'] as const) {
      if (!recorder.has(id)) {
        recorder.record(id, 'BLOCKED', {
          operation: 'check synthetic trash fixture prerequisites',
          expected: 'C08, D03, D04, D05 PASS and cold-instance cleanup verified before creating the synthetic trash batch',
          actual: sanitizeText(reason),
          startedAt: started,
        })
      }
    }
  }
  const startPhaseHost = async (
    label: string,
    isolatedEnv: IsolatedEnvironment,
    expectedAutoAnalyze: boolean,
    onActive: (state: { dsh?: DshInstance; browser?: DshBrowser; hostLog?: HostLogCollector }) => void,
  ) => {
    const instance = await DshInstance.start({
      env: isolatedEnv, toolDir: config.toolDir, registry, artifactsCandidateDir: config.artifactDir,
      observerDir: path.join(config.toolDir, 'observer'), log: () => {},
    })
    const hostLog = new HostLogCollector({ pid: instance.pid, port: instance.port, startedAt: instance.startedAt })
    onActive({ dsh: instance, hostLog })
    const portPrefix = label === 'd06-d07' ? 'trash' : 'restart'
    environmentData[`${portPrefix}Pid`] = instance.pid
    environmentData[`${portPrefix}Port`] = instance.port
    environmentData[`${portPrefix}ReadyAt`] = instance.readyAt
    writeCurrentEnvironment()
    hostLog.observe('initial', `readyAt=${instance.readyAt}\nauthUrl=${sanitizeText(instance.authUrl)}\n${instance.logOutput}`)
    const initialAnalysis = analyzeHostOutput(hostLog.render())
    assertCondition(initialAnalysis.ok, `${label} host log reported failures on start: ${initialAnalysis.failures.join('; ')}`)
    const phaseEnv = buildMinimalDshEnv(isolatedEnv, config.toolDir)
    const phaseEnvKeys = Object.keys(phaseEnv)
    const phaseCredentialKeys = phaseEnvKeys.filter((key) => /(?:TOKEN|SECRET|COOKIE|API_KEY|PASSWORD)/i.test(key))
    const phaseLoopback = /^http:\/\/127\.0\.0\.1:\d+\//.test(instance.authUrl)
    assertCondition(samePath(String(phaseEnv.DSH_HOME ?? ''), isolatedEnv.dshHome)
      && samePath(String(phaseEnv.HOME ?? ''), isolatedEnv.home)
      && instance.isAlive() && registry.isOwned(instance.pid) && phaseLoopback && phaseCredentialKeys.length === 0,
    `${label} runtime process/port/environment isolation check failed`)
    assertCondition(instance.port > 0 && instance.port !== 3080, `${label} DSH did not use a private loopback port`)
    for (const [target, boundaryLabel] of [
      [isolatedEnv.dshHome, 'DSH_HOME'], [isolatedEnv.profileDir, 'profile'],
      [isolatedEnv.workspace, 'workspace'], [isolatedEnv.documents, 'documents'],
      [isolatedEnv.browserData, 'browser data'], [isolatedEnv.tempDir, 'temp'],
      [isolatedEnv.patchFile, 'documents patch'], [isolatedEnv.home, 'home'],
    ] as const) {
      assertContainedPath(isolatedEnv.root, target, `${label} ${boundaryLabel}`)
    }
    const phaseBrowser = new DshBrowser(isolatedEnv, registry)
    onActive({ dsh: instance, browser: phaseBrowser, hostLog })
    await phaseBrowser.start()
    for (const name of phaseBrowser.state.browserProfileDirs) {
      assertContainedPath(isolatedEnv.browserData, path.join(isolatedEnv.browserData, name), `${label} browser profile directory`)
    }
    appendText(path.join(config.evidenceDir, 'isolation-check.log'), [
      `--- ${label} phase ---`,
      `DSH pid=${instance.pid} registered and alive at port=${instance.port} on 127.0.0.1`,
      `runtime env keys=${phaseEnvKeys.join(',')} credentialKeyCount=${phaseCredentialKeys.length}`,
      `browser pid=${phaseBrowser.state.browserPid} registered with isolated browser temp root; profile dirs=${JSON.stringify(phaseBrowser.state.browserProfileDirs)}`,
      'path containment: DSH_HOME, profile, workspace, documents, browser data and temp remain inside the isolated root',
    ].join('\n') + '\n')
    await phaseBrowser.authenticateAndOpen(instance.authUrl)
    const verified = await verifyPluginHttp({
      browser: phaseBrowser, env: isolatedEnv, expectedPlatform: config.platform,
      expectedVersion: config.expectedVersion, expectedDshVersion: config.expectedDshVersion,
      repoRoot: config.repoRoot, candidateSourceDir: config.candidateSourceDir,
      expectedAutoAnalyze, baseUrl: `http://127.0.0.1:${instance.port}`,
    })
    const observerProcess = (verified.observer as { process?: { platform?: unknown } } | undefined)?.process
    const observerPlatform = typeof observerProcess?.platform === 'string' ? observerProcess.platform : ''
    const expectedProcessPlatform = config.platform === 'windows' ? 'win32' : 'linux'
    assertCondition(observerPlatform === expectedProcessPlatform, `${label} observer platform is ${observerPlatform}, expected ${expectedProcessPlatform}`)
    if (typeof environmentData.observerPlatform === 'string' && environmentData.observerPlatform !== '') {
      assertCondition(environmentData.observerPlatform === observerPlatform, `${label} observer platform differs from first instance`)
    }
    appendText(path.join(config.evidenceDir, 'plugin-registration.log'), [
      '', `=== ${label} observer state ===`, JSON.stringify(verified.observer, null, 2),
    ].join('\n') + '\n')
    hostLog.observe('post-verify', `readyAt=${instance.readyAt}\n${instance.logOutput}`)
    const postVerifyAnalysis = analyzeHostOutput(hostLog.render())
    assertCondition(postVerifyAnalysis.ok, `${label} host log reported failures after verification: ${postVerifyAnalysis.failures.join('; ')}`)
    return { instance, browser: phaseBrowser, hostLog, observer: verified.observer }
  }
  const finishPhaseHost = async (
    label: string,
    dshInstance: DshInstance,
    browserInstance: DshBrowser,
    hostLog: HostLogCollector | undefined,
  ): Promise<PhaseStopResult> => {
    flushNewBrowserDiagnostics(label, browserInstance)
    const result = await stopPhaseHost(browserInstance, dshInstance, hostLog, registry)
    persistHostLog(label, hostLog)
    appendText(path.join(config.evidenceDir, 'cleanup.log'), `\n--- ${label} cleanup ---\n${JSON.stringify({ label, ...result })}\n`)
    return result
  }
  const verifyClearedTrash = async (
    label: string,
    browserInstance: DshBrowser,
    isolatedEnv: IsolatedEnvironment,
    fixture: SyntheticTrashFixture,
  ): Promise<SyntheticTrashDiskState> => {
    const list = parseTrashListView((await fetchSameOriginJson(browserInstance, '/plugins/dsh-session-tidy/trash-batches')).data)
    assertCondition(list.batches.length === 0 && Object.values(list.summary).every((value) => value === 0), `${label} trash list is not empty`)
    const retention = validateRetentionPayload((await fetchSameOriginJson(browserInstance, RETENTION_VIEW_ENDPOINT)).data, { requireEmpty: true })
    assertCondition(Object.values(trashCounters(retention, label)).every((value) => value === 0) && retention.sweep === null, `${label} retention capacity is not zero or sweep is abnormal`)
    const disk = readSyntheticTrashDiskState(isolatedEnv, fixture)
    assertCondition(!disk.manifestExists && !fs.existsSync(fixture.batchDir) && disk.trashEntries.length === 0
      && Object.values(disk.copies).every((item) => !item.exists), `${label} batch directory, trash entries or copies still exist`)
    assertSyntheticOriginalsUnchanged(disk, fixture)
    return disk
  }

  try {
    // A02/A03 and baseline environment.
    const platformStarted = new Date().toISOString()
    const expectedPlatform = config.platform === 'windows' ? 'win32' : 'linux'
    const dshPackageManifest = JSON.parse(fs.readFileSync(path.join(config.toolDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')) as { version?: string; engines?: { node?: string }; name?: string; license?: string }
    const actualDshVersion = dshVersionFromPackage(config.toolDir)
    const dshNodeRange = dshPackageManifest.engines?.node ?? ''
    const npmResult = await runNpm(['--version'], {
      cwd: config.toolDir,
      allowNonZero: true,
      timeoutMs: 60_000,
      label: 'npm --version',
    })
    const npmVersion = npmResult.stdout.trim().split(/\r?\n/).pop() ?? ''
    const platformOkay = process.platform === expectedPlatform
      && process.arch === 'x64'
      && actualDshVersion === config.expectedDshVersion
      && nodeSatisfies(process.version, '^24.22.3 || >=26.13.1')
      && nodeSatisfies(process.version, dshNodeRange)
      && /^\d+\.\d+\.\d+/.test(npmVersion)
    environmentData.osRelease = os.release()
    environmentData.osVersion = typeof os.version === 'function' ? os.version() : ''
    environmentData.arch = process.arch
    environmentData.nodeVersion = process.version
    environmentData.npmVersion = npmVersion
    environmentData.dshVersion = actualDshVersion
    environmentData.dshNodeEngine = dshNodeRange
    environmentData.dshLicense = dshPackageManifest.license ?? ''
    if (!platformOkay) {
      recorder.fail(config.platform === 'windows' ? 'A02' : 'A03', {
        operation: 'check process platform, arch, Node engine and exact DSH version',
        expected: `${expectedPlatform}/x64; Node satisfies ${dshNodeRange}; DSH ${config.expectedDshVersion}; npm version recorded`,
        actual: `platform=${process.platform} arch=${process.arch} node=${process.version} npm=${npmVersion} dsh=${actualDshVersion} range=${dshNodeRange}`,
        startedAt: platformStarted,
        exitCode: npmResult.exitCode,
        evidence: ['environment.json'],
      })
      throw new Error('platform/version requirements are not met')
    }
    recorder.pass(config.platform === 'windows' ? 'A02' : 'A03', {
      operation: 'check process platform, arch, Node engine and exact DSH version',
      expected: `${expectedPlatform}/x64; Node satisfies ${dshNodeRange}; DSH ${config.expectedDshVersion}; npm version recorded`,
      actual: `platform=${process.platform} arch=${process.arch} node=${process.version} npm=${npmVersion} dsh=${actualDshVersion}`,
      startedAt: platformStarted,
      exitCode: 0,
      evidence: ['environment.json'],
    })
    writeCurrentEnvironment()

    // A04: isolated paths, created under the OS temp root.
    gitBefore = await gitStatus(config.repoRoot)
    const a04Started = new Date().toISOString()
    env = createIsolatedEnvironment({ runId: config.runId, attempt: config.runAttempt, platform: config.platform })
    if (activityPathOutside(env.root, config.repoRoot)) {
      recorder.fail('A04', {
        operation: 'create all isolated data directories under the OS temp root',
        expected: 'DSH_HOME, profile, home, workspace, documents, browser data all inside the test root and outside the repository',
        actual: `root=${env.root}`,
        startedAt: a04Started,
        evidence: ['isolation-check.log'],
      })
      throw new Error('isolated environment overlaps the repository')
    }
    environmentData.isolatedRoot = env.root
    writeWorkspaceDocumentsPatch(env)
    const isolationInitial = [
      'root is under OS temp and outside the repository checkout',
      'DSH_HOME, profile, HOME/USERPROFILE, APPDATA/LOCALAPPDATA, workspace, documents, temp and browser data are created under the isolated root',
      'default workspace documents directory overridden by --patch to ' + env.documents,
      'no real DSH_HOME or real user documents directory is used',
    ]
    writeIsolationLog(config.evidenceDir, env, config, [], isolationInitial)
    recorder.pass('A04', {
      operation: 'create isolated DSH_HOME, profile, HOME/USERPROFILE, workspace, documents and browser data under a fresh temp root',
      expected: 'all data directories are contained in the isolated root and outside the repository',
      actual: `isolatedRoot=${env.root}; dshHome=${env.dshHome}; workspace=${env.workspace}; documents=${env.documents}`,
      startedAt: a04Started,
      evidence: ['isolation-check.log', 'environment.json'],
    })
    writeCurrentEnvironment()

    // Candidate artifact source and hash are trusted inputs for every platform.
    if (!fs.existsSync(config.artifactDir)) throw new Error(`candidate artifact directory is missing: ${config.artifactDir}`)
    const artifactTgz = path.join(config.artifactDir, 'candidate.tgz')
    if (!fs.existsSync(artifactTgz)) throw new Error('candidate artifact is missing candidate.tgz')
    const artifactHashFile = path.join(config.artifactDir, 'candidate.sha256')
    if (!fs.existsSync(artifactHashFile)) throw new Error('candidate artifact is missing candidate.sha256')
    const artifactExpected = fs.readFileSync(artifactHashFile, 'utf8').trim()
    if (artifactExpected !== config.candidateSha) throw new Error('candidate.sha256 does not match the trusted package job output')
    verifyCandidateHash(artifactTgz, config.candidateSha)
    const sourceCommitFile = path.join(config.artifactDir, 'source-commit.txt')
    if (!fs.existsSync(sourceCommitFile)) throw new Error('candidate artifact is missing source-commit.txt')
    const artifactSource = fs.readFileSync(sourceCommitFile, 'utf8').trim()
    if (artifactSource !== config.sourceSha) throw new Error(`candidate source-commit.txt ${artifactSource} does not match requested ${config.sourceSha}`)
    const extractedRoot = path.join(env.root, 'candidate-extracted')
    extractTarGz(artifactTgz, extractedRoot)
    validateCandidateDirectory(extractedRoot, { expectedVersion: config.expectedVersion })
    const candidateProtected = verifyProtectedFiles(extractedRoot, false)
    if (candidateProtected.length > 0) throw new Error('candidate protected file mismatch: ' + candidateProtected.join('; '))
    writeTextFile(path.join(config.evidenceDir, 'candidate-verification.log'), [
      `candidate.tgz sha256=${config.candidateSha}`,
      `source commit=${config.sourceSha}`,
      `extracted files=${fs.readdirSync(extractedRoot, { recursive: true }).length}`,
      'candidate package contents validated before installation',
    ].join('\n') + '\n')

    // C01: install the exact artifact into the isolated profile.
    const c01Started = new Date().toISOString()
    let installResult: Awaited<ReturnType<typeof installCandidateIntoProfile>>
    try {
      environmentData.candidateArtifact = artifactTgz
      installResult = await installCandidateIntoProfile({
        env, toolDir: config.toolDir, artifactsCandidateDir: config.artifactDir,
        observerDir: path.join(config.toolDir, 'observer'), expectedCandidateSha: config.candidateSha,
      })
      writeTextFile(path.join(config.evidenceDir, 'install.log'), installResult.log)
      installLogWritten = true
      environmentData.candidateDependencySpec = installResult.candidateDependencySpec
      environmentData.installedPackageRealDir = installResult.installedPackageRealDir
      environmentData.installedClientSha256 = installResult.installedClientSha256
      writeCurrentEnvironment()
      recorder.pass('C01', {
        operation: 'dsh plugin --profile web add <candidate.tgz> in the isolated DSH_HOME',
        expected: 'exit code 0; candidate installed from candidate.tgz; profile bundles include candidate exactly once',
        actual: `installed ${PACKAGE_NAME}@${config.expectedVersion} from candidate.tgz; bundles=${JSON.stringify((installResult.profilePackage.dsh as { profile?: { bundles?: unknown } })?.profile?.bundles ?? [])}`,
        startedAt: c01Started,
        exitCode: 0,
        evidence: ['install.log', 'candidate-verification.log'],
      })
    } catch (error) {
      writeTextFile(path.join(config.evidenceDir, 'install.log'), (installLogWritten ? fs.readFileSync(path.join(config.evidenceDir, 'install.log'), 'utf8') : '') + errorText(error) + '\n')
      recorder.fail('C01', {
        operation: 'install candidate artifact into isolated DSH profile',
        expected: 'official dsh plugin command exits 0 and selects the candidate bundle once',
        actual: errorText(error),
        startedAt: c01Started,
        evidence: ['install.log'],
        error: errorText(error),
      })
      throw error
    }

    // Start the first real DSH instance.
    const startStarted = new Date().toISOString()
    try {
      dsh = await DshInstance.start({ env, toolDir: config.toolDir, registry, artifactsCandidateDir: config.artifactDir, observerDir: path.join(config.toolDir, 'observer'), log: () => {} })
    } catch (error) {
      const message = errorText(error)
      writeTextFile(path.join(config.evidenceDir, 'startup.log'), message + '\n')
      recorder.fail('C04', {
        operation: 'start real DSH web with isolated DSH_HOME and profile',
        expected: 'DSH starts, reports a loopback URL and initializes the candidate plugin',
        actual: message,
        startedAt: startStarted,
        evidence: ['startup.log', 'install.log'],
        error: message,
      })
      throw error
    }
    firstHostLog = new HostLogCollector({ pid: dsh.pid, port: dsh.port, startedAt: dsh.startedAt })
    firstHostLog.observe('initial', `readyAt=${dsh.readyAt}\nauthUrl=${sanitizeText(dsh.authUrl)}\n${dsh.logOutput}`)
    firstHostLog.write(path.join(config.evidenceDir, 'startup.log'))
    environmentData.firstPid = dsh.pid
    environmentData.firstPort = dsh.port
    environmentData.firstReadyAt = dsh.readyAt
    writeCurrentEnvironment()
    const a05Started = new Date().toISOString()
    const a05Env = buildMinimalDshEnv(env, config.toolDir)
    const envKeys = Object.keys(a05Env)
    const credentialKeys = envKeys.filter((key) => /(?:TOKEN|SECRET|COOKIE|API_KEY|PASSWORD)/i.test(key))
    runtimeCredentialKeys = credentialKeys
    const loopbackOnly = /^http:\/\/127\.0\.0\.1:\d+\//.test(dsh.authUrl)
    const isolatedValues = samePath(String(a05Env.DSH_HOME ?? ''), env.dshHome) && samePath(String(a05Env.HOME ?? ''), env.home)
      && dsh.isAlive() && registry.isOwned(dsh.pid) && dsh.port !== 3080 && loopbackOnly && credentialKeys.length === 0
    if (!isolatedValues) {
      recorder.fail('A05', {
        operation: 'verify DSH process PID, private loopback port and minimal credential-free runtime environment',
        expected: 'registered live PID, loopback-only ephemeral port, isolated DSH_HOME/HOME and no token/key/cookie variables',
        actual: `pid=${dsh.pid} alive=${dsh.isAlive()} port=${dsh.port} loopback=${loopbackOnly} credentialKeyCount=${credentialKeys.length} envKeys=${envKeys.join(',')}`,
        startedAt: a05Started,
        evidence: ['isolation-check.log', 'startup.log'],
      })
      throw new Error('runtime process/port/environment isolation check failed')
    }
    writeIsolationLog(config.evidenceDir, env, config, [], [
      ...isolationInitial,
      `DSH pid=${dsh.pid} is registered and alive at port=${dsh.port} on 127.0.0.1`,
      `runtime env keys=${envKeys.join(',')}`,
      'no token/key/cookie variables are passed to DSH or the browser',
    ])
    recorder.pass('A05', {
      operation: 'verify DSH child PID registration, loopback ephemeral port and minimal environment allowlist',
      expected: 'registered live PID, 127.0.0.1 ephemeral port, isolated HOME/DSH_HOME and no credentials in runtime environment',
      actual: `pid=${dsh.pid} port=${dsh.port} loopback=true isolatedHome=true credentialKeyCount=0`,
      startedAt: a05Started,
      evidence: ['isolation-check.log', 'startup.log'],
    })

    // First browser session: authenticate with the one-time URL and verify Host HTTP/tool state.
    browser = new DshBrowser(env, registry)
    await browser.start()
    for (const name of browser.state.browserProfileDirs) {
      assertContainedPath(env.browserData, path.join(env.browserData, name), 'browser profile directory')
    }
    writeIsolationLog(config.evidenceDir, env, config, browser.state.browserProfileDirs, [
      ...isolationInitial,
      `DSH pid=${dsh.pid} registered and alive at port=${dsh.port}`,
      `browser pid=${browser.state.browserPid} registered with isolated browser temp root ${env.browserData}`,
      'browser profile directories observed: ' + JSON.stringify(browser.state.browserProfileDirs),
    ])
    await browser.authenticateAndOpen(dsh.authUrl)
    const c02Started = new Date().toISOString()
    firstVerify = await verifyPluginHttp({
      browser, env, expectedPlatform: config.platform, expectedVersion: config.expectedVersion, expectedDshVersion: config.expectedDshVersion,
      repoRoot: config.repoRoot, candidateSourceDir: config.candidateSourceDir, expectedAutoAnalyze: true,
      baseUrl: `http://127.0.0.1:${dsh.port}`,
    })
    observerFirst = firstVerify.observer
    const firstObserverProcess = (firstVerify.observer as { process?: { platform?: unknown } } | undefined)?.process
    environmentData.observerPlatform = typeof firstObserverProcess?.platform === 'string' ? firstObserverProcess.platform : ''
    httpResults = {
      ...httpResults,
      firstRun: {
        preferences: firstVerify.preferences,
        retention: firstVerify.retention,
        endpoints: firstVerify.endpoints,
        unauthenticated: firstVerify.unauthenticated,
        observerEvidence: firstVerify.observerEvidence,
      },
    }
    writeHttpResults()
    recorder.pass('C02', {
      operation: 'read installed package identity from the real DSH profile observer',
      expected: `${PACKAGE_NAME}@${config.expectedVersion} resolved inside the isolated profile`,
      actual: `${firstVerify.observerEvidence.candidateName}@${firstVerify.observerEvidence.candidateVersion} at ${firstVerify.observerEvidence.installedRealDir}`,
      startedAt: c02Started,
      evidence: ['plugin-registration.log', 'http-results.json'],
    })
    recorder.pass('C03', {
      operation: 'inspect profileContext.startedBundles from the real DSH process',
      expected: 'candidate bundle registered exactly once without duplicate entries',
      actual: `startedBundles=${JSON.stringify(firstVerify.observerEvidence.startedBundles)}`,
      startedAt: c02Started,
      evidence: ['plugin-registration.log', 'http-results.json'],
    })
    recorder.pass('C04', {
      operation: 'verify real DSH plugin initialization via observed Host tool and HTTP routes',
      expected: 'plugin initialized without load error and its routes respond',
      actual: `plugin HTTP preferences=${firstVerify.endpoints.preferences?.status} retention=${firstVerify.endpoints.retention?.status}; runtime DSH ${firstVerify.observerEvidence.dshVersion}`,
      startedAt: c02Started,
      statusCode: firstVerify.endpoints.preferences?.status ?? null,
      evidence: ['plugin-registration.log', 'http-results.json', 'startup.log'],
    })
    recorder.pass('C05', {
      operation: 'query the real Host tools registry via the test-only observer route',
      expected: 'cleanup_files is present exactly once in ctx.tools.getAll()',
      actual: `tools=${firstVerify.observerEvidence.toolCount}; cleanup_files count=${firstVerify.observerEvidence.cleanupFilesCount}`,
      startedAt: c02Started,
      evidence: ['plugin-registration.log', 'http-results.json'],
    })
    recorder.pass('C06', {
      operation: 'same-origin authenticated fetch of preferences and retention?policyOnly=1 in Chromium',
      expected: 'HTTP 200 JSON with valid protocol fields and no login page or redirect',
      actual: `preferences=${firstVerify.endpoints.preferences?.status} ${firstVerify.endpoints.preferences?.contentType}; retention=${firstVerify.endpoints.retention?.status} ${firstVerify.endpoints.retention?.contentType}; unauth=${firstVerify.unauthenticated.status}`,
      startedAt: c02Started,
      statusCode: firstVerify.endpoints.preferences?.status ?? null,
      evidence: ['http-results.json', 'browser-console.log'],
    })

    // C07: the first Host must remain healthy for at least ten seconds after readiness.
    const c07Started = new Date().toISOString()
    try {
      const readyMs = Date.parse(dsh.readyAt)
      const waitMs = Math.max(0, readyMs + 11_000 - Date.now())
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs))
      const afterTen = await verifyPluginHttp({
        browser, env, expectedPlatform: config.platform, expectedVersion: config.expectedVersion, expectedDshVersion: config.expectedDshVersion,
        repoRoot: config.repoRoot, candidateSourceDir: config.candidateSourceDir, expectedAutoAnalyze: true,
        baseUrl: `http://127.0.0.1:${dsh.port}`,
      })
      const lateRetention = await fetchSameOriginJson(browser, RETENTION_VIEW_ENDPOINT)
      const fullRetention = validateRetentionPayload(lateRetention.data, { requireEmpty: true })
      httpResults = {
        ...httpResults,
        firstRun: {
          ...((httpResults.firstRun as Record<string, unknown> | undefined) ?? {}),
          lateRetention: { data: fullRetention, meta: lateRetention.meta },
        },
      }
      writeHttpResults()
      firstHostLog?.observe('stability', `readyAt=${dsh.readyAt}\n${dsh.logOutput}`)
      firstHostLog?.write(path.join(config.evidenceDir, 'startup.log'))
      const fallbackHostAnalysis = analyzeHostOutput(firstHostLog?.render() ?? dsh.logOutput)
      if (!dsh.isAlive() || afterTen.observerEvidence.cleanupFilesCount !== 1) {
        throw new Error('DSH was not healthy after the ten-second stability window')
      }
      if (!fallbackHostAnalysis.ok) {
        throw new Error('delayed host diagnostics reported failures: ' + fallbackHostAnalysis.failures.join('; '))
      }
      const trash = fullRetention.trash as Record<string, unknown>
      recorder.pass('C07', {
        operation: 'wait at least 10 seconds after DSH readiness then re-check process, observer, policyOnly and full GET /retention with complete delayed host logs',
        expected: 'process alive, registration healthy, full retention protocol valid with empty isolated trash and no abnormal sweep state or plugin/host error',
        actual: `pid=${dsh.pid} alive=true waitedMs=${Date.now() - readyMs}; cleanup_files count=${afterTen.observerEvidence.cleanupFilesCount}; fullRetention status=${lateRetention.meta.status} trash.available=${String(trash.available)} batches=${String(trash.batches)} sweep=null (no abnormal state recorded; null alone does not prove the sweep function executed); delayedHostFailures=${fallbackHostAnalysis.failures.length}`,
        startedAt: c07Started,
        statusCode: lateRetention.meta.status,
        evidence: ['startup.log', 'http-results.json', 'plugin-registration.log'],
      })
    } catch (error) {
      recorder.fail('C07', {
        operation: 'wait at least 10 seconds after DSH readiness and verify process, registration, full retention sweep state and delayed host diagnostics',
        expected: 'host healthy, full retention protocol valid with no abnormal sweep state, and no plugin/host failure in logs',
        actual: errorText(error),
        startedAt: c07Started,
        evidence: ['startup.log', 'http-results.json', 'plugin-registration.log'],
        error: errorText(error),
      })
      throw error
    }

    // Create a blank session through the real UI; it becomes the minimal synthetic fixture after shutdown.
    await browser.settleStartupUi(4000)
    const newSessionButton = browser.currentPage.locator('button').filter({ hasText: /^新会话/ }).first()
    if (await newSessionButton.count() > 0) {
      await newSessionButton.click()
      await browser.currentPage.waitForTimeout(1500)
    }
    writeDiagnosticsLog(config.evidenceDir, 'first-start', browser.state)
    allDiagnostics.push(...browser.state.diagnostics)
    firstHostLog?.observe('pre-stop', `readyAt=${dsh.readyAt}\n${dsh.logOutput}`)
    firstHostLog?.write(path.join(config.evidenceDir, 'startup.log'))
    const preStopAnalysis = analyzeHostOutput(firstHostLog?.render() ?? dsh.logOutput)
    if (!preStopAnalysis.ok) {
      recorder.fail('C07', {
        operation: 'verify delayed host diagnostics immediately before first-instance shutdown',
        expected: 'no plugin initialization, sweep or host runtime failure in the complete host log',
        actual: preStopAnalysis.failures.join('; '),
        startedAt: c07Started,
        evidence: ['startup.log'],
        error: preStopAnalysis.failures.join('; '),
      })
      throw new Error('delayed host diagnostics reported failures before shutdown: ' + preStopAnalysis.failures.join('; '))
    }
    let firstBrowserClose: Awaited<ReturnType<DshBrowser['close']>>
    try {
      firstBrowserClose = await browser.close()
    } catch (error) {
      firstBrowserClose = {
        browserPid: browser.state.browserPid, browserClosed: false, contextClosed: false, serverClosed: false,
        tempDirsRemaining: [], errors: [errorText(error)], tempCleanupErrors: [],
      }
    }
    browser = undefined
    let firstStop: Awaited<ReturnType<DshInstance['stop']>>
    try {
      firstStop = await dsh.stop()
    } catch (error) {
      firstStop = {
        pid: dsh.pid, wasAlive: true, exited: false, stillAlive: isProcessAlive(dsh.pid),
        exitCode: dsh.exitCode, signal: dsh.signal, error: errorText(error),
      }
    }
    environmentData.firstStop = firstStop
    const firstStopPortClosed = await waitForLoopbackPortClosed(dsh.port)
    const firstPidAlive = isProcessAlive(dsh.pid)
    const firstRegistryEmpty = registry.size === 0
    const firstShutdownInputs = {
      firstBrowserClose: firstBrowserClose as unknown as {
        browserClosed: boolean
        tempDirsRemaining: readonly string[]
        errors?: readonly string[]
        tempCleanupErrors?: readonly string[]
      },
      firstStop: firstStop as unknown as { exited: boolean; stillAlive?: boolean; error?: string },
      firstStopPortClosed,
      firstPidAlive,
      firstRegistryEmpty,
    }
    const firstPreconditions = evaluateColdStartPreconditions(firstShutdownInputs)
    firstHostLog?.observe('post-stop', `readyAt=${dsh.readyAt}\nexitCode=${String(firstStop.exitCode)} signal=${String(firstStop.signal)}\n${JSON.stringify({ firstStop, firstStopPortClosed, firstBrowserClose })}\n${dsh.logOutput}`)
    firstHostLog?.write(path.join(config.evidenceDir, 'startup.log'))
    restartLogBase = [
      `firstStartReadyAt=${dsh.readyAt}`,
      `firstStop=${JSON.stringify(firstStop)}`,
      `firstPidAlive=${firstPidAlive}`,
      `firstStopPortClosed=${firstStopPortClosed}`,
      'first browser close=' + JSON.stringify(firstBrowserClose),
      `coldStartPreconditions=${JSON.stringify(firstPreconditions)}`,
      'firstHostLog=' + JSON.stringify(analyzeHostOutput(firstHostLog?.render() ?? dsh.logOutput)),
    ].join('\n') + '\n'
    writeColdRestartLog()
    environmentData.firstBrowserClose = firstBrowserClose
    environmentData.firstStopPortClosed = firstStopPortClosed
    environmentData.firstPreconditions = firstPreconditions
    writeCurrentEnvironment()
    let coldStartStarted = ''
    const handoff = await performColdStartHandoff({
      ...firstShutdownInputs,
      createSynthetic: () => {
        if (!env) throw new Error('isolated environment is missing before synthetic fixture creation')
        syntheticInfo = createSyntheticNonBlankSession(env)
        writeJsonFile(path.join(config.evidenceDir, 'synthetic-session.json'), {
          schema: 1,
          kind: 'synthetic-session',
          runId: config.runId,
          runAttempt: config.runAttempt,
          workflowSha: config.workflowSha,
          candidateSourceSha: config.sourceSha,
          candidateSha256: config.candidateSha,
          platform: config.platform,
          ...syntheticInfo,
        })
      },
      startCold: async () => {
        if (!env) throw new Error('isolated environment is missing before cold start')
        coldStartStarted = new Date().toISOString()
        try {
          coldDsh = await DshInstance.start({ env, toolDir: config.toolDir, registry, artifactsCandidateDir: config.artifactDir, observerDir: path.join(config.toolDir, 'observer'), log: () => {} })
          coldHostLog = new HostLogCollector({ pid: coldDsh.pid, port: coldDsh.port, startedAt: coldDsh.startedAt })
          coldHostLog.observe('initial', `readyAt=${coldDsh.readyAt}\nauthUrl=${sanitizeText(coldDsh.authUrl)}\n${coldDsh.logOutput}`)
          coldRestartTail.push(
            `coldStartStartedAt=${coldStartStarted}`,
            `coldReadyAt=${coldDsh.readyAt}`,
            `coldPid=${coldDsh.pid}`,
            `coldPort=${coldDsh.port}`,
          )
          writeColdRestartLog()
        } catch (error) {
          const message = errorText(error)
          writeTextFile(path.join(config.evidenceDir, 'restart.log'), restartLogBase + '\n' + message + '\n')
          recorder.fail('C08', {
            operation: 'cold-start real DSH with the same isolated profile after first instance stop',
            expected: 'DSH starts again and plugin registration/HTTP routes are healthy',
            actual: message,
            startedAt: coldStartStarted || new Date().toISOString(),
            evidence: ['restart.log', 'startup.log'],
            error: message,
          })
          throw error
        }
      },
    })
    if (!firstPreconditions.ok) {
      recorder.fail('C08', {
        operation: 'verify mandatory first-instance shutdown preconditions before fixture mutation and cold start',
        expected: 'first DSH exited, port released, browser exited with temp dirs cleaned, first registry empty',
        actual: firstPreconditions.failures.join('; '),
        startedAt: new Date().toISOString(),
        evidence: ['restart.log', 'cleanup.log', 'startup.log'],
        error: firstPreconditions.failures.join('; '),
      })
      if (!recorder.has('F01')) {
        recorder.fail('F01', {
          operation: 'verify first-instance cleanup before cold start',
          expected: 'all first-run processes exited, port released, browser temp dirs cleaned and registry empty',
          actual: firstPreconditions.failures.join('; '),
          startedAt: new Date().toISOString(),
          evidence: ['restart.log', 'startup.log'],
        })
      }
      writeTextFile(path.join(config.evidenceDir, 'cleanup.log'), [
        `generatedAt=${new Date().toISOString()}`,
        `firstPreconditions=${JSON.stringify(firstPreconditions)}`,
        `firstStop=${JSON.stringify(firstStop)}`,
        `firstStopPortClosed=${firstStopPortClosed}`,
        `firstPidAlive=${firstPidAlive}`,
        `firstBrowserClose=${JSON.stringify(firstBrowserClose)}`,
        `registrySize=${registry.size}`,
        'cold start was not attempted; no unknown process was terminated',
      ].join('\n') + '\n')
      throw new Error('cold start blocked by first-instance shutdown preconditions: ' + firstPreconditions.failures.join('; '))
    }
    if (!handoff.ok) {
      throw handoff.error instanceof Error ? handoff.error : new Error(handoff.failures.join('; ') || 'cold start handoff failed')
    }
    if (!coldDsh) throw new Error('cold DSH instance was not started by the handoff')
    if (!syntheticInfo) throw new Error('synthetic session fixture was not created by the handoff')
    const coldInstance = coldDsh
    const synthetic = syntheticInfo
    dsh = undefined
    environmentData.coldPid = coldInstance.pid
    environmentData.coldPort = coldInstance.port
    environmentData.coldReadyAt = coldInstance.readyAt
    writeCurrentEnvironment()
    coldBrowser = new DshBrowser(env, registry)
    await coldBrowser.start()
    await coldBrowser.authenticateAndOpen(coldInstance.authUrl)
    coldVerify = await verifyPluginHttp({
      browser: coldBrowser, env, expectedPlatform: config.platform, expectedVersion: config.expectedVersion, expectedDshVersion: config.expectedDshVersion,
      repoRoot: config.repoRoot, candidateSourceDir: config.candidateSourceDir, expectedAutoAnalyze: true,
      baseUrl: `http://127.0.0.1:${coldInstance.port}`,
    })
    observerCold = coldVerify.observer
    const coldObserverProcess = (coldVerify.observer as { process?: { platform?: unknown } } | undefined)?.process
    environmentData.coldObserverPlatform = typeof coldObserverProcess?.platform === 'string' ? coldObserverProcess.platform : ''
    if (environmentData.observerPlatform !== environmentData.coldObserverPlatform) {
      throw new Error('first and cold observers reported different process.platform values')
    }
    httpResults = {
      ...httpResults,
      coldStart: {
        preferences: coldVerify.preferences,
        retention: coldVerify.retention,
        endpoints: coldVerify.endpoints,
        unauthenticated: coldVerify.unauthenticated,
        observerEvidence: coldVerify.observerEvidence,
      },
    }
    writeHttpResults()
    writeTextFile(path.join(config.evidenceDir, 'plugin-registration.log'), [
      '=== first-start observer state ===',
      JSON.stringify(observerFirst, null, 2),
      '=== cold-start observer state ===',
      JSON.stringify(observerCold, null, 2),
    ].join('\n') + '\n')
    coldRestartTail.push(
      'coldPluginObserved=true',
      `coldObserver=${JSON.stringify({ candidate: coldVerify.observerEvidence.candidateName, version: coldVerify.observerEvidence.candidateVersion, dsh: coldVerify.observerEvidence.dshVersion, cleanupFiles: coldVerify.observerEvidence.cleanupFilesCount, tools: coldVerify.observerEvidence.toolCount, bundles: coldVerify.observerEvidence.startedBundles })}`,
      `coldHttp=${JSON.stringify(coldVerify.endpoints)}`,
    )
    coldHostLog?.observe('post-verify', `readyAt=${coldInstance.readyAt}\n${coldInstance.logOutput}`)
    writeColdRestartLog()
    recorder.pass('C08', {
      operation: 'stop first instance then cold-start with the same isolated profile and re-check plugin registration/HTTP',
      expected: 'process starts, cleanup_files registered and both read-only HTTP endpoints respond with valid JSON',
      actual: `cold pid=${coldInstance.pid} port=${coldInstance.port}; cleanup_files count=${coldVerify.observerEvidence.cleanupFilesCount}; preferences=${coldVerify.endpoints.preferences?.status}; retention=${coldVerify.endpoints.retention?.status}`,
      startedAt: coldStartStarted,
      evidence: ['restart.log', 'http-results.json', 'plugin-registration.log'],
    })

    // D03: open the real plugin settings page, confirm the persisted isolated setting, capture screenshot.
    let d03Passed = false
    try {
      await coldBrowser.settleStartupUi(4000)
      await openPluginSettings(coldBrowser.currentPage)
      const toggle = await setAutoAnalyze(coldBrowser.currentPage, false)
      const prefs = await fetchSameOriginJson(coldBrowser, PREFERENCES_ENDPOINT)
      const prefsData = prefs.data as { preferences?: { autoAnalyze?: unknown } }
      const configFile = path.join(env.dshHome, 'session-tidy', 'config.json')
      if (!fs.existsSync(configFile)) throw new Error('isolated plugin config.json was not written by the settings UI')
      const pluginConfig = JSON.parse(fs.readFileSync(configFile, 'utf8')) as { panel?: { autoAnalyze?: unknown } }
      if (prefsData.preferences?.autoAnalyze !== false || pluginConfig.panel?.autoAnalyze !== false) throw new Error('autoAnalyze setting did not persist to the isolated config.json')
      await coldBrowser.currentPage.screenshot({ path: path.join(config.evidenceDir, 'screenshots', 'settings.png'), fullPage: true })
      await closePluginSettings(coldBrowser.currentPage)
      recorder.pass('D03', {
        operation: 'UI account menu -> settings -> 会话清扫; read config and turn off 打开面板时自动分析',
        expected: 'settings page ready, shows isolated config.json, autoAnalyze persists as false',
        actual: `autoAnalyze before=${toggle.before} after=${toggle.after}; configFile=${configFile}; preferences.autoAnalyze=false`,
        startedAt: new Date().toISOString(),
        evidence: ['screenshots/settings.png', 'http-results.json', 'plugin-registration.log'],
      })
      d03Passed = true
    } catch (error) {
      recorder.fail('D03', {
        operation: 'open plugin settings and read/toggle the isolated autoAnalyze setting',
        expected: 'settings page ready with isolated config and autoAnalyze false',
        actual: errorText(error),
        startedAt: new Date().toISOString(),
        evidence: ['screenshots/settings.png'],
        error: errorText(error),
      })
    }

    if (d03Passed) {
      // D04: use the minimal synthetic non-blank session row, open via the real header action.
      try {
        await openSyntheticSession(coldBrowser.currentPage, synthetic.sessionId)
        const panel = await openAnalysisPanel(coldBrowser.currentPage)
        await coldBrowser.currentPage.screenshot({ path: path.join(config.evidenceDir, 'screenshots', 'analysis.png'), fullPage: true })
        recorder.pass('D04', {
          operation: 'click synthetic session row then real header action [data-session-tidy]; inspect analysis dialog',
          expected: 'real panel opens on 分析详情 with disabled auto-analysis empty state and no failed/running job',
          actual: `panel sessionId=${panel.sessionId} title=${panel.title}; tabs=${panel.tabs.join(',')}; text=${panel.bodyText}`,
          startedAt: new Date().toISOString(),
          evidence: ['screenshots/analysis.png', 'synthetic-session.json', 'http-results.json'],
        })
      } catch (error) {
        recorder.fail('D04', {
          operation: 'open real analysis panel from the synthetic session header action',
          expected: 'panel opens on 分析详情 showing the disabled auto-analysis empty state',
          actual: errorText(error),
          startedAt: new Date().toISOString(),
          evidence: ['synthetic-session.json'],
          error: errorText(error),
        })
      }
      // D05: enter trash tab and verify valid empty state.
      try {
        const trash = await verifyTrashEmptyState(coldBrowser.currentPage)
        await coldBrowser.currentPage.screenshot({ path: path.join(config.evidenceDir, 'screenshots', 'trash.png'), fullPage: true })
        recorder.pass('D05', {
          operation: 'click 回收站 tab in the real analysis panel and assert the empty state',
          expected: 'empty-state text 回收站里没有可恢复的批次。 with no error state',
          actual: `text=${trash.text}`,
          startedAt: new Date().toISOString(),
          evidence: ['screenshots/trash.png', 'http-results.json'],
        })
      } catch (error) {
        recorder.fail('D05', {
          operation: 'open trash tab in the real analysis panel',
          expected: 'valid empty trash state',
          actual: errorText(error),
          startedAt: new Date().toISOString(),
          evidence: ['screenshots/trash.png'],
          error: errorText(error),
        })
      }
    } else {
      recorder.record('D04', 'BLOCKED', { operation: 'open analysis panel', expected: 'settings prerequisite', actual: 'D03 did not complete', startedAt: new Date().toISOString() })
      recorder.record('D05', 'BLOCKED', { operation: 'open trash tab', expected: 'settings prerequisite', actual: 'D03 did not complete', startedAt: new Date().toISOString() })
    }

    // D01: prove the candidate client bundle was served and loaded by the authenticated page.
    try {
      bundleEvidence = await collectClientBundleEvidence(coldBrowser.currentPage, PACKAGE_NAME)
      const matching = bundleEvidence.audits.filter((audit) => audit.status === 200 && audit.containsModuleId && audit.containsLoader)
      await appendText(path.join(config.evidenceDir, 'plugin-registration.log'), [
        '', '=== client bundle audit ===', JSON.stringify(bundleEvidence, null, 2),
      ].join('\n') + '\n')
      if (matching.length === 0) throw new Error('no 200 response containing the candidate module id was fetched by the real browser')
      recorder.pass('D01', {
        operation: 'collect performance resources and fetch DSH-served plugin bundle through the authenticated Chromium same-origin context',
        expected: 'at least one HTTP 200 script response contains the candidate module id and __ModuleLoader__',
        actual: `${matching.length} bundle audit(s): ${matching.map((audit) => `bytes=${audit.bytes}, containsModuleId=${audit.containsModuleId}, containsLoader=${audit.containsLoader}`).join('; ')}`,
        startedAt: new Date().toISOString(),
        statusCode: 200,
        evidence: ['plugin-registration.log', 'browser-console.log'],
      })
    } catch (error) {
      recorder.fail('D01', {
        operation: 'verify DSH serves the candidate client bundle to the real browser',
        expected: 'HTTP 200 candidate bundle containing module id',
        actual: errorText(error),
        startedAt: new Date().toISOString(),
        evidence: ['plugin-registration.log'],
        error: errorText(error),
      })
    }
    writeDiagnosticsLog(config.evidenceDir, 'cold-start', coldBrowser.state)
    allDiagnostics.push(...coldBrowser.state.diagnostics)
    evaluateD02('first and cold runs')

    // E group: dependency-free plugin installed from the candidate artifact, loaded inside the isolated profile.
    try {
      const candidate = (observerCold as { candidate?: unknown }).candidate as { dependencies?: Record<string, unknown>; optionalDependencies?: Record<string, unknown>; peerDependencies?: Record<string, unknown> } | undefined
      if (!candidate) throw new Error('observer candidate state is missing')
      const deps = Object.keys(candidate.dependencies ?? {})
      const optional = Object.keys(candidate.optionalDependencies ?? {})
      const peers = Object.keys(candidate.peerDependencies ?? {})
      if (deps.length || optional.length || peers.length) throw new Error(`candidate declares runtime dependencies: ${[...deps, ...optional, ...peers].join(', ')}`)
      recorder.pass('E01', {
        operation: 'inspect installed candidate manifest and observer state in isolated profile',
        expected: 'dependencies, optionalDependencies and peerDependencies are all empty',
        actual: `dependencies=${deps.length} optionalDependencies=${optional.length} peerDependencies=${peers.length}`,
        startedAt: new Date().toISOString(),
        evidence: ['plugin-registration.log', 'environment.json'],
      })
    } catch (error) {
      recorder.fail('E01', { operation: 'inspect plugin runtime dependencies', expected: 'zero runtime npm dependencies', actual: errorText(error), startedAt: new Date().toISOString(), evidence: ['plugin-registration.log'], error: errorText(error) })
    }
    try {
      if (!coldVerify) throw new Error('cold observer verification is missing')
      const installed = coldVerify.observerEvidence.installedRealDir
      const profileReal = fs.realpathSync.native(env.profileDir)
      if (!pathInside(profileReal, installed)) throw new Error('installed package is outside the isolated profile')
      const repoReal = fs.realpathSync.native(config.repoRoot)
      if (pathInside(repoReal, installed)) throw new Error('installed package resolves into the repository')
      if (config.candidateSourceDir && fs.existsSync(config.candidateSourceDir) && pathInside(fs.realpathSync.native(config.candidateSourceDir), installed)) throw new Error('installed package resolves into candidate source checkout')
      if (installResult.installedClientSha256 !== computeSha256(path.join(extractedRoot, 'dist', 'client.js'))) throw new Error('installed client bundle hash differs from candidate artifact')
      recorder.pass('E02', {
        operation: 'compare observer realpath, profile dependency spec and installed client hash with candidate artifact',
        expected: 'loaded from isolated profile node_modules; profile references candidate.tgz; not source repo; client hash matches candidate',
        actual: `realDir=${installed}; dependencySpec=${coldVerify.observerEvidence ? installResult.candidateDependencySpec : ''}; clientSha256=${installResult.installedClientSha256}`,
        startedAt: new Date().toISOString(),
        evidence: ['plugin-registration.log', 'install.log', 'environment.json'],
      })
    } catch (error) {
      recorder.fail('E02', { operation: 'verify candidate load path and source isolation', expected: 'loaded from isolated install of candidate.tgz not repository', actual: errorText(error), startedAt: new Date().toISOString(), evidence: ['plugin-registration.log'], error: errorText(error) })
    }
    try {
      const profileNodeModules = path.join(env.profileDir, 'node_modules')
      const topNames = fs.existsSync(profileNodeModules) ? fs.readdirSync(profileNodeModules) : []
      const pnpmDir = path.join(profileNodeModules, '.pnpm')
      const pnpmNames = fs.existsSync(pnpmDir) ? fs.readdirSync(pnpmDir) : []
      const forbidden = [...topNames, ...pnpmNames].filter((name) => /^(?:typescript|esbuild)(?:@|\/|$)/i.test(name))
      const profileLock = fs.readFileSync(path.join(env.profileDir, 'pnpm-lock.yaml'), 'utf8')
      if (/^\s*(?:typescript|esbuild)(?:@|:)/m.test(profileLock) || forbidden.length > 0) throw new Error('profile installed unrelated TypeScript/esbuild package: ' + forbidden.join(', '))
      recorder.pass('E03', {
        operation: 'inspect isolated profile dependency tree and lockfile; confirm plugin ran from prebuilt candidate bundle',
        expected: 'no TypeScript/esbuild package added to profile for the plugin and no build command run for plugin',
        actual: `profileTopLevel=${JSON.stringify(topNames)}; forbiddenDependencies=0; plugin bundle=${installResult.installedClientSha256}`,
        startedAt: new Date().toISOString(),
        evidence: ['install.log', 'plugin-registration.log', 'environment.json'],
      })
    } catch (error) {
      recorder.fail('E03', { operation: 'verify plugin runs without installing TypeScript/esbuild', expected: 'no build-time tools added to profile', actual: errorText(error), startedAt: new Date().toISOString(), evidence: ['install.log'], error: errorText(error) })
    }

    // Final browser and cold DSH shutdown. Refresh the cold host log before
    // and after shutdown and block passing if the final log shows failures.
    coldHostLog?.observe('pre-stop', `readyAt=${coldInstance.readyAt}\n${coldInstance.logOutput}`)
    coldHostLog?.write(path.join(config.evidenceDir, 'cold-startup.log'))
    writeColdRestartLog()
    const coldPreStopAnalysis = analyzeHostOutput(coldHostLog?.render() ?? coldInstance.logOutput)
    if (!coldPreStopAnalysis.ok) {
      recorder.fail('C08', {
        operation: 'verify cold-start host diagnostics before shutdown',
        expected: 'no plugin initialization, sweep or host runtime failure in the complete cold host log',
        actual: coldPreStopAnalysis.failures.join('; '),
        startedAt: coldStartStarted,
        evidence: ['restart.log', 'cold-startup.log'],
        error: coldPreStopAnalysis.failures.join('; '),
      })
    }
    let coldBrowserClose: Awaited<ReturnType<DshBrowser['close']>>
    try {
      coldBrowserClose = await coldBrowser.close()
    } catch (error) {
      coldBrowserClose = {
        browserPid: coldBrowser.state.browserPid, browserClosed: false, contextClosed: false, serverClosed: false,
        tempDirsRemaining: [], errors: [errorText(error)], tempCleanupErrors: [],
      }
    }
    coldBrowser = undefined
    let coldStop: Awaited<ReturnType<DshInstance['stop']>>
    try {
      coldStop = await coldInstance.stop()
    } catch (error) {
      coldStop = {
        pid: coldInstance.pid, wasAlive: true, exited: false, stillAlive: isProcessAlive(coldInstance.pid),
        exitCode: coldInstance.exitCode, signal: coldInstance.signal, error: errorText(error),
      }
    }
    const coldPortClosed = await waitForLoopbackPortClosed(coldInstance.port)
    const browserPidAlive = isProcessAlive(coldBrowserClose.browserPid)
    const dshPidAlive = isProcessAlive(coldInstance.pid)
    coldHostLog?.observe('post-stop', `readyAt=${coldInstance.readyAt}\nexitCode=${String(coldStop.exitCode)} signal=${String(coldStop.signal)}\n${JSON.stringify({ coldStop, coldPortClosed, coldBrowserClose })}\n${coldInstance.logOutput}`)
    coldHostLog?.write(path.join(config.evidenceDir, 'cold-startup.log'))
    writeColdRestartLog()
    const coldPostStopAnalysis = analyzeHostOutput(coldHostLog?.render() ?? coldInstance.logOutput)
    if (!coldPostStopAnalysis.ok) {
      recorder.fail('C08', {
        operation: 'verify cold-start host diagnostics after shutdown',
        expected: 'no plugin initialization, sweep or host runtime failure in the complete cold host log',
        actual: coldPostStopAnalysis.failures.join('; '),
        startedAt: coldStartStarted,
        evidence: ['restart.log', 'cold-startup.log'],
        error: coldPostStopAnalysis.failures.join('; '),
      })
    }
    const coldBrowserErrors = [...coldBrowserClose.errors, ...coldBrowserClose.tempCleanupErrors]
    const coldCleanupPass = firstPreconditions.ok && coldBrowserClose.browserClosed
      && coldBrowserClose.tempDirsRemaining.length === 0 && coldBrowserErrors.length === 0
      && coldStop.exited && !browserPidAlive && !dshPidAlive && coldPortClosed && registry.size === 0
    const cleanupLines = [
      `generatedAt=${new Date().toISOString()}`,
      `firstPreconditions=${JSON.stringify(firstPreconditions)}`,
      `firstBrowserClose=${JSON.stringify(environmentData.firstBrowserClose ?? null)}`,
      `firstStop=${JSON.stringify(environmentData.firstStop ?? null)}`,
      `coldBrowserClose=${JSON.stringify(coldBrowserClose)}`,
      `coldBrowserErrors=${JSON.stringify(coldBrowserErrors)}`,
      `coldDshStop=${JSON.stringify(coldStop)}`,
      `coldDshExited=${String(coldStop.exited)}`,
      `coldDshPidAlive=${dshPidAlive}`,
      `browserPidAlive=${browserPidAlive}`,
      `coldPortClosed=${coldPortClosed}`,
      `registrySize=${registry.size}`,
      `registeredProcesses=${JSON.stringify(registry.list())}`,
      `coldHostLogAnalysis=${JSON.stringify(analyzeHostOutput(coldHostLog?.render() ?? ''))}`,
      'only registered DSH and Chromium PIDs from this run were terminated; no process-name kill was used',
    ]
    writeTextFile(path.join(config.evidenceDir, 'cleanup.log'), cleanupLines.join('\n') + '\n')
    if (!coldCleanupPass) {
      f01Recorded = true
      recorder.fail('F01', {
        operation: 'verify first and cold instance cleanup before synthetic trash fixture creation',
        expected: 'all own processes exited, ports closed, registry empty and no cleanup errors',
        actual: `firstPreconditionsOk=${firstPreconditions.ok} coldDshExited=${coldStop.exited} coldDshAlive=${dshPidAlive} coldBrowserAlive=${browserPidAlive} coldPortClosed=${coldPortClosed} registrySize=${registry.size} browserClosed=${coldBrowserClose.browserClosed} tempDirsRemaining=${coldBrowserClose.tempDirsRemaining.length} cleanupErrors=${JSON.stringify(coldBrowserErrors)}`,
        startedAt: new Date().toISOString(),
        evidence: ['cleanup.log'],
      })
      const cleanupReason = `incomplete cold-instance cleanup: coldDshExited=${coldStop.exited} coldDshAlive=${dshPidAlive} coldBrowserAlive=${browserPidAlive} coldPortClosed=${coldPortClosed} registrySize=${registry.size}`
      blockD06D07(cleanupReason)
      throw new Error('synthetic trash fixture creation blocked by ' + cleanupReason)
    }
    if (!coldPreStopAnalysis.ok || !coldPostStopAnalysis.ok) {
      const logReason = `abnormal cold host diagnostics: ${[...coldPreStopAnalysis.failures, ...coldPostStopAnalysis.failures].join('; ')}`
      blockD06D07(logReason)
      throw new Error('synthetic trash fixture creation blocked by ' + logReason)
    }
    if (coldStop.exited && !dshPidAlive) coldDsh = undefined

    const isolated = env
    if (!isolated) throw new Error('isolated environment is missing before synthetic trash fixture creation')
    if (!syntheticInfo) throw new Error('synthetic session info is missing before synthetic trash fixture creation')
    const failedPrerequisites = ['C08', 'D03', 'D04', 'D05'].filter((id) => !recorder.passed(id))
    if (failedPrerequisites.length > 0) {
      const reason = `required prerequisite(s) not PASS: ${failedPrerequisites.join(', ')}`
      blockD06D07(reason)
      throw new Error('synthetic trash fixture creation blocked: ' + reason)
    }
    const syntheticSessionId = syntheticInfo.sessionId
    let syntheticTrash: SyntheticTrashFixture
    try {
      syntheticTrash = createSyntheticTrashBatch(isolated, syntheticSessionId)
    } catch (error) {
      throw new Error('synthetic trash fixture creation failed: ' + errorText(error))
    }
    const expectedTrashFiles = syntheticTrash.files.map((file) => ({ path: file.path, size: file.copySize }))
    const expectedTrashPaths = syntheticTrash.files.map((file) => file.path)
    const firstFile = syntheticTrash.files[0]
    const remainingFile = syntheticTrash.files[1]
    assertCondition(firstFile !== undefined && remainingFile !== undefined, 'synthetic trash fixture files are incomplete')
    const initialDiskState = readSyntheticTrashDiskState(isolated, syntheticTrash)
    assertCondition(initialDiskState.manifestExists && initialDiskState.trashEntries.length === 1, 'synthetic trash fixture was not created coherently')
    assertSyntheticOriginalsUnchanged(initialDiskState, syntheticTrash)
    let trashMonitor: TrashDeleteMonitor | undefined
    try {
      const trashStarted = await startPhaseHost('d06-d07', isolated, false, (state) => {
        if (state.dsh) trashDsh = state.dsh
        if (state.browser) trashBrowser = state.browser
        if (state.hostLog) trashHostLog = state.hostLog
      })
      const trashInstance = trashStarted.instance
      const trashPhaseBrowser = trashStarted.browser
      observerTrash = trashStarted.observer

      await trashPhaseBrowser.settleStartupUi(4000)
      await openSyntheticSessionTrash(trashPhaseBrowser.currentPage, syntheticSessionId)
      trashMonitor = monitorTrashDeleteRequests(trashPhaseBrowser.currentPage, `http://127.0.0.1:${trashInstance.port}`)
      const deleteRequestCount = (): number => trashMonitor?.requests.length ?? 0
      const validateDeleteExchange = (exchange: TrashDeleteExchange, expected: { revision: string; path: string; size: number }) => {
        const body = exchange.requestBody
        assertCondition(isRecordValue(body) && exchange.sameOrigin && exchange.method === 'POST'
          && exchange.url.includes('/plugins/dsh-session-tidy/trash-delete')
          && body.batchId === syntheticTrash.batchId && typeof body.root === 'string' && samePath(body.root, isolated.workspace)
          && JSON.stringify(body.paths) === JSON.stringify([expected.path]) && body.revision === expected.revision,
        'delete request is not one same-origin POST /trash-delete matching the real revision, root or selected path')
        const response = exchange.response
        assertCondition(response !== undefined && response.status === 200 && response.contentType.includes('application/json'), 'delete response is not HTTP 200 JSON')
        const receipt = response.body
        assertCondition(isRecordValue(receipt) && receipt.batchId === syntheticTrash.batchId
          && JSON.stringify(receipt.deleted) === JSON.stringify([{ path: expected.path, size: expected.size }])
          && Array.isArray(receipt.failed) && receipt.failed.length === 0
          && Array.isArray(receipt.pending) && receipt.pending.length === 0 && receipt.freedBytes === expected.size,
        'delete receipt does not confirm the selected copy and freed bytes')
        return response
      }

      const listInitial = parseTrashListView((await fetchSameOriginJson(trashPhaseBrowser, '/plugins/dsh-session-tidy/trash-batches')).data)
      assertCondition(listInitial.batches.length === 1 && listInitial.batches[0]?.batchId === syntheticTrash.batchId, 'trash-batches does not list exactly the synthetic batch')
      const batchInitial = listInitial.batches[0]
      assertCondition(batchInitial !== undefined && samePath(batchInitial.root, isolated.workspace), 'trash-batches root does not match the isolated workspace')
      assertCondition(JSON.stringify(batchInitial.files) === JSON.stringify(expectedTrashFiles), 'trash-batches files do not match the synthetic manifest')
      assertCondition(batchInitial.bytes === syntheticTrash.bytes, 'trash-batches bytes do not match the synthetic manifest')
      assertCondition(/^[0-9a-f]{64}$/.test(batchInitial.revision), 'trash-batches revision is missing or malformed')
      assertCondition(listInitial.summary.batches === 1 && listInitial.summary.files === 2 && listInitial.summary.bytes === syntheticTrash.bytes
        && listInitial.summary.abnormal === 0 && listInitial.summary.pending === 0, 'trash-batches summary does not match the synthetic batch')
      const initialRevision = batchInitial.revision
      const uiBatchInitial = await readTrashBatchUi(trashPhaseBrowser.currentPage, syntheticTrash.batchId, expectedTrashPaths)
      assertCondition(uiBatchInitial.headerText.includes('2 个文件') && uiBatchInitial.headerText.includes(isolated.workspace), 'trash UI batch header does not show the synthetic batch root and file count')
      const retentionInitial = validateRetentionPayload((await fetchSameOriginJson(trashPhaseBrowser, RETENTION_VIEW_ENDPOINT)).data)
      const countersInitial = trashCounters(retentionInitial, 'D06 initial retention')
      assertCondition(countersInitial.batches === 1 && countersInitial.files === 2 && countersInitial.bytes === syntheticTrash.bytes
        && countersInitial.abnormal === 0 && countersInitial.pending === 0
        && countersInitial.eligibleBatches === 1 && countersInitial.eligibleBytes === syntheticTrash.bytes, 'retention capacity does not reflect the synthetic batch')

      // D06: real UI select one copy, independent confirmation, cancel with zero requests, then confirm once.
      const d06Started = new Date().toISOString()
      const selection = await selectTrashFile(trashPhaseBrowser.currentPage, syntheticTrash.batchId, firstFile.path)
      await openTrashDeleteDialog(trashPhaseBrowser.currentPage, {
        count: 1, root: isolated.workspace, createdAt: syntheticTrash.createdAt, bytes: firstFile.copySize,
      })
      assertCondition(deleteRequestCount() === 0, 'delete request was sent before confirmation')
      await cancelTrashDeleteDialog(trashPhaseBrowser.currentPage)
      assertCondition(deleteRequestCount() === 0, 'cancel sent a delete request')
      const selectionAfterCancel = await readTrashSelectionState(trashPhaseBrowser.currentPage, syntheticTrash.batchId, firstFile.path)
      assertCondition(selectionAfterCancel.checked && selectionAfterCancel.selectionText.startsWith('已选 1 个'), 'cancel did not preserve the selected file')
      const afterCancelDisk = readSyntheticTrashDiskState(isolated, syntheticTrash)
      assertCondition(JSON.stringify(initialDiskState) === JSON.stringify(afterCancelDisk), 'D06 cancel changed trash files, manifests or workspace originals')
      const listAfterCancel = parseTrashListView((await fetchSameOriginJson(trashPhaseBrowser, '/plugins/dsh-session-tidy/trash-batches')).data)
      assertCondition(listAfterCancel.batches.length === 1 && listAfterCancel.batches[0]?.revision === initialRevision
        && JSON.stringify(listAfterCancel.batches[0]?.files) === JSON.stringify(expectedTrashFiles), 'trash list changed after cancel')
      await openTrashDeleteDialog(trashPhaseBrowser.currentPage, {
        count: 1, root: isolated.workspace, createdAt: syntheticTrash.createdAt, bytes: firstFile.copySize,
      })
      assertCondition(deleteRequestCount() === 0, 'delete request was sent before the confirmed click')
      await confirmTrashDeleteDialog(trashPhaseBrowser.currentPage)
      const firstExchange = await trashMonitor.waitForResponse(1)
      assertCondition(deleteRequestCount() === 1, `expected exactly one POST /trash-delete, observed ${deleteRequestCount()}`)
      const firstResponse = validateDeleteExchange(firstExchange, { revision: initialRevision, path: firstFile.path, size: firstFile.copySize })
      const firstReceiptUi = await waitForTrashDeleteReceipt(trashPhaseBrowser.currentPage, { count: 1, paths: [firstFile.path] })
      const uiBatchAfter = await readTrashBatchUi(trashPhaseBrowser.currentPage, syntheticTrash.batchId, [remainingFile.path])
      assertCondition(uiBatchAfter.headerText.includes('1 个文件'), 'trash UI did not refresh to the remaining file count')
      const listAfterD06 = parseTrashListView((await fetchSameOriginJson(trashPhaseBrowser, '/plugins/dsh-session-tidy/trash-batches')).data)
      assertCondition(listAfterD06.batches.length === 1 && listAfterD06.batches[0]?.batchId === syntheticTrash.batchId, 'D06 list no longer contains the synthetic batch')
      const batchAfterD06 = listAfterD06.batches[0]
      assertCondition(batchAfterD06 !== undefined
        && JSON.stringify(batchAfterD06.files) === JSON.stringify([{ path: remainingFile.path, size: remainingFile.copySize }])
        && batchAfterD06.bytes === remainingFile.copySize
        && /^[0-9a-f]{64}$/.test(batchAfterD06.revision) && batchAfterD06.revision !== initialRevision, 'D06 list did not update files, bytes and revision')
      assertCondition(listAfterD06.summary.batches === 1 && listAfterD06.summary.files === 1 && listAfterD06.summary.bytes === remainingFile.copySize
        && listAfterD06.summary.abnormal === 0 && listAfterD06.summary.pending === 0, 'D06 list summary did not update')
      const newRevision = batchAfterD06.revision
      const retentionAfterD06 = validateRetentionPayload((await fetchSameOriginJson(trashPhaseBrowser, RETENTION_VIEW_ENDPOINT)).data)
      const countersAfterD06 = trashCounters(retentionAfterD06, 'D06 retention')
      assertCondition(countersAfterD06.batches === 1 && countersAfterD06.files === 1 && countersAfterD06.bytes === remainingFile.copySize
        && countersAfterD06.abnormal === 0 && countersAfterD06.pending === 0
        && countersAfterD06.eligibleBatches === 1 && countersAfterD06.eligibleBytes === remainingFile.copySize, 'D06 retention capacity did not update')
      const diskAfterD06 = readSyntheticTrashDiskState(isolated, syntheticTrash)
      assertCondition(diskAfterD06.manifestExists, 'D06 manifest disappeared before the batch was empty')
      const manifestAfterD06 = JSON.parse(diskAfterD06.manifestRaw) as Record<string, unknown>
      assertCondition(manifestAfterD06.version === 1 && manifestAfterD06.id === syntheticTrash.batchId
        && typeof manifestAfterD06.root === 'string' && samePath(manifestAfterD06.root, isolated.workspace)
        && manifestAfterD06.createdAt === syntheticTrash.createdAt && manifestAfterD06.sequence === syntheticTrash.sequence
        && manifestAfterD06.sessionId === syntheticTrash.sessionId && manifestAfterD06.bytes === remainingFile.copySize
        && JSON.stringify(manifestAfterD06.files) === JSON.stringify([{ path: remainingFile.path, size: remainingFile.copySize }]), 'D06 manifest was not rewritten with the remaining copy')
      assertCondition(diskAfterD06.copies[firstFile.path]?.exists === false, 'D06 selected trash copy still exists')
      assertCondition(diskAfterD06.copies[remainingFile.path]?.exists === true
        && diskAfterD06.copies[remainingFile.path]?.sha256 === remainingFile.copySha256
        && diskAfterD06.copies[remainingFile.path]?.size === remainingFile.copySize, 'D06 unselected trash copy changed')
      assertSyntheticOriginalsUnchanged(diskAfterD06, syntheticTrash)
      assertCondition(JSON.stringify(diskAfterD06.batchEntries) === JSON.stringify(['files', 'manifest.json'])
        && JSON.stringify(diskAfterD06.trashEntries) === JSON.stringify([syntheticTrash.batchId]), 'D06 trash directory layout is unexpected')
      assertCondition(deleteRequestCount() === 1, 'D06 sent more than one delete request')
      recorder.pass('D06', {
        operation: 'real UI select one trash copy, open independent confirmation, cancel with zero delete requests and unchanged files, then confirm exactly one same-origin POST /trash-delete',
        expected: 'cancel sends no request and changes nothing; one confirmed POST /trash-delete matches real revision/root/selected path, returns success receipt, leaves the unselected copy and workspace originals intact and updates manifest/list/capacity',
        actual: `selection=${selection.selectionText}; cancelRequests=0; requests=1; revisionBefore=${initialRevision}; revisionAfter=${newRevision}; responseStatus=${firstResponse.status}; receipt=${firstReceiptUi.message}; remaining=${remainingFile.path}; freedBytes=${firstFile.copySize}; manifestFiles=1; listFiles=1; capacityBytes=${remainingFile.copySize}`,
        startedAt: d06Started,
        statusCode: firstResponse.status,
        evidence: ['http-results.json', 'restart.log', 'browser-console.log', 'cleanup.log'],
      })
      httpResults = {
        ...httpResults,
        trashDelete: {
          ...(isRecordValue(httpResults.trashDelete) ? httpResults.trashDelete : {}),
          d06: {
            batchId: syntheticTrash.batchId,
            revisionBefore: initialRevision,
            revisionAfter: newRevision,
            selectedPath: firstFile.path,
            remainingPath: remainingFile.path,
            requestCount: 1,
            responseStatus: firstResponse.status,
            receiptMessage: firstReceiptUi.message,
          },
        },
      }
      writeHttpResults()

      // D07 pre-restart: real UI select all remaining, confirm, verify new revision/receipt/empty/zero/disk.
      const d07Started = new Date().toISOString()
      const selectAll = await selectAllTrashBatchFiles(trashPhaseBrowser.currentPage, syntheticTrash.batchId, 1)
      await openTrashDeleteDialog(trashPhaseBrowser.currentPage, {
        count: 1, root: isolated.workspace, createdAt: syntheticTrash.createdAt, bytes: remainingFile.copySize,
      })
      assertCondition(deleteRequestCount() === 1, 'D07 opened confirmation after an unexpected delete request')
      await confirmTrashDeleteDialog(trashPhaseBrowser.currentPage)
      const secondExchange = await trashMonitor.waitForResponse(2)
      assertCondition(deleteRequestCount() === 2, `expected exactly two POST /trash-delete total, observed ${deleteRequestCount()}`)
      const secondResponse = validateDeleteExchange(secondExchange, { revision: newRevision, path: remainingFile.path, size: remainingFile.copySize })
      const secondReceiptUi = await waitForTrashDeleteReceipt(trashPhaseBrowser.currentPage, { count: 1, paths: [remainingFile.path] })
      await verifyTrashEmptyState(trashPhaseBrowser.currentPage)
      await verifyClearedTrash('D07', trashPhaseBrowser, isolated, syntheticTrash)
      assertCondition(deleteRequestCount() === 2, 'D07 sent an unexpected number of delete requests')

      flushNewBrowserDiagnostics('d06-d07', trashPhaseBrowser)
      const thirdStop = await finishPhaseHost('d06-d07', trashInstance, trashPhaseBrowser, trashStarted.hostLog)
      environmentData.trashStop = thirdStop
      environmentData.trashPortClosed = thirdStop.portClosed
      if (thirdStop.stop.exited && !thirdStop.dshPidAlive) trashDsh = undefined
      if (thirdStop.browserClose.browserClosed) trashBrowser = undefined
      trashMonitor.dispose()
      trashMonitor = undefined
      if (!thirdStop.cleanupPass) {
        f01Recorded = true
        recorder.fail('F01', {
          operation: 'verify D06/D07 instance cleanup before restart verification',
          expected: 'browser closed, DSH exited, port closed, browser temp dirs cleaned, registry empty and host log clean',
          actual: JSON.stringify({ stop: thirdStop.stop, browserClose: thirdStop.browserClose, portClosed: thirdStop.portClosed, browserPidAlive: thirdStop.browserPidAlive, dshPidAlive: thirdStop.dshPidAlive, registryEmpty: thirdStop.registryEmpty, hostLogAnalysis: thirdStop.hostLogAnalysis }),
          startedAt: new Date().toISOString(),
          evidence: ['cleanup.log', 'restart.log'],
        })
        throw new Error('D06/D07 instance cleanup failed before restart verification')
      }
      if (!evaluateD02('first, cold and D06/D07 runs')) throw new Error('D02 found plugin runtime errors before restart verification')

      // D07 restart verification: really stop everything and restart the same isolated host.
      const restart = await startPhaseHost('restart-verify', isolated, false, (state) => {
        if (state.dsh) restartDsh = state.dsh
        if (state.browser) restartBrowser = state.browser
        if (state.hostLog) restartHostLog = state.hostLog
      })
      const restartInstance = restart.instance
      const restartPhaseBrowser = restart.browser
      observerRestart = restart.observer
      await restartPhaseBrowser.settleStartupUi(4000)
      await openSyntheticSession(restartPhaseBrowser.currentPage, syntheticSessionId)
      const restartPanel = await openAnalysisPanel(restartPhaseBrowser.currentPage)
      const restartEmpty = await verifyTrashEmptyState(restartPhaseBrowser.currentPage)
      const restartDisk = await verifyClearedTrash('restart verification', restartPhaseBrowser, isolated, syntheticTrash)
      const restartHostAnalysis = analyzeHostOutput(restart.hostLog.render())
      assertCondition(restartHostAnalysis.ok, 'restart verification host log reported failures: ' + restartHostAnalysis.failures.join('; '))

      flushNewBrowserDiagnostics('restart-verify', restartPhaseBrowser)
      const restartStop = await finishPhaseHost('restart-verify', restartInstance, restartPhaseBrowser, restart.hostLog)
      environmentData.restartStop = restartStop
      environmentData.restartPortClosed = restartStop.portClosed
      if (restartStop.stop.exited && !restartStop.dshPidAlive) restartDsh = undefined
      if (restartStop.browserClose.browserClosed) restartBrowser = undefined
      if (!restartStop.cleanupPass) {
        f01Recorded = true
        recorder.fail('F01', {
          operation: 'verify restart-verification instance cleanup',
          expected: 'browser closed, DSH exited, port closed, browser temp dirs cleaned, registry empty and host log clean',
          actual: JSON.stringify({ stop: restartStop.stop, browserClose: restartStop.browserClose, portClosed: restartStop.portClosed, browserPidAlive: restartStop.browserPidAlive, dshPidAlive: restartStop.dshPidAlive, registryEmpty: restartStop.registryEmpty, hostLogAnalysis: restartStop.hostLogAnalysis }),
          startedAt: new Date().toISOString(),
          evidence: ['cleanup.log', 'restart.log'],
        })
        throw new Error('restart verification instance cleanup failed')
      }
      assertCondition(evaluateD02('first, cold, D06/D07 and restart-verify runs'), 'D02 found plugin runtime errors after restart verification')
      httpResults = {
        ...httpResults,
        trashDelete: {
          ...(isRecordValue(httpResults.trashDelete) ? httpResults.trashDelete : {}),
          d07: {
            batchId: syntheticTrash.batchId,
            revisionBefore: newRevision,
            selectedPaths: [remainingFile.path],
            requestCount: 2,
            responseStatus: secondResponse.status,
            receiptMessage: secondReceiptUi.message,
            emptyText: restartEmpty.text,
            restartVerified: true,
            restartPanelSessionId: restartPanel.sessionId,
            restartPid: restartInstance.pid,
            restartPort: restartInstance.port,
          },
        },
      }
      writeHttpResults()
      recorder.pass('D07', {
        operation: 'real UI select all remaining trash copies, confirm delete, verify new revision/receipt/empty/batch removal and then stop and restart the same isolated host to re-verify empty UI, capacity and disk',
        expected: 'second request uses the new revision and remaining path, returns success receipt, empties UI/list/capacity and removes the batch directory without touching workspace originals; a real host restart re-confirms empty state, zero capacity, absent batch directory and clean logs',
        actual: `selectAll=${selectAll.selectionText}; requests=2; revisionBefore=${newRevision}; responseStatus=${secondResponse.status}; receipt=${secondReceiptUi.message}; empty=${restartEmpty.text}; capacityBytes=0; batchDirExists=${String(fs.existsSync(syntheticTrash.batchDir))}; diskTrashEntries=${restartDisk.trashEntries.length}; restartPid=${restartInstance.pid}; restartPort=${restartInstance.port}; restartHostFailures=${restartHostAnalysis.failures.length}; d07PassedAfterRestart=true`,
        startedAt: d07Started,
        statusCode: secondResponse.status,
        evidence: ['http-results.json', 'restart.log', 'browser-console.log', 'cleanup.log'],
      })
      writeCurrentEnvironment()
    } catch (error) {
      flushNewBrowserDiagnostics('d06-d07-failed', trashBrowser)
      flushNewBrowserDiagnostics('restart-verify-failed', restartBrowser)
      evaluateD02('including failed D06/D07 phase')
      if (!recorder.has('D06')) {
        recorder.fail('D06', {
          operation: 'real UI trash delete single-copy cancel/confirm flow',
          expected: 'cancel sends zero requests and changes nothing; confirm sends exactly one same-origin POST /trash-delete using the real revision and updates manifest/list/capacity while preserving unselected copy and workspace originals',
          actual: errorText(error),
          startedAt: new Date().toISOString(),
          evidence: ['restart.log', 'browser-console.log'],
          error: errorText(error),
        })
        recorder.record('D07', 'BLOCKED', {
          operation: 'delete remaining copies and restart-verify empty state',
          expected: 'D06 prerequisite completes first',
          actual: 'D06 did not complete; restart verification was not attempted',
          startedAt: new Date().toISOString(),
        })
      } else if (!recorder.has('D07')) {
        recorder.fail('D07', {
          operation: 'delete remaining trash copies and restart-verify empty state',
          expected: 'new revision/receipt/empty/capacity zero/batch removal, workspace originals intact, then strict host restart re-verification',
          actual: errorText(error),
          startedAt: new Date().toISOString(),
          evidence: ['restart.log', 'browser-console.log'],
          error: errorText(error),
        })
      }
      if (trashMonitor) { trashMonitor.dispose(); trashMonitor = undefined }
      appendText(path.join(config.evidenceDir, 'restart.log'), `\n--- trash-delete phase failure ---\n${sanitizeText(errorText(error))}\n`)
      throw error
    }

    const thirdStopRecord = environmentData.trashStop as PhaseStopResult | undefined
    const restartStopRecord = environmentData.restartStop as PhaseStopResult | undefined
    const allPortsClosed = coldPortClosed && thirdStopRecord?.portClosed === true && restartStopRecord?.portClosed === true
    const finalCleanupPass = coldCleanupPass && thirdStopRecord?.cleanupPass === true
      && restartStopRecord?.cleanupPass === true && registry.size === 0 && allPortsClosed
    f01Recorded = true
    if (finalCleanupPass) {
      recorder.pass('F01', {
        operation: 'close Chromium and stop every first, cold, D06/D07 and restart-verification DSH instance, wait for all ports to release and inspect the PID registry',
        expected: 'all registered DSH and Chromium processes exit, all owned ports close, browser temp profile dirs are removed, no cleanup errors and registry size is 0',
        actual: `firstPreconditionsOk=${firstPreconditions.ok} coldCleanup=${String(coldCleanupPass)} coldDshAlive=${dshPidAlive} coldPortClosed=${coldPortClosed} coldBrowserAlive=${browserPidAlive}; trashCleanup=${String(thirdStopRecord?.cleanupPass)} trashPortClosed=${String(thirdStopRecord?.portClosed)} trashPidAlive=${String(thirdStopRecord?.dshPidAlive)} trashBrowserAlive=${String(thirdStopRecord?.browserPidAlive)}; restartCleanup=${String(restartStopRecord?.cleanupPass)} restartPortClosed=${String(restartStopRecord?.portClosed)} restartPidAlive=${String(restartStopRecord?.dshPidAlive)} restartBrowserAlive=${String(restartStopRecord?.browserPidAlive)}; registrySize=${registry.size}`,
        startedAt: new Date().toISOString(),
        evidence: ['cleanup.log'],
      })
    } else {
      recorder.fail('F01', {
        operation: 'close Chromium and stop all DSH instances and check ports, PIDs and registry',
        expected: 'all own processes exited, all ports closed, browser temp dirs removed, registry empty and no cleanup errors',
        actual: `coldCleanup=${String(coldCleanupPass)} thirdCleanup=${String(thirdStopRecord?.cleanupPass)} restartCleanup=${String(restartStopRecord?.cleanupPass)} registrySize=${registry.size} portsClosed=${String(allPortsClosed)}`,
        startedAt: new Date().toISOString(),
        evidence: ['cleanup.log'],
      })
    }
    writeCurrentEnvironment()
    // F02: isolation proof; all test-owned paths and environment values remain confined.
    const insideRoot = (target: string, label: string): boolean => {
      try {
        assertContainedPath(isolated.root, target, label)
        return true
      } catch {
        return false
      }
    }
    const firstObserver = observerFirst as {
      process?: { platform?: unknown }
      profile?: { home?: unknown; dir?: unknown; cwd?: unknown }
    } | undefined
    const coldObserver = observerCold as {
      process?: { platform?: unknown }
      profile?: { home?: unknown; dir?: unknown; cwd?: unknown }
    } | undefined
    const trashObserver = observerTrash as {
      process?: { platform?: unknown }
      profile?: { home?: unknown; dir?: unknown; cwd?: unknown }
    } | undefined
    const restartObserver = observerRestart as {
      process?: { platform?: unknown }
      profile?: { home?: unknown; dir?: unknown; cwd?: unknown }
    } | undefined
    const childEnvForF02 = buildMinimalDshEnv(isolated, config.toolDir)
    const keyPaths = [isolated.root, isolated.dshHome, isolated.profileDir, isolated.workspace,
      isolated.documents, isolated.browserData, isolated.home]
    const overlaps = originalBoundary.dshHomes.filter((realDsh) => keyPaths.some((item) => pathsOverlap(item, realDsh)))
    const f02Facts = {
      schema: 1,
      kind: 'isolation-facts',
      isolatedRoot: isolated.root,
      childDshHome: String(childEnvForF02.DSH_HOME ?? ''),
      childDshHomeMatchesIsolated: samePath(String(childEnvForF02.DSH_HOME ?? ''), isolated.dshHome),
      childHomeMatchesIsolated: samePath(String(childEnvForF02.HOME ?? ''), isolated.home),
      firstObserverPresent: Boolean(firstObserver),
      coldObserverPresent: Boolean(coldObserver),
      firstObserverProfileHomeMatches: samePath(String(firstObserver?.profile?.home ?? ''), isolated.dshHome),
      firstObserverProfileDirMatches: samePath(String(firstObserver?.profile?.dir ?? ''), isolated.profileDir),
      coldObserverProfileHomeMatches: samePath(String(coldObserver?.profile?.home ?? ''), isolated.dshHome),
      coldObserverProfileDirMatches: samePath(String(coldObserver?.profile?.dir ?? ''), isolated.profileDir),
      firstObserverCwdMatches: samePath(String(firstObserver?.profile?.cwd ?? ''), isolated.workspace),
      coldObserverCwdMatches: samePath(String(coldObserver?.profile?.cwd ?? ''), isolated.workspace),
      firstObserverPlatform: String(firstObserver?.process?.platform ?? ''),
      coldObserverPlatform: String(coldObserver?.process?.platform ?? ''),
      trashObserverPresent: Boolean(trashObserver),
      restartObserverPresent: Boolean(restartObserver),
      trashObserverProfileHomeMatches: samePath(String(trashObserver?.profile?.home ?? ''), isolated.dshHome),
      trashObserverProfileDirMatches: samePath(String(trashObserver?.profile?.dir ?? ''), isolated.profileDir),
      restartObserverProfileHomeMatches: samePath(String(restartObserver?.profile?.home ?? ''), isolated.dshHome),
      restartObserverProfileDirMatches: samePath(String(restartObserver?.profile?.dir ?? ''), isolated.profileDir),
      trashObserverCwdMatches: samePath(String(trashObserver?.profile?.cwd ?? ''), isolated.workspace),
      restartObserverCwdMatches: samePath(String(restartObserver?.profile?.cwd ?? ''), isolated.workspace),
      trashObserverPlatform: String(trashObserver?.process?.platform ?? ''),
      restartObserverPlatform: String(restartObserver?.process?.platform ?? ''),
      runnerPlatform: process.platform,
      observerPlatformsMatchRunner: firstObserver?.process?.platform === process.platform && coldObserver?.process?.platform === process.platform,
      phaseObserverPlatformsMatchRunner: trashObserver?.process?.platform === process.platform && restartObserver?.process?.platform === process.platform,
      dshHomeInsideRoot: insideRoot(isolated.dshHome, 'F02 DSH_HOME'),
      profileInsideRoot: insideRoot(isolated.profileDir, 'F02 profile'),
      workspaceInsideRoot: insideRoot(isolated.workspace, 'F02 workspace'),
      documentsInsideRoot: insideRoot(isolated.documents, 'F02 documents'),
      browserDataInsideRoot: insideRoot(isolated.browserData, 'F02 browser data'),
      tempInsideRoot: insideRoot(isolated.tempDir, 'F02 temp'),
      patchInsideRoot: insideRoot(isolated.patchFile, 'F02 documents patch'),
      credentialKeyCount: runtimeCredentialKeys.length,
      credentialKeysPassed: runtimeCredentialKeys.length === 0,
      protectedDshHomesChecked: originalBoundary.dshHomes.length,
      overlappingProtectedDshHomes: overlaps,
      noProtectedDshHomeOverlap: overlaps.length === 0,
    }
    const f02Pass = f02Facts.childDshHomeMatchesIsolated && f02Facts.childHomeMatchesIsolated
      && f02Facts.firstObserverPresent && f02Facts.coldObserverPresent
      && f02Facts.firstObserverProfileHomeMatches && f02Facts.firstObserverProfileDirMatches
      && f02Facts.coldObserverProfileHomeMatches && f02Facts.coldObserverProfileDirMatches
      && f02Facts.firstObserverCwdMatches && f02Facts.coldObserverCwdMatches
      && f02Facts.trashObserverPresent && f02Facts.restartObserverPresent
      && f02Facts.trashObserverProfileHomeMatches && f02Facts.trashObserverProfileDirMatches
      && f02Facts.restartObserverProfileHomeMatches && f02Facts.restartObserverProfileDirMatches
      && f02Facts.trashObserverCwdMatches && f02Facts.restartObserverCwdMatches
      && f02Facts.phaseObserverPlatformsMatchRunner
      && f02Facts.observerPlatformsMatchRunner && f02Facts.dshHomeInsideRoot && f02Facts.profileInsideRoot
      && f02Facts.workspaceInsideRoot && f02Facts.documentsInsideRoot && f02Facts.browserDataInsideRoot
      && f02Facts.tempInsideRoot && f02Facts.patchInsideRoot && f02Facts.credentialKeysPassed
      && f02Facts.noProtectedDshHomeOverlap
    recorder.record('F02', f02Pass ? 'PASS' : 'FAIL', {
      operation: 'record observable isolation facts: child env DSH_HOME/HOME, first, cold, D06/D07 and restart-verify observer profile paths/platform, test path containment, browser temp root, passed credential keys and overlap against captured original DSH data directories',
      expected: 'observed values match the isolated environment and do not overlap the captured original real DSH_HOME/default DSH directory; this verifies specific test facts, not every file under the user home',
      actual: JSON.stringify(f02Facts),
      startedAt: new Date().toISOString(),
      evidence: ['isolation-check.log', 'environment.json', 'isolation-facts.json'],
    })
    writeJsonFile(path.join(config.evidenceDir, 'isolation-facts.json'), f02Facts)
    appendText(path.join(config.evidenceDir, 'isolation-check.log'), '\n--- F02 observable facts ---\n' + JSON.stringify(f02Facts, null, 2) + '\n')

    // End of successful flow. Capture post-test git status and protected hashes.
    protectedErrors = verifyProtectedFiles(config.repoRoot, true)
    gitAfter = await gitStatus(config.repoRoot)
    const missingEvidence = requiredEvidenceFilesPresent(config.evidenceDir)
    const gitStable = gitBefore?.exitCode === 0 && gitAfter?.exitCode === 0 && gitBefore?.text === gitAfter?.text
    const ciClean = process.env.CI !== 'true' || gitBefore?.clean === true
    const f03Pass = protectedErrors.length === 0 && gitStable && ciClean && missingEvidence.length === 0
    recorder.record('F03', f03Pass ? 'PASS' : 'FAIL', {
      operation: 'compare git status before/after, verify protected SHA-256 and required evidence files',
      expected: 'test does not modify repository status; protected files match; all platform evidence files except final manifest/results exist',
      actual: `gitStable=${gitStable}; gitBeforeClean=${gitBefore?.clean}; ciClean=${ciClean}; protectedErrors=${JSON.stringify(protectedErrors)}; missingEvidence=${JSON.stringify(missingEvidence)}`,
      startedAt: new Date().toISOString(),
      evidence: ['environment.json', 'cleanup.log', 'screenshots/settings.png', 'screenshots/analysis.png', 'screenshots/trash.png'],
    })
    writeCurrentEnvironment()
  } catch (error) {
    fatalReason = errorText(error)
    process.exitCode = 1
    try {
      for (const [label, activeBrowser] of [['first-browser', browser], ['cold-browser', coldBrowser]] as const) {
        if (!activeBrowser) continue
        try {
          const page = activeBrowser.currentPage
          await page.screenshot({ path: path.join(config.evidenceDir, `failure-${label}.png`), fullPage: true })
          const dialogs = await page.locator('[role="dialog"]:visible').evaluateAll((nodes) => nodes.map((node) => ({
            label: node.getAttribute('aria-label'),
            text: (node.textContent ?? '').slice(0, 1000),
          })))
          writeTextFile(path.join(config.evidenceDir, `failure-${label}.txt`), JSON.stringify({ url: sanitizeText(page.url()), dialogs, body: sanitizeText((await page.locator('body').innerText()).slice(0, 2000)) }, null, 2) + '\n')
        } catch { /* retain the original error */ }
      }
      if (env && !fs.existsSync(path.join(config.evidenceDir, 'isolation-check.log'))) {
        writeIsolationLog(config.evidenceDir, env, config, browser?.state.browserProfileDirs ?? [], ['fatal error before isolation log completed', sanitizeText(fatalReason)])
      }
      writeTextFile(path.join(config.evidenceDir, 'platform-error.log'), sanitizeText(fatalReason) + '\n')
    } catch { /* retain the original failure */ }
  } finally {
    // Clean up any process still owned by this run. Never target processes by name.
    const cleanupSteps = [
      {
        name: 'first-browser',
        run: async () => {
          if (!browser) return
          const closed = await browser.close()
          appendText(path.join(config.evidenceDir, 'browser-close-on-failure.log'), JSON.stringify({ step: 'first-browser', ...closed }) + '\n')
          if (!closed.browserClosed || closed.errors.length > 0 || closed.tempCleanupErrors.length > 0 || closed.tempDirsRemaining.length > 0) {
            throw new Error(`first browser cleanup incomplete: ${JSON.stringify({ browserClosed: closed.browserClosed, errors: closed.errors, tempCleanupErrors: closed.tempCleanupErrors, tempDirsRemaining: closed.tempDirsRemaining })}`)
          }
        },
      },
      {
        name: 'cold-browser',
        run: async () => {
          if (!coldBrowser) return
          const closed = await coldBrowser.close()
          appendText(path.join(config.evidenceDir, 'browser-close-on-failure.log'), JSON.stringify({ step: 'cold-browser', ...closed }) + '\n')
          if (!closed.browserClosed || closed.errors.length > 0 || closed.tempCleanupErrors.length > 0 || closed.tempDirsRemaining.length > 0) {
            throw new Error(`cold browser cleanup incomplete: ${JSON.stringify({ browserClosed: closed.browserClosed, errors: closed.errors, tempCleanupErrors: closed.tempCleanupErrors, tempDirsRemaining: closed.tempDirsRemaining })}`)
          }
        },
      },
      {
        name: 'trash-browser',
        run: async () => {
          if (!trashBrowser) return
          const closed = await trashBrowser.close()
          appendText(path.join(config.evidenceDir, 'browser-close-on-failure.log'), JSON.stringify({ step: 'trash-browser', ...closed }) + '\n')
          if (!closed.browserClosed || closed.errors.length > 0 || closed.tempCleanupErrors.length > 0 || closed.tempDirsRemaining.length > 0) {
            throw new Error(`trash-phase browser cleanup incomplete: ${JSON.stringify({ browserClosed: closed.browserClosed, errors: closed.errors, tempCleanupErrors: closed.tempCleanupErrors, tempDirsRemaining: closed.tempDirsRemaining })}`)
          }
        },
      },
      {
        name: 'restart-browser',
        run: async () => {
          if (!restartBrowser) return
          const closed = await restartBrowser.close()
          appendText(path.join(config.evidenceDir, 'browser-close-on-failure.log'), JSON.stringify({ step: 'restart-browser', ...closed }) + '\n')
          if (!closed.browserClosed || closed.errors.length > 0 || closed.tempCleanupErrors.length > 0 || closed.tempDirsRemaining.length > 0) {
            throw new Error(`restart-verify browser cleanup incomplete: ${JSON.stringify({ browserClosed: closed.browserClosed, errors: closed.errors, tempCleanupErrors: closed.tempCleanupErrors, tempDirsRemaining: closed.tempDirsRemaining })}`)
          }
        },
      },
      {
        name: 'first-dsh',
        run: async () => {
          if (!dsh) return
          const stopped = await dsh.stop()
          appendText(path.join(config.evidenceDir, 'cleanup-on-failure.log'), JSON.stringify({ step: 'first-dsh', ...stopped }) + '\n')
          if (!stopped.exited) throw new Error(`first DSH process ${stopped.pid} is still registered after cleanup`)
        },
      },
      {
        name: 'cold-dsh',
        run: async () => {
          if (!coldDsh) return
          const stopped = await coldDsh.stop()
          appendText(path.join(config.evidenceDir, 'cleanup-on-failure.log'), JSON.stringify({ step: 'cold-dsh', ...stopped }) + '\n')
          if (!stopped.exited) throw new Error(`cold DSH process ${stopped.pid} is still registered after cleanup`)
        },
      },
      {
        name: 'trash-dsh',
        run: async () => {
          if (!trashDsh) return
          trashHostLog?.observe('failure-pre-stop', `readyAt=${trashDsh.readyAt}\n${trashDsh.logOutput}`)
          const stopped = await trashDsh.stop()
          trashHostLog?.observe('failure-post-stop', `readyAt=${trashDsh.readyAt}\nexitCode=${String(stopped.exitCode)} signal=${String(stopped.signal)}\n${JSON.stringify(stopped)}\n${trashDsh.logOutput}`)
          appendText(path.join(config.evidenceDir, 'cleanup-on-failure.log'), JSON.stringify({ step: 'trash-dsh', ...stopped }) + '\n')
          if (!stopped.exited) throw new Error(`D06/D07 DSH process ${stopped.pid} is still registered after cleanup`)
        },
      },
      {
        name: 'restart-dsh',
        run: async () => {
          if (!restartDsh) return
          restartHostLog?.observe('failure-pre-stop', `readyAt=${restartDsh.readyAt}\n${restartDsh.logOutput}`)
          const stopped = await restartDsh.stop()
          restartHostLog?.observe('failure-post-stop', `readyAt=${restartDsh.readyAt}\nexitCode=${String(stopped.exitCode)} signal=${String(stopped.signal)}\n${JSON.stringify(stopped)}\n${restartDsh.logOutput}`)
          appendText(path.join(config.evidenceDir, 'cleanup-on-failure.log'), JSON.stringify({ step: 'restart-dsh', ...stopped }) + '\n')
          if (!stopped.exited) throw new Error(`restart-verify DSH process ${stopped.pid} is still registered after cleanup`)
        },
      },
    ]
    const cleanupResult = await runCleanupSteps(cleanupSteps)
    persistHostLog('d06-d07', trashHostLog)
    persistHostLog('restart-verify', restartHostLog)
    if (cleanupResult.failures.length > 0) {
      appendText(path.join(config.evidenceDir, 'cleanup-on-failure.log'), cleanupResult.failures.join('\n') + '\n')
    }
    try {
      if (env) {
        if (!fs.existsSync(path.join(config.evidenceDir, 'browser-console.log'))) {
          writeTextFile(path.join(config.evidenceDir, 'browser-console.log'), '(browser verification did not run)\n')
        }
        if (!fs.existsSync(path.join(config.evidenceDir, 'http-results.json'))) {
          writeJsonFile(path.join(config.evidenceDir, 'http-results.json'), httpResults)
        }
        if (!fs.existsSync(path.join(config.evidenceDir, 'startup.log'))) writeTextFile(path.join(config.evidenceDir, 'startup.log'), '(DSH startup did not complete)\n')
        if (!fs.existsSync(path.join(config.evidenceDir, 'restart.log'))) writeTextFile(path.join(config.evidenceDir, 'restart.log'), '(cold restart did not complete)\n')
        if (!fs.existsSync(path.join(config.evidenceDir, 'cleanup.log'))) writeTextFile(path.join(config.evidenceDir, 'cleanup.log'), '(final cleanup did not complete)\n')
        writeCurrentEnvironment()
        if (!recorder.has('F01')) {
          const ownedPorts = [environmentData.firstPort, environmentData.coldPort, environmentData.trashPort, environmentData.restartPort]
            .filter((value): value is number => typeof value === 'number' && Number.isInteger(value) && value > 0)
          let portsClosed = true
          for (const port of ownedPorts) {
            if (!await waitForLoopbackPortClosed(port, 3000)) portsClosed = false
          }
          const actualClean = cleanupResult.failures.length === 0 && registry.size === 0 && portsClosed
          const f01Actual = `registrySize=${registry.size} registeredProcesses=${JSON.stringify(registry.list())} portsChecked=${JSON.stringify(ownedPorts)} portsClosed=${portsClosed} cleanupFailures=${JSON.stringify(cleanupResult.failures)}`
          recorder.record('F01', actualClean ? 'PASS' : 'FAIL', {
            operation: 'cleanup after an earlier failure',
            expected: 'all registered DSH/Chromium processes exit, ports close and cleanup operations complete',
            actual: `fatal=${Boolean(fatalReason)} ${f01Actual}`,
            startedAt: new Date().toISOString(),
            evidence: ['cleanup.log', 'cleanup-on-failure.log'],
          })
        }
        if (!recorder.has('F03')) {
          const missingEvidence = requiredEvidenceFilesPresent(config.evidenceDir)
          protectedErrors = verifyProtectedFiles(config.repoRoot, true)
          gitAfter = await gitStatus(config.repoRoot).catch(() => undefined)
          const gitStable = gitBefore !== undefined && gitAfter !== undefined && gitBefore.exitCode === 0 && gitAfter.exitCode === 0 && gitBefore.text === gitAfter.text
          const ciClean = process.env.CI !== 'true' || gitBefore?.clean === true
          const f03Pass = !fatalReason && protectedErrors.length === 0 && gitStable && ciClean && missingEvidence.length === 0
          recorder.record('F03', f03Pass ? 'PASS' : 'FAIL', {
            operation: 'compare git status before/after, verify protected SHA-256 and required evidence files',
            expected: 'test does not modify repository status; protected files match; all required platform evidence files exist',
            actual: `fatal=${Boolean(fatalReason)} gitStable=${gitStable} gitBeforeClean=${gitBefore?.clean} ciClean=${ciClean} protectedErrors=${JSON.stringify(protectedErrors)} missingEvidence=${JSON.stringify(missingEvidence)}`,
            startedAt: new Date().toISOString(),
            evidence: [],
          })
        }
        recorder.fillMissing(fatalReason || 'blocked by an earlier failed stage')
        const results = recorder.ordered()
        writePlatformResults(results)
        const manifestErrors = finalizePlatformEvidence(config.evidenceDir)
        if (manifestErrors.length > 0) {
          const f03 = results.find((item) => item.id === 'F03')
          if (f03 && f03.status === 'PASS') {
            f03.status = 'FAIL'
            f03.actual += `; final evidence manifest verification failed: ${manifestErrors.join('; ')}`
            f03.endedAt = new Date().toISOString()
            writePlatformResults(results)
            finalizePlatformEvidence(config.evidenceDir)
          }
          writeTextFile(path.join(config.evidenceDir, 'evidence-manifest-errors.log'), manifestErrors.join('\n') + '\n')
        }
        if (recorder.overall() !== 'PASS' || manifestErrors.length > 0 || fatalReason) process.exitCode = 1
      } else {
        writeEnvironment(config.evidenceDir, config, { ...environmentData, fatalReason: sanitizeText(fatalReason) })
        recorder.fillMissing(fatalReason || 'isolated environment was not created')
        writePlatformResults(recorder.ordered())
        const manifestErrors = finalizePlatformEvidence(config.evidenceDir)
        if (manifestErrors.length > 0) writeTextFile(path.join(config.evidenceDir, 'evidence-manifest-errors.log'), manifestErrors.join('\n') + '\n')
        process.exitCode = 1
      }
    } catch (finalError) {
      console.error('evidence finalization failed: ' + errorText(finalError))
      process.exitCode = 1
    }
  }
}

function activityPathOutside(root: string, repoRoot: string): boolean {
  const realTemp = fs.realpathSync.native(os.tmpdir())
  const realRoot = fs.existsSync(root) ? fs.realpathSync.native(root) : path.resolve(root)
  return !pathInside(realTemp, realRoot) || pathInside(repoRoot, realRoot)
}

function appendText(file: string, text: string): void {
  const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  writeTextFile(file, previous + text)
}

const entered = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entered === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
}
