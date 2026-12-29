import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

import { EXPECTED_VERSION, PACKAGE_NAME, pathInside } from './environment.ts'

export const REQUIRED_CANDIDATE_FILES = [
  'package.json',
  'src/index.js',
  'src/ledger.js',
  'src/analyze.js',
  'src/trash.js',
  'src/preferences.js',
  'src/diagnostics.js',
  'src/client/panel/restoreSelection.ts',
  'src/client/panel/restoreTooltip.ts',
  'dist/client.js',
  'cordis.patch.yml',
  'locale/zh.json',
  'locale/en.json',
  'icon.svg',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
] as const

const FORBIDDEN_FILE_PATTERNS: readonly RegExp[] = [
  /^node_modules(?:\/|$)/i,
  /^test(?:\/|$)/i,
  /^\.github(?:\/|$)/i,
  /^\.git(?:\/|$)/i,
  /^scripts(?:\/|$)/i,
  /^tsconfig(?:\.[^/]*)?\.json$/i,
  /^AGENTS(?:\.local)?\.md$/i,
  /^TODO\.local\.md$/i,
  /^\.env(?:\.|$)/i,
  /^\.npmrc$/i,
  /(?:^|\/)(?:credentials?|secrets?)(?:[._-]|$)/i,
  /\.(?:log|tsbuildinfo|tgz|pem|key|p12|pfx)$/i,
]

export interface CandidateFileInfo {
  path: string
  size: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function runtimeDependencies(manifest: Record<string, unknown>, field: string): string[] {
  const value = manifest[field]
  if (value === undefined) return []
  if (!isRecord(value)) return [field + ' must be an object when present']
  return Object.keys(value)
}

export function validatePluginManifest(manifest: unknown, options: { expectedVersion?: string; expectedName?: string } = {}): void {
  if (!isRecord(manifest)) throw new Error('Candidate package manifest must be a JSON object')
  const expectedName = options.expectedName ?? PACKAGE_NAME
  const expectedVersion = options.expectedVersion ?? EXPECTED_VERSION
  if (manifest.name !== expectedName) {
    throw new Error(`Unexpected package name: ${JSON.stringify(manifest.name)} (expected ${expectedName})`)
  }
  if (manifest.version !== expectedVersion) {
    throw new Error(`Unexpected package version: ${JSON.stringify(manifest.version)} (expected ${expectedVersion})`)
  }
  if (manifest.type !== 'module') throw new Error('Candidate package must be a pure ESM package (type: module)')
  if (manifest.main !== 'src/index.js') throw new Error('Candidate package main must be src/index.js')
  const exports = manifest.exports
  if (!isRecord(exports) || exports['.'] !== './src/index.js' || exports['./client'] !== './dist/client.js'
    || exports['./package.json'] !== './package.json') {
    throw new Error('Candidate package exports must expose host, client and package.json entries')
  }
  const dsh = manifest.dsh
  const bundle = isRecord(dsh) ? dsh.bundle : undefined
  const client = isRecord(dsh) ? dsh.client : undefined
  if (!isRecord(bundle) || bundle.patch !== './cordis.patch.yml') {
    throw new Error('Candidate package must declare dsh.bundle.patch as ./cordis.patch.yml')
  }
  if (!isRecord(client) || client.platform !== 'web') {
    throw new Error('Candidate package must declare dsh.client.platform as web')
  }
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const keys = runtimeDependencies(manifest, field)
    if (keys.length > 0) throw new Error(`Runtime npm dependencies are forbidden for the plugin (${field}: ${keys.join(', ')})`)
  }
  if (Array.isArray(manifest.files)) {
    for (const item of manifest.files) {
      if (typeof item !== 'string') throw new Error('Candidate package files entries must be strings')
      if (/^(?:test(?:\/|$)|\.github(?:\/|$)|AGENTS(?:\.local)?\.md$|tsconfig)|node_modules/i.test(item)) {
        throw new Error(`Release file list must not include development files: ${item}`)
      }
    }
  }
}

function normalizeCandidatePath(value: string): string {
  let normalized = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^package\//, '')
  normalized = normalized.replace(/\/+/g, '/')
  if (normalized === '' || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').some((part) => part === '..')) {
    throw new Error(`Invalid path in candidate package: ${JSON.stringify(value)}`)
  }
  return normalized
}

export function validateCandidateFileList(files: readonly string[]): string[] {
  const normalized = files.map(normalizeCandidatePath)
  for (const file of normalized) {
    const forbidden = FORBIDDEN_FILE_PATTERNS.find((pattern) => pattern.test(file))
    if (forbidden) throw new Error(`Forbidden file in release package: ${file}`)
  }
  return normalized
}

function walkFiles(root: string, current = ''): CandidateFileInfo[] {
  const absolute = current === '' ? root : path.join(root, ...current.split('/'))
  const result: CandidateFileInfo[] = []
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    const relative = current === '' ? entry.name : current + '/' + entry.name
    const target = path.join(root, ...relative.split('/'))
    if (entry.isSymbolicLink()) throw new Error(`Candidate package contains a symbolic link: ${relative}`)
    if (entry.isDirectory()) result.push(...walkFiles(root, relative))
    else if (entry.isFile()) result.push({ path: relative, size: fs.statSync(target).size })
    else throw new Error(`Candidate package contains a non-regular file: ${relative}`)
  }
  return result
}

export function listFilesRecursive(root: string): CandidateFileInfo[] {
  return walkFiles(root).sort((left, right) => left.path.localeCompare(right.path))
}

