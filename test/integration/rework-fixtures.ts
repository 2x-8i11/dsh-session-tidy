import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { DSH_VERSION, EXPECTED_VERSION, PACKAGE_NAME } from './environment.ts'
import { writeEvidenceManifest, writeJsonFile } from './evidence.ts'
import { INFRA_CASES, INFRA_SCENARIOS } from './infra-cases.ts'
import { REQUIRED_PLATFORM_COMMON_CASES } from './summarize.ts'
import { REQUIRED_CANDIDATE_FILES, computeSha256 } from './validation.ts'

export interface SummaryFixtureOptions {
  runId?: string
  runAttempt?: string
  workflowSha?: string
  sourceSha?: string
  dshVersion?: string
}

export interface SummaryFixture {
  root: string
  infraDir: string
  packageDir: string
  windowsDir: string
  linuxDir: string
  runId: string
  runAttempt: string
  workflowSha: string
  sourceSha: string
  candidateSha: string
  refreshManifest: (directory: string) => void
  cleanup: () => void
}

export const FIXTURE_RUN_ID = '1234567890'
export const FIXTURE_RUN_ATTEMPT = '1'
export const FIXTURE_WORKFLOW_SHA = 'b'.repeat(40)
export const FIXTURE_SOURCE_SHA = 'c'.repeat(40)

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let value = n
    for (let k = 0; k < 8; k += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[n] = value >>> 0
  }
  return table
})()

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const name = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0)
  return Buffer.concat([length, name, data, crc])
}

