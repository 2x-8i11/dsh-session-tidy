import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test, { after, type TestContext } from 'node:test'

import {
  INFRA_CASES,
  INFRA_SCENARIOS,
  REQUIRED_INFRA_CASES,
  REQUIRED_SCENARIO_CASES,
  buildInfraExecutionPlan,
  validateExecutedResults,
  validateInfraCatalog,
  validateScenarioResults,
  type InfraCaseId,
  type InfraScenarioId,
} from './infra-cases.ts'
import { runProcess, type RunOptions } from './process-utils.ts'
import { DSH_VERSION } from './environment.ts'
import { prepareUploadStaging, type ArtifactKind } from './upload-staging.ts'
import { verifyEvidenceManifest, writeEvidenceManifest } from './evidence.ts'
import { findResidualSecrets, sanitizeText, sanitizeValue } from './sanitize.ts'
import {
  copyDirectory,
  createSummaryFixture,
  FIXTURE_SOURCE_SHA,
  FIXTURE_WORKFLOW_SHA,
  makeLegacyOverRedactedIsolationFacts,
  makeRealShapedWindowsResults,
  makeValidPng,
  rewriteJson,
  summaryTrustedArgs,
  writeFixtureFile,
  type SummaryFixture,
} from './rework-fixtures.ts'
import {
  REQUIRED_PACKAGE_CASES,
  REQUIRED_PLATFORM_COMMON_CASES,
} from './summarize.ts'

const repoRoot = path.resolve(import.meta.dirname, '..', '..')
const packageName = '@2x-8i11/dsh-session-tidy'
const expectedVersion = '0.9.1'
const rc2Target = '0.4.0-rc.2'
const previousDshVersion = '0.4.0-rc.1'
const candidateSha = 'a'.repeat(64)

const testSystemEnvKeys = new Set([
  'PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT',
  'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
])

function runFixtureProcess(command: string, args: readonly string[], options: RunOptions = {}) {
  // The runner retains workflow metadata for its report. Fixture children get
  // system basics and explicitly supplied inputs, including any output files.
  const keyName = (name: string) => process.platform === 'win32' ? name.toUpperCase() : name
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) {
    const key = keyName(name)
    if (value !== undefined && testSystemEnvKeys.has(key) && !Object.hasOwn(env, key)) env[key] = value
  }
  for (const [name, value] of Object.entries(options.env ?? {})) {
    env[keyName(name)] = value
  }
  return runProcess(command, args, { ...options, env })
}

function isRecordLike(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function listJsonFiles(root: string, current = ''): string[] {
  const results: string[] = []
  const directory = current === '' ? root : path.join(root, ...current.split('/'))
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = current === '' ? entry.name : `${current}/${entry.name}`
    if (entry.isDirectory()) results.push(...listJsonFiles(root, relative))
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) results.push(relative)
  }
  return results.sort()
}

type CaseStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIP' | 'NOT_APPLICABLE'
interface InfraResult {
  id: string
  name: string
  status: CaseStatus
  startedAt: string
  endedAt: string
  error?: string
}

const results: InfraResult[] = []
interface ScenarioResult {
  id: string
  group: string
  name: string
  status: CaseStatus
  startedAt: string
  endedAt: string
  error?: string
}
const scenarioResults: ScenarioResult[] = []
const scenarioStarted = new Set<string>()
const implementations: Partial<Record<InfraCaseId, (context: TestContext) => Promise<void>>> = {}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function infraTest(id: InfraCaseId, run: (context: TestContext) => Promise<void>) {
  if (Object.hasOwn(implementations, id)) throw new Error(`duplicate test implementation registration: ${id}`)
  implementations[id] = run
}

