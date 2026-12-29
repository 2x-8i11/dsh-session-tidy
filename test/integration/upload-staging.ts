import fs from 'node:fs'
import path from 'node:path'

import { assertContainedPath, pathInside, pathsOverlap } from './environment.ts'
import { verifyEvidenceManifest, writeEvidenceManifest } from './evidence.ts'
import { validateEvidenceJson } from './evidence-json.ts'
import { validatePngFile } from './png.ts'
import { assertNoResidualSecrets, sanitizeText, sanitizeValue } from './sanitize.ts'
import {
  REQUIRED_CANDIDATE_FILES,
  computeSha256,
  readTarGzEntries,
  validateCandidateFileList,
  validatePluginManifest,
} from './validation.ts'

export type ArtifactKind = 'infrastructure' | 'package' | 'platform' | 'summary'

const WHITELISTS: Record<ArtifactKind, readonly string[]> = {
  infrastructure: [
    'environment.txt', 'typecheck.log', 'infrastructure-test.log', 'infrastructure-results.json',
  ],
  package: [
    'candidate.tgz', 'candidate.sha256', 'source-commit.txt', 'package-metadata.json', 'npm-pack.json',
    'package-files.txt', 'typecheck.log', 'build-check.log', 'check.log', 'install.log', 'npm-pack.log',
    'git-head.log', 'git-status-before.log', 'git-status-after.log', 'package-results.json',
    'prepare-package-error.log', 'pack-error.log', 'candidate-validation-error.log',
    'candidate-packaging-error.log',
  ],
  platform: [
    'environment.json', 'isolation-check.log', 'install.log', 'startup.log', 'plugin-registration.log',
    'http-results.json', 'browser-console.log', 'restart.log', 'cleanup.log', 'candidate-verification.log',
    'synthetic-session.json', 'results.json', 'isolation-facts.json', 'cold-startup.log',
    'evidence-manifest-errors.log', 'platform-error.log',
    'browser-close-on-failure.log', 'cleanup-on-failure.log',
    'failure-first-browser.png', 'failure-first-browser.txt', 'failure-cold-browser.png', 'failure-cold-browser.txt',
    'screenshots/settings.png', 'screenshots/analysis.png', 'screenshots/trash.png',
  ],
  summary: ['summary.json', 'summary.md'],
}

const BINARY_COPY = new Set(['candidate.tgz'])

export interface UploadReport {
  schema: 1
  kind: ArtifactKind
  generatedAt: string
  copied: string[]
  skipped: Array<{ path: string; reason: string }>
  blocked: Array<{ path: string; reason: string }>
  manifest: string
  jsonFilesVerified: string[]
}

function isAllowed(kind: ArtifactKind, relative: string): boolean {
  return WHITELISTS[kind].includes(relative)
}

function isJsonFile(relative: string): boolean {
  return relative.toLowerCase().endsWith('.json')
}

function listSourceEntries(root: string, current = ''): Array<{ path: string; kind: 'file' | 'directory' | 'symlink' | 'other' }> {
  const directory = current === '' ? root : path.join(root, ...current.split('/'))
  const results: Array<{ path: string; kind: 'file' | 'directory' | 'symlink' | 'other' }> = []
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = current === '' ? entry.name : current + '/' + entry.name
    if (entry.isSymbolicLink()) results.push({ path: relative, kind: 'symlink' })
    else if (entry.isDirectory()) {
      results.push({ path: relative, kind: 'directory' })
      results.push(...listSourceEntries(root, relative))
    } else if (entry.isFile()) results.push({ path: relative, kind: 'file' })
    else results.push({ path: relative, kind: 'other' })
  }
  return results
}

function validateBinaryCandidate(file: string, expectedVersion: string | undefined): void {
  const entries = readTarGzEntries(file)
  validateCandidateFileList([...entries.keys()])
  for (const required of REQUIRED_CANDIDATE_FILES) {
    if (!entries.has(required)) throw new Error(`candidate.tgz is missing ${required}`)
  }
  const manifest = entries.get('package.json')
  if (!manifest) throw new Error('candidate.tgz has no package.json')
  validatePluginManifest(JSON.parse(manifest.toString('utf8')) as unknown, { expectedVersion })
  if (computeSha256(file).length !== 64) throw new Error('candidate.tgz hash is invalid')
}