export function makeValidPng(width = 2, height = 2): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  const row = Buffer.alloc(1 + width * 4)
  const scanlines = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(scanlines)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function tarHeader(relative: string, size: number): Buffer {
  const header = Buffer.alloc(512)
  header.write(relative, 0, 100, 'utf8')
  header.write('0000644\0', 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
  header.write('00000000000\0', 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = '0'.charCodeAt(0)
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  return header
}

export function makeTarGz(entries: Readonly<Record<string, string | Buffer>>): Buffer {
  const chunks: Buffer[] = []
  for (const [relative, value] of Object.entries(entries)) {
    const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
    chunks.push(tarHeader(relative, data.length), data)
    const padding = (512 - (data.length % 512)) % 512
    if (padding > 0) chunks.push(Buffer.alloc(padding))
  }
  chunks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(chunks))
}

export function writeFixtureFile(root: string, relative: string, content: string | Buffer): void {
  const target = path.join(root, ...relative.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content)
}

export function makeCandidateEntries(): Record<string, string> {
  const manifest = {
    name: PACKAGE_NAME,
    version: EXPECTED_VERSION,
    type: 'module',
    main: 'src/index.js',
    exports: { '.': './src/index.js', './client': './dist/client.js', './package.json': './package.json' },
    engines: { dsh: '>=0.4.0-rc.1 <0.5.0', node: '^24.22.3 || >=26.13.1' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { platform: 'web' } },
  }
  const entries: Record<string, string> = {
    'package.json': JSON.stringify(manifest, null, 2) + '\n',
    'dist/client.js': 'window.__ModuleLoader__.load({ id: "' + PACKAGE_NAME + '", factory: () => ({}) });\n',
    'cordis.patch.yml': "- insert:\n    - id: session-tidy\n      name: '" + PACKAGE_NAME + "'\n",
    'locale/zh.json': JSON.stringify({ meta: { title: '会话清扫', description: 'fixture' } }) + '\n',
    'locale/en.json': JSON.stringify({ meta: { title: 'Session tidy', description: 'fixture' } }) + '\n',
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n',
    'LICENSE': 'MIT\n',
    'THIRD_PARTY_NOTICES.md': 'fixture\n',
  }
  for (const file of REQUIRED_CANDIDATE_FILES) {
    if (!(file in entries)) entries[file] = file.endsWith('.ts') ? 'export {}\n' : 'export {}\n'
  }
  return entries
}

function platformCases(platform: 'windows' | 'linux', includeD06D07 = true) {
  const common = includeD06D07
    ? [...REQUIRED_PLATFORM_COMMON_CASES]
    : REQUIRED_PLATFORM_COMMON_CASES.filter((id) => id !== 'D06' && id !== 'D07')
  return [platform === 'windows' ? 'A02' : 'A03', ...common].map((id) => ({
    id,
    name: `fixture ${id}`,
    platform,
    startedAt: '2026-12-29T00:00:00.000Z',
    endedAt: '2026-12-29T00:00:00.010Z',
    operation: `fixture operation ${id}`,
    expected: 'fixture pass',
    actual: 'fixture pass',
    status: 'PASS',
    exitCode: 0,
    statusCode: 200,
    evidence: ['startup.log'],
  }))
}

function baseMetadata(options: Required<Pick<SummaryFixtureOptions, 'runId' | 'runAttempt' | 'workflowSha' | 'sourceSha'>>) {
  return {
    runId: options.runId,
    runAttempt: options.runAttempt,
    workflowSha: options.workflowSha,
    candidateSourceSha: options.sourceSha,
  }
}

/**
 * Construct one complete, internally consistent two-platform fixture for
 * exercising the real summarize.ts CLI. Every invalid-summary test starts
 * from this positive sample and mutates one fact.
 */
export function createSummaryFixture(options: SummaryFixtureOptions = {}): SummaryFixture {
  const runId = options.runId ?? FIXTURE_RUN_ID
  const runAttempt = options.runAttempt ?? FIXTURE_RUN_ATTEMPT
  const workflowSha = options.workflowSha ?? FIXTURE_WORKFLOW_SHA
  const sourceSha = options.sourceSha ?? FIXTURE_SOURCE_SHA
  const dshVersion = options.dshVersion ?? DSH_VERSION
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-summary-fixture-'))
  const infraDir = path.join(root, 'infrastructure-test-evidence')
  const packageDir = path.join(root, 'candidate-package')
  const windowsDir = path.join(root, 'windows-dsh-evidence')
  const linuxDir = path.join(root, 'linux-dsh-evidence')
  for (const directory of [infraDir, packageDir, windowsDir, linuxDir]) fs.mkdirSync(directory, { recursive: true })
  const meta = baseMetadata({ runId, runAttempt, workflowSha, sourceSha })

  const infra = {
    schema: 1,
    kind: 'infrastructure-results',
    generatedAt: '2026-12-29T00:00:00.000Z',
    ...meta,
    overallStatus: 'PASS',
    cases: INFRA_CASES.map((item) => ({ id: item.id, name: item.name, status: 'PASS' })),
    scenarios: INFRA_SCENARIOS.map((item) => ({ id: item.id, group: item.group, name: item.name, status: 'PASS' })),
  }
  writeJsonFile(path.join(infraDir, 'infrastructure-results.json'), infra)
  writeFixtureFile(infraDir, 'environment.txt', [
    `workflow_sha=${workflowSha}`, `plugin_sha=${sourceSha}`, `run_id=${runId}`, `run_attempt=${runAttempt}`,
    'node=v24.22.3', 'npm=11.0.0', 'platform=Linux', 'node_platform=linux', 'runner_os=Linux', 'arch=x64',
    `expected_version=${EXPECTED_VERSION}`, `expected_dsh_version=${dshVersion}`, '',
  ].join('\n'))
  writeFixtureFile(infraDir, 'typecheck.log', '> tsc --project tsconfig.json\n\nexitCode=0\n')
  writeFixtureFile(infraDir, 'infrastructure-test.log', `${INFRA_CASES.length} top-level cases; ${INFRA_SCENARIOS.length} scenarios\nfail 0\nexitCode=0\n`)
  writeEvidenceManifest(infraDir)

  const entries = makeCandidateEntries()
  const tgz = makeTarGz(entries)
  const candidateSha = createHash('sha256').update(tgz).digest('hex')
  writeFixtureFile(packageDir, 'candidate.tgz', tgz)
  writeFixtureFile(packageDir, 'candidate.sha256', candidateSha + '\n')
  writeFixtureFile(packageDir, 'source-commit.txt', sourceSha + '\n')
  const manifest = JSON.parse(entries['package.json'] ?? '{}') as Record<string, unknown>
  const packageFiles = Object.keys(entries).sort()
  writeJsonFile(path.join(packageDir, 'package-metadata.json'), {
    schema: 1, kind: 'package-metadata',
    manifest, candidateSha, sourceSha, workflowSha, runId, runAttempt,
    files: packageFiles.map((relative) => ({ path: relative, size: Buffer.byteLength(entries[relative] ?? '') })),
    fileCount: packageFiles.length, requiredFiles: [...REQUIRED_CANDIDATE_FILES],
  })
  writeJsonFile(path.join(packageDir, 'npm-pack.json'), [{
    filename: 'candidate.tgz', name: PACKAGE_NAME, version: EXPECTED_VERSION,
    files: packageFiles.map((relative) => ({ path: relative, size: Buffer.byteLength(entries[relative] ?? '') })),
  }])
  writeFixtureFile(packageDir, 'package-files.txt', packageFiles.join('\n') + '\n')
  for (const log of ['typecheck.log', 'build-check.log', 'check.log', 'install.log', 'npm-pack.log', 'git-head.log']) {
    writeFixtureFile(packageDir, log, `fixture ${log}\nexitCode=0\n`)
  }
  writeJsonFile(path.join(packageDir, 'package-results.json'), {
    schema: 1,
    kind: 'package-results',
    platform: 'package',
    generatedAt: '2026-12-29T00:00:00.000Z',
    workflowSha,
    runId,
    runAttempt,
    sourceSha,
    candidateSha,
    version: EXPECTED_VERSION,
    expectedDshVersion: dshVersion,
    overallStatus: 'PASS',
    cases: ['A01', 'B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07'].map((id) => ({
      id, name: `fixture ${id}`, platform: 'package', status: 'PASS',
    })),
  })
  writeEvidenceManifest(packageDir)

  for (const platform of ['windows', 'linux'] as const) {
    const directory = platform === 'windows' ? windowsDir : linuxDir
    const processPlatform = platform === 'windows' ? 'win32' : 'linux'
    const runnerOs = platform === 'windows' ? 'Windows' : 'Linux'
    const platformMetadata = {
      schema: 1,
      kind: 'platform-evidence',
      generatedAt: '2026-12-29T00:00:00.000Z',
      runMode: runId === 'local' ? 'local' : 'github-actions',
      ...meta,
      candidateSha256: candidateSha,
      packageName: PACKAGE_NAME,
      packageVersion: EXPECTED_VERSION,
      dshVersion,
      platform,
      processPlatform,
      observerPlatform: processPlatform,
      runnerOs,
      arch: 'x64',
      nodeVersion: 'v24.22.3',
      npmVersion: '11.0.0',
      osRelease: platform === 'windows' ? '10.0.26100' : '6.0.0',
      osVersion: platform === 'windows' ? 'Windows Server 2025' : 'Linux',
      isolatedRoot: `C:/temp/fixture-${platform}`,
      dshHome: `C:/temp/fixture-${platform}/dsh-home`,
      profileDir: `C:/temp/fixture-${platform}/dsh-home/profiles/web`,
      workspace: `C:/temp/fixture-${platform}/workspace`,
      home: `C:/temp/fixture-${platform}/home`,
      documents: `C:/temp/fixture-${platform}/documents`,
      browserTempRoot: `C:/temp/fixture-${platform}/browser-data`,
      firstPid: 1000, firstPort: 50001, firstReadyAt: '2026-12-29T00:00:00.000Z',
      coldPid: 1001, coldPort: 50002, coldReadyAt: '2026-12-29T00:00:01.000Z',
    }
    writeJsonFile(path.join(directory, 'environment.json'), platformMetadata)
    writeJsonFile(path.join(directory, 'results.json'), {
      schema: 1,
      kind: 'platform-results',
      generatedAt: '2026-12-29T00:00:00.000Z',
      ...meta,
      candidateSha256: candidateSha,
      packageVersion: EXPECTED_VERSION,
      dshVersion,
      platform,
      overallStatus: 'PASS',
      cases: platformCases(platform),
    })
    for (const file of ['isolation-check.log', 'install.log', 'startup.log', 'plugin-registration.log',
      'browser-console.log', 'restart.log', 'cleanup.log', 'candidate-verification.log']) {
      writeFixtureFile(directory, file, `fixture ${platform} ${file}\n${JSON.stringify({
        runId, runAttempt, workflowSha, sourceSha, candidateSha, platform, processPlatform,
      })}\nexitCode=0\n`)
    }
    writeJsonFile(path.join(directory, 'http-results.json'), {
      schema: 1,
      kind: 'http-results',
      ...meta,
      candidateSha256: candidateSha,
      platform,
      processPlatform,
      firstRun: {
        retention: { policy: { maxDays: 30, maxBytes: 1073741824 } },
        lateRetention: {
          meta: { status: 200, contentType: 'application/json' },
          data: {
            policy: { maxDays: 30, maxBytes: 1073741824 },
            defaults: { maxDays: 30, maxBytes: 1073741824 },
            trash: { available: true, batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0, eligibleBatches: 0, eligibleBytes: 0 },
            file: 'config.json',
            sweep: null,
          },
        },
      },
      coldStart: { retention: { policy: { maxDays: 30, maxBytes: 1073741824 } } },
    })
    writeJsonFile(path.join(directory, 'synthetic-session.json'), {
      schema: 1,
      kind: 'synthetic-session',
      ...meta,
      candidateSha256: candidateSha,
      platform,
      sessionId: `session-fixture-${platform}`,
      method: 'synthetic fixture for summary validation',
      file: `sessions/session-fixture-${platform}.jsonl`,
      reason: 'fixture only',
      priorEvents: 1,
      appendedEvents: ['turn/start', 'turn/end'],
      cacheEntriesRemoved: [],
    })
    writeJsonFile(path.join(directory, 'isolation-facts.json'), {
      schema: 1,
      kind: 'isolation-facts',
      isolatedRoot: `C:/temp/fixture-${platform}`,
      childDshHome: `C:/temp/fixture-${platform}/dsh-home`,
      childDshHomeMatchesIsolated: true,
      childHomeMatchesIsolated: true,
      firstObserverPresent: true,
      coldObserverPresent: true,
      firstObserverProfileHomeMatches: true,
      firstObserverProfileDirMatches: true,
      coldObserverProfileHomeMatches: true,
      coldObserverProfileDirMatches: true,
      firstObserverCwdMatches: true,
      coldObserverCwdMatches: true,
      firstObserverPlatform: processPlatform,
      coldObserverPlatform: processPlatform,
      runnerPlatform: processPlatform,
      observerPlatformsMatchRunner: true,
      dshHomeInsideRoot: true,
      profileInsideRoot: true,
      workspaceInsideRoot: true,
      documentsInsideRoot: true,
      browserDataInsideRoot: true,
      tempInsideRoot: true,
      patchInsideRoot: true,
      credentialKeyCount: 0,
      credentialKeysPassed: true,
      protectedDshHomesChecked: 1,
      overlappingProtectedDshHomes: [],
      noProtectedDshHomeOverlap: true,
    })
    writeFixtureFile(directory, 'cold-startup.log', [
      'startupLogSchema=1',
      `pid=1001`,
      `port=50002`,
      '--- observation=initial at=2026-12-29T00:00:01.000Z elapsedMs=0 pid=1001 port=50002 ---',
      'dsh web: http://127.0.0.1:50002/?token=[REDACTED]',
      '--- end observation=initial ---',
      '--- observation=post-stop at=2026-12-29T00:00:02.000Z elapsedMs=1000 pid=1001 port=50002 ---',
      'exitCode=0 signal=null',
      '--- end observation=post-stop ---',
      '',
    ].join('\n'))
    for (const screenshot of ['settings.png', 'analysis.png', 'trash.png']) {
      writeFixtureFile(directory, `screenshots/${screenshot}`, makeValidPng(4, 4))
    }
    writeEvidenceManifest(directory)
  }

  return {
    root, infraDir, packageDir, windowsDir, linuxDir,
    runId, runAttempt, workflowSha, sourceSha, candidateSha,
    refreshManifest: (directory: string) => writeEvidenceManifest(directory),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

export function rewriteJson(file: string, mutate: (value: Record<string, any>) => void): void {
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>
  mutate(value)
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

export function copyDirectory(source: string, target: string): void {
  fs.cpSync(source, target, { recursive: true })
  for (const file of fs.readdirSync(target)) {
    if (file === 'evidence-sha256.csv') fs.rmSync(path.join(target, file), { force: true })
  }
}

export function summaryTrustedArgs(
  fixture: Pick<SummaryFixture, 'root' | 'runId' | 'runAttempt' | 'workflowSha' | 'sourceSha' | 'candidateSha'>,
  outDir: string,
  expectedDshVersion = DSH_VERSION,
): string[] {
  return [
    '--artifacts-dir', fixture.root,
    '--out-dir', outDir,
    '--workflow-sha', fixture.workflowSha,
    '--run-id', fixture.runId,
    '--run-attempt', fixture.runAttempt,
    '--source-sha', fixture.sourceSha,
    '--package-output-source-sha', fixture.sourceSha,
    '--package-output-candidate-sha256', fixture.candidateSha,
    '--expected-version', EXPECTED_VERSION,
    '--expected-dsh-version', expectedDshVersion,
  ]
}

export function candidateShaOfFile(file: string): string {
  return computeSha256(file)
}

export function makeRealShapedWindowsResults(): Record<string, unknown> {
  return {
    schema: 1,
    kind: 'platform-results',
    runId: 'local',
    runAttempt: '1',
    workflowSha: FIXTURE_WORKFLOW_SHA,
    candidateSourceSha: FIXTURE_SOURCE_SHA,
    candidateSha256: 'f7fed9f71b16f0a297b184d8a3515f6ba7ad73c572333d3785b505caf2211eef',
    packageVersion: EXPECTED_VERSION,
    dshVersion: DSH_VERSION,
    platform: 'windows',
    generatedAt: '2026-12-29T14:57:38.823Z',
    overallStatus: 'PASS',
    cases: platformCases('windows', false).map((item) => item.id === 'A05'
      ? { ...item, actual: 'pid=37320 port=52017 loopback=true isolatedHome=true credentialKeyCount=0' }
      : item),
  }
}

export function makeLegacyOverRedactedIsolationFacts(): Record<string, unknown> {
  return {
    schema: 1,
    kind: 'isolation-facts',
    isolatedRoot: 'C:\\temp\\fixture-windows',
    childDshHome: 'C:\\temp\\fixture-windows\\dsh-home',
    childDshHomeMatchesIsolated: true,
    childHomeMatchesIsolated: true,
    firstObserverPresent: true,
    coldObserverPresent: true,
    firstObserverProfileHomeMatches: true,
    firstObserverProfileDirMatches: true,
    coldObserverProfileHomeMatches: true,
    coldObserverProfileDirMatches: true,
    firstObserverCwdMatches: true,
    coldObserverCwdMatches: true,
    firstObserverPlatform: 'win32',
    coldObserverPlatform: 'win32',
    runnerPlatform: 'win32',
    observerPlatformsMatchRunner: true,
    dshHomeInsideRoot: true,
    profileInsideRoot: true,
    workspaceInsideRoot: true,
    documentsInsideRoot: true,
    browserDataInsideRoot: true,
    tempInsideRoot: true,
    patchInsideRoot: true,
    credentialKeys: '[REDACTED]',
    credentialKeysPassed: '[REDACTED]',
    protectedDshHomesChecked: 1,
    overlappingProtectedDshHomes: [],
    noProtectedDshHomeOverlap: true,
  }
}
