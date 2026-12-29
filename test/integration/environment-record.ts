import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const EXPECTED_ACTIONS_ARCH = 'x64'
export const VALID_NODE_ARCHES = ['x64', 'arm64', 'ia32', 'arm', 'ppc64', 's390x', 'riscv64', 'loong64', 'wasm32'] as const

export function canonicalNodePlatform(platform: string = process.platform): string {
  if (typeof platform !== 'string' || !/^[a-z0-9]+$/.test(platform)) throw new Error('Node platform must be a canonical lowercase identifier')
  return platform
}

export function canonicalOsName(platform: string = process.platform): string {
  switch (canonicalNodePlatform(platform)) {
    case 'win32': return 'Windows'
    case 'linux': return 'Linux'
    case 'darwin': return 'macOS'
    default: throw new Error(`unsupported Node platform for canonical OS name: ${platform}`)
  }
}

export function assertCanonicalArch(arch: unknown): string {
  if (typeof arch !== 'string' || !(VALID_NODE_ARCHES as readonly string[]).includes(arch)) {
    throw new Error(`invalid architecture ${JSON.stringify(arch)}; expected a canonical Node.js process.arch value`)
  }
  return arch
}

function assertCommit(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) throw new Error(`${label} must be a full lowercase Git commit SHA`)
  return value
}

function assertRunId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) throw new Error('run id is missing or malformed')
  return value
}

function assertRunAttempt(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9]\d{0,3}$/.test(value)) throw new Error('run attempt must be a positive integer string')
  return value
}

function assertVersion(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)) throw new Error(`${label} must be a semantic version`)
  return value
}

function safeValue(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || /[\r\n\0=]/.test(value)) throw new Error(`${label} must be a non-empty single-line value`)
  return value
}

export interface EnvironmentRecordInput {
  workflowSha: string
  pluginSha: string
  runId: string
  runAttempt: string
  expectedVersion: string
  expectedDshVersion: string
  runtime?: { platform: string; arch: string; nodeVersion: string }
  npmVersion: string
  generatedAt?: string
}

export function generateEnvironmentRecord(input: EnvironmentRecordInput): Record<string, string> {
  const runtime = input.runtime ?? { platform: process.platform, arch: process.arch, nodeVersion: process.version }
  const platform = canonicalNodePlatform(runtime.platform)
  const arch = assertCanonicalArch(runtime.arch)
  const record: Record<string, string> = {
    workflow_sha: assertCommit(input.workflowSha, 'workflow SHA'),
    plugin_sha: assertCommit(input.pluginSha, 'plugin source SHA'),
    run_id: assertRunId(input.runId),
    run_attempt: assertRunAttempt(input.runAttempt),
    node: safeValue(runtime.nodeVersion, 'Node.js version'),
    npm: safeValue(input.npmVersion, 'npm version'),
    platform: canonicalOsName(platform),
    node_platform: platform,
    runner_os: canonicalOsName(platform),
    arch,
    expected_version: assertVersion(input.expectedVersion, 'expected package version'),
    expected_dsh_version: assertVersion(input.expectedDshVersion, 'expected DSH version'),
    generated_at: input.generatedAt ?? new Date().toISOString(),
  }
  return record
}

export function formatEnvironmentRecord(record: Readonly<Record<string, string>>): string {
  const order = ['workflow_sha', 'plugin_sha', 'run_id', 'run_attempt', 'node', 'npm', 'platform',
    'node_platform', 'runner_os', 'arch', 'expected_version', 'expected_dsh_version', 'generated_at']
  const keys = [...order.filter((key) => Object.hasOwn(record, key)), ...Object.keys(record).filter((key) => !order.includes(key))]
  return keys.map((key) => {
    const value = record[key]
    if (typeof value !== 'string' || /[\r\n\0=]/.test(value)) throw new Error(`environment record field ${key} must be a safe single-line string`)
    return `${key}=${value}`
  }).join('\n') + '\n'
}

function detectNpmVersion(): string {
  const override = process.env.NPM_VERSION
  if (override !== undefined && override.trim() !== '') {
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(override.trim())) throw new Error('NPM_VERSION must be a semantic version')
    return override.trim()
  }
  const nodeDir = path.dirname(process.execPath)
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue
    const result = spawnSync(process.execPath, [candidate, '--version'], { encoding: 'utf8', timeout: 15_000 })
    if (result.error || result.status !== 0) throw new Error('unable to read npm version via the Node.js npm CLI')
    const version = (result.stdout ?? '').trim().split(/\r?\n/).pop()?.trim() ?? ''
    if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) throw new Error('npm CLI returned an invalid version')
    return version
  }
  throw new Error('npm CLI could not be located relative to the Node.js executable; set NPM_VERSION explicitly')
}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`required environment variable ${name} is missing or empty`)
  return value.trim()
}

function main(): void {
  const evidenceDir = requiredEnv('EVIDENCE_DIR')
  if (!path.isAbsolute(evidenceDir) || evidenceDir.includes('\0')) throw new Error('EVIDENCE_DIR must be an absolute path')
  const record = generateEnvironmentRecord({
    workflowSha: requiredEnv('WORKFLOW_SHA'),
    pluginSha: requiredEnv('PLUGIN_SHA'),
    runId: requiredEnv('RUN_ID'),
    runAttempt: requiredEnv('RUN_ATTEMPT'),
    expectedVersion: requiredEnv('EXPECTED_VERSION'),
    expectedDshVersion: requiredEnv('EXPECTED_DSH_VERSION'),
    npmVersion: detectNpmVersion(),
  })
  fs.mkdirSync(evidenceDir, { recursive: true })
  fs.writeFileSync(path.join(evidenceDir, 'environment.txt'), formatEnvironmentRecord(record), 'utf8')
  console.log('recorded canonical integration environment metadata')
}

const entered = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entered === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
