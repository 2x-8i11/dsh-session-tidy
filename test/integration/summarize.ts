import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { DSH_VERSION, EXPECTED_VERSION, PACKAGE_NAME } from './environment.ts'
import { EXPECTED_ACTIONS_ARCH, VALID_NODE_ARCHES } from './environment-record.ts'
import { validateEvidenceJson } from './evidence-json.ts'
import { verifyEvidenceManifest, writeEvidenceManifest } from './evidence.ts'
import {
  INFRA_CASES,
  INFRA_SCENARIOS,
  REQUIRED_INFRA_CASES,
  REQUIRED_SCENARIO_CASES,
} from './infra-cases.ts'
import { validatePngFile } from './png.ts'
import { findResidualSecrets } from './sanitize.ts'
import {
  REQUIRED_CANDIDATE_FILES,
  computeSha256,
  readTarGzEntries,
  validateCandidateFileList,
  validatePluginManifest,
} from './validation.ts'

export const REQUIRED_PACKAGE_CASES = ['A01', 'B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07']
export const REQUIRED_PLATFORM_COMMON_CASES = [
  'A04', 'A05',
  ...Array.from({ length: 8 }, (_, index) => 'C' + String(index + 1).padStart(2, '0')),
  ...Array.from({ length: 7 }, (_, index) => 'D' + String(index + 1).padStart(2, '0')),
  'E01', 'E02', 'E03', 'F01', 'F02', 'F03',
]
export const REQUIRED_PLATFORM_EVIDENCE = [
  'environment.json', 'isolation-check.log', 'install.log', 'startup.log', 'plugin-registration.log',
  'http-results.json', 'browser-console.log', 'restart.log', 'cleanup.log', 'candidate-verification.log',
  'synthetic-session.json', 'results.json', 'isolation-facts.json', 'cold-startup.log',
  'screenshots/settings.png', 'screenshots/analysis.png', 'screenshots/trash.png', 'evidence-sha256.csv',
]
export const REQUIRED_INFRASTRUCTURE_EVIDENCE = [
  'infrastructure-results.json', 'infrastructure-test.log', 'typecheck.log', 'environment.txt', 'evidence-sha256.csv',
]
export const REQUIRED_PACKAGE_EVIDENCE = [
  'candidate.tgz', 'candidate.sha256', 'source-commit.txt', 'package-metadata.json', 'npm-pack.json',
  'package-files.txt', 'typecheck.log', 'build-check.log', 'check.log', 'install.log', 'npm-pack.log',
  'package-results.json', 'evidence-sha256.csv',
]

const ARTIFACT_DIRECTORY_NAMES = {
  infrastructure: 'infrastructure-test-evidence',
  package: 'candidate-package',
  windows: 'windows-dsh-evidence',
  linux: 'linux-dsh-evidence',
} as const

const SHA256_RE = /^[0-9a-f]{64}$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const RUN_ATTEMPT_RE = /^[1-9]\d{0,3}$/

export interface SummaryCase {
  id: string
  name?: string
  platform?: string
  status: string
}

export interface SummaryInput {
  jobResults: { infrastructure: string; package: string; windows: string; linux: string }
  infraCases: readonly SummaryCase[]
  packageCases: readonly SummaryCase[]
  platformCases: { windows: readonly SummaryCase[]; linux: readonly SummaryCase[] }
  scenarioCases?: readonly SummaryCase[]
  candidateSha: string
  platformCandidateShas: { windows: string; linux: string }
  dshVersions: { windows: string; linux: string }
  packageVersion: string
  expectedDshVersion?: string
  expectedPackageVersion?: string
}

export interface SummaryEvaluation {
  ok: boolean
  failures: string[]
  computed: { B08: { id: string; name: string; status: 'PASS' | 'FAIL'; expected: string; actualWindows: string; actualLinux: string } }
}

function requiredPlatformCases(platform: 'windows' | 'linux'): string[] {
  return [platform === 'windows' ? 'A02' : 'A03', ...REQUIRED_PLATFORM_COMMON_CASES]
}

function checkCaseList(
  label: string,
  cases: readonly SummaryCase[],
  required: readonly string[],
  failures: string[],
  platform?: string,
  requirePlatform = false,
): void {
  const seen = new Set<string>()
  const requiredSet = new Set(required)
  for (const item of cases) {
    if (!item || typeof item.id !== 'string' || item.id === '') {
      failures.push(`${label}: case without an id`)
      continue
    }
    if (seen.has(item.id)) failures.push(`${label}: duplicate case result ${item.id}`)
    seen.add(item.id)
    if (!requiredSet.has(item.id)) failures.push(`${label}: unknown or wrong-platform case ${item.id}`)
    if (platform) {
      if (requirePlatform && item.platform !== platform) {
        failures.push(`${label}: case ${item.id} platform is ${JSON.stringify(item.platform)}, expected ${platform}`)
      } else if (item.platform !== undefined && item.platform !== platform) {
        failures.push(`${label}: case ${item.id} belongs to ${item.platform}, not ${platform}`)
      }
    }
    if (item.status !== 'PASS') failures.push(`${label}: case ${item.id} is ${item.status || 'missing status'}`)
  }
  for (const id of required) {
    if (!seen.has(id)) failures.push(`${label}: required case result ${id} is missing`)
  }
}

