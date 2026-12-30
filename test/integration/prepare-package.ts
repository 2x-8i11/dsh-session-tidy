import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertCommitSha, assertSafeSegment, DSH_VERSION, EXPECTED_VERSION, PACKAGE_NAME, pathInside } from './environment.ts'
import type { CaseResult } from './evidence.ts'
import { writeEvidenceManifest, writeJsonFile, writeTextFile } from './evidence.ts'
import { runNpm, runProcess, type ProcessResult } from './process-utils.ts'
import {
  extractTarGz,
  REQUIRED_CANDIDATE_FILES,
  validateCandidateDirectory,
  validateCandidateFileList,
  validatePluginManifest,
  verifyCandidateHash,
  computeSha256,
} from './validation.ts'

interface Options {
  source: string
  out: string
  expectedSha: string
  expectedVersion: string
  workflowSha: string
  runId: string
  runAttempt: string
}

function parseOptions(argv: string[]): Options {
  const args = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg?.startsWith('--')) continue
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${arg}`)
    args.set(arg.slice(2), value)
    index += 1
  }
  const source = args.get('source')
  const out = args.get('out')
  if (!source || !out) throw new Error('usage: prepare-package.ts --source <dir> --out <dir> --expected-sha <sha> --expected-version 0.9.0 [--run-id id --run-attempt n --workflow-sha sha]')
  return {
    source: path.resolve(source),
    out: path.resolve(out),
    expectedSha: assertCommitSha(args.get('expected-sha'), 'candidate commit SHA'),
    expectedVersion: args.get('expected-version') ?? EXPECTED_VERSION,
    workflowSha: assertCommitSha(args.get('workflow-sha') ?? process.env.GITHUB_SHA ?? '', 'workflow commit SHA'),
    runId: assertSafeSegment(args.get('run-id') ?? process.env.GITHUB_RUN_ID ?? 'local', 'run id'),
    runAttempt: assertSafeSegment(args.get('run-attempt') ?? process.env.GITHUB_RUN_ATTEMPT ?? '1', 'run attempt'),
  }
}

function now(): string {
  return new Date().toISOString()
}

function makeCase(
  id: string, name: string, operation: string, expected: string, actual: string,
  status: CaseResult['status'], startedAt: string, exitCode: number | null = null,
  statusCode: number | null = null, evidence: string[] = [], error?: string,
): CaseResult {
  const result: CaseResult = {
    id, name, platform: 'package', startedAt, endedAt: now(), operation, expected, actual,
    status, exitCode, statusCode, evidence,
  }
  if (error) result.error = error
  return result
}

async function execute(
  logName: string, outDir: string, source: string, env: NodeJS.ProcessEnv,
  runner: () => Promise<ProcessResult>, metadata: string[],
): Promise<ProcessResult> {
  const startedAt = now()
  let result: ProcessResult
  try {
    result = await runner()
  } catch (error) {
    const actual = error instanceof Error ? error.message : String(error)
    writeTextFile(path.join(outDir, logName), [
      `startedAt=${startedAt}`, `endedAt=${now()}`, ...metadata, `exitCode=null`, `error=${actual}`,
    ].join('\n') + '\n')
    throw error
  }
  writeTextFile(path.join(outDir, logName), [
    `startedAt=${startedAt}`,
    `endedAt=${now()}`,
    ...metadata,
    `pid=${result.pid}`,
    `exitCode=${result.exitCode}`,
    `signal=${result.signal ?? ''}`,
    '--- stdout ---',
    result.stdout,
    '--- stderr ---',
    result.stderr,
  ].join('\n'))
  return result
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2))
  const expectedVersion = options.expectedVersion
  if (expectedVersion !== EXPECTED_VERSION) throw new Error(`expected version must be ${EXPECTED_VERSION}`)
  if (!fs.existsSync(options.source) || !fs.statSync(options.source).isDirectory()) {
    throw new Error(`candidate source directory is missing: ${options.source}`)
  }
  const sourceReal = fs.realpathSync.native(options.source)
  const sourceStat = fs.statSync(sourceReal)
  if (!sourceStat.isDirectory()) throw new Error('candidate source is not a directory')
  fs.mkdirSync(options.out, { recursive: true })
  const outReal = fs.realpathSync.native(options.out)
  if (pathInside(sourceReal, outReal)) throw new Error('candidate output directory must be outside the source checkout')
  if (fs.existsSync(path.join(outReal, 'candidate.tgz'))) throw new Error('refusing to overwrite an existing candidate.tgz')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    npm_config_cache: path.join(outReal, '..', 'npm-cache'),
    npm_config_update_notifier: 'false',
  }
  const cases: CaseResult[] = []
  let candidateSha = ''
  let currentBlockedReason = ''

  const push = (item: CaseResult) => cases.push(item)
  const blockRemaining = (reason: string) => {
    currentBlockedReason = reason
  }
  const finish = (): void => {
    const expectedCases: Array<[string, string]> = [
      ['A01', 'Git candidate commit matches the requested source SHA'],
      ['B01', 'clean source checkout'], ['B02', 'npm ci succeeds'], ['B03', 'npm run typecheck succeeds'],
      ['B04', 'npm run build:check and npm run check succeed'], ['B05', 'npm pack produces the candidate package'],
      ['B06', 'candidate metadata and required files are complete'], ['B07', 'development and sensitive files are excluded'],
    ]
    const present = new Set(cases.map((item) => item.id))
    const stamp = now()
    for (const [id, name] of expectedCases) {
      if (!present.has(id)) {
        cases.push(makeCase(id, name, 'not reached', 'PASS', currentBlockedReason || 'blocked by an earlier failed step', 'BLOCKED', stamp))
      }
    }
    const ordered = expectedCases.map(([id]) => cases.find((item) => item.id === id)).filter((item): item is CaseResult => Boolean(item))
    const overallStatus = ordered.every((item) => item.status === 'PASS') ? 'PASS' : 'FAIL'
    writeJsonFile(path.join(outReal, 'package-results.json'), {
      schema: 1,
      kind: 'package-results',
      platform: 'package',
      generatedAt: now(),
      overallStatus,
      sourceSha: options.expectedSha,
      candidateSha,
      version: expectedVersion,
      expectedDshVersion: DSH_VERSION,
      workflowSha: options.workflowSha,
      runId: options.runId,
      runAttempt: options.runAttempt,
      cases: ordered,
    })
    if (candidateSha && fs.existsSync(path.join(outReal, 'candidate.tgz'))) {
      const githubOutput = process.env.GITHUB_OUTPUT
      if (githubOutput) {
        fs.appendFileSync(githubOutput, `candidate_sha256=${candidateSha}\nsource_sha=${options.expectedSha}\ncandidate_version=${expectedVersion}\n`)
      }
    }
    writeEvidenceManifest(outReal)
    if (overallStatus !== 'PASS') process.exitCode = 1
  }

  try {
    // A01: verify the checkout commit before installing or running anything.
    const a01Started = now()
    let head = ''
    let headResult: ProcessResult | undefined
    try {
      headResult = await execute('git-head.log', outReal, sourceReal, env,
        () => runProcess('git', ['rev-parse', 'HEAD'], { cwd: sourceReal, env, allowNonZero: true, label: 'git rev-parse HEAD' }),
        ['cwd=' + sourceReal, 'command=git rev-parse HEAD'])
      head = headResult.stdout.trim()
    } catch (error) {
      head = error instanceof Error ? error.message : String(error)
    }
    const a01Pass = headResult?.exitCode === 0 && head === options.expectedSha
    push(makeCase('A01', 'Git candidate commit matches the requested source SHA',
      `git rev-parse HEAD in ${sourceReal}`, options.expectedSha, head,
      a01Pass ? 'PASS' : 'FAIL', a01Started, headResult?.exitCode ?? null, null, ['git-head.log']))
    writeTextFile(path.join(outReal, 'source-commit.txt'), options.expectedSha + '\n')
    if (!a01Pass) {
      blockRemaining(`candidate checkout HEAD ${JSON.stringify(head)} does not match requested SHA ${options.expectedSha}`)
      finish()
      return
    }

    // Validate source manifest before doing a potentially expensive install.
    let sourceManifest: unknown
    try {
      sourceManifest = JSON.parse(fs.readFileSync(path.join(sourceReal, 'package.json'), 'utf8'))
      validatePluginManifest(sourceManifest, { expectedVersion })
    } catch (error) {
      push(makeCase('B06', 'candidate metadata and required files are complete',
        'read and validate source package.json', `name=${PACKAGE_NAME} version=${expectedVersion}`,
        error instanceof Error ? error.message : String(error), 'FAIL', now(), null, null, ['package.json'])
      )
      blockRemaining('candidate package manifest validation failed before install')
      finish()
      return
    }

    // B01 initial cleanliness; finalized after every source-mutating command.
    const b01Started = now()
    const gitStatus = async (logName: string) => execute(logName, outReal, sourceReal, env,
      () => runProcess('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: sourceReal, env, allowNonZero: true, label: 'git status' }),
      ['cwd=' + sourceReal, 'command=git status --porcelain --untracked-files=all'])
    let initialStatus = await gitStatus('git-status-before.log')
    let finalStatus = initialStatus
    const recordB01 = (operation: string) => {
      const clean = initialStatus.exitCode === 0 && initialStatus.stdout.trim() === ''
        && finalStatus.exitCode === 0 && finalStatus.stdout.trim() === ''
      push(makeCase('B01', 'clean source checkout', operation, 'git status is empty before and after package preparation',
        clean ? 'clean' : `before=${JSON.stringify(initialStatus.stdout.trim())} after=${JSON.stringify(finalStatus.stdout.trim())}`,
        clean ? 'PASS' : 'FAIL', b01Started, finalStatus.exitCode, null, ['git-status-before.log', 'git-status-after.log']))
      return clean
    }

    const b02Started = now()
    const install = await execute('install.log', outReal, sourceReal, env,
      () => runNpm(['ci', '--no-audit', '--no-fund'], { cwd: sourceReal, env, allowNonZero: true, label: 'npm ci' }),
      ['cwd=' + sourceReal, 'command=npm ci --no-audit --no-fund'])
    const b02Pass = install.exitCode === 0
    push(makeCase('B02', 'npm ci succeeds', 'npm ci --no-audit --no-fund in candidate source', 'exit code 0',
      `exit code ${install.exitCode}`, b02Pass ? 'PASS' : 'FAIL', b02Started, install.exitCode, null, ['install.log']))
    if (!b02Pass) {
      blockRemaining('npm ci failed')
      recordB01('git status before and after failed npm ci')
      finish()
      return
    }

    const b03Started = now()
    const typecheck = await execute('typecheck.log', outReal, sourceReal, env,
      () => runNpm(['run', 'typecheck'], { cwd: sourceReal, env, allowNonZero: true, label: 'npm run typecheck' }),
      ['cwd=' + sourceReal, 'command=npm run typecheck'])
    const b03Pass = typecheck.exitCode === 0
    push(makeCase('B03', 'npm run typecheck succeeds', 'npm run typecheck in candidate source', 'exit code 0',
      `exit code ${typecheck.exitCode}`, b03Pass ? 'PASS' : 'FAIL', b03Started, typecheck.exitCode, null, ['typecheck.log']))
    if (!b03Pass) {
      blockRemaining('npm run typecheck failed')
      finalStatus = await gitStatus('git-status-after.log')
      recordB01('git status before and after typecheck')
      finish()
      return
    }

    const b04Started = now()
    const buildCheck = await execute('build-check.log', outReal, sourceReal, env,
      () => runNpm(['run', 'build:check'], { cwd: sourceReal, env, allowNonZero: true, label: 'npm run build:check' }),
      ['cwd=' + sourceReal, 'command=npm run build:check'])
    const check = await execute('check.log', outReal, sourceReal, env,
      () => runNpm(['run', 'check'], { cwd: sourceReal, env, allowNonZero: true, label: 'npm run check' }),
      ['cwd=' + sourceReal, 'command=npm run check'])
    const b04Pass = buildCheck.exitCode === 0 && check.exitCode === 0
    push(makeCase('B04', 'npm run build:check and npm run check succeed',
      'npm run build:check && npm run check', 'both exit code 0',
      `build:check=${buildCheck.exitCode}, check=${check.exitCode}`, b04Pass ? 'PASS' : 'FAIL',
      b04Started, b04Pass ? 0 : (buildCheck.exitCode !== 0 ? buildCheck.exitCode : check.exitCode),
      null, ['build-check.log', 'check.log']))
    if (!b04Pass) {
      blockRemaining('build:check or check failed')
      finalStatus = await gitStatus('git-status-after.log')
      recordB01('git status before and after client checks')
      finish()
      return
    }

    // B05: actual npm pack (never --dry-run), with the tarball written outside the source tree.
    const b05Started = now()
    const packStarted = Date.now()
    const pack = await execute('npm-pack.log', outReal, sourceReal, env,
      () => runNpm(['pack', '--json', '--pack-destination', outReal], { cwd: sourceReal, env, allowNonZero: true, label: 'npm pack' }),
      ['cwd=' + sourceReal, `command=npm pack --json --pack-destination ${outReal}`])
    let packJson: unknown
    try {
      packJson = JSON.parse(pack.stdout)
    } catch {
      const start = pack.stdout.indexOf('[')
      const end = pack.stdout.lastIndexOf(']')
      if (start >= 0 && end > start) {
        try { packJson = JSON.parse(pack.stdout.slice(start, end + 1)) } catch { packJson = undefined }
      }
    }
    if (packJson !== undefined) writeJsonFile(path.join(outReal, 'npm-pack.json'), packJson)
    else writeJsonFile(path.join(outReal, 'npm-pack.json'), { parseError: true, stdout: pack.stdout, stderr: pack.stderr })
    const packEntry = Array.isArray(packJson) && packJson.length > 0 && packJson[0] && typeof packJson[0] === 'object'
      ? packJson[0] as Record<string, unknown> : undefined
    const packedFile = typeof packEntry?.filename === 'string' ? path.join(outReal, path.basename(packEntry.filename)) : ''
    let b05Pass = false
    try {
      if (pack.exitCode !== 0 || !packEntry || !packedFile || !fs.existsSync(packedFile)) {
        throw new Error(`npm pack did not produce a readable tarball (exit ${pack.exitCode})`)
      }
      if (packEntry.name !== PACKAGE_NAME || packEntry.version !== expectedVersion) {
        throw new Error(`npm pack metadata means ${String(packEntry.name)}@${String(packEntry.version)} instead of ${PACKAGE_NAME}@${expectedVersion}`)
      }
      const candidateFile = path.join(outReal, 'candidate.tgz')
      fs.renameSync(packedFile, candidateFile)
      candidateSha = computeSha256(candidateFile)
      fs.writeFileSync(path.join(outReal, 'candidate.sha256'), candidateSha + '\n', 'utf8')
      b05Pass = true
    } catch (error) {
      writeTextFile(path.join(outReal, 'pack-error.log'), error instanceof Error ? error.message : String(error))
    }
    push(makeCase('B05', 'npm pack produces the candidate package', 'npm pack --json --pack-destination <artifact-outside-source>',
      'actual tarball exists with package metadata', b05Pass ? `candidate.tgz sha256=${candidateSha}` : 'no valid candidate.tgz',
      b05Pass ? 'PASS' : 'FAIL', b05Started, pack.exitCode, null,
      b05Pass ? ['install.log', 'npm-pack.json', 'candidate.tgz', 'candidate.sha256'] : ['npm-pack.log']))
    finalStatus = await gitStatus('git-status-after.log')
    if (!b05Pass) {
      blockRemaining('npm pack failed to produce a valid candidate tarball')
      recordB01('git status after package preparation')
      finish()
      return
    }
    if (packEntry && Array.isArray(packEntry.files)) {
      const fileList = packEntry.files.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
        .map((entry) => String(entry.path ?? '')).filter((value) => value !== '')
      writeTextFile(path.join(outReal, 'package-files.txt'), fileList.join('\n') + '\n')
    }

    // Extract and validate the actual tarball, not the source directory.
    const extractRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-tidy-candidate-'))
    let validationError = ''
    let extractedFiles: Array<{ path: string; size: number }> = []
    try {
      extractedFiles = extractTarGz(path.join(outReal, 'candidate.tgz'), extractRoot)
      validateCandidateDirectory(extractRoot, { expectedVersion })
      const manifest = JSON.parse(fs.readFileSync(path.join(extractRoot, 'package.json'), 'utf8')) as Record<string, unknown>
      writeJsonFile(path.join(outReal, 'package-metadata.json'), {
        schema: 1,
        kind: 'package-metadata',
        manifest,
        candidateSha,
        sourceSha: options.expectedSha,
        workflowSha: options.workflowSha,
        runId: options.runId,
        runAttempt: options.runAttempt,
        files: extractedFiles,
        fileCount: extractedFiles.length,
        requiredFiles: [...REQUIRED_CANDIDATE_FILES],
      })
      writeTextFile(path.join(outReal, 'package-files.txt'), extractedFiles.map((file) => file.path).join('\n') + '\n')
    } catch (error) {
      validationError = error instanceof Error ? error.message : String(error)
      writeTextFile(path.join(outReal, 'candidate-validation-error.log'), validationError + '\n')
    } finally {
      fs.rmSync(extractRoot, { recursive: true, force: true })
    }
    const b06Pass = validationError === ''
    push(makeCase('B06', 'candidate metadata and required files are complete',
      'extract candidate.tgz and validate manifest, required files, exports and locales',
      `package ${PACKAGE_NAME}@${expectedVersion} with all host, client and metadata files`,
      b06Pass ? `${extractedFiles.length} files validated` : validationError,
      b06Pass ? 'PASS' : 'FAIL', now(), 0, null, ['npm-pack.json', 'package-metadata.json', 'package-files.txt', 'candidate.tgz']))
    // B07 is intentionally computed from the actual archive path list.
    const b07Started = now()
    let b07Pass = b06Pass
    let b07Actual = b06Pass ? 'no forbidden development or credential files' : validationError
    try {
      const archiveFiles = extractTarGz(path.join(outReal, 'candidate.tgz'), path.join(extractRoot, 'b07'))
      validateCandidateFileList(archiveFiles.map((file) => file.path))
      fs.rmSync(extractRoot, { recursive: true, force: true })
    } catch (error) {
      b07Pass = false
      b07Actual = error instanceof Error ? error.message : String(error)
      // Preserve a deterministic archive derived file list for diagnosis without hiding it.
      writeTextFile(path.join(outReal, 'candidate-packaging-error.log'), b07Actual + '\n')
    }
    push(makeCase('B07', 'development and sensitive files are excluded',
      'validate every entry in candidate.tgz against the release allowlist',
      'no node_modules, test, .github, AGENTS, tsconfig or credential files',
      b07Actual, b07Pass ? 'PASS' : 'FAIL', b07Started, 0, null, ['package-files.txt', 'npm-pack.json']))
    const clean = recordB01('git status before and after package preparation')
    if (!b06Pass || !b07Pass || !clean) {
      blockRemaining('candidate validation or clean-checkout verification failed')
    }
    // Ensure an old extraction root cannot leak into later runs.
    fs.rmSync(extractRoot, { recursive: true, force: true })
    finish()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    writeTextFile(path.join(outReal, 'prepare-package-error.log'), reason + '\n')
    blockRemaining(reason)
    finish()
  }
}

const entered = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entered === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  })
}
