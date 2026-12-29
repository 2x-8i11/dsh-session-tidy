import { VALID_NODE_ARCHES } from './environment-record.ts'

const COMMIT_RE = /^[0-9a-f]{40}$/
const SHA256_RE = /^[0-9a-f]{64}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(record: Record<string, unknown>, key: string, label: string, errors: string[]): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim() === '') {
    errors.push(`${label}.${key} must be a non-empty string`)
    return ''
  }
  return value
}

function optionalString(record: Record<string, unknown>, key: string, label: string, errors: string[]): void {
  if (Object.hasOwn(record, key) && (typeof record[key] !== 'string' || String(record[key]).trim() === '')) {
    errors.push(`${label}.${key} must be a non-empty string when present`)
  }
}

function requireStringArray(record: Record<string, unknown>, key: string, label: string, errors: string[]): void {
  const value = record[key]
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    errors.push(`${label}.${key} must be an array of strings`)
  }
}

function requireNonNegativeInteger(record: Record<string, unknown>, key: string, label: string, errors: string[]): void {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    errors.push(`${label}.${key} must be a non-negative integer`)
  }
}

function requireBoolean(record: Record<string, unknown>, key: string, label: string, errors: string[]): void {
  if (typeof record[key] !== 'boolean') errors.push(`${label}.${key} must be a boolean`)
}

function requireBaseRunMetadata(record: Record<string, unknown>, label: string, errors: string[]): void {
  const runId = requireString(record, 'runId', label, errors)
  if (runId !== '' && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)) errors.push(`${label}.runId is malformed`)
  const attempt = requireString(record, 'runAttempt', label, errors)
  if (attempt !== '' && !/^[1-9]\d{0,3}$/.test(attempt)) errors.push(`${label}.runAttempt is malformed`)
  const workflow = requireString(record, 'workflowSha', label, errors)
  if (workflow !== '' && !COMMIT_RE.test(workflow)) errors.push(`${label}.workflowSha must be a 40-character lowercase commit SHA`)
}

function requirePlatformRunMetadata(record: Record<string, unknown>, label: string, errors: string[]): void {
  requireBaseRunMetadata(record, label, errors)
  const source = requireString(record, 'candidateSourceSha', label, errors)
  if (source !== '' && !COMMIT_RE.test(source)) errors.push(`${label}.candidateSourceSha must be a 40-character lowercase commit SHA`)
  const candidate = requireString(record, 'candidateSha256', label, errors)
  if (candidate !== '' && !SHA256_RE.test(candidate)) errors.push(`${label}.candidateSha256 must be a lowercase SHA-256 digest`)
}