function readUtf8Text(file: string): string {
  const bytes = fs.readFileSync(file)
  if (bytes.includes(0)) throw new Error('text evidence contains NUL bytes and cannot be safely sanitized')
  return bytes.toString('utf8')
}

function writeVerifiedText(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
  if (fs.readFileSync(file, 'utf8') !== content) throw new Error('text readback verification failed')
}

function stageStructuredJson(source: string, destination: string, relative: string): string {
  const original = readUtf8Text(source)
  let parsed: unknown
  try {
    parsed = JSON.parse(original)
  } catch {
    throw new Error(`${relative}: invalid JSON syntax; raw content was not included in this diagnostic`)
  }
  const sanitized = sanitizeValue(parsed)
  const serialized = JSON.stringify(sanitized, null, 2) + '\n'
  let reparsed: unknown
  try {
    reparsed = JSON.parse(serialized)
  } catch {
    throw new Error(`${relative}: sanitized JSON could not be parsed again`)
  }
  const schemaErrors = validateEvidenceJson(relative, reparsed)
  if (schemaErrors.length > 0) throw new Error(`${relative}: ${schemaErrors.join('; ')}`)
  assertNoResidualSecrets(serialized, relative)
  writeVerifiedText(destination, serialized)
  const readback = fs.readFileSync(destination, 'utf8')
  let readbackValue: unknown
  try {
    readbackValue = JSON.parse(readback)
  } catch {
    throw new Error(`${relative}: staged JSON readback is invalid`)
  }
  const readbackErrors = validateEvidenceJson(relative, readbackValue)
  if (readbackErrors.length > 0) throw new Error(`${relative}: staged JSON readback schema failed: ${readbackErrors.join('; ')}`)
  if (JSON.stringify(readbackValue) !== JSON.stringify(reparsed)) throw new Error(`${relative}: staged JSON readback differs from sanitized value`)
  return readback
}

/**
 * Validate every JSON file actually present in a staged artifact directory.
 * Errors contain only relative paths and field/type/syntax categories.
 */
export function validateStagingJsonFiles(root: string, current = ''): string[] {
  const failures: string[] = []
  const directory = current === '' ? root : path.join(root, ...current.split('/'))
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const relative = current === '' ? entry.name : current + '/' + entry.name
    const target = path.join(root, ...relative.split('/'))
    if (entry.isSymbolicLink()) {
      failures.push(`${relative}: symbolic link or junction is not allowed in staging`)
      continue
    }
    if (entry.isDirectory()) {
      failures.push(...validateStagingJsonFiles(root, relative))
      continue
    }
    if (!entry.isFile() || !isJsonFile(relative)) continue
    let value: unknown
    try {
      value = JSON.parse(fs.readFileSync(target, 'utf8'))
    } catch {
      failures.push(`${relative}: invalid JSON syntax in staged file`)
      continue
    }
    for (const error of validateEvidenceJson(relative, value)) failures.push(`${relative}: ${error}`)
  }
  return failures.sort()
}

/**
 * Copy only explicitly allowlisted evidence to a fresh upload staging
 * directory. JSON is parsed, recursively sanitized, stringified, re-parsed,
 * schema-validated, written and read back. Text is sanitized and checked for
 * residual credentials. Candidate.tgz and screenshots are validated but never
 * altered. Links are never followed. The final manifest is regenerated and
 * verified against staged bytes.
 */
