import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const PACKAGE_NAME = '@2x-8i11/dsh-session-tidy'
export const EXPECTED_VERSION = '0.9.0'
export const DSH_VERSION = '0.4.0-rc.2'
export const OBSERVER_PACKAGE_NAME = '@2x-8i11/dsh-session-tidy-integration-observer'
export const TARGET_COMMIT_SHA = 'fd1ae5b7bde9d097130ae1a7d29f056e167319d1'

export interface IsolatedEnvironment {
  root: string
  dshHome: string
  profileDir: string
  home: string
  appData: string
  localAppData: string
  tempDir: string
  workspace: string
  documents: string
  browserData: string
  patchFile: string
  xdgConfigHome: string
  xdgCacheHome: string
  xdgDataHome: string
  xdgStateHome: string
  npmCache: string
  pnpmHome: string
}

export function assertCommitSha(value: unknown, label = 'commit SHA'): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/.test(value)) {
    throw new Error(`${label} must be a 40-character lowercase hexadecimal Git commit SHA; received ${JSON.stringify(value)}`)
  }
  return value
}

export function assertSafeSegment(value: unknown, label = 'path segment'): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new Error(`${label} must be a safe single path segment containing only letters, digits, dot, underscore and hyphen; received ${JSON.stringify(value)}`)
  }
  return value
}

function comparable(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Resolve the nearest existing ancestor and append the still-missing tail. */
function canonicalPath(value: string): string {
  const absolute = path.resolve(value)
  const tail: string[] = []
  let probe = absolute
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe)
    if (parent === probe) break
    tail.unshift(path.basename(probe))
    probe = parent
  }
  const real = fs.existsSync(probe) ? fs.realpathSync.native(probe) : probe
  return tail.length === 0 ? real : path.join(real, ...tail)
}

export function pathInside(root: string, target: string): boolean {
  const relative = path.relative(comparable(root), comparable(target))
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
}

export function pathsOverlap(left: string, right: string): boolean {
  const a = canonicalPath(left)
  const b = canonicalPath(right)
  return pathInside(a, b) || pathInside(b, a)
}

/**
 * Validate a concrete write/read/cleanup target immediately before use. It
 * rejects lexical escapes, any symbolic-link/junction component below the
 * trusted root (even one pointing back inside) and targets whose nearest
 * existing ancestor resolves outside the root.
 */