function validateCaseList(value: unknown, label: string, errors: string[], rich: boolean): void {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${label} must be a non-empty array`)
    return
  }
  for (const [index, item] of value.entries()) {
    if (!isRecord(item)) {
      errors.push(`${label}[${index}] must be an object`)
      continue
    }
    requireString(item, 'id', `${label}[${index}]`, errors)
    requireString(item, 'name', `${label}[${index}]`, errors)
    requireString(item, 'status', `${label}[${index}]`, errors)
    if (rich) {
      requireString(item, 'platform', `${label}[${index}]`, errors)
      for (const key of ['startedAt', 'endedAt', 'operation', 'expected', 'actual']) {
        requireString(item, key, `${label}[${index}]`, errors)
      }
      for (const key of ['exitCode', 'statusCode']) {
        if (!(item[key] === null || (typeof item[key] === 'number' && Number.isInteger(item[key])))) {
          errors.push(`${label}[${index}].${key} must be an integer or null`)
        }
      }
      requireStringArray(item, 'evidence', `${label}[${index}]`, errors)
    }
  }
}

function validateEnvironment(value: Record<string, unknown>, errors: string[]): void {
  const label = 'environment.json'
  if (value.kind !== 'platform-evidence') errors.push(`${label}.kind must be platform-evidence`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  requirePlatformRunMetadata(value, label, errors)
  for (const key of ['runMode', 'generatedAt', 'packageName', 'packageVersion', 'dshVersion', 'platform',
    'processPlatform', 'observerPlatform', 'runnerOs', 'arch', 'nodeVersion', 'npmVersion', 'osRelease', 'osVersion',
    'isolatedRoot', 'dshHome', 'profileDir', 'workspace', 'home', 'documents', 'browserTempRoot']) {
    requireString(value, key, label, errors)
  }
  const arch = value.arch
  if (typeof arch === 'string' && !(VALID_NODE_ARCHES as readonly string[]).includes(arch)) {
    errors.push(`${label}.arch must be a canonical Node.js architecture`)
  }
  const platform = value.platform
  const processPlatform = value.processPlatform
  if (platform === 'windows' && processPlatform !== 'win32') errors.push(`${label}.processPlatform must be win32 for windows`)
  if (platform === 'linux' && processPlatform !== 'linux') errors.push(`${label}.processPlatform must be linux for linux`)
  if (platform !== 'windows' && platform !== 'linux') errors.push(`${label}.platform must be windows or linux`)
}

function validatePlatformResults(value: Record<string, unknown>, errors: string[]): void {
  const label = 'results.json'
  if (value.kind !== 'platform-results') errors.push(`${label}.kind must be platform-results`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  requirePlatformRunMetadata(value, label, errors)
  for (const key of ['platform', 'generatedAt', 'overallStatus', 'packageVersion', 'dshVersion']) requireString(value, key, label, errors)
  validateCaseList(value.cases, `${label}.cases`, errors, true)
}

function validateHttpResults(value: Record<string, unknown>, errors: string[]): void {
  const label = 'http-results.json'
  if (value.kind !== 'http-results') errors.push(`${label}.kind must be http-results`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  requirePlatformRunMetadata(value, label, errors)
  for (const key of ['platform', 'processPlatform']) requireString(value, key, label, errors)
  for (const key of ['firstRun', 'coldStart']) {
    if (Object.hasOwn(value, key) && !isRecord(value[key])) errors.push(`${label}.${key} must be an object when present`)
  }
  if (isRecord(value.firstRun) && value.firstRun.lateRetention !== undefined) {
    const late = value.firstRun.lateRetention
    if (!isRecord(late)) errors.push(`${label}.firstRun.lateRetention must be an object`)
    else {
      if (!isRecord(late.meta) || late.meta.status !== 200) errors.push(`${label}.firstRun.lateRetention.meta.status must be 200`)
      if (!isRecord(late.data)) errors.push(`${label}.firstRun.lateRetention.data must be an object`)
    }
  }
}

function validateIsolationFacts(value: Record<string, unknown>, errors: string[]): void {
  const label = 'isolation-facts.json'
  if (value.kind !== 'isolation-facts') errors.push(`${label}.kind must be isolation-facts`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  requireString(value, 'isolatedRoot', label, errors)
  requireString(value, 'childDshHome', label, errors)
  requireString(value, 'firstObserverPlatform', label, errors)
  requireString(value, 'coldObserverPlatform', label, errors)
  requireString(value, 'runnerPlatform', label, errors)
  for (const key of ['childDshHomeMatchesIsolated', 'childHomeMatchesIsolated', 'firstObserverPresent',
    'coldObserverPresent', 'firstObserverProfileHomeMatches', 'firstObserverProfileDirMatches',
    'coldObserverProfileHomeMatches', 'coldObserverProfileDirMatches', 'firstObserverCwdMatches',
    'coldObserverCwdMatches', 'observerPlatformsMatchRunner', 'dshHomeInsideRoot', 'profileInsideRoot',
    'workspaceInsideRoot', 'documentsInsideRoot', 'browserDataInsideRoot', 'tempInsideRoot', 'patchInsideRoot',
    'credentialKeysPassed', 'noProtectedDshHomeOverlap']) {
    requireBoolean(value, key, label, errors)
  }
  requireNonNegativeInteger(value, 'credentialKeyCount', label, errors)
  requireNonNegativeInteger(value, 'protectedDshHomesChecked', label, errors)
  requireStringArray(value, 'overlappingProtectedDshHomes', label, errors)
  if (Object.hasOwn(value, 'credentialKeys')) {
    const names = value.credentialKeys
    if (!Array.isArray(names) || names.some((item) => typeof item !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(item))) {
      errors.push(`${label}.credentialKeys must be an array of safe environment variable names`)
    }
  }
}

function validateSyntheticSession(value: Record<string, unknown>, errors: string[]): void {
  const label = 'synthetic-session.json'
  if (value.kind !== 'synthetic-session') errors.push(`${label}.kind must be synthetic-session`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  requirePlatformRunMetadata(value, label, errors)
  for (const key of ['platform', 'sessionId', 'file', 'method', 'reason']) requireString(value, key, label, errors)
  requireNonNegativeInteger(value, 'priorEvents', label, errors)
  requireStringArray(value, 'appendedEvents', label, errors)
  requireStringArray(value, 'cacheEntriesRemoved', label, errors)
}

function validateInfrastructureResults(value: Record<string, unknown>, errors: string[]): void {
  const label = 'infrastructure-results.json'
  if (value.kind !== 'infrastructure-results') errors.push(`${label}.kind must be infrastructure-results`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  requireBaseRunMetadata(value, label, errors)
  const source = requireString(value, 'candidateSourceSha', label, errors)
  if (source !== '' && !COMMIT_RE.test(source)) errors.push(`${label}.candidateSourceSha must be a 40-character lowercase commit SHA`)
  requireString(value, 'overallStatus', label, errors)
  requireString(value, 'generatedAt', label, errors)
  validateCaseList(value.cases, `${label}.cases`, errors, false)
  if (!Array.isArray(value.scenarios) || value.scenarios.length === 0) errors.push(`${label}.scenarios must be a non-empty array`)
  else {
    for (const [index, item] of value.scenarios.entries()) {
      if (!isRecord(item)) { errors.push(`${label}.scenarios[${index}] must be an object`); continue }
      requireString(item, 'id', `${label}.scenarios[${index}]`, errors)
      requireString(item, 'group', `${label}.scenarios[${index}]`, errors)
      requireString(item, 'name', `${label}.scenarios[${index}]`, errors)
      requireString(item, 'status', `${label}.scenarios[${index}]`, errors)
    }
  }
  if (Object.hasOwn(value, 'filteredRun')) requireBoolean(value, 'filteredRun', label, errors)
  if (Object.hasOwn(value, 'finalizationFailures')) requireStringArray(value, 'finalizationFailures', label, errors)
}

function validatePackageResults(value: Record<string, unknown>, errors: string[]): void {
  const label = 'package-results.json'
  if (value.kind !== 'package-results') errors.push(`${label}.kind must be package-results`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  if (value.platform !== 'package') errors.push(`${label}.platform must be package`)
  requireBaseRunMetadata(value, label, errors)
  for (const key of ['expectedDshVersion', 'overallStatus', 'version', 'generatedAt']) requireString(value, key, label, errors)
  const source = requireString(value, 'sourceSha', label, errors)
  if (source !== '' && !COMMIT_RE.test(source)) errors.push(`${label}.sourceSha must be a 40-character lowercase commit SHA`)
  const candidate = value.candidateSha
  if (value.overallStatus === 'PASS') {
    if (typeof candidate !== 'string' || !SHA256_RE.test(candidate)) {
      errors.push(`${label}.candidateSha must be a lowercase SHA-256 digest when overallStatus is PASS`)
    }
  } else if (typeof candidate !== 'string' || (candidate !== '' && !SHA256_RE.test(candidate))) {
    errors.push(`${label}.candidateSha must be empty or a lowercase SHA-256 digest`)
  }
  validateCaseList(value.cases, `${label}.cases`, errors, false)
}

function validatePackageMetadata(value: Record<string, unknown>, errors: string[]): void {
  const label = 'package-metadata.json'
  if (value.kind !== 'package-metadata') errors.push(`${label}.kind must be package-metadata`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  if (!isRecord(value.manifest)) errors.push(`${label}.manifest must be an object`)
  requireBaseRunMetadata(value, label, errors)
  const source = requireString(value, 'sourceSha', label, errors)
  if (source !== '' && !COMMIT_RE.test(source)) errors.push(`${label}.sourceSha must be a 40-character lowercase commit SHA`)
  const candidate = requireString(value, 'candidateSha', label, errors)
  if (candidate !== '' && !SHA256_RE.test(candidate)) errors.push(`${label}.candidateSha must be a lowercase SHA-256 digest`)
  if (!Array.isArray(value.files) || value.files.length === 0) errors.push(`${label}.files must be a non-empty array`)
  else {
    for (const [index, item] of value.files.entries()) {
      if (!isRecord(item)) { errors.push(`${label}.files[${index}] must be an object`); continue }
      requireString(item, 'path', `${label}.files[${index}]`, errors)
      requireNonNegativeInteger(item, 'size', `${label}.files[${index}]`, errors)
    }
  }
  requireNonNegativeInteger(value, 'fileCount', label, errors)
  requireStringArray(value, 'requiredFiles', label, errors)
}

function validateNpmPack(value: unknown, errors: string[]): void {
  const label = 'npm-pack.json'
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${label} must be a non-empty array`)
    return
  }
  const entry = value[0]
  if (!isRecord(entry)) { errors.push(`${label}[0] must be an object`); return }
  for (const key of ['filename', 'name', 'version']) requireString(entry, key, `${label}[0]`, errors)
  if (!Array.isArray(entry.files) || entry.files.length === 0) errors.push(`${label}[0].files must be a non-empty array`)
  else {
    for (const [index, item] of entry.files.entries()) {
      if (!isRecord(item)) { errors.push(`${label}[0].files[${index}] must be an object`); continue }
      requireString(item, 'path', `${label}[0].files[${index}]`, errors)
      if (item.size !== undefined) requireNonNegativeInteger(item, 'size', `${label}[0].files[${index}]`, errors)
    }
  }
}