export function evaluateSummary(input: SummaryInput): SummaryEvaluation {
  const failures: string[] = []
  const expectedDshVersion = input.expectedDshVersion ?? DSH_VERSION
  const expectedPackageVersion = input.expectedPackageVersion ?? EXPECTED_VERSION

  for (const name of ['infrastructure', 'package', 'windows', 'linux'] as const) {
    if (input.jobResults[name] !== 'success') {
      failures.push(`job ${name} result is ${JSON.stringify(input.jobResults[name])}, expected "success"`)
    }
  }
  checkCaseList('infrastructure', input.infraCases, REQUIRED_INFRA_CASES, failures)
  if (input.scenarioCases !== undefined) {
    checkCaseList('infrastructure scenarios', input.scenarioCases, REQUIRED_SCENARIO_CASES, failures)
  }
  checkCaseList('package', input.packageCases, REQUIRED_PACKAGE_CASES, failures, 'package')
  checkCaseList('windows', input.platformCases.windows, requiredPlatformCases('windows'), failures, 'windows')
  checkCaseList('linux', input.platformCases.linux, requiredPlatformCases('linux'), failures, 'linux')

  if (input.packageVersion !== expectedPackageVersion) {
    failures.push(`package version mismatch: expected ${expectedPackageVersion}, got ${input.packageVersion}`)
  }
  if (!SHA256_RE.test(input.candidateSha)) {
    failures.push('trusted candidate SHA-256 is missing or malformed')
  }
  for (const platform of ['windows', 'linux'] as const) {
    const actual = input.platformCandidateShas[platform]
    if (!SHA256_RE.test(actual)) failures.push(`${platform} candidate SHA-256 is missing or malformed`)
    else if (actual !== input.candidateSha) {
      failures.push(`B08 candidate hash mismatch on ${platform}: expected ${input.candidateSha}, got ${actual}`)
    }
  }
  if (input.platformCandidateShas.windows !== input.platformCandidateShas.linux) {
    failures.push('B08 candidate hash mismatch between windows and linux')
  }
  for (const platform of ['windows', 'linux'] as const) {
    const actual = input.dshVersions[platform]
    if (actual !== expectedDshVersion) {
      failures.push(`DSH version mismatch on ${platform}: expected ${expectedDshVersion}, got ${actual}`)
    }
  }
  if (input.dshVersions.windows !== input.dshVersions.linux) {
    failures.push('DSH version mismatch between windows and linux')
  }
  if (!requiredPlatformCases('windows').includes('A02') || requiredPlatformCases('linux').includes('A02')) {
    failures.push('internal platform-case catalog is inconsistent')
  }

  const b08Pass = SHA256_RE.test(input.candidateSha)
    && input.platformCandidateShas.windows === input.candidateSha
    && input.platformCandidateShas.linux === input.candidateSha
  return {
    ok: failures.length === 0,
    failures,
    computed: {
      B08: {
        id: 'B08',
        name: 'Windows/Linux use the same candidate package and SHA-256',
        status: b08Pass ? 'PASS' : 'FAIL',
        expected: input.candidateSha,
        actualWindows: input.platformCandidateShas.windows,
        actualLinux: input.platformCandidateShas.linux,
      },
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJson(file: string, failures: string[], label: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(file)) {
    failures.push(`${label}: required JSON file is missing: ${path.basename(file)}`)
    return undefined
  }
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    failures.push(`${label}: ${path.basename(file)} must be a regular non-symlink file`)
    return undefined
  }
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(value)) {
      failures.push(`${label}: ${path.basename(file)} is not a JSON object`)
      return undefined
    }
    return value
  } catch (error) {
    failures.push(`${label}: invalid JSON in ${path.basename(file)} (${error instanceof Error ? error.message : String(error)})`)
    return undefined
  }
}

function readJsonValue(file: string, failures: string[], label: string): unknown {
  if (!fs.existsSync(file)) {
    failures.push(`${label}: required JSON file is missing: ${path.basename(file)}`)
    return undefined
  }
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    failures.push(`${label}: ${path.basename(file)} must be a regular non-symlink file`)
    return undefined
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
  } catch (error) {
    failures.push(`${label}: invalid JSON in ${path.basename(file)} (${error instanceof Error ? error.message : String(error)})`)
    return undefined
  }
}

function readText(file: string, failures: string[], label: string, minimumTrimmed = 1): string | undefined {
  if (!fs.existsSync(file)) {
    failures.push(`${label}: required file is missing: ${path.basename(file)}`)
    return undefined
  }
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    failures.push(`${label}: ${path.basename(file)} must be a regular non-symlink file`)
    return undefined
  }
  const text = fs.readFileSync(file, 'utf8')
  if (stat.size === 0 || text.trim().length < minimumTrimmed) {
    failures.push(`${label}: ${path.basename(file)} is empty or lacks meaningful content`)
    return undefined
  }
  return text
}

function checkResidualContent(text: string, label: string, failures: string[]): void {
  for (const finding of findResidualSecrets(text)) {
    failures.push(`${label}: staged/evidence content failed residual credential scan (${finding})`)
  }
}

function checkJsonSchema(fileName: string, value: unknown, label: string, failures: string[]): void {
  for (const error of validateEvidenceJson(fileName, value)) failures.push(`${label} ${fileName}: ${error}`)
}

function requireString(record: Record<string, unknown>, key: string, label: string, failures: string[]): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim() === '') {
    failures.push(`${label}: ${key} is missing or not a non-empty string`)
    return ''
  }
  return value
}