export function prepareUploadStaging(options: {
  kind: ArtifactKind
  sourceDir: string
  stagingDir: string
  expectedVersion?: string
}): UploadReport {
  const { kind } = options
  if (!Object.hasOwn(WHITELISTS, kind)) throw new Error(`unsupported artifact kind: ${String(kind)}`)
  if (typeof options.sourceDir !== 'string' || options.sourceDir.trim() === '') throw new Error('evidence source directory is required')
  if (typeof options.stagingDir !== 'string' || options.stagingDir.trim() === '') throw new Error('upload staging directory is required')
  const sourceDir = path.resolve(options.sourceDir)
  const stagingDir = path.resolve(options.stagingDir)
  if (!fs.existsSync(sourceDir)) throw new Error(`evidence source directory is missing: ${sourceDir}`)
  const sourceStat = fs.lstatSync(sourceDir)
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Error('evidence source must be a regular directory')
  if (pathsOverlap(sourceDir, stagingDir) || pathInside(sourceDir, stagingDir)) {
    throw new Error('upload staging directory must be a separate directory that does not overlap the raw evidence directory')
  }
  if (fs.existsSync(stagingDir)) {
    const stagingStat = fs.lstatSync(stagingDir)
    if (!stagingStat.isDirectory() || stagingStat.isSymbolicLink()) throw new Error('upload staging path must be a regular directory')
    if (fs.readdirSync(stagingDir).length !== 0) throw new Error(`refusing to reuse non-empty upload staging directory: ${stagingDir}`)
  } else {
    fs.mkdirSync(stagingDir, { recursive: true })
  }
  const stagingReal = fs.realpathSync.native(stagingDir)
  const report: UploadReport = {
    schema: 1,
    kind,
    generatedAt: new Date().toISOString(),
    copied: [],
    skipped: [],
    blocked: [],
    manifest: 'evidence-sha256.csv',
    jsonFilesVerified: [],
  }

  let entries: Array<{ path: string; kind: 'file' | 'directory' | 'symlink' | 'other' }> = []
  try {
    entries = listSourceEntries(sourceDir)
  } catch (error) {
    report.blocked.push({ path: '.', reason: `cannot enumerate evidence directory: ${error instanceof Error ? error.message : String(error)}` })
  }
  for (const entry of entries) {
    if (entry.kind === 'directory') continue
    if (!isAllowed(kind, entry.path)) {
      report.skipped.push({
        path: entry.path,
        reason: entry.kind === 'symlink' ? 'symbolic link/junction outside allowlist is never followed' : 'not in artifact allowlist',
      })
      if (entry.kind === 'symlink') report.blocked.push({ path: entry.path, reason: 'symbolic link or directory junction is forbidden in evidence' })
      continue
    }
    if (entry.kind === 'symlink' || entry.kind === 'other') {
      report.blocked.push({ path: entry.path, reason: 'allowlisted path is a symbolic link, junction or non-regular file' })
      continue
    }
    const source = path.join(sourceDir, ...entry.path.split('/'))
    const destination = path.join(stagingReal, ...entry.path.split('/'))
    try {
      assertContainedPath(sourceDir, source, `upload source ${entry.path}`)
      assertContainedPath(stagingReal, destination, `upload staging ${entry.path}`)
      const stat = fs.lstatSync(source)
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('not a regular file')
      if (BINARY_COPY.has(entry.path)) {
        validateBinaryCandidate(source, options.expectedVersion)
        fs.mkdirSync(path.dirname(destination), { recursive: true })
        fs.writeFileSync(destination, fs.readFileSync(source))
      } else if (entry.path.toLowerCase().endsWith('.png')) {
        validatePngFile(source, entry.path)
        fs.mkdirSync(path.dirname(destination), { recursive: true })
        fs.writeFileSync(destination, fs.readFileSync(source))
      } else if (isJsonFile(entry.path)) {
        stageStructuredJson(source, destination, entry.path)
        report.jsonFilesVerified.push(entry.path)
      } else {
        const original = readUtf8Text(source)
        const sanitized = sanitizeText(original)
        assertNoResidualSecrets(sanitized, entry.path)
        writeVerifiedText(destination, sanitized)
      }
      report.copied.push(entry.path)
    } catch (error) {
      try { fs.rmSync(destination, { recursive: true, force: true }) } catch { /* staging is fresh; best effort */ }
      report.blocked.push({ path: entry.path, reason: error instanceof Error ? error.message : String(error) })
    }
  }
  report.copied.sort()
  report.skipped.sort((left, right) => left.path.localeCompare(right.path))
  report.blocked.sort((left, right) => left.path.localeCompare(right.path))
  report.jsonFilesVerified.push('upload-report.json')
  report.jsonFilesVerified = [...new Set(report.jsonFilesVerified)].sort()
  const reportText = JSON.stringify(report, null, 2) + '\n'
  assertNoResidualSecrets(reportText, 'upload-report.json')
  fs.writeFileSync(path.join(stagingReal, 'upload-report.json'), reportText, 'utf8')
  const reportErrors = validateStagingJsonFiles(stagingReal)
  if (reportErrors.length > 0) throw new Error(`staged JSON validation failed: ${reportErrors.join('; ')}`)
  writeEvidenceManifest(stagingReal)
  const manifestErrors = verifyEvidenceManifest(stagingReal)
  if (manifestErrors.length > 0) throw new Error(`staged evidence manifest verification failed: ${manifestErrors.join('; ')}`)
  return report
}