function validateSummary(value: Record<string, unknown>, errors: string[]): void {
  const label = 'summary.json'
  if (value.kind !== 'integration-summary') errors.push(`${label}.kind must be integration-summary`)
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  requireString(value, 'generatedAt', label, errors)
  if (value.overallStatus !== 'PASS' && value.overallStatus !== 'FAIL') errors.push(`${label}.overallStatus must be PASS or FAIL`)
  requireStringArray(value, 'failures', label, errors)
  if (value.overallStatus === 'PASS') {
    const candidate = requireString(value, 'candidateSha', label, errors)
    if (candidate !== '' && !SHA256_RE.test(candidate)) errors.push(`${label}.candidateSha must be a SHA-256 digest`)
  } else if (typeof value.candidateSha !== 'string' || (value.candidateSha !== '' && !SHA256_RE.test(value.candidateSha))) {
    errors.push(`${label}.candidateSha must be empty or a SHA-256 digest`)
  }
  if (!isRecord(value.run)) errors.push(`${label}.run must be an object`)
  else {
    for (const key of ['workflowSha', 'sourceSha', 'runId', 'runAttempt', 'packageVersion', 'expectedDshVersion']) {
      if (value.overallStatus === 'PASS') {
        requireString(value.run, key, `${label}.run`, errors)
      } else if (typeof value.run[key] !== 'string') {
        errors.push(`${label}.run.${key} must be a string`)
      }
    }
  }
  if (!isRecord(value.platforms)) errors.push(`${label}.platforms must be an object`)
  if (!isRecord(value.cases)) errors.push(`${label}.cases must be an object`)
  else {
    for (const key of ['infrastructure', 'scenarios', 'package', 'windows', 'linux']) {
      if (!Array.isArray(value.cases[key])) errors.push(`${label}.cases.${key} must be an array`)
    }
    if (!isRecord(value.cases.B08) || typeof value.cases.B08.status !== 'string') errors.push(`${label}.cases.B08 must be an object with status`)
  }
}