export function validateCandidateDirectory(root: string, options: { expectedVersion?: string; expectedName?: string } = {}): CandidateFileInfo[] {
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error(`Candidate package directory is missing: ${root}`)
  const manifestPath = path.join(root, 'package.json')
  if (!fs.existsSync(manifestPath)) throw new Error('Missing required file in candidate package: package.json')
  let manifest: unknown
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    throw new Error(`Candidate package manifest is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  validatePluginManifest(manifest, options)
  const files = listFilesRecursive(root)
  const list = validateCandidateFileList(files.map((file) => file.path))
  const byPath = new Map(files.map((file) => [file.path, file]))
  for (const required of REQUIRED_CANDIDATE_FILES) {
    if (!byPath.has(required)) throw new Error(`Missing required file in candidate package: ${required}`)
    if ((byPath.get(required)?.size ?? 0) === 0) throw new Error(`Required file in candidate package is empty: ${required}`)
  }
  for (const locale of ['locale/zh.json', 'locale/en.json']) {
    const value: unknown = JSON.parse(fs.readFileSync(path.join(root, ...locale.split('/')), 'utf8'))
    if (!isRecord(value) || !isRecord(value.meta)) throw new Error(`Locale file has an unexpected shape: ${locale}`)
  }
  const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  if (!patch.includes(PACKAGE_NAME) || !patch.includes('session-tidy')) throw new Error('cordis.patch.yml does not register the session-tidy bundle')
  const bundle = fs.readFileSync(path.join(root, 'dist', 'client.js'), 'utf8')
  if (!bundle.includes(PACKAGE_NAME)) throw new Error('dist/client.js does not contain the plugin module id')
  if (list.length !== files.length) throw new Error('Candidate package file list contains duplicate or inconsistent entries')
  return files
}

export function computeSha256(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

export function verifyCandidateHash(filePath: string, expectedHash: string): string {
  const expected = String(expectedHash).trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('Expected candidate SHA-256 must be a 64-character hexadecimal digest')
  const actual = computeSha256(filePath)
  if (actual !== expected) throw new Error(`Candidate SHA-256 mismatch: expected ${expected}, actual ${actual}`)
  return actual
}

function tarString(buffer: Buffer, offset: number, length: number): string {
  const slice = buffer.subarray(offset, offset + length)
  const end = slice.indexOf(0)
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8')
}

function parsePaxPath(data: Buffer): string | undefined {
  let text = data.toString('utf8')
  let result: string | undefined
  while (text.length > 0) {
    const space = text.indexOf(' ')
    if (space <= 0) break
    const length = Number.parseInt(text.slice(0, space), 10)
    if (!Number.isFinite(length) || length <= space + 1 || length > text.length) break
    const record = text.slice(space + 1, length - 1)
    const equals = record.indexOf('=')
    if (equals > 0) {
      const key = record.slice(0, equals)
      const value = record.slice(equals + 1)
      if (key === 'path') result = value
    }
    text = text.slice(length)
  }
  return result
}

export function readTarGzEntries(tgzPath: string): Map<string, Buffer> {
  const archive = zlib.gunzipSync(fs.readFileSync(tgzPath))
  const entries = new Map<string, Buffer>()
  let offset = 0
  let longName: string | undefined
  let paxPath: string | undefined
  let count = 0
  let totalBytes = 0
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    count += 1
    if (count > 20_000) throw new Error('Candidate archive has too many entries')
    const namePart = tarString(header, 0, 100)
    const prefix = tarString(header, 345, 155)
    const headerName = prefix === '' ? namePart : prefix + '/' + namePart
    const sizeText = tarString(header, 124, 12).trim()
    const size = sizeText === '' ? 0 : Number.parseInt(sizeText, 8)
    if (!Number.isFinite(size) || size < 0) throw new Error('Candidate archive has an invalid entry size')
    const type = String.fromCharCode(header[156] || 48)
    const dataStart = offset + 512
    if (dataStart + size > archive.length) throw new Error('Candidate archive is truncated')
    const data = archive.subarray(dataStart, dataStart + size)
    offset = dataStart + Math.ceil(size / 512) * 512
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/g, '')
      continue
    }
    if (type === 'x') {
      paxPath = parsePaxPath(data)
      continue
    }
    if (type === 'g') continue
    let name = longName ?? paxPath ?? headerName
    if (longName !== undefined) longName = undefined
    if (paxPath !== undefined) paxPath = undefined
    if (type === '5') continue
    if (type !== '0' && type !== '\0' && type !== '') {
      throw new Error(`Candidate archive contains an unsupported special entry type ${JSON.stringify(type)}: ${name}`)
    }
    const normalized = normalizeCandidatePath(name)
    if (entries.has(normalized)) throw new Error(`Candidate archive contains a duplicate entry: ${normalized}`)
    totalBytes += data.length
    if (totalBytes > 200 * 1024 * 1024) throw new Error('Candidate archive is unexpectedly large')
    entries.set(normalized, Buffer.from(data))
  }
  return entries
}

export function extractTarGz(tgzPath: string, destination: string): CandidateFileInfo[] {
  fs.mkdirSync(destination, { recursive: true })
  const root = fs.realpathSync.native(destination)
  const entries = readTarGzEntries(tgzPath)
  const files: CandidateFileInfo[] = []
  for (const [relative, data] of [...entries.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const target = path.resolve(root, ...relative.split('/'))
    if (!pathInside(root, target) || target === root) throw new Error(`Candidate archive entry escapes extraction root: ${relative}`)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, data, { mode: 0o644 })
    files.push({ path: relative, size: data.length })
  }
  return files
}
