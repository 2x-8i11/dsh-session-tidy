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
import { assertNoPluginRuntimeErrors, closePluginSettings, collectClientBundleEvidence, findPluginRuntimeErrors, openAnalysisPanel, openPluginSettings, openSyntheticSession, setAutoAnalyze, verifyTrashEmptyState, type BrowserDiagnostic, type ClientBundleEvidence } from './verify-client.ts'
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
  'test/typecheck.test.ts': '783D13150E8BD1B4B241BBBFBDCB59E5A602B07069328D737ECCCC7EC7C2F15E'.toLowerCase(),
  'dist/client.js': '4CB2910D0F9207200AC88AA865ADC56D7ED4A3CBC87785794341574D7E81D272'.toLowerCase(),
  'src/client/panel/restoreSelection.ts': 'C995F7C1567D381D4F862835591177B7893C9B655A0DDF1C7604A0804DB0CD7A'.toLowerCase(),
  'src/client/panel/restoreTooltip.ts': 'A9D8843EDD6C40437A2CB4699FB5CA0FDA5BD8FD200B95D24637BA0602EB179A'.toLowerCase(),
}

const CASE_ORDER_BY_PLATFORM: Record<'windows' | 'linux', string[]> = {
  windows: ['A02', 'A04', 'A05', 'C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'D01', 'D02', 'D03', 'D04', 'D05', 'E01', 'E02', 'E03', 'F01', 'F02', 'F03'],
  linux: ['A03', 'A04', 'A05', 'C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'D01', 'D02', 'D03', 'D04', 'D05', 'E01', 'E02', 'E03', 'F01', 'F02', 'F03'],
}

function caseNames(platform: 'windows' | 'linux'): Record<string, string> {
  const platformCase = platform === 'windows' ? 'A02' : 'A03'
  return {
    [platformCase]: platform === 'windows' ? 'Windows 平台、架构、Node.js、npm、DSH 版本符合要求' : 'Linux 平台、架构、Node.js、npm、DSH 版本符合要求',
    A04: '数据目录、profile、工作区完全隔离',
    A05: '进程、端口及运行时环境完全隔离',
    C01: '从指定候选包成功安装到隔离 DSH profile',
    C02: 'DSH 识别正确的插件包名及 0.8.2 版本',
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
    reason: 'DSH 0.4.0-rc.1 的空白新会话不显示会话语义头部和侧边栏菜单，插件没有可用入口；只有非空白会话才显示 conversation.session.header.actions。为验证真实分析面板入口与空分析状态，使用本任务允许的最小合成测试数据，仅存在于本次隔离 DSH_HOME。',
    priorEvents: chosen.lines.length - 1,
    appendedEvents: ['turn/start', 'turn/end'],
    cacheEntriesRemoved: removed,
  }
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
  let restartLogBase = ''
  const coldRestartTail: string[] = []
  let runtimeCredentialKeys: string[] = []
  const allDiagnostics: BrowserDiagnostic[] = []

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
    try {
      const combined = allDiagnostics
      const pluginErrors = findPluginRuntimeErrors(combined, PACKAGE_NAME)
      assertNoPluginRuntimeErrors(combined, PACKAGE_NAME)
      recorder.pass('D02', {
        operation: 'classify all Chromium console messages, pageerror and requestfailed events for plugin relevance',
        expected: 'no plugin-related runtime error or failed plugin resource; unrelated host warnings recorded separately',
        actual: `all runs diagnostics=${combined.length}; pluginErrors=${pluginErrors.length}; unrelated host warnings kept separate`,
        startedAt: new Date().toISOString(),
        evidence: ['browser-console.log'],
      })
    } catch (error) {
      recorder.fail('D02', {
        operation: 'classify Chromium diagnostics for plugin errors',
        expected: 'zero plugin-related runtime errors',
        actual: errorText(error),
        startedAt: new Date().toISOString(),
        evidence: ['browser-console.log'],
        error: errorText(error),
      })
    }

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
    f01Recorded = true
    const coldBrowserErrors = [...coldBrowserClose.errors, ...coldBrowserClose.tempCleanupErrors]
    const cleanupPass = firstPreconditions.ok && coldBrowserClose.browserClosed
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
    if (cleanupPass) {
      recorder.pass('F01', {
        operation: 'close Chromium, stop the cold DSH instance, wait for port release and inspect the PID registry',
        expected: 'first and cold registered processes exit, first and cold ports close, browser temp dirs are removed, no cleanup errors and registry size is 0',
        actual: `firstPreconditionsOk=${firstPreconditions.ok} dshExited=${coldStop.exited} dshAlive=${dshPidAlive} browserAlive=${browserPidAlive} portClosed=${coldPortClosed} registrySize=${registry.size} tempDirsRemaining=${coldBrowserClose.tempDirsRemaining.length} cleanupErrors=${coldBrowserErrors.length}`,
        startedAt: new Date().toISOString(),
        evidence: ['cleanup.log'],
      })
    } else {
      recorder.fail('F01', {
        operation: 'close Chromium and stop cold DSH instance',
        expected: 'all own processes exited, ports closed, registry empty and no cleanup errors',
        actual: `firstPreconditionsOk=${firstPreconditions.ok} dshExited=${coldStop.exited} dshAlive=${dshPidAlive} browserAlive=${browserPidAlive} portClosed=${coldPortClosed} registrySize=${registry.size} browserClosed=${coldBrowserClose.browserClosed} tempDirsRemaining=${coldBrowserClose.tempDirsRemaining.length} cleanupErrors=${JSON.stringify(coldBrowserErrors)}`,
        startedAt: new Date().toISOString(),
        evidence: ['cleanup.log'],
      })
    }
    if (coldStop.exited && !dshPidAlive) coldDsh = undefined
    // F02: isolation proof; all test-owned paths and environment values remain confined.
    const isolated = env
    if (!isolated) throw new Error('isolated environment is missing at final checks')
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
      runnerPlatform: process.platform,
      observerPlatformsMatchRunner: firstObserver?.process?.platform === process.platform && coldObserver?.process?.platform === process.platform,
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
      && f02Facts.observerPlatformsMatchRunner && f02Facts.dshHomeInsideRoot && f02Facts.profileInsideRoot
      && f02Facts.workspaceInsideRoot && f02Facts.documentsInsideRoot && f02Facts.browserDataInsideRoot
      && f02Facts.tempInsideRoot && f02Facts.patchInsideRoot && f02Facts.credentialKeysPassed
      && f02Facts.noProtectedDshHomeOverlap
    recorder.record('F02', f02Pass ? 'PASS' : 'FAIL', {
      operation: 'record observable isolation facts: child env DSH_HOME/HOME, first and cold observer profile paths/platform, test path containment, browser temp root, passed credential keys and overlap against captured original DSH data directories',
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
    ]
    const cleanupResult = await runCleanupSteps(cleanupSteps)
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
          const ownedPorts = [environmentData.firstPort, environmentData.coldPort]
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