function validateUploadReport(value: Record<string, unknown>, errors: string[]): void {
  const label = 'upload-report.json'
  if (value.schema !== 1) errors.push(`${label}.schema must be 1`)
  if (!['infrastructure', 'package', 'platform', 'summary'].includes(String(value.kind))) errors.push(`${label}.kind is invalid`)
  requireString(value, 'generatedAt', label, errors)
  requireString(value, 'manifest', label, errors)
  requireStringArray(value, 'copied', label, errors)
  for (const key of ['skipped', 'blocked']) {
    if (!Array.isArray(value[key])) { errors.push(`${label}.${key} must be an array`); continue }
    for (const [index, item] of (value[key] as unknown[]).entries()) {
      if (!isRecord(item)) { errors.push(`${label}.${key}[${index}] must be an object`); continue }
      requireString(item, 'path', `${label}.${key}[${index}]`, errors)
      requireString(item, 'reason', `${label}.${key}[${index}]`, errors)
    }
  }
  if (Object.hasOwn(value, 'jsonFilesVerified')) requireStringArray(value, 'jsonFilesVerified', label, errors)
}

export function validateEvidenceJson(relativePath: string, value: unknown): string[] {
  const errors: string[] = []
  const name = relativePath.replaceAll('\\', '/').split('/').pop() ?? relativePath
  if (name === 'npm-pack.json') {
    validateNpmPack(value, errors)
    return errors
  }
  if (!isRecord(value)) return [`${name} must be a JSON object`]
  switch (name) {
    case 'environment.json': validateEnvironment(value, errors); break
    case 'results.json': validatePlatformResults(value, errors); break
    case 'http-results.json': validateHttpResults(value, errors); break
    case 'isolation-facts.json': validateIsolationFacts(value, errors); break
    case 'synthetic-session.json': validateSyntheticSession(value, errors); break
    case 'infrastructure-results.json': validateInfrastructureResults(value, errors); break
    case 'package-results.json': validatePackageResults(value, errors); break
    case 'package-metadata.json': validatePackageMetadata(value, errors); break
    case 'summary.json': validateSummary(value, errors); break
    case 'upload-report.json': validateUploadReport(value, errors); break
    default: break
  }
  return errors
}