function requireExactString(record: Record<string, unknown>, key: string, expected: string, label: string, failures: string[]): string {
  const actual = requireString(record, key, label, failures)
  if (actual !== '' && actual !== expected) failures.push(`${label}: ${key} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
  return actual
}

function requireRunMetadata(
  record: Record<string, unknown>,
  label: string,
  expected: { runId: string; runAttempt: string; workflowSha: string },
  failures: string[],
): void {
  requireExactString(record, 'runId', expected.runId, label, failures)
  requireExactString(record, 'runAttempt', expected.runAttempt, label, failures)
  requireExactString(record, 'workflowSha', expected.workflowSha, label, failures)
}

function requireSourceMetadata(
  record: Record<string, unknown>,
  label: string,
  expected: { sourceSha: string; candidateSha?: string },
  failures: string[],
): void {
  requireExactString(record, 'candidateSourceSha', expected.sourceSha, label, failures)
  if (expected.candidateSha !== undefined) {
    requireExactString(record, 'candidateSha256', expected.candidateSha, label, failures)
  }
}

function requireScenarioGroupMetadata(
  record: Record<string, unknown>,
  label: string,
  expected: { runId: string; runAttempt: string; workflowSha: string; sourceSha: string; candidateSha: string; platform?: 'windows' | 'linux' },
  failures: string[],
): void {
  requireRunMetadata(record, label, expected, failures)
  requireSourceMetadata(record, label, expected, failures)
}

function parseEnvironmentText(text: string): Map<string, string> {
  const values = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const equals = trimmed.indexOf('=')
    if (equals <= 0) continue
    values.set(trimmed.slice(0, equals), trimmed.slice(equals + 1))
  }
  return values
}

function validateInfrastructureEvidence(
  directory: string,
  expected: { runId: string; runAttempt: string; workflowSha: string; sourceSha: string; packageVersion: string; dshVersion: string },
  failures: string[],
): Record<string, unknown> | undefined {
  const label = 'infrastructure'
  for (const failure of verifyEvidenceManifest(directory, REQUIRED_INFRASTRUCTURE_EVIDENCE)) {
    failures.push(`${label}: ${failure}`)
  }
  const results = readJson(path.join(directory, 'infrastructure-results.json'), failures, label)
  if (results) {
    checkJsonSchema('infrastructure-results.json', results, label, failures)
    requireExactString(results, 'kind', 'infrastructure-results', label, failures)
    requireRunMetadata(results, label, expected, failures)
    requireExactString(results, 'candidateSourceSha', expected.sourceSha, label, failures)
    requireExactString(results, 'overallStatus', 'PASS', label, failures)
    const cases = Array.isArray(results.cases)
      ? results.cases.filter(isRecord).map((item) => ({
        id: String(item.id ?? ''),
        name: typeof item.name === 'string' ? item.name : undefined,
        platform: typeof item.platform === 'string' ? item.platform : undefined,
        status: typeof item.status === 'string' ? item.status : '',
      }))
      : []
    checkCaseList(`${label} results`, cases, REQUIRED_INFRA_CASES, failures)
    const scenarios = Array.isArray(results.scenarios)
      ? results.scenarios.filter(isRecord).map((item) => ({
        id: String(item.id ?? ''),
        name: typeof item.name === 'string' ? item.name : undefined,
        platform: typeof item.platform === 'string' ? item.platform : undefined,
        status: typeof item.status === 'string' ? item.status : '',
      }))
      : []
    checkCaseList(`${label} scenarios`, scenarios, REQUIRED_SCENARIO_CASES, failures)
  }
  const envText = readText(path.join(directory, 'environment.txt'), failures, label, 20)
  if (envText) {
    const env = parseEnvironmentText(envText)
    for (const key of ['workflow_sha', 'plugin_sha', 'run_id', 'run_attempt', 'node', 'npm', 'platform',
      'node_platform', 'runner_os', 'arch',
      'expected_version', 'expected_dsh_version']) {
      if (!env.get(key)) failures.push(`${label}: environment.txt is missing ${key}`)
    }
    if (env.get('workflow_sha') && env.get('workflow_sha') !== expected.workflowSha) failures.push(`${label}: environment.txt workflow_sha does not match trusted workflow commit`)
    if (env.get('plugin_sha') && env.get('plugin_sha') !== expected.sourceSha) failures.push(`${label}: environment.txt plugin_sha does not match trusted candidate source commit`)
    if (env.get('run_id') && env.get('run_id') !== expected.runId) failures.push(`${label}: environment.txt run_id does not match trusted Run ID`)
    if (env.get('run_attempt') && env.get('run_attempt') !== expected.runAttempt) failures.push(`${label}: environment.txt run_attempt does not match trusted Run Attempt`)
    if (env.get('platform') && env.get('platform') !== 'Linux') failures.push(`${label}: environment.txt platform is ${String(env.get('platform'))}, expected Linux`)
    if (env.get('node_platform') && env.get('node_platform') !== 'linux') failures.push(`${label}: environment.txt node_platform is ${String(env.get('node_platform'))}, expected linux`)
    if (env.get('runner_os') && env.get('runner_os') !== 'Linux') failures.push(`${label}: environment.txt runner_os is ${String(env.get('runner_os'))}, expected Linux`)
    const arch = env.get('arch')
    if (arch && !(VALID_NODE_ARCHES as readonly string[]).includes(arch)) failures.push(`${label}: environment.txt arch ${JSON.stringify(arch)} is not a canonical Node.js arch`)
    if (arch && arch !== EXPECTED_ACTIONS_ARCH) failures.push(`${label}: environment.txt arch is ${JSON.stringify(arch)}, expected ${EXPECTED_ACTIONS_ARCH}`)
    if (env.get('expected_version') && env.get('expected_version') !== expected.packageVersion) failures.push(`${label}: environment.txt expected_version mismatch`)
    if (env.get('expected_dsh_version') && env.get('expected_dsh_version') !== expected.dshVersion) failures.push(`${label}: environment.txt expected_dsh_version mismatch`)
  }
  const typecheckLog = readText(path.join(directory, 'typecheck.log'), failures, label, 5)
  if (typecheckLog !== undefined) {
    checkResidualContent(typecheckLog, `${label} typecheck.log`, failures)
    if (!/exitCode=0\b/.test(typecheckLog)) failures.push(`${label}: typecheck.log has no exitCode=0 execution marker`)
    if (/exitCode=[1-9]\d*/.test(typecheckLog)) failures.push(`${label}: typecheck.log records a non-zero exit code`)
  }
  const testLog = readText(path.join(directory, 'infrastructure-test.log'), failures, label, 10)
  if (testLog !== undefined) {
    checkResidualContent(testLog, `${label} infrastructure-test.log`, failures)
    if (!/exitCode=0\b/.test(testLog)) failures.push(`${label}: infrastructure-test.log has no exitCode=0 execution marker`)
    if (!/\bfail\s+0\b/i.test(testLog)) failures.push(`${label}: infrastructure-test.log does not report zero failures`)
    if (/\bfail\s+[1-9]\d*\b/i.test(testLog)) failures.push(`${label}: infrastructure-test.log reports failed tests`)
  }
  return results
}

function validateCandidateArchive(
  file: string,
  expectedVersion: string,
  packageMetadata: Record<string, unknown> | undefined,
  filesText: string | undefined,
  npmPack: unknown,
  failures: string[],
): { entries: Map<string, Buffer>; candidateSha: string } | undefined {
  const label = 'candidate artifact'
  let sha = ''
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('candidate.tgz is not a regular non-symlink file')
    if (stat.size === 0) throw new Error('candidate.tgz is empty')
    sha = computeSha256(file)
    const entries = readTarGzEntries(file)
    if (entries.size === 0) throw new Error('candidate.tgz has no entries')
    const paths = [...entries.keys()].sort()
    validateCandidateFileList(paths)
    for (const required of REQUIRED_CANDIDATE_FILES) {
      if (!entries.has(required)) throw new Error(`candidate.tgz is missing required file ${required}`)
      if ((entries.get(required)?.length ?? 0) === 0) throw new Error(`candidate.tgz has empty required file ${required}`)
    }
    const manifestRaw = entries.get('package.json')
    if (!manifestRaw) throw new Error('candidate.tgz has no package.json')
    const manifest = JSON.parse(manifestRaw.toString('utf8')) as unknown
    validatePluginManifest(manifest, { expectedVersion })
    if (packageMetadata) {
      const metadataManifest = packageMetadata.manifest
      if (!isRecord(metadataManifest) || JSON.stringify(metadataManifest) !== JSON.stringify(manifest)) {
        failures.push(`${label}: package-metadata.json manifest does not match package.json inside candidate.tgz`)
      }
      const listed = Array.isArray(packageMetadata.files)
        ? packageMetadata.files.filter(isRecord).map((item) => ({ path: String(item.path ?? ''), size: Number(item.size ?? -1) }))
        : []
      if (listed.length !== paths.length) failures.push(`${label}: package-metadata.json file count does not match archive entries`)
      for (const item of listed) {
        const data = entries.get(item.path)
        if (!data) failures.push(`${label}: package-metadata.json lists a file absent from archive: ${item.path}`)
        else if (data.length !== item.size) failures.push(`${label}: package-metadata.json size mismatch for ${item.path}`)
      }
      if (Number(packageMetadata.fileCount) !== paths.length) failures.push(`${label}: package-metadata.json fileCount does not match archive`)
    }
    if (filesText !== undefined) {
      const listed = filesText.split(/\r?\n/).map((item) => item.trim()).filter(Boolean).sort()
      if (JSON.stringify(listed) !== JSON.stringify(paths)) failures.push(`${label}: package-files.txt does not match archive entries`)
    }
    if (npmPack !== undefined) {
      const entry = Array.isArray(npmPack) && isRecord(npmPack[0]) ? npmPack[0] : undefined
      if (!entry) failures.push(`${label}: npm-pack.json has no package entry`)
      else {
        if (entry.name !== PACKAGE_NAME) failures.push(`${label}: npm-pack.json package name is wrong`)
        if (entry.version !== expectedVersion) failures.push(`${label}: npm-pack.json package version is wrong`)
        const listed = Array.isArray(entry.files)
          ? entry.files.filter(isRecord).map((item) => String(item.path ?? '')).sort()
          : []
        if (JSON.stringify(listed) !== JSON.stringify(paths)) failures.push(`${label}: npm-pack.json file list does not match archive entries`)
      }
    }
    return { entries, candidateSha: sha }
  } catch (error) {
    failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

function validatePackageEvidence(
  directory: string,
  expected: {
    runId: string; runAttempt: string; workflowSha: string; sourceSha: string
    candidateSha: string; packageVersion: string; dshVersion: string
  },
  failures: string[],
): { candidateSha: string; version: string; cases: SummaryCase[] } {
  const label = 'candidate artifact'
  for (const failure of verifyEvidenceManifest(directory, REQUIRED_PACKAGE_EVIDENCE)) {
    failures.push(`${label}: ${failure}`)
  }
  const tgz = path.join(directory, 'candidate.tgz')
  let actualSha = ''
  if (fs.existsSync(tgz)) {
    try { actualSha = computeSha256(tgz) } catch (error) {
      failures.push(`${label}: cannot hash candidate.tgz (${error instanceof Error ? error.message : String(error)})`)
    }
  } else failures.push(`${label}: candidate.tgz is missing`)
  const shaText = readText(path.join(directory, 'candidate.sha256'), failures, label, 64)
  if (shaText && shaText.trim() !== actualSha) failures.push(`${label}: candidate.sha256 does not match candidate.tgz`)
  if (actualSha !== '' && actualSha !== expected.candidateSha) {
    failures.push(`${label}: candidate.tgz SHA-256 ${actualSha} does not match trusted package job output ${expected.candidateSha}`)
  }
  const sourceText = readText(path.join(directory, 'source-commit.txt'), failures, label, 40)
  if (sourceText && sourceText.trim() !== expected.sourceSha) {
    failures.push(`${label}: source-commit.txt does not match trusted candidate source commit`)
  }
  const packageMetadata = readJson(path.join(directory, 'package-metadata.json'), failures, label)
  const packageResults = readJson(path.join(directory, 'package-results.json'), failures, label)
  const filesText = readText(path.join(directory, 'package-files.txt'), failures, label, 20)
  const npmPack = readJsonValue(path.join(directory, 'npm-pack.json'), failures, label)
  if (actualSha !== '') {
    validateCandidateArchive(tgz, expected.packageVersion, packageMetadata, filesText, npmPack, failures)
  }
  const workbookFiles = [
    ['typecheck.log', /exitCode=0\b/],
    ['build-check.log', /exitCode=0\b/],
    ['check.log', /exitCode=0\b/],
    ['install.log', /exitCode=0\b/],
    ['npm-pack.log', /exitCode=0\b/],
  ] as const
  for (const [file, marker] of workbookFiles) {
    const text = readText(path.join(directory, file), failures, label, 10)
    if (text !== undefined) {
      if (!marker.test(text)) failures.push(`${label}: ${file} has no exitCode=0 execution marker`)
      checkResidualContent(text, `${label} ${file}`, failures)
    }
  }
  if (packageMetadata) {
    checkJsonSchema('package-metadata.json', packageMetadata, `${label} package-metadata.json`, failures)
    requireExactString(packageMetadata, 'candidateSha', actualSha, `${label} package-metadata.json`, failures)
    requireExactString(packageMetadata, 'sourceSha', expected.sourceSha, `${label} package-metadata.json`, failures)
    requireExactString(packageMetadata, 'workflowSha', expected.workflowSha, `${label} package-metadata.json`, failures)
    requireExactString(packageMetadata, 'runId', expected.runId, `${label} package-metadata.json`, failures)
    requireExactString(packageMetadata, 'runAttempt', expected.runAttempt, `${label} package-metadata.json`, failures)
  }
  let cases: SummaryCase[] = []
  if (packageResults) {
    checkJsonSchema('package-results.json', packageResults, `${label} package-results.json`, failures)
    requireExactString(packageResults, 'kind', 'package-results', label, failures)
    requireExactString(packageResults, 'platform', 'package', label, failures)
    requireRunMetadata(packageResults, label, expected, failures)
    requireExactString(packageResults, 'sourceSha', expected.sourceSha, label, failures)
    requireExactString(packageResults, 'candidateSha', actualSha, label, failures)
    requireExactString(packageResults, 'version', expected.packageVersion, label, failures)
    requireExactString(packageResults, 'expectedDshVersion', expected.dshVersion, label, failures)
    requireExactString(packageResults, 'overallStatus', 'PASS', label, failures)
    cases = Array.isArray(packageResults.cases)
      ? packageResults.cases.filter(isRecord).map((item) => ({
        id: String(item.id ?? ''),
        name: typeof item.name === 'string' ? item.name : undefined,
        platform: typeof item.platform === 'string' ? item.platform : undefined,
        status: typeof item.status === 'string' ? item.status : '',
      }))
      : []
  }
  if (npmPack !== undefined) checkJsonSchema('npm-pack.json', npmPack, `${label} npm-pack.json`, failures)
  return { candidateSha: actualSha, version: String(packageResults?.version ?? ''), cases }
}

function validatePlatformEvidence(
  directory: string,
  platform: 'windows' | 'linux',
  expected: {
    runId: string; runAttempt: string; workflowSha: string; sourceSha: string
    candidateSha: string; packageVersion: string; dshVersion: string
  },
  failures: string[],
): { cases: SummaryCase[]; candidateSha: string; dshVersion: string; version: string } {
  const label = `${platform} evidence`
  for (const failure of verifyEvidenceManifest(directory, REQUIRED_PLATFORM_EVIDENCE)) {
    failures.push(`${label}: ${failure}`)
  }
  const environment = readJson(path.join(directory, 'environment.json'), failures, label)
  const results = readJson(path.join(directory, 'results.json'), failures, label)
  const httpResults = readJson(path.join(directory, 'http-results.json'), failures, label)
  const synthetic = readJson(path.join(directory, 'synthetic-session.json'), failures, label)
  const isolationFacts = readJson(path.join(directory, 'isolation-facts.json'), failures, label)
  for (const [name, value] of [
    ['environment.json', environment], ['results.json', results], ['http-results.json', httpResults],
    ['synthetic-session.json', synthetic], ['isolation-facts.json', isolationFacts],
  ] as const) {
    if (value) {
      checkJsonSchema(name, value, `${label} ${name}`, failures)
      checkResidualContent(JSON.stringify(value), `${label} ${name}`, failures)
    }
  }
  const expectedProcess = platform === 'windows' ? 'win32' : 'linux'
  const expectedRunnerOs = platform === 'windows' ? 'Windows' : 'Linux'
  if (environment) {
    requireExactString(environment, 'kind', 'platform-evidence', `${label} environment`, failures)
    requireRunMetadata(environment, `${label} environment`, expected, failures)
    requireSourceMetadata(environment, `${label} environment`, expected, failures)
    requireExactString(environment, 'platform', platform, `${label} environment`, failures)
    requireExactString(environment, 'processPlatform', expectedProcess, `${label} environment`, failures)
    requireExactString(environment, 'observerPlatform', expectedProcess, `${label} environment`, failures)
    requireExactString(environment, 'runnerOs', expectedRunnerOs, `${label} environment`, failures)
    requireExactString(environment, 'packageName', PACKAGE_NAME, `${label} environment`, failures)
    requireExactString(environment, 'packageVersion', expected.packageVersion, `${label} environment`, failures)
    requireExactString(environment, 'dshVersion', expected.dshVersion, `${label} environment`, failures)
    for (const key of ['arch', 'nodeVersion', 'npmVersion', 'osRelease', 'osVersion', 'isolatedRoot', 'dshHome',
      'profileDir', 'workspace', 'home', 'documents', 'browserTempRoot']) {
      requireString(environment, key, `${label} environment`, failures)
    }
    requireExactString(environment, 'arch', EXPECTED_ACTIONS_ARCH, `${label} environment`, failures)
  }
  let cases: SummaryCase[] = []
  if (results) {
    requireExactString(results, 'kind', 'platform-results', label, failures)
    requireRunMetadata(results, `${label} results`, expected, failures)
    requireSourceMetadata(results, `${label} results`, expected, failures)
    requireExactString(results, 'platform', platform, `${label} results`, failures)
    requireExactString(results, 'packageVersion', expected.packageVersion, `${label} results`, failures)
    requireExactString(results, 'dshVersion', expected.dshVersion, `${label} results`, failures)
    requireExactString(results, 'overallStatus', 'PASS', `${label} results`, failures)
    cases = Array.isArray(results.cases)
      ? results.cases.filter(isRecord).map((item) => ({
        id: String(item.id ?? item.name ?? ''),
        name: typeof item.name === 'string' ? item.name : undefined,
        platform: typeof item.platform === 'string' ? item.platform : undefined,
        status: typeof item.status === 'string' ? item.status : '',
      }))
      : []
    checkCaseList(`${label} results`, cases, requiredPlatformCases(platform), failures, platform, true)
  }
  if (httpResults) {
    requireRunMetadata(httpResults, `${label} http-results.json`, expected, failures)
    requireSourceMetadata(httpResults, `${label} http-results.json`, expected, failures)
    requireExactString(httpResults, 'platform', platform, `${label} http-results.json`, failures)
    requireExactString(httpResults, 'processPlatform', expectedProcess, `${label} http-results.json`, failures)
  }
  if (synthetic) {
    requireRunMetadata(synthetic, `${label} synthetic-session.json`, expected, failures)
    requireSourceMetadata(synthetic, `${label} synthetic-session.json`, expected, failures)
    requireExactString(synthetic, 'platform', platform, `${label} synthetic-session.json`, failures)
    requireString(synthetic, 'sessionId', `${label} synthetic-session.json`, failures)
    requireString(synthetic, 'method', `${label} synthetic-session.json`, failures)
  }
  if (isolationFacts) {
    const factLabel = `${label} isolation-facts.json`
    requireExactString(isolationFacts, 'kind', 'isolation-facts', factLabel, failures)
    requireExactString(isolationFacts, 'runnerPlatform', expectedProcess, factLabel, failures)
    requireExactString(isolationFacts, 'firstObserverPlatform', expectedProcess, factLabel, failures)
    requireExactString(isolationFacts, 'coldObserverPlatform', expectedProcess, factLabel, failures)
    if (isolationFacts.credentialKeysPassed !== true) failures.push(`${factLabel}: credentialKeysPassed must be boolean true for a passing F02 record`)
    if (isolationFacts.credentialKeyCount !== 0) failures.push(`${factLabel}: credentialKeyCount must be integer 0 for a passing F02 record`)
    for (const key of ['childDshHomeMatchesIsolated', 'childHomeMatchesIsolated', 'firstObserverPresent',
      'coldObserverPresent', 'firstObserverProfileHomeMatches', 'firstObserverProfileDirMatches',
      'coldObserverProfileHomeMatches', 'coldObserverProfileDirMatches', 'firstObserverCwdMatches',
      'coldObserverCwdMatches', 'observerPlatformsMatchRunner', 'dshHomeInsideRoot', 'profileInsideRoot',
      'workspaceInsideRoot', 'documentsInsideRoot', 'browserDataInsideRoot', 'tempInsideRoot', 'patchInsideRoot',
      'noProtectedDshHomeOverlap']) {
      if (isolationFacts[key] !== true) failures.push(`${factLabel}: ${key} must be boolean true for a passing F02 record`)
    }
    if (Array.isArray(isolationFacts.overlappingProtectedDshHomes) && isolationFacts.overlappingProtectedDshHomes.length > 0) {
      failures.push(`${factLabel}: overlappingProtectedDshHomes must be empty`)
    }
  }
  for (const log of ['isolation-check.log', 'install.log', 'startup.log', 'plugin-registration.log',
    'browser-console.log', 'restart.log', 'cleanup.log', 'cold-startup.log']) {
    const text = readText(path.join(directory, log), failures, label, 10)
    if (text !== undefined) checkResidualContent(text, `${label} ${log}`, failures)
  }
  const coldStartup = readText(path.join(directory, 'cold-startup.log'), failures, label, 20)
  if (coldStartup !== undefined && !/observation=initial\b/.test(coldStartup)) {
    failures.push(`${label}: cold-startup.log has no initial cold-start observation`)
  }
  const candidateVerification = readText(path.join(directory, 'candidate-verification.log'), failures, label, 20)
  if (candidateVerification !== undefined) {
    checkResidualContent(candidateVerification, `${label} candidate-verification.log`, failures)
    if (!candidateVerification.includes(expected.candidateSha)) failures.push(`${label}: candidate-verification.log does not bind the trusted candidate SHA-256`)
    if (!candidateVerification.includes(expected.sourceSha)) failures.push(`${label}: candidate-verification.log does not bind the trusted source commit`)
  }
  for (const screenshot of ['settings.png', 'analysis.png', 'trash.png']) {
    try {
      validatePngFile(path.join(directory, 'screenshots', screenshot), `${label} screenshots/${screenshot}`)
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }
  return {
    cases,
    candidateSha: String(environment?.candidateSha256 ?? ''),
    dshVersion: String(environment?.dshVersion ?? ''),
    version: String(environment?.packageVersion ?? ''),
  }
}

function findArtifactDirectory(root: string, name: string, failures: string[]): string | undefined {
  const directory = path.join(root, name)
  if (!fs.existsSync(directory)) {
    failures.push(`required artifact directory is missing: ${name}`)
    return undefined
  }
  const stat = fs.lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    failures.push(`required artifact directory is not a regular directory: ${name}`)
    return undefined
  }
  return directory
}

function detectUnexpectedArtifactDirectories(root: string, failures: string[]): void {
  const allowed = new Set<string>(Object.values(ARTIFACT_DIRECTORY_NAMES))
  let entries: fs.Dirent[]
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return }
  const prefixes = Object.values(ARTIFACT_DIRECTORY_NAMES)
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (allowed.has(entry.name)) continue
    if (prefixes.some((prefix) => entry.name === prefix || entry.name.startsWith(prefix + '-'))) {
      failures.push(`unexpected or ambiguous artifact directory: ${entry.name}; only exact current-run artifact paths are accepted`)
    }
  }
}

function parseArgs(argv: string[]): Map<string, string> {
  const result = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg?.startsWith('--')) continue
    const key = arg.slice(2)
    const value = argv[index + 1]
    if (value !== undefined && !value.startsWith('--')) {
      result.set(key, value)
      index += 1
    } else {
      result.set(key, 'true')
    }
  }
  return result
}

function markdownReport(summary: Record<string, unknown>): string {
  const lines: string[] = []
  lines.push('# DSH integration summary')
  lines.push('')
  lines.push(`- Overall: **${String(summary.overallStatus)}**`)
  const run = isRecord(summary.run) ? summary.run : {}
  lines.push(`- Workflow commit: \`${String(run.workflowSha ?? 'unknown')}\``)
  lines.push(`- Candidate source commit: \`${String(run.sourceSha ?? 'unknown')}\``)
  lines.push(`- Candidate package SHA-256: \`${String(summary.candidateSha ?? 'unknown')}\``)
  lines.push(`- Candidate version: \`${String(run.packageVersion ?? 'unknown')}\``)
  lines.push(`- DSH version: \`${String(run.expectedDshVersion ?? 'unknown')}\``)
  lines.push(`- Run: ${String(run.runId ?? '')} / attempt ${String(run.runAttempt ?? '')}`)
  lines.push('')
  const failures = Array.isArray(summary.failures) ? summary.failures : []
  lines.push('## Failures')
  if (failures.length === 0) lines.push('None.')
  else for (const failure of failures) lines.push(`- ${String(failure)}`)
  lines.push('')
  const cases = isRecord(summary.cases) ? summary.cases : {}
  lines.push('## Results')
  lines.push('')
  lines.push('| Scope | Case | Status |')
  lines.push('| --- | --- | --- |')
  const add = (scope: string, value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isRecord(item)) lines.push(`| ${scope} | ${String(item.id)} | ${String(item.status)} |`)
      }
    } else if (isRecord(value) && typeof value.id === 'string') {
      lines.push(`| ${scope} | ${value.id} | ${String(value.status)} |`)
    }
  }
  add('infrastructure', cases.infrastructure)
  add('scenarios', cases.scenarios)
  add('package', cases.package)
  add('summary', cases.B08)
  add('windows', cases.windows)
  add('linux', cases.linux)
  lines.push('')
  return lines.join('\n')
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const artifactsRoot = path.resolve(args.get('artifacts-dir') ?? process.env.ARTIFACTS_DIR ?? '')
  const outputDir = path.resolve(args.get('out-dir') ?? process.env.SUMMARY_OUT_DIR ?? '')
  if (outputDir === path.resolve('')) {
    console.error('summary output directory is required')
    process.exitCode = 2
    return
  }
  fs.mkdirSync(outputDir, { recursive: true })
  const failures: string[] = []
  const workflowSha = (args.get('workflow-sha') ?? process.env.WORKFLOW_SHA ?? '').trim()
  const runId = (args.get('run-id') ?? process.env.RUN_ID ?? '').trim()
  const runAttempt = (args.get('run-attempt') ?? process.env.RUN_ATTEMPT ?? '').trim()
  const sourceSha = (args.get('source-sha') ?? process.env.PLUGIN_SHA ?? '').trim()
  const packageOutputSourceSha = (args.get('package-output-source-sha') ?? process.env.PACKAGE_OUTPUT_SOURCE_SHA ?? '').trim()
  const trustedCandidateSha = (args.get('package-output-candidate-sha256') ?? process.env.PACKAGE_OUTPUT_CANDIDATE_SHA256 ?? '').trim()
  const expectedVersion = (args.get('expected-version') ?? process.env.EXPECTED_VERSION ?? EXPECTED_VERSION).trim()
  const expectedDshVersion = (args.get('expected-dsh-version') ?? process.env.EXPECTED_DSH_VERSION ?? DSH_VERSION).trim()
  const infraResult = process.env.INFRASTRUCTURE_RESULT ?? 'missing'
  const packageResult = process.env.PACKAGE_RESULT ?? 'missing'
  const integrationResult = process.env.INTEGRATION_RESULT ?? 'missing'

  if (artifactsRoot === path.resolve('')) failures.push('artifacts directory is required')
  if (!fs.existsSync(artifactsRoot)) failures.push(`artifacts directory does not exist: ${artifactsRoot}`)
  if (!COMMIT_RE.test(workflowSha)) failures.push('trusted workflow commit SHA is missing or malformed')
  if (!COMMIT_RE.test(sourceSha)) failures.push('trusted requested plugin source SHA is missing or malformed')
  if (!SAFE_RUN_ID_RE.test(runId)) failures.push('trusted Run ID is missing or malformed')
  if (!RUN_ATTEMPT_RE.test(runAttempt)) failures.push('trusted Run Attempt is missing or malformed')
  if (expectedDshVersion !== DSH_VERSION) {
    failures.push(`expected DSH version ${JSON.stringify(expectedDshVersion)} does not match the integration target ${DSH_VERSION}`)
  }
  if (!SHA256_RE.test(trustedCandidateSha)) failures.push('trusted package job output candidate_sha256 is missing or malformed')
  if (!COMMIT_RE.test(packageOutputSourceSha)) failures.push('trusted package job output source_sha is missing or malformed')
  if (COMMIT_RE.test(sourceSha) && COMMIT_RE.test(packageOutputSourceSha) && sourceSha !== packageOutputSourceSha) {
    failures.push('trusted package job output source_sha does not match the requested plugin source SHA')
  }

  let infraDir: string | undefined
  let packageDir: string | undefined
  let windowsDir: string | undefined
  let linuxDir: string | undefined
  if (fs.existsSync(artifactsRoot)) {
    detectUnexpectedArtifactDirectories(artifactsRoot, failures)
    infraDir = findArtifactDirectory(artifactsRoot, ARTIFACT_DIRECTORY_NAMES.infrastructure, failures)
    packageDir = findArtifactDirectory(artifactsRoot, ARTIFACT_DIRECTORY_NAMES.package, failures)
    windowsDir = findArtifactDirectory(artifactsRoot, ARTIFACT_DIRECTORY_NAMES.windows, failures)
    linuxDir = findArtifactDirectory(artifactsRoot, ARTIFACT_DIRECTORY_NAMES.linux, failures)
  }

  const expectedBase = {
    runId, runAttempt, workflowSha, sourceSha, candidateSha: trustedCandidateSha,
    packageVersion: expectedVersion, dshVersion: expectedDshVersion,
  }
  const infraData = infraDir ? validateInfrastructureEvidence(infraDir, expectedBase, failures) : undefined
  const packageData = packageDir ? validatePackageEvidence(packageDir, expectedBase, failures) : { candidateSha: '', version: '', cases: [] }
  const windowsData = windowsDir ? validatePlatformEvidence(windowsDir, 'windows', expectedBase, failures) : { cases: [], candidateSha: '', dshVersion: '', version: '' }
  const linuxData = linuxDir ? validatePlatformEvidence(linuxDir, 'linux', expectedBase, failures) : { cases: [], candidateSha: '', dshVersion: '', version: '' }

  const infraCases: SummaryCase[] = infraData && Array.isArray(infraData.cases)
    ? infraData.cases.filter(isRecord).map((item) => ({
      id: String(item.id ?? ''), name: typeof item.name === 'string' ? item.name : undefined,
      platform: typeof item.platform === 'string' ? item.platform : undefined,
      status: typeof item.status === 'string' ? item.status : '',
    }))
    : []
  const scenarioCases: SummaryCase[] = infraData && Array.isArray(infraData.scenarios)
    ? infraData.scenarios.filter(isRecord).map((item) => ({
      id: String(item.id ?? ''), name: typeof item.name === 'string' ? item.name : undefined,
      platform: typeof item.platform === 'string' ? item.platform : undefined,
      status: typeof item.status === 'string' ? item.status : '',
    }))
    : []

  if (packageData && packageData.version !== expectedVersion) {
    failures.push(`package version mismatch: expected ${expectedVersion}, got ${packageData.version}`)
  }
  if (packageData?.candidateSha && packageData.candidateSha !== trustedCandidateSha) {
    failures.push('candidate package hash does not match trusted package job output')
  }
  const input: SummaryInput = {
    jobResults: {
      infrastructure: infraResult,
      package: packageResult,
      windows: integrationResult,
      linux: integrationResult,
    },
    infraCases,
    scenarioCases,
    packageCases: packageData?.cases ?? [],
    platformCases: { windows: windowsData.cases, linux: linuxData.cases },
    candidateSha: trustedCandidateSha,
    platformCandidateShas: { windows: windowsData.candidateSha, linux: linuxData.candidateSha },
    dshVersions: { windows: windowsData.dshVersion, linux: linuxData.dshVersion },
    packageVersion: packageData?.version ?? '',
    expectedDshVersion,
    expectedPackageVersion: expectedVersion,
  }
  for (const platform of ['windows', 'linux'] as const) {
    const data = platform === 'windows' ? windowsData : linuxData
    if (!SHA256_RE.test(trustedCandidateSha) || data.candidateSha !== trustedCandidateSha) {
      failures.push(`B08 candidate hash verification failed on ${platform}`)
    }
    if (!COMMIT_RE.test(packageOutputSourceSha) || !COMMIT_RE.test(sourceSha) || packageOutputSourceSha !== sourceSha) {
      failures.push('B08 source binding failed because trusted package job outputs are missing or inconsistent')
    }
  }
  const evaluation = evaluateSummary(input)
  failures.push(...evaluation.failures)
  if (evaluation.computed.B08.status !== 'PASS') failures.push('B08 candidate hash verification failed')
  if (windowsData.candidateSha !== linuxData.candidateSha) failures.push('B08 platform candidate hashes differ')
  if (windowsData.candidateSha !== packageData?.candidateSha || linuxData.candidateSha !== packageData?.candidateSha) {
    failures.push('B08 candidate package hash differs between package job and platform evidence')
  }
  const uniqueFailures = [...new Set(failures)]
  const overallStatus = uniqueFailures.length === 0 ? 'PASS' : 'FAIL'
  const summary = {
    schema: 1,
    kind: 'integration-summary',
    generatedAt: new Date().toISOString(),
    overallStatus,
    failures: uniqueFailures,
    run: {
      workflowSha, sourceSha, runId, runAttempt,
      packageVersion: input.packageVersion, expectedPackageVersion: expectedVersion,
      expectedDshVersion, infrastructureJobResult: infraResult, packageJobResult: packageResult,
      integrationJobResult: integrationResult,
      trustedCandidateOutputPresent: SHA256_RE.test(trustedCandidateSha),
      trustedSourceOutputPresent: COMMIT_RE.test(packageOutputSourceSha),
    },
    candidateSha: trustedCandidateSha,
    platforms: {
      windows: { ...windowsData, directory: undefined },
      linux: { ...linuxData, directory: undefined },
    },
    cases: {
      infrastructure: infraCases,
      scenarios: scenarioCases,
      package: packageData?.cases ?? [],
      B08: evaluation.computed.B08,
      windows: windowsData.cases,
      linux: linuxData.cases,
    },
  }
  fs.writeFileSync(path.join(outputDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8')
  const markdown = markdownReport(summary)
  fs.writeFileSync(path.join(outputDir, 'summary.md'), markdown, 'utf8')
  writeEvidenceManifest(outputDir)
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n', 'utf8')
  }
  console.log(markdown)
  if (overallStatus !== 'PASS') process.exitCode = 1
}

const entered = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entered === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  }
}