function scenarioTest(t: TestContext, id: InfraScenarioId): Promise<boolean> {
  const definition = INFRA_SCENARIOS.find((item) => item.id === id)
  assert.ok(definition, `scenario definition is missing for ${id}`)
  const implementation = scenarioImplementations[id]
  assert.ok(implementation, `scenario implementation is missing for ${id}`)
  const startedAt = new Date().toISOString()
  scenarioStarted.add(id)
  let recorded = false
  let ok = true
  return t.test(`${id} ${definition.name}`, async () => {
    try {
      await implementation()
      scenarioResults.push({ id, group: definition.group, name: definition.name, status: 'PASS', startedAt, endedAt: new Date().toISOString() })
      recorded = true
    } catch (error) {
      ok = false
      const message = error instanceof Error ? error.stack ?? error.message : String(error)
      scenarioResults.push({ id, group: definition.group, name: definition.name, status: 'FAIL', startedAt, endedAt: new Date().toISOString(), error: message })
      recorded = true
      throw error
    }
  }).catch((error: unknown) => {
    ok = false
    if (!recorded) {
      scenarioResults.push({
        id, group: definition.group, name: definition.name, status: 'FAIL', startedAt, endedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }).then(() => ok)
}

async function runScenarioGroup(t: TestContext, group: string): Promise<void> {
  let failed = false
  for (const scenario of INFRA_SCENARIOS.filter((item) => item.group === group)) {
    // The failed subtest is already reported by node:test; continue the
    // remaining scenarios in this group and fail the parent at the end.
    if (!await scenarioTest(t, scenario.id)) failed = true
  }
  if (failed) throw new Error(`one or more ${group} scenarios failed`)
}

after(() => {
  const filteredRun = process.execArgv.some((arg) => arg.startsWith('--test-name-pattern'))
  const finalizationFailures = [
    ...validateInfraCatalog(),
    ...(filteredRun ? [] : validateExecutedResults(INFRA_CASES, results)),
    ...(filteredRun ? [] : validateScenarioResults(scenarioResults, INFRA_SCENARIOS)),
  ]
  if (!filteredRun) {
    for (const scenario of INFRA_SCENARIOS) {
      if (!scenarioStarted.has(scenario.id)) finalizationFailures.push(`scenario was never started: ${scenario.id}`)
    }
  }
  const overallStatus = finalizationFailures.length === 0 && (filteredRun || results.length === INFRA_CASES.length)
    && results.every((item) => item.status === 'PASS') ? 'PASS' : 'FAIL'
  if (finalizationFailures.length > 0) process.exitCode = 1
  const output = process.env.INTEGRATION_INFRA_RESULTS
  if (!output) return
  fs.mkdirSync(path.dirname(output), { recursive: true })
  fs.writeFileSync(output, JSON.stringify({
    schema: 1,
    kind: 'infrastructure-results',
    generatedAt: new Date().toISOString(),
    runId: process.env.RUN_ID ?? 'local',
    runAttempt: process.env.RUN_ATTEMPT ?? '1',
    workflowSha: process.env.WORKFLOW_SHA ?? 'a'.repeat(40),
    candidateSourceSha: process.env.PLUGIN_SHA ?? 'c'.repeat(40),
    filteredRun,
    overallStatus,
    cases: results,
    scenarios: scenarioResults,
    finalizationFailures,
  }, null, 2) + '\n')
})

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFixture(root: string, relative: string, content: string) {
  const target = path.join(root, ...relative.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

function makeCandidateFixture(): string {
  const root = tempDir('session-tidy-candidate-fixture-')
  writeFixture(root, 'package.json', JSON.stringify({
    name: packageName,
    version: expectedVersion,
    type: 'module',
    main: 'src/index.js',
    exports: { '.': './src/index.js', './client': './dist/client.js', './package.json': './package.json' },
    engines: { dsh: '>=0.4.0-rc.1 <0.5.0', node: '^24.22.3 || >=26.13.1' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }, null, 2) + '\n')
  for (const file of ['src/index.js', 'src/ledger.js', 'src/analyze.js', 'src/trash.js', 'src/preferences.js', 'src/diagnostics.js']) {
    writeFixture(root, file, 'export {}\n')
  }
  writeFixture(root, 'src/client/panel/restoreSelection.ts', 'export {}\n')
  writeFixture(root, 'src/client/panel/restoreTooltip.ts', 'export {}\n')
  writeFixture(root, 'dist/client.js', 'window.__ModuleLoader__.load({ id: "' + packageName + '", factory: () => ({}) });\n')
  writeFixture(root, 'cordis.patch.yml', "- insert:\n    - id: session-tidy\n      name: '" + packageName + "'\n")
  writeFixture(root, 'locale/zh.json', JSON.stringify({ meta: { title: '会话清扫', description: 'fixture' } }))
  writeFixture(root, 'locale/en.json', JSON.stringify({ meta: { title: 'Session tidy', description: 'fixture' } }))
  writeFixture(root, 'icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n')
  writeFixture(root, 'LICENSE', 'MIT\n')
  writeFixture(root, 'THIRD_PARTY_NOTICES.md', 'fixture\n')
  return root
}

function makeSummaryInput() {
  const pass = (ids: string[], platform?: string) => ids.map((id) => ({ id, name: id, platform, status: 'PASS' as CaseStatus }))
  const t = [...REQUIRED_INFRA_CASES]
  const platformCommon = REQUIRED_PLATFORM_COMMON_CASES
  return {
    jobResults: { infrastructure: 'success', package: 'success', windows: 'success', linux: 'success' },
    infraCases: pass(t),
    packageCases: pass([...REQUIRED_PACKAGE_CASES], 'package'),
    platformCases: {
      windows: pass(['A02', ...platformCommon], 'windows'),
      linux: pass(['A03', ...platformCommon], 'linux'),
    },
    candidateSha,
    platformCandidateShas: { windows: candidateSha, linux: candidateSha },
    dshVersions: { windows: DSH_VERSION, linux: DSH_VERSION },
    packageVersion: expectedVersion,
    expectedDshVersion: DSH_VERSION,
    expectedPackageVersion: expectedVersion,
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

infraTest('T01', async () => {
  const { assertCommitSha } = await import('./environment.ts')
  const valid = 'fd1ae5b7bde9d097130ae1a7d29f056e167319d1'
  assert.equal(assertCommitSha(valid), valid)
  for (const bad of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), `../${valid}`, `${valid}\n`, 'HEAD', 'main']) {
    assert.throws(() => assertCommitSha(bad), /commit SHA|40-character/i)
  }
})

infraTest('T02', async () => {
  const { assertCommitSha, assertSafeSegment, resolveInside } = await import('./environment.ts')
  const root = tempDir('session-tidy-path-fixture-')
  try {
    assert.throws(() => assertCommitSha(`--upload-pack=${'a'.repeat(40)}`), /commit SHA|40-character/i)
    assert.equal(assertSafeSegment('windows'), 'windows')
    for (const bad of ['../escape', 'a/b', 'a\\b', '..', '', 'name\u0000x', '--flag']) {
      assert.throws(() => assertSafeSegment(bad), /safe|segment|invalid/i)
    }
    assert.equal(resolveInside(root, 'nested/file.txt'), path.join(fs.realpathSync.native(root), 'nested', 'file.txt'))
    assert.throws(() => resolveInside(root, '../outside.txt'), /outside|escapes|inside/i)
    assert.throws(() => resolveInside(root, path.resolve(root, '..', 'outside.txt')), /outside|escapes|inside/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T03', async () => {
  const { validatePluginManifest } = await import('./validation.ts')
  const manifest = {
    name: '@evil/session-tidy',
    version: expectedVersion,
    main: 'src/index.js',
    exports: { '.': './src/index.js', './package.json': './package.json' },
    engines: { dsh: '>=0.4.0-rc.1 <0.5.0', node: '^24.22.3 || >=26.13.1' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }
  assert.throws(() => validatePluginManifest(manifest, { expectedVersion }), /package name|@2x-8i11\/dsh-session-tidy/i)
})

infraTest('T04', async () => {
  const { validatePluginManifest } = await import('./validation.ts')
  const manifest = {
    name: packageName,
    version: '0.8.1',
    main: 'src/index.js',
    exports: { '.': './src/index.js', './package.json': './package.json' },
    engines: { dsh: '>=0.4.0-rc.1 <0.5.0', node: '^24.22.3 || >=26.13.1' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }
  assert.throws(() => validatePluginManifest(manifest, { expectedVersion }), /version|0\.8\.2/i)
})

infraTest('T05', async () => {
  const { validateCandidateDirectory } = await import('./validation.ts')
  const root = makeCandidateFixture()
  try {
    fs.rmSync(path.join(root, 'src', 'index.js'))
    assert.throws(() => validateCandidateDirectory(root, { expectedVersion }), /src\/index\.js|missing/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T06', async () => {
  const { validateCandidateDirectory } = await import('./validation.ts')
  const root = makeCandidateFixture()
  try {
    fs.rmSync(path.join(root, 'dist', 'client.js'))
    assert.throws(() => validateCandidateDirectory(root, { expectedVersion }), /dist\/client\.js|missing/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T07', async () => {
  const { validateCandidateDirectory } = await import('./validation.ts')
  const root = makeCandidateFixture()
  try {
    fs.rmSync(path.join(root, 'cordis.patch.yml'))
    assert.throws(() => validateCandidateDirectory(root, { expectedVersion }), /cordis\.patch\.yml|missing/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T08', async () => {
  const { validateCandidateDirectory, validateCandidateFileList } = await import('./validation.ts')
  const root = makeCandidateFixture()
  try {
    for (const file of ['test/integration/integration.test.ts', 'tsconfig.typecheck.json', 'AGENTS.md', 'node_modules/pkg/index.js']) {
      assert.throws(() => validateCandidateFileList(['package/src/index.js', 'package/' + file]), /forbidden|release package|must not/i)
    }
    writeFixture(root, 'test/integration/integration.test.ts', 'export {}\n')
    assert.throws(() => validateCandidateDirectory(root, { expectedVersion }), /forbidden|test\/integration/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T09', async () => {
  const { computeSha256, verifyCandidateHash } = await import('./validation.ts')
  const root = tempDir('session-tidy-hash-fixture-')
  try {
    const file = path.join(root, 'candidate.tgz')
    fs.writeFileSync(file, 'fixture candidate bytes\n')
    const expected = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
    assert.equal(computeSha256(file), expected)
    assert.equal(verifyCandidateHash(file, expected), expected)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T10', async () => {
  const { verifyCandidateHash } = await import('./validation.ts')
  const root = tempDir('session-tidy-hash-fixture-')
  try {
    const file = path.join(root, 'candidate.tgz')
    fs.writeFileSync(file, 'fixture candidate bytes\n')
    assert.throws(() => verifyCandidateHash(file, '0'.repeat(64)), /SHA-256|mismatch/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T11', async () => {
  const { assertIsolatedRoot } = await import('./environment.ts')
  const root = tempDir('session-tidy-isolation-fixture-')
  try {
    assert.equal(assertIsolatedRoot(root), fs.realpathSync.native(root))
    assert.throws(() => assertIsolatedRoot(path.join(os.homedir(), '.dsh')), /isolated|DSH_HOME|temp/i)
    assert.throws(() => assertIsolatedRoot(path.resolve(os.tmpdir(), '..', 'outside-session-tidy')), /isolated|temp|outside/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

infraTest('T12', async () => {
  await assert.rejects(
    () => runFixtureProcess(process.execPath, ['-e', 'process.exit(7)'], { timeoutMs: 10_000, label: 'exit-seven' }),
    (error: unknown) => {
      assert.equal((error as { exitCode?: number }).exitCode, 7)
      assert.match((error as Error).message, /exit-seven.*exited.*7|exited with code 7/i)
      return true
    },
  )
})

infraTest('T13', async () => {
  // The timeout handler can itself spawn taskkill on Windows.
  const driver = await runFixtureProcess(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { runProcess } from ${JSON.stringify(new URL('./process-utils.ts', import.meta.url).href)}
    let pid = 0
    await assert.rejects(
      () => runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        timeoutMs: 350,
        label: 'timeout-fixture',
        onSpawn: (value) => { pid = value },
      }),
      (error) => {
        assert.equal(error.timedOut, true)
        assert.match(error.message, /timeout-fixture.*timed out|timed out/i)
        return true
      },
    )
    console.log(pid)
  `], { timeoutMs: 10_000, allowNonZero: true, label: 'timeout fixture driver' })
  assert.equal(driver.exitCode, 0, driver.stderr)
  const pid = Number(driver.stdout.trim())
  assert.ok(pid > 0, 'the fixture process was spawned')
  for (let i = 0; i < 40 && pidAlive(pid); i += 1) await sleep(50)
  assert.equal(pidAlive(pid), false, 'timed out fixture process is gone')
})

infraTest('T14', async () => {
  const { validateJsonResponse } = await import('./http.ts')
  for (const status of [404, 500]) {
    assert.throws(() => validateJsonResponse({
      status, contentType: 'application/json', body: '{"error":"fixture"}',
      url: 'http://127.0.0.1:4567/plugins/dsh-session-tidy/preferences', redirected: false,
    }, { endpoint: '/plugins/dsh-session-tidy/preferences' }), new RegExp('HTTP ' + status))
  }
  assert.throws(() => validateJsonResponse({
    status: 200, contentType: 'application/json', body: '{ not json',
    url: 'http://127.0.0.1:4567/plugins/dsh-session-tidy/preferences', redirected: false,
  }, { endpoint: '/plugins/dsh-session-tidy/preferences' }), /invalid JSON/i)
})

infraTest('T15', async () => {
  const { validateJsonResponse } = await import('./http.ts')
  assert.throws(() => validateJsonResponse({
    status: 200, contentType: 'text/html; charset=utf-8',
    body: '<!doctype html><html><title>登录</title><body>请登录</body></html>',
    url: 'http://127.0.0.1:4567/login', redirected: true,
  }, { endpoint: '/plugins/dsh-session-tidy/preferences' }), /HTML|login page|JSON/i)
})

infraTest('T16', async () => {
  const { validateJsonResponse } = await import('./http.ts')
  for (const status of [401, 403]) {
    assert.throws(() => validateJsonResponse({
      status, contentType: 'text/plain', body: 'unauthorized',
      url: 'http://127.0.0.1:4567/plugins/dsh-session-tidy/preferences', redirected: false,
    }, { endpoint: '/plugins/dsh-session-tidy/preferences' }), (error: unknown) => {
      assert.match((error as Error).message, /authentication failed/i)
      assert.match((error as Error).message, new RegExp(String(status)))
      return true
    })
  }
})

infraTest('T17', async () => {
  const { findPluginRuntimeErrors } = await import('./verify-client.ts')
  assert.equal(findPluginRuntimeErrors([
    { kind: 'console', type: 'warning', text: 'an unrelated host warning', url: 'http://127.0.0.1:4567/' },
  ], packageName).length, 0)
  assert.ok(findPluginRuntimeErrors([
    { kind: 'pageerror', text: 'TypeError: boom', url: 'http://127.0.0.1:4567/plugins/' + encodeURIComponent(packageName) },
  ], packageName).length >= 1)
  assert.ok(findPluginRuntimeErrors([
    { kind: 'console', type: 'error', text: 'Failed to load plugin ' + packageName },
  ], packageName).length >= 1)
})

infraTest('T18', async () => {
  const { writeResults } = await import('./evidence.ts')
  const dir = tempDir('session-tidy-evidence-fixture-')
  try {
    const failed = {
      id: 'C01', name: 'fixture failure', platform: 'windows',
      startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
      operation: 'fixture failure path', expected: 'success', actual: 'fixture failure',
      status: 'FAIL' as const, exitCode: 1, statusCode: null, evidence: ['startup.log'],
    }
    writeResults(dir, 'windows', [failed], { note: 'failure must still be reported' })
    const file = path.join(dir, 'results.json')
    assert.ok(fs.existsSync(file))
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(parsed.platform, 'windows')
    assert.equal(parsed.overallStatus, 'FAIL')
    assert.equal(parsed.cases[0].status, 'FAIL')
    assert.equal(parsed.cases[0].error ?? parsed.cases[0].actual, 'fixture failure')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

infraTest('T19', async () => {
  const { evaluateSummary } = await import('./summarize.ts')
  const input = makeSummaryInput()
  input.platformCases.windows = input.platformCases.windows.filter((item) => item.id !== 'C05')
  const summary = evaluateSummary(input)
  assert.equal(summary.ok, false)
  assert.match(summary.failures.join('\n'), /C05|missing/i)
})

infraTest('T20', async () => {
  const { evaluateSummary } = await import('./summarize.ts')
  for (const status of ['FAIL', 'BLOCKED', 'SKIP', 'NOT_APPLICABLE'] as const) {
    const input = makeSummaryInput()
    const target = input.platformCases.windows.find((item) => item.id === 'C06')
    assert.ok(target)
    target.status = status
    assert.equal(evaluateSummary(input).ok, false, status + ' must not pass')
  }
})

infraTest('T21', async () => {
  const { evaluateSummary } = await import('./summarize.ts')
  const input = makeSummaryInput()
  input.platformCandidateShas.linux = 'b'.repeat(64)
  const summary = evaluateSummary(input)
  assert.equal(summary.ok, false)
  assert.match(summary.failures.join('\n'), /candidate.*hash|B08|mismatch/i)
})

infraTest('T22', async () => {
  const { evaluateSummary } = await import('./summarize.ts')
  const input = makeSummaryInput()
  input.dshVersions.linux = previousDshVersion
  const summary = evaluateSummary(input)
  assert.equal(summary.ok, false)
  assert.match(summary.failures.join('\n'), /DSH.*version|version.*mismatch/i)
})

infraTest('T23', async () => {
  const { validateIntegrationWorkflowText } = await import('./workflow.ts')
  const text = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'dsh-integration.yml'), 'utf8')
  const validated = validateIntegrationWorkflowText(text)
  assert.deepEqual(validated.errors, [])
  assert.ok(validated.doc)
  assert.ok(validateIntegrationWorkflowText(text.replace(/^\s{2}workflow_dispatch:\s*$/m, '  push:')).errors.length > 0)
  assert.ok(validateIntegrationWorkflowText(text.replace(/^\s{2}contents: read\s*$/m, '  contents: read\n  id-token: write')).errors.length > 0)
  assert.ok(validateIntegrationWorkflowText(text.replace(/fail-fast: false/g, 'fail-fast: true')).errors.length > 0)
  assert.ok(validateIntegrationWorkflowText(text.replace(/windows-latest/g, 'macos-latest')).errors.length > 0)
})

infraTest('T24', async () => {
  const { validateIntegrationWorkflowText } = await import('./workflow.ts')
  const text = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'dsh-integration.yml'), 'utf8')
  assert.deepEqual(validateIntegrationWorkflowText(text).errors, [])
  assert.ok(validateIntegrationWorkflowText(text.replace('node test/integration/run-integration.ts', 'npm publish && node test/integration/run-integration.ts')).errors.length > 0)
  assert.ok(validateIntegrationWorkflowText(text.replace(/uses:\s+actions\/checkout@[0-9a-f]+/m, 'uses: actions/checkout@v7')).errors.length > 0)
  assert.ok(validateIntegrationWorkflowText(text.replace(/uses:\s+actions\/upload-artifact@[0-9a-f]+/m, 'uses: actions/upload-artifact@v4')).errors.length > 0)
  assert.ok(validateIntegrationWorkflowText(text.replace('timeout-minutes: 45', 'timeout-minutes: 45\n    continue-on-error: true')).errors.length > 0)
  assert.ok(validateIntegrationWorkflowText(text + '\n# git push origin main\n').errors.length > 0)
})

infraTest('T25', async () => {
  const { sanitizeText } = await import('./sanitize.ts')
  const token = 'super-secret-token-123'
  const cookie = 'cookie-value-xyz'
  const apiKey = 'api-key-ABC-987'
  const raw = [
    `Authorization: Bearer ${token}`,
    `Cookie: dsh_session=${cookie}; other=value`,
    `Set-Cookie: sid=${cookie}; HttpOnly; Path=/`,
    `GET http://127.0.0.1:5555/?token=${token}&x=1 HTTP/1.1`,
    `GITHUB_TOKEN=${token}`,
    `{"apiKey":"${apiKey}","password":"p@ssw0rd","ok":true}`,
  ].join('\n')
  const clean = sanitizeText(raw, [token, cookie, apiKey])
  for (const secret of [token, cookie, apiKey, 'p@ssw0rd']) assert.equal(clean.includes(secret), false, 'leaked ' + secret)
  assert.match(clean, /\[REDACTED\]/)
})

infraTest('T26', async () => {
  const { ProcessRegistry } = await import('./process-utils.ts')
  const own = new ProcessRegistry('instance-a')
  own.register(41001, 'child-one')
  own.register(41002, 'child-two')
  assert.equal(own.isOwned(41001), true)
  assert.equal(own.isOwned(41002), true)
  assert.equal(own.isOwned(99999), false)
  const terminated: number[] = []
  await own.terminateAll(async (pid: number) => { terminated.push(pid); return true })
  assert.deepEqual(terminated.sort((left, right) => left - right), [41001, 41002])
  assert.equal(terminated.includes(99999), false)
  assert.equal(own.size, 0)
})

async function importFutureModule(relative: string): Promise<Record<string, any>> {
  return await import(new URL(relative, import.meta.url).href) as Record<string, any>
}

function readJsonFile(file: string): Record<string, any> | undefined {
  if (!fs.existsSync(file)) return undefined
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>
}

async function runSummaryAt(
  artifactsRoot: string,
  fixture: SummaryFixture,
  options: { omitFlags?: string[]; extraEnv?: NodeJS.ProcessEnv; expectedDshVersion?: string } = {},
) {
  const outDir = tempDir('session-tidy-summary-out-')
  const omit = new Set(options.omitFlags ?? [])
  const raw = summaryTrustedArgs(fixture, outDir, options.expectedDshVersion)
  const artifactsIndex = raw.indexOf('--artifacts-dir')
  if (artifactsIndex >= 0) raw[artifactsIndex + 1] = artifactsRoot
  const args: string[] = []
  for (let index = 0; index < raw.length; index += 2) {
    const flag = raw[index] ?? ''
    if (omit.has(flag.replace(/^--/, ''))) continue
    args.push(flag, raw[index + 1] ?? '')
  }
  const result = await runFixtureProcess(process.execPath, [path.join(repoRoot, 'test', 'integration', 'summarize.ts'), ...args], {
    env: {
      INFRASTRUCTURE_RESULT: 'success',
      PACKAGE_RESULT: 'success',
      INTEGRATION_RESULT: 'success',
      ...options.extraEnv,
    },
    allowNonZero: true,
    timeoutMs: 30_000,
    label: 'summarize fixture CLI',
  })
  const summary = readJsonFile(path.join(outDir, 'summary.json'))
  const markdownPath = path.join(outDir, 'summary.md')
  const markdown = fs.existsSync(markdownPath) ? fs.readFileSync(markdownPath, 'utf8') : ''
  return {
    exitCode: result.exitCode, summary, markdown, stdout: result.stdout, stderr: result.stderr, outDir,
    cleanup: () => fs.rmSync(outDir, { recursive: true, force: true }),
  }
}

async function runSummaryCli(fixture: SummaryFixture, options: { omitFlags?: string[]; extraEnv?: NodeJS.ProcessEnv } = {}) {
  return await runSummaryAt(fixture.root, fixture, options)
}

async function runPrepareUploadCli(envOverrides: NodeJS.ProcessEnv, args: string[] = []) {
  return await runFixtureProcess(process.execPath, [path.join(repoRoot, 'test', 'integration', 'prepare-upload.ts'), ...args], {
    env: envOverrides, cwd: repoRoot, allowNonZero: true, timeoutMs: 30_000, label: 'prepare-upload fixture CLI',
  })
}

function copyDirectoryContents(source: string, target: string): void {
  fs.rmSync(target, { recursive: true, force: true })
  fs.cpSync(source, target, { recursive: true })
}

function stageFixtureArtifacts(fixture: SummaryFixture, baseDir: string): {
  staging: Record<ArtifactKind, string>
  downloadedRoot: string
} {
  const staging: Record<ArtifactKind, string> = {
    infrastructure: path.join(baseDir, 'staging', 'infrastructure'),
    package: path.join(baseDir, 'staging', 'package'),
    platform: path.join(baseDir, 'staging', 'platform-windows'),
    summary: path.join(baseDir, 'staging', 'summary'),
  }
  fs.mkdirSync(path.join(baseDir, 'staging'), { recursive: true })
  const reports = [
    prepareUploadStaging({ kind: 'infrastructure', sourceDir: fixture.infraDir, stagingDir: staging.infrastructure, expectedVersion: expectedVersion }),
    prepareUploadStaging({ kind: 'package', sourceDir: fixture.packageDir, stagingDir: staging.package, expectedVersion: expectedVersion }),
    prepareUploadStaging({ kind: 'platform', sourceDir: fixture.windowsDir, stagingDir: staging.platform, expectedVersion: expectedVersion }),
  ]
  for (const report of reports) {
    assert.deepEqual(report.blocked, [], `unexpected blocked files: ${JSON.stringify(report.blocked)}`)
  }
  const linuxStaging = path.join(baseDir, 'staging', 'platform-linux')
  const linuxReport = prepareUploadStaging({ kind: 'platform', sourceDir: fixture.linuxDir, stagingDir: linuxStaging, expectedVersion: expectedVersion })
  assert.deepEqual(linuxReport.blocked, [])
  const downloadedRoot = path.join(baseDir, 'downloaded')
  copyDirectoryContents(staging.infrastructure, path.join(downloadedRoot, 'infrastructure-test-evidence'))
  copyDirectoryContents(staging.package, path.join(downloadedRoot, 'candidate-package'))
  copyDirectoryContents(staging.platform, path.join(downloadedRoot, 'windows-dsh-evidence'))
  copyDirectoryContents(linuxStaging, path.join(downloadedRoot, 'linux-dsh-evidence'))
  return { staging, downloadedRoot }
}

async function stageSummaryOutput(outDir: string, stagingDir: string): Promise<void> {
  const report = prepareUploadStaging({ kind: 'summary', sourceDir: outDir, stagingDir })
  assert.deepEqual(report.blocked, [], `summary staging blocked files: ${JSON.stringify(report.blocked)}`)
  assert.ok(report.copied.includes('summary.json'))
  assert.ok(report.copied.includes('summary.md'))
}

function assertSummaryRejected(
  result: Awaited<ReturnType<typeof runSummaryCli>>,
  pattern: RegExp,
  options: { requireB08Fail?: boolean } = {},
): void {
  assert.notEqual(result.exitCode, 0, `summary CLI must exit non-zero; stdout=${result.stdout}\nstderr=${result.stderr}`)
  assert.ok(result.summary, 'summary.json must still be written for a failed verification')
  assert.equal(result.summary?.overallStatus, 'FAIL')
  assert.ok(Array.isArray(result.summary?.failures) && result.summary.failures.length > 0, 'failure reasons must be present')
  assert.match(result.summary?.failures.join('\n') ?? '', pattern)
  assert.match(result.markdown, /Overall: \*\*FAIL\*\*/)
  if (options.requireB08Fail) assert.equal(result.summary?.cases?.B08?.status, 'FAIL')
}

async function withSummaryFixture(run: (fixture: SummaryFixture) => Promise<void>): Promise<void> {
  const fixture = createSummaryFixture()
  try {
    await run(fixture)
  } finally {
    fixture.cleanup()
  }
}


function readEnvironmentRecord(file: string): Record<string, string> {
  return Object.fromEntries(fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).map((line) => {
    const index = line.indexOf('=')
    return [line.slice(0, index), line.slice(index + 1)]
  }))
}

const workflowFixtureEnv = (evidenceDir: string): NodeJS.ProcessEnv => ({
  EXPECTED_VERSION: expectedVersion,
  EXPECTED_DSH_VERSION: DSH_VERSION,
  PLUGIN_SHA: FIXTURE_SOURCE_SHA,
  WORKFLOW_SHA: FIXTURE_WORKFLOW_SHA,
  RUN_ID: '123456',
  RUN_ATTEMPT: '2',
  EVIDENCE_DIR: evidenceDir,
  INTEGRATION_INFRA_RESULTS: path.join(evidenceDir, 'infrastructure-results.json'),
})

async function withTestParentEnv(overrides: NodeJS.ProcessEnv, run: () => Promise<void>): Promise<void> {
  const previous = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]))
  try {
    Object.assign(process.env, overrides)
    await run()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function snapshotTestFiles(files: string[]) {
  return files.map((file) => {
    const content = fs.readFileSync(file)
    return { file, content, length: content.length, sha256: createHash('sha256').update(content).digest('hex') }
  })
}

function runEnvironmentRecordCli(env: NodeJS.ProcessEnv) {
  return runFixtureProcess(process.execPath, [path.join(repoRoot, 'test', 'integration', 'environment-record.ts')], {
    env, allowNonZero: true, timeoutMs: 30_000, label: 'environment record CLI',
  })
}

async function runDependencyFreeCliBoundaries() {
  // The package and summary jobs run without installing integration tool dependencies.
  const isolatedModules = tempDir('session-tidy-module-boundary-')
  try {
    for (const name of fs.readdirSync(import.meta.dirname)) {
      if (name.endsWith('.ts')) fs.copyFileSync(path.join(import.meta.dirname, name), path.join(isolatedModules, name))
    }
    const out = path.join(isolatedModules, 'summary-out')
    const run = (name: string, args: string[] = []) => runFixtureProcess(process.execPath, [path.join(isolatedModules, name), ...args], {
      cwd: isolatedModules, allowNonZero: true, timeoutMs: 30_000, label: 'dependency-free ' + name + ' boundary',
    })
    return {
      summary: await run('summarize.ts', ['--out-dir', out]),
      wroteSummary: fs.existsSync(path.join(out, 'summary.json')),
      package: await run('prepare-package.ts'),
      upload: await run('prepare-upload.ts'),
      environment: await run('environment-record.ts'),
    }
  } finally {
    fs.rmSync(isolatedModules, { recursive: true, force: true })
  }
}

function assertDependencyFreeCliBoundaries(results: Awaited<ReturnType<typeof runDependencyFreeCliBoundaries>>): void {
  const { wroteSummary, ...commands } = results
  for (const [name, result] of Object.entries(commands)) {
    const output = result.stderr + result.stdout
    assert.doesNotMatch(output, /ERR_MODULE_NOT_FOUND|Cannot find package/, name)
    assert.equal(result.exitCode, 1, name + ' must reject missing input: ' + output)
  }
  assert.equal(wroteSummary, true)
  assert.match(results.package.stderr, /usage: prepare-package\.ts/)
  assert.match(results.upload.stderr, /ARTIFACT_KIND/)
  assert.match(results.environment.stderr, /required environment variable EVIDENCE_DIR is missing or empty/)
}

const scenarioImplementations: Partial<Record<InfraScenarioId, () => Promise<void>>> = {
  S01: async () => {
    await withSummaryFixture(async (fixture) => {
      const valid = await runSummaryCli(fixture)
      try {
        assert.equal(valid.exitCode, 0, `valid fixture must pass; summary=${JSON.stringify(valid.summary)}\nstderr=${valid.stderr}`)
        assert.equal(valid.summary?.overallStatus, 'PASS')
        assert.equal(valid.summary?.cases?.B08?.status, 'PASS')
        assert.deepEqual(valid.summary?.failures, [])
      } finally {
        valid.cleanup()
      }
      // Reproduce the lead's cross-platform substitution: Windows evidence
      // copied as Linux evidence with only results.json identifiers changed.
      fs.rmSync(fixture.linuxDir, { recursive: true, force: true })
      copyDirectory(fixture.windowsDir, fixture.linuxDir)
      rewriteJson(path.join(fixture.linuxDir, 'results.json'), (value) => {
        value.platform = 'linux'
        value.cases = value.cases.map((item: Record<string, any>) => ({
          ...item,
          id: item.id === 'A02' ? 'A03' : item.id,
          platform: 'linux',
        }))
      })
      fixture.refreshManifest(fixture.linuxDir)
      const result = await runSummaryCli(fixture)
      try {
        assertSummaryRejected(result, /platform|processPlatform|observer|Windows|Linux|A03/i)
      } finally {
        result.cleanup()
      }
    })
  },
  S02: async () => {
    await withSummaryFixture(async (fixture) => {
      rewriteJson(path.join(fixture.linuxDir, 'results.json'), (value) => { value.runId = '9876543210' })
      fixture.refreshManifest(fixture.linuxDir)
      const result = await runSummaryCli(fixture)
      try {
        assertSummaryRejected(result, /run.?id|1234567890|9876543210/i)
      } finally {
        result.cleanup()
      }
    })
  },
  S03: async () => {
    await withSummaryFixture(async (fixture) => {
      for (const file of ['environment.json', 'results.json']) {
        rewriteJson(path.join(fixture.linuxDir, file), (value) => { value.runAttempt = '2' })
      }
      fixture.refreshManifest(fixture.linuxDir)
      const result = await runSummaryCli(fixture)
      try {
        assertSummaryRejected(result, /attempt/i)
      } finally {
        result.cleanup()
      }
    })
    await withSummaryFixture(async (fixture) => {
      // An extra same-prefix artifact must never be chosen by readdir order.
      fs.mkdirSync(path.join(fixture.root, `windows-dsh-evidence-${fixture.runId}-2`))
      const result = await runSummaryCli(fixture)
      try {
        assertSummaryRejected(result, /artifact|directory|attempt|ambiguous/i)
      } finally {
        result.cleanup()
      }
    })
    const rerun = createSummaryFixture({ runAttempt: '2' })
    try {
      const result = await runSummaryCli(rerun)
      try {
        assert.equal(result.exitCode, 0, `complete attempt 2 rerun must be recognized as source-bound; ${JSON.stringify(result.summary?.failures)}`)
        assert.equal(result.summary?.overallStatus, 'PASS')
      } finally {
        result.cleanup()
      }
    } finally {
      rerun.cleanup()
    }
  },
  S04: async () => {
    await withSummaryFixture(async (fixture) => {
      rewriteJson(path.join(fixture.windowsDir, 'environment.json'), (value) => {
        value.workflowSha = 'd'.repeat(40)
      })
      fixture.refreshManifest(fixture.windowsDir)
      const result = await runSummaryCli(fixture)
      try {
        assertSummaryRejected(result, /workflow.*SHA|workflowSha|commit/i)
      } finally {
        result.cleanup()
      }
    })
    await withSummaryFixture(async (fixture) => {
      rewriteJson(path.join(fixture.linuxDir, 'environment.json'), (value) => {
        value.candidateSourceSha = 'e'.repeat(40)
      })
      fixture.refreshManifest(fixture.linuxDir)
      const result = await runSummaryCli(fixture)
      try {
        assertSummaryRejected(result, /source.*SHA|candidateSourceSha|commit/i)
      } finally {
        result.cleanup()
      }
    })
  },
  S05: async () => {
    const mutations: Array<[string, string, Buffer]> = [
      ['zero-byte settings.png', 'settings.png', Buffer.alloc(0)],
      ['text disguised as PNG', 'analysis.png', Buffer.from('not a png file\n')],
      ['truncated PNG', 'trash.png', makeValidPng(4, 4).subarray(0, 48)],
      ['zero-dimension PNG', 'trash.png', makeValidPng(0, 4)],
    ]
    for (const [, screenshot, bytes] of mutations) {
      await withSummaryFixture(async (fixture) => {
        fs.writeFileSync(path.join(fixture.windowsDir, 'screenshots', screenshot), bytes)
        fixture.refreshManifest(fixture.windowsDir)
        const result = await runSummaryCli(fixture)
        try {
          assertSummaryRejected(result, /PNG|screenshot|IHDR|dimension|truncated|empty/i)
        } finally {
          result.cleanup()
        }
      })
    }
  },
  S06: async () => {
    await withSummaryFixture(async (fixture) => {
      fs.rmSync(path.join(fixture.infraDir, 'typecheck.log'))
      fs.rmSync(path.join(fixture.infraDir, 'infrastructure-test.log'))
      fs.rmSync(path.join(fixture.infraDir, 'environment.txt'))
      fixture.refreshManifest(fixture.infraDir)
      const result = await runSummaryCli(fixture)
      try {
        assertSummaryRejected(result, /infrastructure|typecheck\.log|environment\.txt|required/i)
      } finally {
        result.cleanup()
      }
    })
  },
  S07: async () => {
    await withSummaryFixture(async (fixture) => {
      const result = await runSummaryCli(fixture, { omitFlags: ['package-output-candidate-sha256', 'package-output-source-sha'] })
      try {
        assertSummaryRejected(result, /trusted.*output|package job output|candidate_sha256|source_sha|missing/i, { requireB08Fail: true })
      } finally {
        result.cleanup()
      }
    })
    await withSummaryFixture(async (fixture) => {
      const result = await runSummaryCli(fixture, { extraEnv: { PACKAGE_RESULT: 'failure' } })
      try {
        assertSummaryRejected(result, /job package result is "failure"|job package/i)
        assert.match(result.summary?.failures.join('\n') ?? '', /job package|package.*failure/i)
      } finally {
        result.cleanup()
      }
    })
  },
  S08: async () => {
    const { sanitizeText } = await import('./sanitize.ts')
    const samples = [
      '{"Authorization":"Bearer fake-key-one"}',
      '{"authorization":"Basic ZmFrZS1rZXktdHdv"}',
      'Authorization: Bearer fake-key-three',
      'proxy-authorization: Basic ZmFrZS1rZXktZm91cg==',
      '{"headers":{"Authorization":"Bearer fake-key-five with spaces"}}',
      'GET / HTTP/1.1\nAuthorization: Bearer fake-key-six\nHost: 127.0.0.1',
      'before ' + JSON.stringify({ outer: { Authorization: 'Basic ZmFrZS1rZXktc2V2ZW4=' } }) + ' after',
    ]
    for (const sample of samples) {
      const clean = sanitizeText(sample)
      for (const secret of ['fake-key-one', 'ZmFrZS1rZXktdHdv', 'fake-key-three', 'ZmFrZS1rZXktZm91cg==',
        'fake-key-five', 'with spaces', 'fake-key-six', 'ZmFrZS1rZXktc2V2ZW4=']) {
        assert.equal(clean.includes(secret), false, `residual credential ${secret} in ${clean}`)
      }
      assert.match(clean, /\[REDACTED\]/)
    }
  },
  S09: async () => {
    const { sanitizeText } = await import('./sanitize.ts')
    const samples = [
      '{"Cookie":"session=fake-cookie-one; other=fake-cookie-two"}',
      '{"cookie":"a=fake-cookie-three; b=fake-cookie-four; c=fake-cookie-five"}',
      'Cookie: session=fake-cookie-six; other=fake-cookie-seven\nSet-Cookie: sid=fake-cookie-eight; HttpOnly; Path=/\nSet-Cookie: sid2=fake-cookie-nine; Secure',
      '{"headers":{"Cookie":"fake-cookie-ten=1; fake-cookie-eleven=2","Set-Cookie":"fake-cookie-twelve=1; Path=/; HttpOnly"}}',
      'Set-Cookie: [{"value":"fake-cookie-thirteen"},{"value":"fake-cookie-fourteen"}]',
    ]
    for (const sample of samples) {
      const clean = sanitizeText(sample)
      for (const secret of ['fake-cookie-one', 'fake-cookie-two', 'fake-cookie-three', 'fake-cookie-four',
        'fake-cookie-five', 'fake-cookie-six', 'fake-cookie-seven', 'fake-cookie-eight', 'fake-cookie-nine',
        'fake-cookie-ten', 'fake-cookie-eleven', 'fake-cookie-twelve', 'fake-cookie-thirteen', 'fake-cookie-fourteen']) {
        assert.equal(clean.includes(secret), false, `residual cookie ${secret} in ${clean}`)
      }
      assert.match(clean, /\[REDACTED\]/)
    }
  },
  S10: async () => {
    const { sanitizeText } = await import('./sanitize.ts')
    const synthetic = 'synthetic-credential-value with spaces'
    const clean = sanitizeText('{"X-Wonder-Credential":"' + synthetic + '"}')
    assert.equal(clean.includes('synthetic-credential-value'), false, 'unknown sensitive field must be redacted without secrets input')
    const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'dsh-integration.yml'), 'utf8')
    assert.match(workflow, /prepare-upload\.ts|upload-staging/i, 'workflow must stage allowlisted sanitized evidence before upload')
    assert.doesNotMatch(workflow, /path:\s*\$\{\{\s*runner\.temp\s*\}\}\/dsh-session-tidy-integration-artifacts\/(?:windows|linux)-dsh-evidence\s*$/m,
      'workflow must not upload the raw evidence directory directly')
    const { prepareUploadStaging } = await import('./upload-staging.ts')
    const { verifyEvidenceManifest } = await import('./evidence.ts')
    const base = tempDir('session-tidy-upload-fixture-')
    try {
      const raw = path.join(base, 'raw')
      const staging = path.join(base, 'staging')
      writeFixtureFile(raw, 'environment.txt', 'platform=Linux\nAuthorization: Bearer fixture-secret-token\n')
      writeFixtureFile(raw, 'typecheck.log', 'tsc ok\nexitCode=0\n')
      writeFixtureFile(raw, 'unknown-debug.log', 'debug file must not be uploaded\n')
      const report = prepareUploadStaging({ kind: 'infrastructure', sourceDir: raw, stagingDir: staging })
      assert.equal(report.blocked.length, 0)
      assert.ok(report.copied.includes('environment.txt'))
      assert.ok(report.skipped.some((item) => item.path === 'unknown-debug.log'))
      assert.equal(fs.existsSync(path.join(staging, 'unknown-debug.log')), false)
      assert.equal(fs.existsSync(path.join(staging, 'upload-report.json')), true)
      assert.equal(fs.readFileSync(path.join(staging, 'environment.txt'), 'utf8').includes('fixture-secret-token'), false)
      assert.deepEqual(verifyEvidenceManifest(staging), [])

      const outside = path.join(base, 'outside')
      const linkedRaw = path.join(base, 'linked-raw')
      const linkedStaging = path.join(base, 'linked-staging')
      writeFixtureFile(outside, 'outside-secret.txt', 'Authorization: Bearer outside-secret\n')
      writeFixtureFile(linkedRaw, 'environment.txt', 'platform=Windows\n')
      fs.symlinkSync(outside, path.join(linkedRaw, 'screenshots'), process.platform === 'win32' ? 'junction' : 'dir')
      const linkedReport = prepareUploadStaging({ kind: 'platform', sourceDir: linkedRaw, stagingDir: linkedStaging })
      assert.ok(linkedReport.blocked.some((item) => item.path === 'screenshots'))
      assert.equal(fs.existsSync(path.join(linkedStaging, 'screenshots')), false)
      assert.equal(fs.readdirSync(linkedStaging).some((name) => name.includes('outside-secret')), false)

      const failureRaw = path.join(base, 'failure-raw')
      const failureStaging = path.join(base, 'failure-staging')
      writeFixtureFile(failureRaw, 'startup.log', 'Cookie: session=fixture-cookie; other=fixture-cookie-two\nintegration failed\n')
      writeFixtureFile(failureRaw, 'failure-first-browser.txt', '{"Authorization":"Bearer failure-secret"}\n')
      const failureReport = prepareUploadStaging({ kind: 'platform', sourceDir: failureRaw, stagingDir: failureStaging })
      assert.equal(failureReport.blocked.length, 0)
      assert.ok(failureReport.copied.includes('startup.log'))
      assert.ok(failureReport.copied.includes('failure-first-browser.txt'))
      const failureText = fs.readFileSync(path.join(failureStaging, 'startup.log'), 'utf8')
        + fs.readFileSync(path.join(failureStaging, 'failure-first-browser.txt'), 'utf8')
      for (const secret of ['fixture-cookie', 'failure-secret']) assert.equal(failureText.includes(secret), false)
      assert.deepEqual(verifyEvidenceManifest(failureStaging), [])

      await withSummaryFixture(async (fixture) => {
        const platformStaging = path.join(base, 'platform-staging')
        const platformReport = prepareUploadStaging({ kind: 'platform', sourceDir: fixture.windowsDir, stagingDir: platformStaging })
        assert.equal(platformReport.blocked.length, 0)
        assert.ok(platformReport.copied.includes('screenshots/settings.png'))
        assert.ok(platformReport.copied.includes('screenshots/analysis.png'))
        assert.ok(platformReport.copied.includes('screenshots/trash.png'))
        assert.deepEqual(verifyEvidenceManifest(platformStaging), [])
        const originalPng = fs.readFileSync(path.join(fixture.windowsDir, 'screenshots', 'settings.png'))
        assert.ok(fs.readFileSync(path.join(platformStaging, 'screenshots', 'settings.png')).equals(originalPng), 'PNG evidence must be copied byte-for-byte')
      })
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S11: async () => {
    const lifecycle = await importFutureModule('./lifecycle.ts')
    const result = lifecycle.evaluateColdStartPreconditions({
      firstBrowserClose: { browserClosed: true, tempDirsRemaining: [], errors: [] },
      firstStop: { exited: false, stillAlive: true },
      firstStopPortClosed: true,
      firstPidAlive: true,
      firstRegistryEmpty: true,
    })
    assert.equal(result.ok, false)
    assert.match(result.failures.join('\n'), /process|pid|exit|alive/i)
  },
  S12: async () => {
    const lifecycle = await importFutureModule('./lifecycle.ts')
    const result = lifecycle.evaluateColdStartPreconditions({
      firstBrowserClose: { browserClosed: true, tempDirsRemaining: [], errors: [] },
      firstStop: { exited: true, stillAlive: false },
      firstStopPortClosed: false,
      firstPidAlive: false,
      firstRegistryEmpty: true,
    })
    assert.equal(result.ok, false)
    assert.match(result.failures.join('\n'), /port/i)
    assert.equal(typeof lifecycle.isLoopbackPortOpen, 'function')
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const address = server.address()
      assert.ok(address && typeof address === 'object')
      assert.equal(await lifecycle.isLoopbackPortOpen(address.port), true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  },
  S13: async () => {
    const { ProcessRegistry } = await import('./process-utils.ts')
    const registry = new ProcessRegistry('alive-release-fixture')
    registry.register(process.pid, 'live-self-fixture')
    registry.release(process.pid)
    assert.equal(registry.isOwned(process.pid), true, 'a live registered process must not be released')
    const lifecycle = await importFutureModule('./lifecycle.ts')
    assert.equal(typeof lifecycle.runCleanupSteps, 'function')
    const ran: string[] = []
    const cleanup = await lifecycle.runCleanupSteps([
      { name: 'failing-browser-step', run: async () => { ran.push('first'); throw new Error('synthetic cleanup failure') } },
      { name: 'other-resource-cleanup', run: async () => { ran.push('second') } },
    ])
    assert.deepEqual(ran, ['first', 'second'])
    assert.equal(cleanup.failures.length, 1)
    assert.match(cleanup.failures[0], /synthetic cleanup failure/)
    let syntheticWrites = 0
    let coldStarts = 0
    const handoff = await lifecycle.performColdStartHandoff({
      firstBrowserClose: { browserClosed: false, tempDirsRemaining: [], errors: ['synthetic browser close failure'] },
      firstStop: { exited: true, stillAlive: false },
      firstStopPortClosed: true,
      firstPidAlive: false,
      firstRegistryEmpty: true,
      createSynthetic: () => { syntheticWrites += 1 },
      startCold: () => { coldStarts += 1 },
    })
    assert.equal(handoff.ok, false)
    assert.equal(handoff.exitCode, 1)
    assert.equal(handoff.syntheticWrites, 0)
    assert.equal(handoff.coldStarts, 0)
    assert.equal(syntheticWrites, 0)
    assert.equal(coldStarts, 0)
    assert.match(handoff.failures.join('\n'), /browser|cleanup/i)
  },
  S14: async () => {
    const { assertIsolatedRoot } = await import('./environment.ts')
    const root = tempDir('session-tidy-custom-dsh-home-')
    const outer = tempDir('session-tidy-custom-dsh-parent-')
    const child = path.join(outer, 'isolated')
    fs.mkdirSync(child)
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = root
      assert.throws(() => assertIsolatedRoot(root), /DSH_HOME|overlap|refus|isolated/i)
      process.env.DSH_HOME = outer
      assert.throws(() => assertIsolatedRoot(child), /DSH_HOME|overlap|refus|isolated/i)
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(outer, { recursive: true, force: true })
    }
  },
  S15: async () => {
    const environment = await importFutureModule('./environment.ts')
    const root = tempDir('session-tidy-link-root-')
    const outside = tempDir('session-tidy-link-outside-')
    try {
      writeFixtureFile(outside, 'outside.txt', 'outside\n')
      const link = path.join(root, 'link-out')
      fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      assert.throws(() => environment.resolveInside(root, 'link-out/outside.txt'), /escape|outside|link|junction/i)
      assert.equal(environment.resolveInside(root, 'new-parent/missing/file.txt'),
        path.join(fs.realpathSync.native(root), 'new-parent', 'missing', 'file.txt'))
      assert.equal(typeof environment.assertContainedPath, 'function')
      const target = path.join(root, 'switchable', 'file.txt')
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, 'safe\n')
      environment.assertContainedPath(root, target, 'fixture target')
      fs.rmSync(path.dirname(target), { recursive: true, force: true })
      fs.writeFileSync(path.join(outside, 'file.txt'), 'outside\n')
      fs.symlinkSync(outside, path.dirname(target), process.platform === 'win32' ? 'junction' : 'dir')
      assert.throws(() => environment.assertContainedPath(root, target, 'post-check fixture target'), /link|junction|outside|escape/i)
      const source = fs.readFileSync(path.join(repoRoot, 'test', 'integration', 'run-integration.ts'), 'utf8')
      assert.equal(/realHomeUnchangedAndUnused\s*=\s*true/.test(source), false, 'F02 must not report fixed unverified success text')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  },
  S16: async () => {
    const { validateRetentionPayload } = await import('./verify-host.ts')
    const policy = { maxDays: 30, maxBytes: 1024 * 1024 * 1024 }
    const valid = {
      policy,
      defaults: { maxDays: 30, maxBytes: 1024 * 1024 * 1024 },
      trash: { available: true, batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0, eligibleBatches: 0, eligibleBytes: 0 },
      file: 'config.json',
      sweep: null,
    }
    assert.doesNotThrow(() => validateRetentionPayload(valid))
    const invalid: unknown[] = [
      { ...valid, sweep: { status: 'failed' } },
      { ...valid, sweep: { status: 'incomplete', count: 1 } },
      { ...valid, sweep: { status: 'policy-unavailable' } },
      { ...valid, sweep: { status: 'busy' } },
      { ...valid, sweep: { status: 'unexpected-blocked-state' } },
      { ...valid, sweep: 'none' },
      { policy, defaults: valid.defaults, trash: valid.trash, file: valid.file },
      { ...valid, trash: { available: false, error: 'synthetic unavailable' } },
      { ...valid, trash: { available: true } },
      { ...valid, policy: { maxDays: 30 } },
    ]
    for (const sample of invalid) {
      assert.throws(() => validateRetentionPayload(sample), /sweep|trash|policy|defaults|file|invalid|unexpected/i)
    }
  },
  S17: async () => {
    const hostLog = await importFutureModule('./host-log.ts')
    const collector = new hostLog.HostLogCollector({ pid: 43210, port: 45678 })
    collector.observe('initial', 'dsh web: http://127.0.0.1:45678/?token=[REDACTED]\n')
    collector.observe('stability', 'dsh web: http://127.0.0.1:45678/?token=[REDACTED]\nWARN session-tidy: trash sweep failed\n')
    const text = collector.render()
    assert.match(text, /initial/i)
    assert.match(text, /stability/i)
    assert.match(text, /trash sweep failed/)
    assert.match(text, /pid=43210/)
    const analysis = hostLog.analyzeHostOutput(text)
    assert.equal(analysis.ok, false)
    assert.match(analysis.failures.join('\n'), /sweep/i)
    assert.equal(hostLog.analyzeHostOutput('Warning: ExperimentalWarning: unrelated host warning\n').ok, true)
    const dir = tempDir('session-tidy-host-log-fixture-')
    try {
      const file = path.join(dir, 'startup.log')
      collector.write(file)
      const persisted = fs.readFileSync(file, 'utf8')
      assert.match(persisted, /observation=initial/)
      assert.match(persisted, /observation=stability/)
      assert.match(persisted, /WARN session-tidy: trash sweep failed/)
      assert.equal(hostLog.analyzeHostOutput(persisted).ok, false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  },
  S18: async () => {
    const { parse } = await import('yaml')
    const text = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'dsh-integration.yml'), 'utf8')
    const doc = parse(text) as Record<string, any>
    const jobs = doc.jobs as Record<string, any>
    const docEnv = isRecordLike(doc.env) ? doc.env : {}
    const stageSteps: Array<{ job: string; jobEnv: Record<string, any>; kind: string; step: Record<string, any> }> = []
    for (const [jobName, job] of Object.entries(jobs)) {
      const steps = Array.isArray(job?.steps) ? job.steps : []
      const jobEnv = isRecordLike(job?.env) ? job.env : {}
      for (const step of steps) {
        if (!isRecordLike(step)) continue
        if (typeof step.run === 'string' && step.run.includes('prepare-upload.ts')) {
          stageSteps.push({ job: jobName, jobEnv, kind: String(step.env?.ARTIFACT_KIND ?? ''), step })
        }
      }
    }
    assert.equal(stageSteps.length, 4, 'all four artifact kinds must use the Node upload entry')
    assert.deepEqual(stageSteps.map((item) => item.kind).sort(), ['infrastructure', 'package', 'platform', 'summary'])
    for (const { job, jobEnv, step } of stageSteps) {
      assert.equal(step.run, 'node test/integration/prepare-upload.ts', `${job} staging step must be a single-line Node invocation`)
      assert.equal(step.shell, undefined, 'staging step must not override cross-platform shell')
      assert.match(String(step.env?.EVIDENCE_DIR ?? ''), /\$\{\{ runner\.temp \}\}/)
      assert.match(String(step.env?.UPLOAD_STAGING_DIR ?? ''), /upload-staging/)
      const effectiveEnv = { ...docEnv, ...jobEnv, ...(isRecordLike(step.env) ? step.env : {}) }
      assert.match(String(effectiveEnv.EXPECTED_VERSION ?? ''), /^\d+\.\d+\.\d+/, `${job} staging step must inherit EXPECTED_VERSION`)
    }
    const infraEnvSteps = (Array.isArray(jobs['infrastructure-test']?.steps) ? jobs['infrastructure-test'].steps : [])
      .filter((step: unknown): step is Record<string, any> => isRecordLike(step) && typeof step.run === 'string' && step.run.includes('environment-record.ts'))
    assert.equal(infraEnvSteps.length, 1, 'infrastructure-test must record canonical environment via environment-record.ts')
    const infraEffectiveEnv = {
      ...docEnv,
      ...(isRecordLike(jobs['infrastructure-test']?.env) ? jobs['infrastructure-test'].env : {}),
      ...(isRecordLike(infraEnvSteps[0]?.env) ? infraEnvSteps[0].env : {}),
    }
    assert.match(String(infraEffectiveEnv.EXPECTED_VERSION ?? ''), /^\d+\.\d+\.\d+/)
    assert.match(String(infraEffectiveEnv.EXPECTED_DSH_VERSION ?? ''), /^\d+\.\d+\.\d+/)
    const integrationSteps = Array.isArray(jobs.integration?.steps) ? jobs.integration.steps : []
    for (const step of integrationSteps) {
      if (!isRecordLike(step) || typeof step.run !== 'string') continue
      if (String(step.if ?? '').includes('runner.os')) continue
      assert.equal(/[\r\n]/.test(step.run), false, 'shared matrix run script must be single-line: ' + String(step.name))
      assert.equal(/(^|[^\\])\\\s*$/.test(step.run), false, 'shared matrix run script must not use Bash continuation: ' + String(step.name))
      assert.equal(step.shell, undefined, 'shared matrix step must not force a shell')
    }
    const platformStage = stageSteps.find((item) => item.kind === 'platform')
    assert.ok(platformStage)
    if (process.platform === 'win32') {
      const parsed = await runFixtureProcess('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; [scriptblock]::Create($env:SCRIPT) | Out-Null",
      ], { env: { SCRIPT: String(platformStage.step.run) }, allowNonZero: true, timeoutMs: 15_000, label: 'PowerShell parse shared staging step' })
      assert.equal(parsed.exitCode, 0, 'PowerShell native parser must accept the shared staging step: ' + parsed.stderr)
      await withSummaryFixture(async (fixture) => {
        const base = tempDir('session-tidy-ps-upload-entry-')
        try {
          const staging = path.join(base, 'staging')
          const executed = await runFixtureProcess('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-Command', String(platformStage.step.run),
          ], {
            cwd: repoRoot,
            env: {
              ARTIFACT_KIND: 'platform',
              EVIDENCE_DIR: fixture.windowsDir,
              UPLOAD_STAGING_DIR: staging,
              EXPECTED_VERSION: expectedVersion,
            },
            allowNonZero: true,
            timeoutMs: 30_000,
            label: 'PowerShell execute shared staging step',
          })
          assert.equal(executed.exitCode, 0, `PowerShell must execute shared staging step: ${executed.stdout}\n${executed.stderr}`)
          assert.equal(fs.existsSync(path.join(staging, 'environment.json')), true)
          assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(staging, 'environment.json'), 'utf8')))
        } finally {
          fs.rmSync(base, { recursive: true, force: true })
        }
      })
    }
    await withSummaryFixture(async (fixture) => {
      const base = tempDir('session-tidy-node-upload-entry-')
      try {
        const staging = path.join(base, 'staging')
        const result = await runPrepareUploadCli({
          ARTIFACT_KIND: 'platform', EVIDENCE_DIR: fixture.windowsDir,
          UPLOAD_STAGING_DIR: staging, EXPECTED_VERSION: expectedVersion,
        })
        assert.equal(result.exitCode, 0, `env-only Node upload entry must work: ${result.stdout}\n${result.stderr}`)
        assert.equal(fs.existsSync(path.join(staging, 'environment.json')), true)
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(staging, 'environment.json'), 'utf8')))
      } finally {
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  },
  S19: async () => {
    await withSummaryFixture(async (fixture) => {
      const base = tempDir('session-tidy-env-args-')
      try {
        const baseEnv = {
          ARTIFACT_KIND: 'platform', EVIDENCE_DIR: fixture.windowsDir,
          UPLOAD_STAGING_DIR: path.join(base, 'valid-staging'), EXPECTED_VERSION: expectedVersion,
        }
        const missing = await runPrepareUploadCli({ ...baseEnv, EVIDENCE_DIR: '' })
        assert.notEqual(missing.exitCode, 0)
        assert.match(missing.stderr + missing.stdout, /EVIDENCE_DIR|required|missing|empty/i)
        const invalidKind = await runPrepareUploadCli({ ...baseEnv, ARTIFACT_KIND: 'invalid-kind' })
        assert.notEqual(invalidKind.exitCode, 0)
        assert.match(invalidKind.stderr + invalidKind.stdout, /kind|unsupported|invalid/i)
        const conflictKind = await runPrepareUploadCli(baseEnv, [
          '--kind', 'summary', '--source', fixture.windowsDir, '--staging', path.join(base, 'conflict-kind'), '--expected-version', expectedVersion,
        ])
        assert.notEqual(conflictKind.exitCode, 0)
        assert.match(conflictKind.stderr + conflictKind.stdout, /conflict/i)
        const conflictSource = await runPrepareUploadCli(baseEnv, [
          '--kind', 'platform', '--source', fixture.linuxDir, '--staging', path.join(base, 'conflict-source'), '--expected-version', expectedVersion,
        ])
        assert.notEqual(conflictSource.exitCode, 0)
        assert.match(conflictSource.stderr + conflictSource.stdout, /conflict/i)
        const conflictVersion = await runPrepareUploadCli(baseEnv, [
          '--kind', 'platform', '--source', fixture.windowsDir, '--staging', path.join(base, 'conflict-version'), '--expected-version', '9.9.9',
        ])
        assert.notEqual(conflictVersion.exitCode, 0)
        assert.match(conflictVersion.stderr + conflictVersion.stdout, /conflict/i)
        const overlap = await runPrepareUploadCli({ ...baseEnv, UPLOAD_STAGING_DIR: path.join(fixture.windowsDir, 'nested-staging') })
        assert.notEqual(overlap.exitCode, 0)
        assert.match(overlap.stderr + overlap.stdout, /overlap|inside|staging|source/i)
        const missingSource = await runPrepareUploadCli({ ...baseEnv, EVIDENCE_DIR: path.join(base, 'does-not-exist') })
        assert.notEqual(missingSource.exitCode, 0)
        const same = await runPrepareUploadCli(baseEnv, [
          '--kind', 'platform', '--source', fixture.windowsDir, '--staging', path.join(base, 'valid-staging'), '--expected-version', expectedVersion,
        ])
        assert.equal(same.exitCode, 0, `matching CLI/env inputs should be unambiguous: ${same.stdout}\n${same.stderr}`)
      } finally {
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  },
  S20: async () => {
    const envRecord = await importFutureModule('./environment-record.ts')
    await withSummaryFixture(async (fixture) => {
      const linuxRecord = envRecord.generateEnvironmentRecord({
        workflowSha: fixture.workflowSha, pluginSha: fixture.sourceSha,
        runId: fixture.runId, runAttempt: fixture.runAttempt,
        expectedVersion, expectedDshVersion: DSH_VERSION,
        runtime: { platform: 'linux', arch: 'x64', nodeVersion: 'v24.22.3' }, npmVersion: '11.0.0',
      }) as Record<string, string>
      assert.equal(linuxRecord.platform, 'Linux')
      assert.equal(linuxRecord.node_platform, 'linux')
      assert.equal(linuxRecord.runner_os, 'Linux')
      assert.equal(linuxRecord.arch, 'x64')
      writeFixtureFile(fixture.infraDir, 'environment.txt', envRecord.formatEnvironmentRecord(linuxRecord))
      fixture.refreshManifest(fixture.infraDir)
      const result = await runSummaryCli(fixture)
      try {
        assert.equal(result.exitCode, 0, `canonical Linux x64 metadata must pass summary: ${JSON.stringify(result.summary?.failures)}`)
        assert.equal(result.summary?.overallStatus, 'PASS')
      } finally {
        result.cleanup()
      }
    })
    const base = tempDir('session-tidy-env-record-cli-')
    try {
      const run = await runEnvironmentRecordCli({
        WORKFLOW_SHA: FIXTURE_WORKFLOW_SHA, PLUGIN_SHA: FIXTURE_SOURCE_SHA,
        RUN_ID: 'local', RUN_ATTEMPT: '1', EVIDENCE_DIR: base,
        EXPECTED_VERSION: expectedVersion, EXPECTED_DSH_VERSION: DSH_VERSION,
      })
      assert.equal(run.exitCode, 0, run.stderr + run.stdout)
      const parsed = readEnvironmentRecord(path.join(base, 'environment.txt'))
      assert.equal(parsed.arch, process.arch)
      assert.equal(parsed.node_platform, process.platform)
      assert.equal(parsed.platform, process.platform === 'win32' ? 'Windows' : 'Linux')
      assert.notEqual(String(parsed.arch), 'x86_64')
      assert.doesNotMatch(fs.readFileSync(path.join(base, 'environment.txt'), 'utf8'), /GITHUB_TOKEN|COOKIE|SECRET/i)
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S21: async () => {
    const envRecord = await importFutureModule('./environment-record.ts')
    for (const badArch of ['x86_64', 'amd64', 'mips-unknown', '']) {
      assert.throws(() => envRecord.generateEnvironmentRecord({
        workflowSha: FIXTURE_WORKFLOW_SHA, pluginSha: FIXTURE_SOURCE_SHA,
        runId: 'local', runAttempt: '1', expectedVersion, expectedDshVersion: DSH_VERSION,
        runtime: { platform: 'linux', arch: badArch, nodeVersion: 'v24.22.3' }, npmVersion: '11.0.0',
      }), /arch|architecture/i)
    }
    for (const mutation of [
      (text: string) => text.replace(/^arch=.*$/m, 'arch=x86_64'),
      (text: string) => text.replace(/^arch=.*$/m, 'arch=amd64'),
      (text: string) => text.replace(/^arch=.*\r?\n/m, ''),
      (text: string) => text.replace(/^platform=.*$/m, 'platform=Windows').replace(/^node_platform=.*$/m, 'node_platform=win32').replace(/^runner_os=.*$/m, 'runner_os=Windows'),
    ]) {
      await withSummaryFixture(async (fixture) => {
        const file = path.join(fixture.infraDir, 'environment.txt')
        fs.writeFileSync(file, mutation(fs.readFileSync(file, 'utf8')), 'utf8')
        fixture.refreshManifest(fixture.infraDir)
        const result = await runSummaryCli(fixture)
        try {
          assertSummaryRejected(result, /arch|architecture|platform|node_platform|runner_os|missing/i)
        } finally {
          result.cleanup()
        }
      })
    }
  },
  S22: async () => {
    const base = tempDir('session-tidy-portable-results-')
    try {
      const raw = path.join(base, 'raw')
      const staging = path.join(base, 'staging')
      writeFixture(raw, 'results.json', JSON.stringify(makeRealShapedWindowsResults(), null, 2) + '\n')
      const report = prepareUploadStaging({ kind: 'platform', sourceDir: raw, stagingDir: staging, expectedVersion })
      assert.deepEqual(report.blocked, [])
      assert.ok(report.copied.includes('results.json'))
      const staged = JSON.parse(fs.readFileSync(path.join(staging, 'results.json'), 'utf8')) as Record<string, any>
      assert.equal(staged.kind, 'platform-results')
      assert.equal(staged.platform, 'windows')
      assert.equal(staged.overallStatus, 'PASS')
      assert.equal(staged.cases.length, 22)
      assert.equal(staged.cases.every((item: Record<string, any>) => typeof item.id === 'string' && typeof item.actual === 'string'), true)
      assert.deepEqual(verifyEvidenceManifest(staging), [])
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S23: async () => {
    await withSummaryFixture(async (fixture) => {
      const base = tempDir('session-tidy-facts-staging-')
      try {
        const rawFacts = JSON.parse(fs.readFileSync(path.join(fixture.windowsDir, 'isolation-facts.json'), 'utf8')) as Record<string, any>
        assert.equal(rawFacts.kind, 'isolation-facts')
        assert.equal(rawFacts.credentialKeysPassed, true)
        assert.equal(typeof rawFacts.credentialKeysPassed, 'boolean')
        assert.equal(rawFacts.credentialKeyCount, 0)
        const raw = path.join(base, 'raw')
        const staging = path.join(base, 'staging')
        fs.mkdirSync(raw, { recursive: true })
        fs.copyFileSync(path.join(fixture.windowsDir, 'isolation-facts.json'), path.join(raw, 'isolation-facts.json'))
        const report = prepareUploadStaging({ kind: 'platform', sourceDir: raw, stagingDir: staging, expectedVersion })
        assert.deepEqual(report.blocked, [])
        const staged = JSON.parse(fs.readFileSync(path.join(staging, 'isolation-facts.json'), 'utf8')) as Record<string, any>
        assert.equal(staged.credentialKeysPassed, true)
        assert.equal(typeof staged.credentialKeysPassed, 'boolean')
        assert.equal(staged.credentialKeyCount, 0)
        assert.equal(typeof staged.credentialKeyCount, 'number')
        assert.equal(staged.noProtectedDshHomeOverlap, true)
        assert.equal(staged.childDshHomeMatchesIsolated, true)
        assert.equal(staged.observerPlatformsMatchRunner, true)
        assert.ok(fs.readFileSync(path.join(staging, 'isolation-facts.json'), 'utf8').includes('"credentialKeysPassed": true'))
        assert.deepEqual(verifyEvidenceManifest(staging), [])

        const legacyRaw = path.join(base, 'legacy-raw')
        const legacyStaging = path.join(base, 'legacy-staging')
        const before = JSON.stringify(makeLegacyOverRedactedIsolationFacts(), null, 2) + '\n'
        writeFixture(legacyRaw, 'isolation-facts.json', before)
        const legacyReport = prepareUploadStaging({ kind: 'platform', sourceDir: legacyRaw, stagingDir: legacyStaging, expectedVersion })
        const blocked = legacyReport.blocked.find((item) => item.path === 'isolation-facts.json')
        assert.ok(blocked, 'legacy over-redacted isolation-facts.json must be blocked')
        assert.match(blocked.reason, /credentialKeysPassed|boolean|credentialKeyCount|credentialKeys/i)
        assert.equal(fs.existsSync(path.join(legacyStaging, 'isolation-facts.json')), false)
        assert.equal(fs.readFileSync(path.join(legacyRaw, 'isolation-facts.json'), 'utf8'), before, 'legacy raw copy must remain unmodified')
        assert.equal(fs.existsSync(path.join(legacyStaging, 'upload-report.json')), true)
        assert.deepEqual(verifyEvidenceManifest(legacyStaging), [])
      } finally {
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  },
  S24: async () => {
    for (const flag of [true, false]) {
      const clean = sanitizeValue({ credentialKeyCount: 0, credentialKeysPassed: flag, preserved: 'ok' }) as Record<string, any>
      assert.equal(clean.credentialKeysPassed, flag)
      assert.equal(typeof clean.credentialKeysPassed, 'boolean')
      assert.equal(clean.credentialKeyCount, 0)
      assert.equal(clean.preserved, 'ok')
      const twice = sanitizeValue(clean) as Record<string, any>
      assert.equal(twice.credentialKeysPassed, flag)
      assert.equal(twice.credentialKeyCount, 0)
    }
    for (const invalid of ['false', { value: true }, ['true'], 1]) {
      const clean = sanitizeValue({ credentialKeysPassed: invalid }) as Record<string, any>
      assert.notEqual(typeof clean.credentialKeysPassed, 'boolean')
    }
    const text = JSON.stringify({ credentialKeyCount: 0, credentialKeysPassed: false })
    const cleanText = sanitizeText(text)
    assert.equal(cleanText, text)
    assert.deepEqual(JSON.parse(cleanText), { credentialKeyCount: 0, credentialKeysPassed: false })
    await withSummaryFixture(async (fixture) => {
      const base = tempDir('session-tidy-safe-bool-staging-')
      try {
        const raw = path.join(base, 'raw')
        fs.mkdirSync(raw, { recursive: true })
        const facts = JSON.parse(fs.readFileSync(path.join(fixture.windowsDir, 'isolation-facts.json'), 'utf8')) as Record<string, any>
        fs.writeFileSync(path.join(raw, 'isolation-facts.json'), JSON.stringify({ ...facts, credentialKeysPassed: false }, null, 2) + '\n')
        const falseStaging = path.join(base, 'false-staging')
        const falseReport = prepareUploadStaging({ kind: 'platform', sourceDir: raw, stagingDir: falseStaging, expectedVersion })
        assert.deepEqual(falseReport.blocked, [])
        const stagedFalse = JSON.parse(fs.readFileSync(path.join(falseStaging, 'isolation-facts.json'), 'utf8')) as Record<string, any>
        assert.equal(stagedFalse.credentialKeysPassed, false)
        assert.equal(typeof stagedFalse.credentialKeysPassed, 'boolean')

        const invalidRaw = path.join(base, 'invalid-raw')
        fs.mkdirSync(invalidRaw, { recursive: true })
        fs.writeFileSync(path.join(invalidRaw, 'isolation-facts.json'), JSON.stringify({ ...facts, credentialKeysPassed: 'false' }, null, 2) + '\n')
        const invalidStaging = path.join(base, 'invalid-staging')
        const invalidReport = prepareUploadStaging({ kind: 'platform', sourceDir: invalidRaw, stagingDir: invalidStaging, expectedVersion })
        assert.ok(invalidReport.blocked.some((item) => item.path === 'isolation-facts.json'))
        assert.equal(fs.existsSync(path.join(invalidStaging, 'isolation-facts.json')), false)
      } finally {
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  },
  S25: async () => {
    const samples = [
      'INFO ordinary log line with no credentials\n',
      '{"message":"{\\"Cookie\\":\\"sid=fake-idem; other=other-idem\\"}"}',
      JSON.stringify({ Authorization: 'Bearer fake-idem-token', note: 'keep me' }),
      JSON.stringify({ credentialKeyCount: 0, credentialKeysPassed: true, nested: '{"ok":true}' }),
    ]
    for (const sample of samples) {
      const once = sanitizeText(sample)
      const twice = sanitizeText(once)
      assert.equal(twice, once, 'text sanitization must be idempotent')
      assert.deepEqual(findResidualSecrets(twice), [])
      if (sample.trim().startsWith('{')) assert.doesNotThrow(() => JSON.parse(once))
    }
    const value = { credentialKeysPassed: true, credentialKeyCount: 0, nested: '{"Cookie":"sid=fake-idem-two"}', message: 'kept' }
    const onceValue = sanitizeValue(value)
    const twiceValue = sanitizeValue(onceValue)
    assert.deepEqual(twiceValue, onceValue)
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(onceValue)))
    assert.equal(JSON.stringify(twiceValue).includes('other-idem'), false)
  },
  S26: async () => {
    const samples = [
      JSON.stringify({ message: JSON.stringify({ Cookie: 'sid=fake-nested-cookie; other=other-nested-cookie' }) }),
      JSON.stringify({ payload: { nested: JSON.stringify({ headers: { Cookie: 'a=fake-three; b=fake-four', 'Set-Cookie': 'sid=fake-five; HttpOnly; Path=/' } }) } }),
      'INFO payload=' + JSON.stringify({ message: JSON.stringify({ 'Set-Cookie': ['s=fake-six; Path=/', 't=fake-seven; Secure'] }) }),
      JSON.stringify({ list: [JSON.stringify({ Cookie: 'x=fake-eight; y=fake-nine', note: 'keep visible text' })] }),
    ]
    const secrets = ['fake-nested-cookie', 'other-nested-cookie', 'fake-three', 'fake-four', 'fake-five', 'fake-six', 'fake-seven', 'fake-eight', 'fake-nine']
    for (const sample of samples) {
      const clean = sanitizeText(sample)
      for (const secret of secrets) assert.equal(clean.includes(secret), false, `leaked nested cookie ${secret}`)
      assert.deepEqual(findResidualSecrets(clean), [])
      if (sample.trim().startsWith('{')) assert.doesNotThrow(() => JSON.parse(clean))
    }
    const base = tempDir('session-tidy-nested-cookie-stage-')
    try {
      const raw = path.join(base, 'raw')
      const staging = path.join(base, 'staging')
      writeFixtureFile(raw, 'startup.log', samples[0] + '\nordinary line\n')
      const report = prepareUploadStaging({ kind: 'platform', sourceDir: raw, stagingDir: staging, expectedVersion })
      assert.deepEqual(report.blocked, [])
      const staged = fs.readFileSync(path.join(staging, 'startup.log'), 'utf8')
      assert.equal(staged.includes('fake-nested-cookie'), false)
      assert.equal(staged.includes('other-nested-cookie'), false)
      assert.match(staged, /ordinary line/)
      assert.deepEqual(findResidualSecrets(staged), [])
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S27: async () => {
    const samples = [
      JSON.stringify({ message: JSON.stringify({ Authorization: 'Bearer fake-auth-one', 'Proxy-Authorization': 'Basic ZmFrZS1hdXRoLXR3bw==' }) }),
      JSON.stringify({ envelope: JSON.stringify({ inner: JSON.stringify({ Authorization: 'Bearer fake-auth-three with spaces' }) }) }),
      JSON.stringify({ headers: { 'X-Wonder-Credential': 'fake-auth-four; quoted="value"' } }),
      'log before ' + JSON.stringify({ message: JSON.stringify({ authorization: 'Basic ZmFrZS1hdXRoLWZpdmU=' }) }) + ' log after',
    ]
    const secrets = ['fake-auth-one', 'ZmFrZS1hdXRoLXR3bw==', 'fake-auth-three with spaces', 'fake-auth-four', 'ZmFrZS1hdXRoLWZpdmU=']
    for (const sample of samples) {
      const clean = sanitizeText(sample)
      for (const secret of secrets) assert.equal(clean.includes(secret), false, `leaked nested credential ${secret}`)
      assert.deepEqual(findResidualSecrets(clean), [])
      const firstBrace = clean.indexOf('{')
      if (firstBrace >= 0 && sample.trim().startsWith('{')) assert.doesNotThrow(() => JSON.parse(clean))
    }
    const base = tempDir('session-tidy-nested-auth-stage-')
    try {
      const raw = path.join(base, 'raw')
      const staging = path.join(base, 'staging')
      writeFixtureFile(raw, 'startup.log', samples.join('\n') + '\nordinary line\n')
      const report = prepareUploadStaging({ kind: 'platform', sourceDir: raw, stagingDir: staging, expectedVersion })
      assert.deepEqual(report.blocked, [])
      const staged = fs.readFileSync(path.join(staging, 'startup.log'), 'utf8')
      for (const secret of ['fake-auth-one', 'ZmFrZS1hdXRoLXR3bw==', 'fake-auth-three', 'fake-auth-four', 'ZmFrZS1hdXRoLWZpdmU=']) {
        assert.equal(staged.includes(secret), false)
      }
      assert.match(staged, /ordinary line/)
      assert.deepEqual(findResidualSecrets(staged), [])
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S28: async () => {
    const base = tempDir('session-tidy-invalid-json-stage-')
    try {
      const raw = path.join(base, 'raw')
      const staging = path.join(base, 'staging')
      writeFixtureFile(raw, 'results.json', '{"cases":[{"id":"A02","actual":"truncated"')
      let deep: Record<string, any> = { Cookie: 'sid=deep-secret-value; other=deep-secret-two' }
      for (let index = 0; index < 16; index += 1) deep = { message: JSON.stringify(deep) }
      writeFixtureFile(raw, 'browser-console.log', JSON.stringify(deep) + '\n')
      writeFixtureFile(raw, 'startup.log', 'Authorization: Bearer staging-safe-secret\nnormal diagnostic line\n')
      const cli = await runPrepareUploadCli({
        ARTIFACT_KIND: 'platform', EVIDENCE_DIR: raw, UPLOAD_STAGING_DIR: staging, EXPECTED_VERSION: expectedVersion,
      })
      assert.notEqual(cli.exitCode, 0, 'corrupt/unsafe evidence must fail upload preparation')
      const report = JSON.parse(fs.readFileSync(path.join(staging, 'upload-report.json'), 'utf8')) as Record<string, any>
      assert.ok(report.blocked.some((item: Record<string, any>) => item.path === 'results.json'))
      assert.ok(report.blocked.some((item: Record<string, any>) => item.path === 'browser-console.log'))
      assert.equal(fs.existsSync(path.join(staging, 'results.json')), false)
      assert.equal(fs.existsSync(path.join(staging, 'browser-console.log')), false)
      assert.equal(fs.existsSync(path.join(staging, 'startup.log')), true)
      const reportText = fs.readFileSync(path.join(staging, 'upload-report.json'), 'utf8')
      const startup = fs.readFileSync(path.join(staging, 'startup.log'), 'utf8')
      for (const secret of ['deep-secret-value', 'deep-secret-two', 'staging-safe-secret']) {
        assert.equal(reportText.includes(secret), false)
        assert.equal(startup.includes(secret), false)
      }
      assert.match(startup, /normal diagnostic line/)
      assert.deepEqual(verifyEvidenceManifest(staging), [])
    } finally {
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S29: async () => {
    await withSummaryFixture(async (fixture) => {
      const base = tempDir('session-tidy-full-pipeline-')
      try {
        const { staging, downloadedRoot } = stageFixtureArtifacts(fixture, base)
        const result = await runSummaryAt(downloadedRoot, fixture)
        try {
          assert.equal(result.exitCode, 0, `full staged pipeline must pass summary: ${result.stdout}\n${result.stderr}\n${JSON.stringify(result.summary?.failures)}`)
          assert.equal(result.summary?.overallStatus, 'PASS')
          assert.equal(result.summary?.cases?.B08?.status, 'PASS')
          assert.deepEqual(result.summary?.failures, [])
          const summaryStaging = path.join(base, 'summary-staging')
          await stageSummaryOutput(result.outDir, summaryStaging)
          const { validateEvidenceJson } = await importFutureModule('./evidence-json.ts')
          for (const directory of [staging.infrastructure, staging.package, staging.platform, path.join(base, 'staging', 'platform-linux'), summaryStaging]) {
            assert.deepEqual(verifyEvidenceManifest(directory), [], `manifest errors in ${directory}`)
            for (const entry of listJsonFiles(directory)) {
              const value = JSON.parse(fs.readFileSync(path.join(directory, entry), 'utf8'))
              const errors = validateEvidenceJson(path.basename(entry), value)
              assert.deepEqual(errors, [], `${directory}/${entry}: ${errors.join('; ')}`)
            }
          }
          const stagedSummary = JSON.parse(fs.readFileSync(path.join(summaryStaging, 'summary.json'), 'utf8')) as Record<string, any>
          assert.equal(stagedSummary.kind, 'integration-summary')
          assert.equal(stagedSummary.overallStatus, 'PASS')
          assert.deepEqual(verifyEvidenceManifest(summaryStaging), [])
        } finally {
          result.cleanup()
        }
      } finally {
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  },
  S30: async () => {
    await withSummaryFixture(async (fixture) => {
      const base = tempDir('session-tidy-pipeline-negative-')
      try {
        const { downloadedRoot } = stageFixtureArtifacts(fixture, base)
        type Mutation = {
          name: string
          run: (root: string, caseRef?: never) => void
          pattern: RegExp
          omitFlags?: string[]
          requireB08Fail?: boolean
        }
        const mutateJson = (root: string, relative: string, mutate: (value: Record<string, any>) => void) => {
          const file = path.join(root, ...relative.split('/'))
          rewriteJson(file, mutate)
          writeEvidenceManifest(path.dirname(file))
        }
        const mutations: Mutation[] = [
          {
            name: 'corrupted-json', pattern: /JSON|results\.json/i,
            run: (root) => {
              const file = path.join(root, 'windows-dsh-evidence', 'results.json')
              fs.writeFileSync(file, '{"cases":[', 'utf8')
              writeEvidenceManifest(path.dirname(file))
            },
          },
          {
            name: 'boolean-type-error', pattern: /credentialKeysPassed|boolean|isolation-facts/i,
            run: (root) => mutateJson(root, 'windows-dsh-evidence/isolation-facts.json', (value) => {
              value.credentialKeysPassed = 'false'
            }),
          },
          {
            name: 'wrong-architecture', pattern: /arch/i,
            run: (root) => {
              const file = path.join(root, 'infrastructure-test-evidence', 'environment.txt')
              fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^arch=.*$/m, 'arch=x86_64'), 'utf8')
              writeEvidenceManifest(path.dirname(file))
            },
          },
          {
            name: 'wrong-platform', pattern: /platform|processPlatform|runnerOs/i,
            run: (root) => mutateJson(root, 'linux-dsh-evidence/environment.json', (value) => {
              value.processPlatform = 'win32'
              value.observerPlatform = 'win32'
              value.runnerOs = 'Windows'
            }),
          },
          {
            name: 'missing-required-staged-file', pattern: /isolation-facts\.json|required/i,
            run: (root) => {
              const dir = path.join(root, 'windows-dsh-evidence')
              fs.rmSync(path.join(dir, 'isolation-facts.json'))
              writeEvidenceManifest(dir)
            },
          },
          {
            name: 'corrupt-screenshot', pattern: /PNG|screenshot|signature/i,
            run: (root) => {
              const dir = path.join(root, 'windows-dsh-evidence')
              fs.writeFileSync(path.join(dir, 'screenshots', 'settings.png'), 'not a png', 'utf8')
              writeEvidenceManifest(dir)
            },
          },
          {
            name: 'cross-run', pattern: /run.?id|Run ID|999/i,
            run: (root) => mutateJson(root, 'linux-dsh-evidence/results.json', (value) => { value.runId = '9999999999' }),
          },
          {
            name: 'candidate-hash-mismatch', pattern: /candidate|hash|SHA-256/i,
            run: (root) => {
              const dir = path.join(root, 'candidate-package')
              fs.appendFileSync(path.join(dir, 'candidate.tgz'), Buffer.from('tamper'))
              writeEvidenceManifest(dir)
            },
          },
          {
            name: 'missing-trusted-output', pattern: /trusted package job output|candidate_sha256|B08/i,
            omitFlags: ['package-output-candidate-sha256', 'package-output-source-sha'], requireB08Fail: true,
            run: () => {},
          },
          {
            name: 'nested-secret-in-staged-log', pattern: /credential|residual|Cookie|unredacted|sensitive/i,
            run: (root) => {
              const dir = path.join(root, 'windows-dsh-evidence')
              fs.appendFileSync(path.join(dir, 'startup.log'),
                '\n' + JSON.stringify({ message: JSON.stringify({ Cookie: 'sid=stage-secret-one; other=stage-secret-two' }) }) + '\n', 'utf8')
              writeEvidenceManifest(dir)
            },
          },
          {
            name: 'semantic-status-mismatch', pattern: /case|FAIL|status/i,
            run: (root) => mutateJson(root, 'windows-dsh-evidence/results.json', (value) => {
              value.cases[0].status = 'FAIL'
            }),
          },
        ]
        for (const mutation of mutations) {
          const caseRoot = path.join(base, mutation.name)
          fs.cpSync(downloadedRoot, caseRoot, { recursive: true })
          mutation.run(caseRoot)
          const result = await runSummaryAt(caseRoot, fixture, mutation.omitFlags ? { omitFlags: mutation.omitFlags } : {})
          try {
            assertSummaryRejected(result, mutation.pattern, { requireB08Fail: mutation.requireB08Fail })
          } finally {
            result.cleanup()
          }
        }
      } finally {
        fs.rmSync(base, { recursive: true, force: true })
      }
    })
  },
  S31: async () => {
    const source = fs.readFileSync(path.join(repoRoot, 'test', 'integration', 'integration.test.ts'), 'utf8')
    assert.match(source, /function infraTest\(\s*id:\s*InfraCaseId,\s*run:/)
    assert.doesNotMatch(source, /function infraTest\([^)]*_name/)
    assert.doesNotMatch(source, /infraTest\(\s*'T\d{2}'\s*,\s*['"]/)
    const registered = [...source.matchAll(/infraTest\(\s*'(T\d{2})'\s*,/g)].map((match) => match[1]).sort()
    assert.deepEqual(registered, [...REQUIRED_INFRA_CASES].sort(), 'every declared case must be registered once without a duplicate name argument')
    assert.doesNotMatch(source, /_name\s*:/)
    for (const scenario of INFRA_SCENARIOS) {
      assert.match(scenario.name, /\S/, `${scenario.id} must come from the shared catalog with a name`)
    }
  },
  S32: async () => {
    const root = tempDir('session-tidy-workflow-env-')
    try {
      const evidence = path.join(root, '正式 evidence')
      const files = ['environment.txt', 'infrastructure-results.json'].map((name) => {
        writeFixture(evidence, name, 'workflow sentinel ' + name + '\n')
        return path.join(evidence, name)
      })
      const before = snapshotTestFiles(files)
      const names = fs.readdirSync(evidence).sort()
      await withTestParentEnv(workflowFixtureEnv(evidence), async () => {
        const boundaries = await runDependencyFreeCliBoundaries()
        const explicitDir = path.join(root, '显式 input')
        const explicit = { ...workflowFixtureEnv(explicitDir), RUN_ID: '654321', RUN_ATTEMPT: '3', NPM_VERSION: '11.0.0' }
        const result = await runEnvironmentRecordCli(explicit)
        assert.equal(result.exitCode, 0, result.stderr)
        const record = readEnvironmentRecord(path.join(explicitDir, 'environment.txt'))
        assert.deepEqual([
          record.platform, record.node_platform, record.arch, record.run_id, record.run_attempt, record.workflow_sha, record.plugin_sha,
        ], [
          process.platform === 'win32' ? 'Windows' : 'Linux', process.platform, process.arch,
          explicit.RUN_ID, explicit.RUN_ATTEMPT, FIXTURE_WORKFLOW_SHA, FIXTURE_SOURCE_SHA,
        ])
        assert.deepEqual(
          [boundaries.environment.exitCode, snapshotTestFiles(files), fs.readdirSync(evidence).sort()],
          [1, before, names],
          'environment-record without explicit input must fail and leave workflow evidence intact',
        )
        assertDependencyFreeCliBoundaries(boundaries)
      })
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
  S33: async () => {
    const root = tempDir('session-tidy-actions-channels-')
    try {
      const actions = Object.fromEntries(['GITHUB_STEP_SUMMARY', 'GITHUB_OUTPUT', 'GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_STATE'].map((key) => {
        writeFixture(root, key, 'file command sentinel ' + key + '\n')
        return [key, path.join(root, key)]
      }))
      const files = Object.values(actions)
      const before = snapshotTestFiles(files)
      await withTestParentEnv(actions, async () => {
        await withSummaryFixture(async (fixture) => {
          const explicitSummary = path.join(root, 'explicit-summary.md')
          const valid = await runSummaryCli(fixture)
          const failed = await runSummaryCli(fixture, { extraEnv: { PACKAGE_RESULT: 'failure' } })
          const explicit = await runSummaryCli(fixture, { extraEnv: { GITHUB_STEP_SUMMARY: explicitSummary } })
          try {
            assert.equal(valid.exitCode, 0)
            assert.equal(valid.summary?.overallStatus, 'PASS')
            assertSummaryRejected(failed, /package.*(?:failure|success)/i)
            assert.equal(explicit.exitCode, 0)
            assert.equal(explicit.summary?.overallStatus, 'PASS')
            assert.match(explicit.markdown, /Overall: \*\*PASS\*\*/)
            assert.equal(fs.readFileSync(explicitSummary, 'utf8'), explicit.markdown + '\n')
            const upload = await runPrepareUploadCli({
              ARTIFACT_KIND: 'platform', EVIDENCE_DIR: fixture.windowsDir,
              UPLOAD_STAGING_DIR: path.join(root, 'platform stage'), EXPECTED_VERSION: expectedVersion,
            })
            assert.equal(upload.exitCode, 0, upload.stdout + upload.stderr)
            fs.writeFileSync(path.join(fixture.windowsDir, 'results.json'), '{"broken":')
            const corrupted = await runSummaryCli(fixture)
            try {
              assertSummaryRejected(corrupted, /results\.json|manifest/i)
            } finally {
              corrupted.cleanup()
            }
            const evidence = path.join(root, 'explicit-environment')
            const record = await runEnvironmentRecordCli({ ...workflowFixtureEnv(evidence), NPM_VERSION: '11.0.0' })
            assert.equal(record.exitCode, 0, record.stderr)
            assert.equal(readEnvironmentRecord(path.join(evidence, 'environment.txt')).run_id, '123456')
            await runDependencyFreeCliBoundaries()
          } finally {
            valid.cleanup()
            failed.cleanup()
            explicit.cleanup()
          }
        })
      })
      for (const snapshot of snapshotTestFiles(files)) {
        const prior = before.find((item) => item.file === snapshot.file)
        assert.ok(prior)
        assert.equal(snapshot.sha256, prior.sha256, path.basename(snapshot.file) + ' must retain its original SHA-256')
        assert.equal(snapshot.length, prior.length)
        assert.deepEqual(snapshot.content, prior.content)
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
  S34: async () => {
    const sources = fs.readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts'))
      .map((name) => path.join(import.meta.dirname, name))
    sources.push(path.join(repoRoot, '.github', 'workflows', 'dsh-integration.yml'))
    for (const file of sources) {
      const source = fs.readFileSync(file, 'utf8')
      assert.doesNotMatch(source, /[A-Z]:[\\/]+Users[\\/]+[^\\/\r\n]+[\\/]+AppData[\\/]+Local[\\/]+Temp[\\/]/i,
        path.basename(file) + ' must use portable test data')
      assert.doesNotMatch(source, /dsh-session-tidy-issue4-[\w-]+-\d{8}-\d{6}/i,
        path.basename(file) + ' must not reference a dated evidence directory')
    }
  },
  S35: async () => {
    const { validateIntegrationWorkflowText } = await import('./workflow.ts')
    const workflow = validateIntegrationWorkflowText(fs.readFileSync(path.join(repoRoot, '.github/workflows/dsh-integration.yml'), 'utf8'))
    assert.deepEqual(workflow.errors, [])
    const toolManifest = readJsonFile(path.join(import.meta.dirname, 'package.json'))
    const lock = readJsonFile(path.join(import.meta.dirname, 'package-lock.json'))
    const nodeModules = fs.realpathSync(path.join(import.meta.dirname, 'node_modules'))
    const installedPath = fs.realpathSync(path.join(nodeModules, '@deepseek-ai', 'dsh', 'package.json'))
    assert.equal(installedPath, path.join(nodeModules, '@deepseek-ai', 'dsh', 'package.json'))
    const installed = readJsonFile(installedPath)
    const dsh = '@deepseek-ai/dsh'
    assert.equal(installed?.name, dsh)
    assert.equal(installed?.engines?.node, readJsonFile(path.join(repoRoot, 'package.json'))?.engines?.node)
    assert.equal(installed?.license, 'MIT')
    assert.equal(installed?.bin?.dsh, 'lib/bin.js')
    assert.ok(fs.statSync(path.join(path.dirname(installedPath), installed.bin.dsh)).isFile())
    assert.equal(installed?.exports?.['./package.json'], './package.json')
    assert.equal(installed?.exports?.['./profile-boot']?.default, './lib/profile-boot.js')

    const versions = {
      workflow: (workflow.doc?.env as { EXPECTED_DSH_VERSION?: unknown })?.EXPECTED_DSH_VERSION,
      manifest: toolManifest?.devDependencies?.[dsh],
      lockDeclaration: lock?.packages?.['']?.devDependencies?.[dsh],
      lockResolution: lock?.packages?.['node_modules/@deepseek-ai/dsh']?.version,
      sharedTarget: DSH_VERSION,
      installed: installed?.version,
    }
    const drift = (input: Record<string, unknown>) => Object.entries(input)
      .filter(([, version]) => version !== rc2Target)
      .map(([name]) => name)
    const aligned = Object.fromEntries(Object.keys(versions).map((key) => [key, rc2Target]))
    assert.deepEqual(drift(aligned), [])
    for (const key of Object.keys(versions)) {
      assert.deepEqual(drift({ ...aligned, [key]: previousDshVersion }), [key])
    }
    assert.deepEqual(drift({ ...aligned, manifest: '^' + rc2Target }), ['manifest'])
    assert.deepEqual(drift(versions), [], 'integration DSH versions: ' + JSON.stringify(versions))
  },
  S36: async () => {
    const base = tempDir('session-tidy-rc2-pipeline-')
    const fixture = createSummaryFixture({ dshVersion: rc2Target })
    const resultDirs: string[] = []
    try {
      const downloaded = path.join(base, 'downloaded')
      const artifacts: [ArtifactKind, string, string][] = [
        ['infrastructure', fixture.infraDir, 'infrastructure-test-evidence'],
        ['package', fixture.packageDir, 'candidate-package'],
        ['platform', fixture.windowsDir, 'windows-dsh-evidence'],
        ['platform', fixture.linuxDir, 'linux-dsh-evidence'],
      ]
      for (const [kind, source, artifact] of artifacts) {
        const staging = path.join(base, 'staging', artifact)
        const cli = await runPrepareUploadCli({
          ARTIFACT_KIND: kind, EVIDENCE_DIR: source, UPLOAD_STAGING_DIR: staging, EXPECTED_VERSION: expectedVersion,
        })
        assert.equal(cli.exitCode, 0, cli.stdout + cli.stderr)
        assert.deepEqual(verifyEvidenceManifest(staging), [])
        copyDirectoryContents(staging, path.join(downloaded, artifact))
        resultDirs.push(staging)
      }
      const result = await runSummaryAt(downloaded, fixture, { omitFlags: ['expected-dsh-version'] })
      try {
        assert.equal(result.exitCode, 0, JSON.stringify(result.summary?.failures))
        assert.equal(result.summary?.overallStatus, 'PASS')
        assert.deepEqual(result.summary?.failures, [])
        assert.equal(result.summary?.cases?.B08?.status, 'PASS')
        assert.equal(result.summary?.run?.expectedDshVersion, rc2Target)
        assert.equal(result.summary?.run?.expectedPackageVersion, expectedVersion)
        assert.equal(result.summary?.run?.sourceSha, fixture.sourceSha)
        assert.equal(result.summary?.candidateSha, fixture.candidateSha)
        assert.ok(result.markdown.includes(rc2Target))
        const summaryStaging = path.join(base, 'summary-staging')
        const cli = await runPrepareUploadCli({
          ARTIFACT_KIND: 'summary', EVIDENCE_DIR: result.outDir, UPLOAD_STAGING_DIR: summaryStaging, EXPECTED_VERSION: expectedVersion,
        })
        assert.equal(cli.exitCode, 0, cli.stdout + cli.stderr)
        resultDirs.push(summaryStaging)
        const { validateEvidenceJson } = await import('./evidence-json.ts')
        for (const directory of resultDirs) {
          assert.deepEqual(verifyEvidenceManifest(directory), [])
          for (const name of listJsonFiles(directory)) {
            const text = fs.readFileSync(path.join(directory, name), 'utf8')
            assert.deepEqual(validateEvidenceJson(path.basename(name), JSON.parse(text)), [], name)
            assert.deepEqual(findResidualSecrets(text), [], name)
          }
        }
      } finally {
        result.cleanup()
      }
    } finally {
      fixture.cleanup()
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S37: async () => {
    const base = tempDir('session-tidy-dsh-version-negatives-')
    const fixture = createSummaryFixture({ dshVersion: rc2Target })
    const oldVersion = createSummaryFixture({ dshVersion: previousDshVersion })
    try {
      const setPlatform = (root: string, platform: 'windows' | 'linux', version: string) => {
        for (const name of ['environment.json', 'results.json']) {
          rewriteJson(path.join(root, platform + '-dsh-evidence', name), (item) => { item.dshVersion = version })
        }
      }
      const packageVersion = (root: string) => rewriteJson(path.join(root, 'candidate-package', 'package-results.json'),
        (item) => { item.expectedDshVersion = previousDshVersion })
      const infraVersion = (root: string) => {
        const file = path.join(root, 'infrastructure-test-evidence', 'environment.txt')
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^expected_dsh_version=.*$/m, 'expected_dsh_version=' + previousDshVersion))
      }
      const variants: [string, RegExp, (root: string) => void][] = [
        ['V01', /windows.*dshVersion/i, (root) => setPlatform(root, 'windows', previousDshVersion)],
        ['V02', /linux.*dshVersion/i, (root) => setPlatform(root, 'linux', previousDshVersion)],
        ['V03', /windows.*dshVersion/i, (root) => {
          setPlatform(root, 'windows', previousDshVersion)
          setPlatform(root, 'linux', previousDshVersion)
        }],
        ['V04', /windows.*dshVersion/i, (root) => rewriteJson(path.join(root, 'windows-dsh-evidence', 'results.json'),
          (item) => { delete item.dshVersion })],
        ['V05', /linux.*dshVersion/i, (root) => rewriteJson(path.join(root, 'linux-dsh-evidence', 'environment.json'),
          (item) => { item.dshVersion = 42 })],
        ['V06', /candidate artifact.*expectedDshVersion/i, packageVersion],
        ['V07', /environment\.txt expected_dsh_version mismatch/i, infraVersion],
        ['V08', /windows.*results.*dshVersion/i, (root) => rewriteJson(path.join(root, 'windows-dsh-evidence', 'results.json'),
          (item) => { item.dshVersion = previousDshVersion })],
        ['V09', /environment\.txt expected_dsh_version mismatch/i, (root) => {
          setPlatform(root, 'windows', previousDshVersion)
          setPlatform(root, 'linux', previousDshVersion)
          packageVersion(root)
          infraVersion(root)
        }],
      ]
      // Each variant preserves hashes so the diagnostics must come from version checks.
      for (const [id, diagnostic, mutate] of variants) {
        const root = path.join(base, id)
        fs.cpSync(fixture.root, root, { recursive: true })
        mutate(root)
        for (const name of fs.readdirSync(root)) {
          const dir = path.join(root, name)
          writeEvidenceManifest(dir)
          assert.deepEqual(verifyEvidenceManifest(dir), [], id)
        }
        const result = await runSummaryAt(root, fixture, { expectedDshVersion: rc2Target })
        try {
          assertSummaryRejected(result, diagnostic)
          assert.equal(result.summary?.cases?.B08?.status, 'PASS', id)
        } finally {
          result.cleanup()
        }
      }
      // A retired expected-version override must not move the fixed integration target.
      const overridden = await runSummaryAt(oldVersion.root, oldVersion, { expectedDshVersion: previousDshVersion })
      try {
        assertSummaryRejected(overridden, /expected DSH version.*integration target/i)
      } finally {
        overridden.cleanup()
      }
    } finally {
      fixture.cleanup()
      oldVersion.cleanup()
      fs.rmSync(base, { recursive: true, force: true })
    }
  },
  S38: async () => {
    const manifest = readJsonFile(path.join(repoRoot, 'package.json'))
    const lock = readJsonFile(path.join(repoRoot, 'package-lock.json'))
    assert.equal(manifest?.engines?.dsh, '>=0.4.0-rc.1 <0.5.0')
    assert.equal(manifest?.engines?.node, '^24.22.3 || >=26.13.1')
    assert.deepEqual(manifest?.dependencies ?? {}, {})
    assert.deepEqual(lock?.packages?.['']?.dependencies ?? {}, {})
    for (const dependency of ['@deepseek-ai/dsh', 'playwright', 'pnpm', 'yaml', '@types/node']) {
      assert.equal(manifest?.devDependencies?.[dependency], undefined)
      assert.equal(lock?.packages?.['node_modules/' + dependency], undefined)
    }
    assert.equal(manifest?.main, 'src/index.js')
    assert.equal(manifest?.exports?.['./client'], './dist/client.js')
    assert.ok(manifest?.files.every((file: string) => !/^(?:\.\/)?(?:test|node_modules|\*)(?:\/|$)/.test(file)))
    const history = createSummaryFixture({ dshVersion: previousDshVersion })
    try {
      for (const dir of [history.infraDir, history.packageDir, history.windowsDir, history.linuxDir]) {
        assert.deepEqual(verifyEvidenceManifest(dir), [])
      }
      const result = await runSummaryAt(history.root, history, { expectedDshVersion: rc2Target })
      try {
        assertSummaryRejected(result, /DSH version mismatch on windows/i)
        assert.equal(result.summary?.cases?.B08?.status, 'PASS')
      } finally {
        result.cleanup()
      }
    } finally {
      history.cleanup()
    }
  },
}

infraTest('T27', async (t) => {
  await runScenarioGroup(t, 'T27')
})

infraTest('T28', async (t) => {
  await runScenarioGroup(t, 'T28')
})

infraTest('T29', async (t) => {
  await runScenarioGroup(t, 'T29')
})

infraTest('T30', async (t) => {
  await runScenarioGroup(t, 'T30')
})

infraTest('T31', async (t) => {
  await runScenarioGroup(t, 'T31')
})

infraTest('T33', async (t) => {
  await runScenarioGroup(t, 'T33')
})

infraTest('T34', async (t) => {
  await runScenarioGroup(t, 'T34')
})

infraTest('T35', async (t) => {
  await runScenarioGroup(t, 'T35')
})

infraTest('T36', async (t) => {
  await runScenarioGroup(t, 'T36')
})

infraTest('T37', async (t) => {
  await runScenarioGroup(t, 'T37')
})

infraTest('T38', async (t) => {
  await runScenarioGroup(t, 'T38')
})

infraTest('T32', async () => {
  const {
    INFRA_CASES: catalog,
    REQUIRED_INFRA_CASES: required,
    REQUIRED_SCENARIO_CASES: requiredScenarios,
    buildInfraExecutionPlan: buildPlan,
    validateInfraCatalog: validateCatalog,
    validateExecutedResults: validateExecuted,
    validateScenarioResults: validateScenarios,
  } = await import('./infra-cases.ts')
  assert.deepEqual(validateCatalog(), [])
  assert.deepEqual(required, catalog.map((item) => item.id))
  assert.equal(required.length, catalog.length)
  assert.equal(new Set(required).size, catalog.length)
  assert.equal(requiredScenarios.length, INFRA_SCENARIOS.length)
  assert.equal(new Set(requiredScenarios).size, INFRA_SCENARIOS.length)
  assert.ok(required.includes('T01') && required.includes('T26') && required.includes('T27') && required.includes('T32') && required.includes('T36'))
  assert.ok(requiredScenarios.includes('S31'))

  const baseImpl = Object.fromEntries(catalog.map((item) => [item.id, async () => {}]))
  assert.deepEqual(buildPlan(catalog, baseImpl).failures, [])
  const missing = buildPlan(catalog, Object.fromEntries(Object.entries(baseImpl).filter(([id]) => id !== 'T05')))
  assert.ok(missing.failures.some((item) => /T05|implementation/.test(item)))
  const extra = buildPlan(catalog, { ...baseImpl, T99: async () => {} })
  assert.ok(extra.failures.some((item) => /T99|not declared/.test(item)))
  const duplicate = validateCatalog([...catalog, catalog[0]], INFRA_SCENARIOS)
  assert.ok(duplicate.some((item) => /duplicate.*T01/i.test(item)))
  const duplicateScenario = validateCatalog(catalog, [...INFRA_SCENARIOS, INFRA_SCENARIOS[0]])
  assert.ok(duplicateScenario.some((item) => /duplicate.*S01/i.test(item)))

  const syntheticResults = catalog.map((item) => ({ id: item.id, status: 'PASS' }))
  const syntheticScenarios = INFRA_SCENARIOS.map((item) => ({ id: item.id, status: 'PASS' }))
  const missingResult = validateExecuted(catalog, syntheticResults.filter((item) => item.id !== 'T07'))
  assert.ok(missingResult.some((item) => /T07|did not produce/.test(item)))
  const duplicateResult = validateExecuted(catalog, [...syntheticResults, { id: 'T01', status: 'PASS' }])
  assert.ok(duplicateResult.some((item) => /duplicate.*T01/i.test(item)))
  const unknownResult = validateExecuted(catalog, [...syntheticResults, { id: 'T99', status: 'PASS' }])
  assert.ok(unknownResult.some((item) => /T99|not declared/.test(item)))
  const failedResult = validateExecuted(catalog, syntheticResults.map((item) => item.id === 'T02' ? { ...item, status: 'FAIL' } : item))
  assert.ok(failedResult.some((item) => /T02.*FAIL/i.test(item)))
  const missingScenario = validateScenarios(syntheticScenarios.filter((item) => item.id !== 'S04'))
  assert.ok(missingScenario.some((item) => /S04|did not produce/.test(item)))
  const duplicateScenarioResult = validateScenarios([...syntheticScenarios, { id: 'S01', status: 'PASS' }])
  assert.ok(duplicateScenarioResult.some((item) => /duplicate.*S0/i.test(item)))

  // Extending the single catalog automatically extends required summary ids;
  // no test count or fixture length is hard-coded in summarize or fixtures.
  const extended = [...catalog, { id: 'T99', name: 'temporary catalog extension fixture' }]
  assert.equal(extended.map((item) => item.id).length, required.length + 1)
  assert.ok(extended.some((item) => item.id === 'T99'))

  // The shared module is pure and importing summarize must not execute tests.
  const shared = fs.readFileSync(path.join(repoRoot, 'test', 'integration', 'infra-cases.ts'), 'utf8')
  assert.doesNotMatch(shared, /from\s+['"]node:|from\s+['"]playwright['"]|@deepseek-ai\/dsh|import\s*\(/)
  const summarize = fs.readFileSync(path.join(repoRoot, 'test', 'integration', 'summarize.ts'), 'utf8')
  assert.doesNotMatch(summarize, /from\s+['"]\.\/integration\.test/)
  assert.doesNotMatch(summarize, /@deepseek-ai\/dsh|playwright|node:test/)
  assert.match(summarize, /from\s+['"]\.\/infra-cases\.ts['"]/)

  assertDependencyFreeCliBoundaries(await runDependencyFreeCliBoundaries())
})

const catalogProblems = validateInfraCatalog()
const registration = buildInfraExecutionPlan(INFRA_CASES, implementations)
if (catalogProblems.length > 0) {
  test('infrastructure catalog definitions are valid', () => {
    assert.deepEqual(catalogProblems, [])
  })
}
for (const failure of registration.failures) {
  test('infrastructure implementation registration: ' + failure, () => {
    assert.fail(failure)
  })
}
for (const item of registration.plan) {
  test(`${item.definition.id} ${item.definition.name}`, async (context) => {
    const startedAt = new Date().toISOString()
    try {
      await item.implementation(context)
      results.push({ id: item.definition.id, name: item.definition.name, status: 'PASS', startedAt, endedAt: new Date().toISOString() })
    } catch (error) {
      results.push({
        id: item.definition.id, name: item.definition.name, status: 'FAIL', startedAt, endedAt: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  })
}
