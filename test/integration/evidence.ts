import fs from 'node:fs'
import path from 'node:path'

import { computeSha256 } from './validation.ts'
import { sanitizeText, sanitizeValue } from './sanitize.ts'

export type CaseStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIP' | 'NOT_APPLICABLE'

export interface CaseResult {
  id: string
  name: string
  platform: string
  startedAt: string
  endedAt: string
  operation: string
  expected: string
  actual: string
  status: CaseStatus
  exitCode: number | null
  statusCode: number | null
  evidence: string[]
  error?: string
}

export function writeTextFile(filePath: string, text: string, secrets: readonly string[] = []): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, sanitizeText(String(text ?? ''), secrets), 'utf8')
}

export function writeJsonFile(filePath: string, value: unknown, secrets: readonly string[] = []): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(sanitizeValue(value, secrets), null, 2) + '\n', 'utf8')
}

export function writeResults(
  evidenceDir: string,
  platform: string,
  cases: readonly CaseResult[],
  meta: Record<string, unknown> = {},
): { overallStatus: 'PASS' | 'FAIL'; cases: CaseResult[]; [key: string]: unknown } {
  fs.mkdirSync(evidenceDir, { recursive: true })
  const sanitizedCases = sanitizeValue([...cases]) as CaseResult[]
  const overallStatus = sanitizedCases.length > 0 && sanitizedCases.every((item) => item.status === 'PASS') ? 'PASS' : 'FAIL'
  const report = sanitizeValue({
    ...meta,
    platform,
    generatedAt: new Date().toISOString(),
    overallStatus,
    cases: sanitizedCases,
  }, []) as Record<string, unknown> & { overallStatus: 'PASS' | 'FAIL'; cases: CaseResult[] }
  fs.writeFileSync(path.join(evidenceDir, 'results.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  return report
}

function listFiles(root: string, current = ''): string[] {
  const absolute = current === '' ? root : path.join(root, ...current.split('/'))
  if (!fs.existsSync(absolute)) return []
  const result: string[] = []
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    const relative = current === '' ? entry.name : current + '/' + entry.name
    const target = path.join(root, ...relative.split('/'))
    const stat = fs.lstatSync(target)
    if (stat.isSymbolicLink()) throw new Error(`evidence directory contains a symbolic link or junction: ${relative}`)
    if (entry.isDirectory()) result.push(...listFiles(root, relative))
    else if (stat.isFile()) result.push(relative)
    else throw new Error(`evidence directory contains a non-regular file: ${relative}`)
  }
  return result.sort()
}

export function writeEvidenceManifest(evidenceDir: string): void {
  const rows = ['path,sha256']
  for (const relative of listFiles(evidenceDir)) {
    if (relative === 'evidence-sha256.csv') continue
    rows.push(`${relative},${computeSha256(path.join(evidenceDir, ...relative.split('/')))}`)
  }
  fs.writeFileSync(path.join(evidenceDir, 'evidence-sha256.csv'), rows.join('\n') + '\n', 'utf8')
}

export function verifyEvidenceManifest(evidenceDir: string, requiredFiles: readonly string[] = []): string[] {
  const failures: string[] = []
  const manifestPath = path.join(evidenceDir, 'evidence-sha256.csv')
  if (!fs.existsSync(manifestPath)) {
    return [`missing evidence manifest: ${manifestPath}`]
  }
  const manifestStat = fs.lstatSync(manifestPath)
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
    return [`evidence manifest must be a regular non-symlink file: ${manifestPath}`]
  }
  const listed = new Set<string>()
  for (const rawLine of fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line === 'path,sha256') continue
    const comma = line.lastIndexOf(',')
    if (comma <= 0) {
      failures.push(`malformed manifest line: ${line}`)
      continue
    }
    const relative = line.slice(0, comma)
    const expected = line.slice(comma + 1).trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      failures.push(`invalid manifest hash for ${relative}`)
      continue
    }
    if (relative.startsWith('/') || relative.includes('..') || relative.includes('\\')) {
      failures.push(`invalid manifest path: ${relative}`)
      continue
    }
    if (listed.has(relative)) {
      failures.push(`duplicate manifest entry: ${relative}`)
      continue
    }
    const target = path.join(evidenceDir, ...relative.split('/'))
    if (!fs.existsSync(target)) {
      failures.push(`manifest file is missing: ${relative}`)
      continue
    }
    const targetStat = fs.lstatSync(target)
    if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
      failures.push(`manifest entry is not a regular non-symlink file: ${relative}`)
      continue
    }
    const actual = computeSha256(target)
    if (actual !== expected) failures.push(`manifest hash mismatch for ${relative}`)
    listed.add(relative)
  }
  for (const required of requiredFiles) {
    if (required === 'evidence-sha256.csv') continue
    if (!listed.has(required)) failures.push(`required evidence file is not listed: ${required}`)
    const target = path.join(evidenceDir, ...required.split('/'))
    if (!fs.existsSync(target)) failures.push(`required evidence file is missing: ${required}`)
    else {
      const stat = fs.lstatSync(target)
      if (!stat.isFile() || stat.isSymbolicLink()) failures.push(`required evidence file is not a regular non-symlink file: ${required}`)
    }
  }
  function walk(current = ''): void {
    const absolute = current === '' ? evidenceDir : path.join(evidenceDir, ...current.split('/'))
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const relative = current === '' ? entry.name : current + '/' + entry.name
      const target = path.join(evidenceDir, ...relative.split('/'))
      const stat = fs.lstatSync(target)
      if (stat.isSymbolicLink()) {
        failures.push(`evidence directory contains a symbolic link or junction: ${relative}`)
      } else if (stat.isDirectory()) {
        walk(relative)
      } else if (!stat.isFile()) {
        failures.push(`evidence directory contains a non-regular file: ${relative}`)
      } else if (relative !== 'evidence-sha256.csv' && !listed.has(relative)) {
        failures.push(`evidence file is not covered by the manifest: ${relative}`)
      }
    }
  }
  walk()
  return failures
}
