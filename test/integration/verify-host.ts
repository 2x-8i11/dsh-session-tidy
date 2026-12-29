import fs from 'node:fs'
import path from 'node:path'

import { DSH_VERSION, OBSERVER_PACKAGE_NAME, PACKAGE_NAME, EXPECTED_VERSION, pathInside, samePath, type IsolatedEnvironment } from './environment.ts'
import type { DshBrowser } from './dsh-runtime.ts'
import { validateJsonResponse } from './http.ts'
import { sanitizeText } from './sanitize.ts'

export const PREFERENCES_ENDPOINT = '/plugins/dsh-session-tidy/preferences'
export const RETENTION_VIEW_ENDPOINT = '/plugins/dsh-session-tidy/retention'
export const RETENTION_ENDPOINT = '/plugins/dsh-session-tidy/retention?policyOnly=1'
export const OBSERVER_ENDPOINT = '/__session-tidy-integration__/state'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object`)
  return value
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`${label} must be a non-empty string`)
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`)
  return value
}

function requireNonNegativeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`)
  return value
}

function assertZeroDependencyObject(value: unknown, label: string): void {
  const record = requireRecord(value, label)
  if (Object.keys(record).length !== 0) throw new Error(`${label} must be empty`)
}

export function assertObserverState(
  stateValue: unknown,
  options: {
    env: IsolatedEnvironment
    expectedPlatform: 'windows' | 'linux'
    expectedVersion?: string
    expectedDshVersion?: string
    repoRoot: string
    candidateSourceDir: string
  },
): Record<string, unknown> {
  const state = requireRecord(stateValue, 'observer state')
  const expectedPlatform = options.expectedPlatform === 'windows' ? 'win32' : 'linux'
  const expectedVersion = options.expectedVersion ?? EXPECTED_VERSION
  const expectedDshVersion = options.expectedDshVersion ?? DSH_VERSION
  const processInfo = requireRecord(state.process, 'observer process')
  if (processInfo.platform !== expectedPlatform) throw new Error(`observer process platform ${String(processInfo.platform)} is not ${expectedPlatform}`)
  if (processInfo.arch !== process.arch) throw new Error(`observer process arch ${String(processInfo.arch)} does not match runner arch ${process.arch}`)
  if (String(processInfo.node ?? '').replace(/^v/, '') !== process.version.replace(/^v/, '')) {
    throw new Error(`observer Node version ${String(processInfo.node)} does not match runner ${process.version}`)
  }
  const profile = requireRecord(state.profile, 'observer profile')
  if (!samePath(requireString(profile.home, 'profile.home'), options.env.dshHome)) throw new Error('observer profile home is not the isolated DSH_HOME')
  if (!samePath(requireString(profile.dir, 'profile.dir'), options.env.profileDir)) throw new Error('observer profile dir is not the isolated profile')
  if (!samePath(requireString(profile.cwd, 'profile.cwd'), options.env.workspace)) throw new Error('observer profile cwd is not the isolated workspace')
  if (profile.runtimeVersion !== expectedDshVersion) throw new Error(`observer runtimeVersion ${String(profile.runtimeVersion)} is not ${expectedDshVersion}`)
  const bundles = profile.startedBundles
  if (!Array.isArray(bundles)) throw new Error('observer startedBundles must be an array')
  if (bundles.filter((item) => item === PACKAGE_NAME).length !== 1) throw new Error('candidate bundle is not registered exactly once')
  if (bundles.filter((item) => item === OBSERVER_PACKAGE_NAME).length !== 1) throw new Error('observer bundle is not registered exactly once')

  const candidate = requireRecord(state.candidate, 'observer candidate')
  if (candidate.name !== PACKAGE_NAME) throw new Error(`observer candidate name ${String(candidate.name)} is wrong`)
  if (candidate.version !== expectedVersion) throw new Error(`observer candidate version ${String(candidate.version)} is not ${expectedVersion}`)
  assertZeroDependencyObject(candidate.dependencies, 'candidate dependencies')
  assertZeroDependencyObject(candidate.optionalDependencies, 'candidate optionalDependencies')
  assertZeroDependencyObject(candidate.peerDependencies, 'candidate peerDependencies')
  const installedReal = requireString(candidate.realPackageDir, 'candidate realPackageDir')
  const installedManifest = requireString(candidate.resolvedManifestPath, 'candidate resolvedManifestPath')
  const resolvedReal = fs.existsSync(installedManifest) ? fs.realpathSync.native(installedManifest) : path.resolve(installedManifest)
  if (!pathInside(installedReal, resolvedReal)) throw new Error('candidate manifest does not resolve inside the installed package directory')
  const profileReal = fs.realpathSync.native(options.env.profileDir)
  if (!pathInside(profileReal, installedReal)) throw new Error('candidate did not load from the isolated profile install directory')
  for (const source of [options.repoRoot, options.candidateSourceDir]) {
    const real = fs.existsSync(source) ? fs.realpathSync.native(source) : path.resolve(source)
    if (pathInside(real, installedReal)) throw new Error('candidate package resolves into a source checkout instead of the installed artifact')
  }
  const dsh = requireRecord(candidate.dsh, 'candidate dsh metadata')
  const bundle = requireRecord(dsh.bundle, 'candidate dsh.bundle')
  if (bundle.patch !== './cordis.patch.yml') throw new Error('candidate bundle patch metadata is missing')
  const client = requireRecord(dsh.client, 'candidate dsh.client')
  if (client.platform !== 'web') throw new Error('candidate client platform is not web')

  const tools = requireRecord(state.tools, 'observer tools')
  if (!Array.isArray(tools.names)) throw new Error('observer tool names must be an array')
  if (tools.names.filter((item) => item === 'cleanup_files').length !== 1) throw new Error('cleanup_files is not registered exactly once in the real host tool registry')
  const cleanup = requireRecord(tools.cleanupFiles, 'observer cleanupFiles')
  if (cleanup.present !== true || cleanup.count !== 1) throw new Error('cleanup_files registry evidence is missing or duplicated')
  if (typeof cleanup.description !== 'string' || cleanup.description.length < 20) throw new Error('cleanup_files has no observed host description')
  return state
}

export function validatePreferencesPayload(value: unknown, options: { expectedAutoAnalyze?: boolean } = {}): Record<string, unknown> {
  const payload = requireRecord(value, 'preferences response')
  const preferences = requireRecord(payload.preferences, 'preferences')
  const defaults = requireRecord(payload.defaults, 'preferences defaults')
  if (payload.file !== 'config.json') throw new Error('preferences response does not name config.json')
  requireBoolean(preferences.autoAnalyze, 'preferences.autoAnalyze')
  requireBoolean(defaults.autoAnalyze, 'defaults.autoAnalyze')
  for (const [target, label] of [[preferences, 'preferences'], [defaults, 'defaults']] as const) {
    if (target.modelMode !== 'follow' && target.modelMode !== 'fixed') throw new Error(`${label}.modelMode has an unexpected value`)
    if (target.provider !== null && typeof target.provider !== 'string') throw new Error(`${label}.provider has an unexpected type`)
    if (target.model !== null && typeof target.model !== 'string') throw new Error(`${label}.model has an unexpected type`)
    if (target.strategy !== 'basic' && target.strategy !== 'deep') throw new Error(`${label}.strategy has an unexpected value`)
  }
  if (defaults.autoAnalyze !== true || defaults.modelMode !== 'follow' || defaults.provider !== null
    || defaults.model !== null || defaults.strategy !== 'basic') {
    throw new Error('preferences defaults do not match the plugin protocol')
  }
  if (options.expectedAutoAnalyze !== undefined && preferences.autoAnalyze !== options.expectedAutoAnalyze) {
    throw new Error(`preferences.autoAnalyze is ${String(preferences.autoAnalyze)}, expected ${options.expectedAutoAnalyze}`)
  }
  return payload
}

export function validateRetentionPolicyPayload(value: unknown): Record<string, unknown> {
  const payload = requireRecord(value, 'retention policy response')
  const policy = requireRecord(payload.policy, 'retention policy')
  const maxDays = requireNonNegativeInteger(policy.maxDays, 'policy.maxDays')
  const maxBytes = requireNonNegativeInteger(policy.maxBytes, 'policy.maxBytes')
  if (maxDays !== 30 || maxBytes !== 1024 * 1024 * 1024) {
    throw new Error(`fresh isolated retention policy is ${maxDays}/${maxBytes}, expected 30/1073741824`)
  }
  return payload
}

/**
 * Validate the full GET /retention production view: policy, defaults, file,
 * trash summary and the explicit sweep state field. A null sweep is accepted
 * as "no abnormal state recorded", never as proof that a sweep ran. Any
 * known abnormal sweep status, unknown status, missing field or unavailable
 * trash summary is rejected.
 */
export function validateRetentionPayload(value: unknown, options: { requireEmpty?: boolean } = {}): Record<string, unknown> {
  const payload = requireRecord(value, 'retention response')
  validateRetentionPolicyPayload({ policy: payload.policy })
  const defaults = requireRecord(payload.defaults, 'retention defaults')
  const defaultMaxDays = requireNonNegativeInteger(defaults.maxDays, 'defaults.maxDays')
  const defaultMaxBytes = requireNonNegativeInteger(defaults.maxBytes, 'defaults.maxBytes')
  if (defaultMaxDays !== 30 || defaultMaxBytes !== 1024 * 1024 * 1024) {
    throw new Error(`retention defaults are ${defaultMaxDays}/${defaultMaxBytes}, expected 30/1073741824`)
  }
  if (payload.file !== 'config.json') throw new Error('retention response does not name config.json')
  const trash = requireRecord(payload.trash, 'retention trash')
  if (trash.available !== true) {
    const detail = typeof trash.error === 'string' ? ` (${trash.error})` : ''
    throw new Error(`retention trash state is unavailable${detail}`)
  }
  const counters = ['batches', 'files', 'bytes', 'abnormal', 'pending', 'eligibleBatches', 'eligibleBytes'] as const
  for (const key of counters) requireNonNegativeInteger(trash[key], `retention trash.${key}`)
  if (options.requireEmpty) {
    const nonZero = counters.filter((key) => trash[key] !== 0)
    if (nonZero.length > 0) throw new Error(`fresh isolated trash summary is not empty: ${nonZero.map((key) => `${key}=${String(trash[key])}`).join(', ')}`)
  }
  if (!Object.hasOwn(payload, 'sweep')) throw new Error('retention response is missing sweep field')
  const sweep = payload.sweep
  if (sweep !== null) {
    if (!isRecord(sweep)) throw new Error('retention sweep field has an invalid type')
    const status = sweep.status
    if (typeof status !== 'string' || status === '') throw new Error('retention sweep status is missing or not a string')
    const known = new Set(['failed', 'incomplete', 'policy-unavailable', 'busy'])
    if (!known.has(status)) throw new Error(`retention sweep reports an unknown or unexpected status: ${status}`)
    const extra = status === 'incomplete' && sweep.count !== undefined ? ` count=${String(sweep.count)}` : ''
    throw new Error(`retention sweep reports an abnormal state: ${status}${extra}`)
  }
  return payload
}

export interface HttpMeta {
  status: number
  contentType: string
  url: string
  redirected: boolean
  bytes: number
}

export async function fetchSameOriginJson(browser: DshBrowser, endpoint: string): Promise<{ data: unknown; meta: HttpMeta }> {
  const raw = await browser.currentPage.evaluate(async (target) => {
    const response = await fetch(target, { credentials: 'same-origin', cache: 'no-store', redirect: 'follow' })
    return {
      status: response.status,
      contentType: response.headers.get('content-type') ?? '',
      url: response.url,
      redirected: response.redirected,
      body: await response.text(),
    }
  }, endpoint)
  const data = validateJsonResponse(raw, { endpoint })
  return {
    data,
    meta: {
      status: raw.status,
      contentType: raw.contentType,
      url: sanitizeText(raw.url),
      redirected: raw.redirected,
      bytes: raw.body.length,
    },
  }
}

export async function checkUnauthenticatedRejected(baseUrl: string, endpoint: string): Promise<{ status: number; rejected: boolean; body: string }> {
  const url = new URL(endpoint, baseUrl)
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(15_000),
    headers: { accept: 'application/json' },
  })
  const bodyText = sanitizeText((await response.text()).slice(0, 300))
  const rejected = response.status === 401 || response.status === 403
  if (!rejected) throw new Error(`unauthenticated request to ${endpoint} returned HTTP ${response.status} instead of 401/403`)
  return { status: response.status, rejected, body: bodyText }
}

export async function verifyPluginHttp(options: {
  browser: DshBrowser
  env: IsolatedEnvironment
  expectedPlatform: 'windows' | 'linux'
  expectedVersion?: string
  expectedDshVersion?: string
  repoRoot: string
  candidateSourceDir: string
  expectedAutoAnalyze: boolean
  baseUrl: string
}): Promise<{
  preferences: unknown
  retention: unknown
  observer: unknown
  unauthenticated: { status: number; rejected: boolean; body: string }
  endpoints: Record<string, HttpMeta>
  observerEvidence: {
    candidateName: string
    candidateVersion: string
    dshVersion: string
    cleanupFilesCount: number
    toolCount: number
    installedRealDir: string
    startedBundles: string[]
  }
}> {
  const preferences = await fetchSameOriginJson(options.browser, PREFERENCES_ENDPOINT)
  const validatedPreferences = validatePreferencesPayload(preferences.data, { expectedAutoAnalyze: options.expectedAutoAnalyze })
  const retention = await fetchSameOriginJson(options.browser, RETENTION_ENDPOINT)
  const validatedRetention = validateRetentionPolicyPayload(retention.data)
  const observer = await fetchSameOriginJson(options.browser, OBSERVER_ENDPOINT)
  const observerState = assertObserverState(observer.data, {
    env: options.env,
    expectedPlatform: options.expectedPlatform,
    expectedVersion: options.expectedVersion,
    expectedDshVersion: options.expectedDshVersion,
    repoRoot: options.repoRoot,
    candidateSourceDir: options.candidateSourceDir,
  })
  const unauthenticated = await checkUnauthenticatedRejected(options.baseUrl, PREFERENCES_ENDPOINT)
  const candidate = requireRecord(observerState.candidate, 'observer candidate')
  const tools = requireRecord(observerState.tools, 'observer tools')
  const cleanupFiles = requireRecord(tools.cleanupFiles, 'observer cleanupFiles')
  const profile = requireRecord(observerState.profile, 'observer profile')
  return {
    preferences: validatedPreferences,
    retention: validatedRetention,
    observer: observerState,
    unauthenticated,
    endpoints: {
      preferences: preferences.meta,
      retention: retention.meta,
      observer: observer.meta,
    },
    observerEvidence: {
      candidateName: requireString(candidate.name, 'candidate name'),
      candidateVersion: requireString(candidate.version, 'candidate version'),
      dshVersion: requireString(profile.runtimeVersion, 'runtimeVersion'),
      cleanupFilesCount: Number(cleanupFiles.count),
      toolCount: Array.isArray(tools.names) ? tools.names.length : 0,
      installedRealDir: requireString(candidate.realPackageDir, 'candidate realPackageDir'),
      startedBundles: Array.isArray(profile.startedBundles) ? profile.startedBundles.map(String) : [],
    },
  }
}
