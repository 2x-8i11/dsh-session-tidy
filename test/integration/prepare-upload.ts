import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { pathsOverlap } from './environment.ts'
import { prepareUploadStaging, type ArtifactKind } from './upload-staging.ts'

const KINDS: readonly ArtifactKind[] = ['infrastructure', 'package', 'platform', 'summary']

function parseArgs(argv: string[]): Map<string, string> {
  const result = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg?.startsWith('--')) throw new Error(`unexpected positional argument: ${arg ?? '(empty)'}`)
    const key = arg.slice(2)
    if (key === '') throw new Error('empty option name')
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${arg}`)
    if (result.has(key) && result.get(key) !== value) throw new Error(`duplicate option with conflicting values: ${arg}`)
    result.set(key, value)
    index += 1
  }
  return result
}

function resolveInput(
  args: Map<string, string>,
  cliFlag: string,
  envName: string,
  options: { required: boolean },
): string | undefined {
  const cli = args.get(cliFlag)
  const env = process.env[envName]
  if (cli !== undefined && env !== undefined && cli !== env) {
    throw new Error(`conflicting ${cliFlag} input: CLI --${cliFlag} and environment variable ${envName} differ; refusing to silently mix sources`)
  }
  const value = cli ?? env
  if (value === undefined) {
    if (options.required) throw new Error(`missing --${cliFlag} or ${envName}; no current-directory fallback is allowed`)
    return undefined
  }
  if (value.trim() === '' || value.includes('\0')) {
    throw new Error(`${cliFlag} / ${envName} must be a non-empty path or value without null bytes`)
  }
  return value
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  for (const key of args.keys()) {
    if (!['kind', 'source', 'staging', 'expected-version'].includes(key)) throw new Error(`unsupported option: --${key}`)
  }
  const kindValue = resolveInput(args, 'kind', 'ARTIFACT_KIND', { required: true })
  if (!KINDS.includes(kindValue as ArtifactKind)) {
    throw new Error(`invalid artifact kind ${JSON.stringify(kindValue)}; expected infrastructure, package, platform or summary`)
  }
  const sourceValue = resolveInput(args, 'source', 'EVIDENCE_DIR', { required: true })
  const stagingValue = resolveInput(args, 'staging', 'UPLOAD_STAGING_DIR', { required: true })
  const expectedVersion = resolveInput(args, 'expected-version', 'EXPECTED_VERSION', { required: false })
  if (expectedVersion !== undefined && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(expectedVersion)) {
    throw new Error('expected version must be a non-empty semantic version')
  }
  if (!path.isAbsolute(sourceValue as string)) throw new Error('--source / EVIDENCE_DIR must be an absolute path; relative paths are rejected')
  if (!path.isAbsolute(stagingValue as string)) throw new Error('--staging / UPLOAD_STAGING_DIR must be an absolute path; relative paths are rejected')
  const sourceDir = path.resolve(sourceValue as string)
  const stagingDir = path.resolve(stagingValue as string)
  if (pathsOverlap(sourceDir, stagingDir)) {
    throw new Error('evidence source directory and upload staging directory overlap; staging must be a separate non-overlapping directory')
  }
  const report = prepareUploadStaging({
    kind: kindValue as ArtifactKind,
    sourceDir,
    stagingDir,
    expectedVersion,
  })
  console.log(JSON.stringify({
    kind: report.kind,
    copied: report.copied.length,
    skipped: report.skipped.length,
    blocked: report.blocked.map((item) => ({ path: item.path, reason: item.reason })),
  }, null, 2))
  if (report.blocked.length > 0) process.exitCode = 1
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
