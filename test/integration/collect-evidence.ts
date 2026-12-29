import fs from 'node:fs'
import path from 'node:path'

import { writeEvidenceManifest, verifyEvidenceManifest } from './evidence.ts'

export const REQUIRED_PLATFORM_EVIDENCE = [
  'environment.json',
  'isolation-check.log',
  'install.log',
  'startup.log',
  'plugin-registration.log',
  'http-results.json',
  'browser-console.log',
  'restart.log',
  'cleanup.log',
  'candidate-verification.log',
  'synthetic-session.json',
  'results.json',
  'isolation-facts.json',
  'cold-startup.log',
  'screenshots/settings.png',
  'screenshots/analysis.png',
  'screenshots/trash.png',
  'evidence-sha256.csv',
] as const

export function ensureScreenshotDirectory(evidenceDir: string): string {
  const directory = path.join(evidenceDir, 'screenshots')
  fs.mkdirSync(directory, { recursive: true })
  return directory
}

export function finalizePlatformEvidence(evidenceDir: string): string[] {
  writeEvidenceManifest(evidenceDir)
  return verifyEvidenceManifest(evidenceDir, REQUIRED_PLATFORM_EVIDENCE)
}

export function requiredEvidenceFilesPresent(evidenceDir: string): string[] {
  const missing: string[] = []
  for (const relative of REQUIRED_PLATFORM_EVIDENCE) {
    if (relative === 'results.json' || relative === 'evidence-sha256.csv') continue
    const target = path.join(evidenceDir, ...relative.split('/'))
    if (!fs.existsSync(target) || fs.statSync(target).size === 0) missing.push(relative)
  }
  return missing
}