export function assertContainedPath(root: string, target: string, label = 'path'): string {
  if (typeof root !== 'string' || typeof target !== 'string' || root === '' || target === '' || root.includes('\0') || target.includes('\0')) {
    throw new Error(`${label} must be non-empty paths without null bytes`)
  }
  if (!fs.existsSync(root)) throw new Error(`${label} isolated root does not exist: ${root}`)
  const rootStat = fs.lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error(`${label} isolated root must be a regular non-link directory`)
  const rootReal = fs.realpathSync.native(root)
  const rootAbsolute = path.resolve(root)
  let resolved = path.isAbsolute(target) ? path.resolve(target) : path.resolve(rootReal, target)
  const candidateForms = [comparable(resolved), comparable(canonicalPath(resolved))]
  for (const form of candidateForms) {
    if (!pathInside(comparable(rootReal), form) && !pathInside(comparable(rootAbsolute), form)) {
      throw new Error(`${label} escapes the isolated root through a parent, link or junction: ${JSON.stringify(target)}`)
    }
    if (form === comparable(rootReal) || form === comparable(rootAbsolute)) {
      throw new Error(`${label} must stay below the isolated root, not equal the root itself`)
    }
  }
  const realCandidate = canonicalPath(resolved)
  if (!pathInside(comparable(rootReal), comparable(realCandidate))) {
    throw new Error(`${label} resolves outside the isolated root through a link or junction: ${JSON.stringify(target)}`)
  }
  // Walk existing components from the trusted real root and reject links/junctions.
  let current = rootReal
  let relative = path.relative(rootAbsolute, resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative)) relative = path.relative(rootReal, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes the isolated root: ${JSON.stringify(target)}`)
  }
  // Rebase onto the canonical real root so a short/long Windows path spelling
  // for the same directory cannot cause a false escape or hide a link.
  resolved = path.resolve(rootReal, relative)
  const parts = relative.split(path.sep).filter(Boolean)
  for (const part of parts) {
    current = path.join(current, part)
    if (!fs.existsSync(current)) {
      // fs.existsSync returns false for a broken link; lstat catches it.
      try {
        if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`${label} traverses a symbolic link or junction: ${JSON.stringify(target)}`)
      } catch (error) {
        if (error instanceof Error && /symbolic link|junction/i.test(error.message)) throw error
      }
      continue
    }
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink()) throw new Error(`${label} traverses a symbolic link or junction: ${JSON.stringify(target)}`)
  }
  return resolved
}

export function resolveInside(root: string, target: string, label = 'path'): string {
  if (typeof root !== 'string' || typeof target !== 'string' || root === '' || target === '' || target.includes('\0')) {
    throw new Error(`${label} must be a non-empty path without null bytes`)
  }
  const rootPath = path.resolve(root)
  if (target === '.') {
    if (!fs.existsSync(rootPath)) throw new Error(`${label} isolated root does not exist`)
    return fs.realpathSync.native(rootPath)
  }
  return assertContainedPath(rootPath, target, label)
}

export interface EnvironmentBoundary {
  userHomes: string[]
  dshHomes: string[]
  tempDir: string
}

/**
 * Capture the caller's real home/DSH_HOME boundaries before any child process
 * environment is constructed. We never read the contents of these directories.
 */
export function captureEnvironmentBoundary(
  environment: NodeJS.ProcessEnv = process.env,
  options: { homeDir?: string; tempDir?: string } = {},
): EnvironmentBoundary {
  const homes = new Set<string>()
  const explicitHome = options.homeDir ?? os.homedir()
  homes.add(canonicalPath(explicitHome))
  for (const key of ['HOME', 'USERPROFILE'] as const) {
    const value = environment[key]
    if (typeof value === 'string' && value.trim() !== '') homes.add(canonicalPath(value))
  }
  const dshHomes = new Set<string>()
  for (const home of homes) dshHomes.add(canonicalPath(path.join(home, '.dsh')))
  const explicitDshHome = environment.DSH_HOME
  if (typeof explicitDshHome === 'string' && explicitDshHome.trim() !== '') dshHomes.add(canonicalPath(explicitDshHome))
  return {
    userHomes: [...homes],
    dshHomes: [...dshHomes],
    tempDir: canonicalPath(options.tempDir ?? os.tmpdir()),
  }
}

export function assertIsolatedRoot(
  root: unknown,
  options: { environment?: NodeJS.ProcessEnv; homeDir?: string; tempDir?: string } = {},
): string {
  if (typeof root !== 'string' || root.trim() === '' || root.includes('\0')) {
    throw new Error('isolated root must be a non-empty absolute path')
  }
  if (!path.isAbsolute(root)) throw new Error(`isolated root must be absolute: ${JSON.stringify(root)}`)
  const requested = path.resolve(root)
  const boundary = captureEnvironmentBoundary(options.environment ?? process.env, {
    homeDir: options.homeDir,
    tempDir: options.tempDir,
  })
  const realTemp = boundary.tempDir
  if (!fs.existsSync(realTemp)) throw new Error(`OS temp directory does not exist: ${realTemp}`)
  const realRootCandidate = canonicalPath(requested)
  if (!pathInside(realTemp, realRootCandidate)) {
    throw new Error(`refusing non-isolated root outside the OS temp directory: ${requested}`)
  }
  if (fs.existsSync(requested) && fs.lstatSync(requested).isSymbolicLink()) {
    throw new Error(`refusing isolated root that is a symbolic link or junction: ${requested}`)
  }
  const realRoot = fs.existsSync(requested) ? fs.realpathSync.native(requested) : realRootCandidate
  for (const userHome of boundary.userHomes) {
    if (comparable(realRoot) === comparable(userHome)) throw new Error(`refusing to reuse the user home as isolated root: ${realRoot}`)
  }
  for (const dshHome of boundary.dshHomes) {
    if (pathsOverlap(realRoot, dshHome)) {
      throw new Error(`refusing isolated root that overlaps the real DSH_HOME or default DSH data directory: ${realRoot} overlaps ${dshHome}`)
    }
  }
  return realRoot
}

export function createIsolatedEnvironment(options: { runId: string; attempt: string; platform: string }): IsolatedEnvironment {
  const runId = assertSafeSegment(options.runId, 'run id')
  const attempt = assertSafeSegment(options.attempt, 'run attempt')
  const platform = assertSafeSegment(options.platform, 'platform')
  const root = path.join(os.tmpdir(), `dsh-session-tidy-integration-${runId}-${attempt}-${platform}-${process.pid}`)
  if (fs.existsSync(root)) throw new Error(`isolated environment already exists: ${root}`)
  fs.mkdirSync(root, { recursive: false })
  const realRoot = assertIsolatedRoot(root)
  const make = (name: string) => {
    const value = resolveInside(realRoot, name, 'isolated path')
    fs.mkdirSync(value, { recursive: true })
    assertContainedPath(realRoot, value, 'isolated path')
    return fs.realpathSync.native(value)
  }
  const dshHome = make('dsh-home')
  const profileDir = resolveInside(dshHome, 'profiles/web', 'isolated profile')
  fs.mkdirSync(profileDir, { recursive: true })
  assertContainedPath(realRoot, profileDir, 'isolated profile')
  const environment: IsolatedEnvironment = {
    root: realRoot,
    dshHome,
    profileDir,
    home: make('home'),
    appData: make('appdata'),
    localAppData: make('localappdata'),
    tempDir: make('tmp'),
    workspace: make('workspace'),
    documents: make('documents'),
    browserData: make('browser-data'),
    patchFile: path.join(realRoot, 'workspace-documents.patch.yml'),
    xdgConfigHome: make('xdg-config'),
    xdgCacheHome: make('xdg-cache'),
    xdgDataHome: make('xdg-data'),
    xdgStateHome: make('xdg-state'),
    npmCache: make('npm-cache'),
    pnpmHome: make('pnpm-home'),
  }
  for (const directory of [environment.dshHome, environment.profileDir, environment.home, environment.appData,
    environment.localAppData, environment.tempDir, environment.workspace, environment.documents, environment.browserData,
    environment.xdgConfigHome, environment.xdgCacheHome, environment.xdgDataHome, environment.xdgStateHome,
    environment.npmCache, environment.pnpmHome]) {
    assertContainedPath(realRoot, directory, 'isolated directory')
  }
  return environment
}

export function samePath(left: string, right: string): boolean {
  const leftPath = fs.existsSync(left) ? fs.realpathSync.native(left) : canonicalPath(left)
  const rightPath = fs.existsSync(right) ? fs.realpathSync.native(right) : canonicalPath(right)
  return comparable(leftPath) === comparable(rightPath)
}
