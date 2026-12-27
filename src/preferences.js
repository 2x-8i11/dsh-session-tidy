// dsh-session-tidy — Preferences half.
//
// Two things the panel needs from the user and cannot guess: whether opening it
// should start an analysis at once, and which model analyses run on. Both live
// in the same config.json as the trash policy, so a settings write must keep the
// other section intact. The model catalog is the host's own live LLM directory,
// never a hard-coded list.
import { readPluginConfig, retentionFile, updatePluginConfig } from './trash.js'

export const DEFAULT_PREFERENCES = Object.freeze({
  autoAnalyze: true,
  modelMode: 'follow',
  provider: null,
  model: null,
  // 'basic': judge from the file list + metadata only (never reads the chat).
  // 'deep': also hand the analysis model a bounded excerpt of the session
  // transcript (what was asked, which tools ran, what changed).
  strategy: 'basic',
})

/** The one file both sections share. */
export function preferencesFile() {
  return retentionFile()
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Effective preferences. A missing or unreadable file means the defaults, and
 * one bad field falls back on its own without discarding the others.
 */
export function readPreferences(raw = readPluginConfig()) {
  const panel = asObject(raw?.panel)
  const analysis = asObject(raw?.analysis)
  const mode = analysis.modelMode === 'fixed' ? 'fixed' : 'follow'
  return {
    autoAnalyze: typeof panel.autoAnalyze === 'boolean' ? panel.autoAnalyze : DEFAULT_PREFERENCES.autoAnalyze,
    modelMode: mode,
    provider: text(analysis.provider) || null,
    model: text(analysis.model) || null,
    strategy: analysis.strategy === 'deep' ? 'deep' : 'basic',
  }
}

/**
 * Merge one preferences change into config.json, keeping every other section.
 * Written through a temporary file and a rename, like the retention policy.
 * @throws TypeError when a field is malformed; RangeError when a name is too long.
 */
export function writePreferences(patch = {}) {
  return updatePluginConfig((root) => {
    const current = readPreferences(root)
    const next = { ...current }

    if (patch.autoAnalyze !== undefined) {
      if (typeof patch.autoAnalyze !== 'boolean') throw new TypeError('autoAnalyze must be a boolean')
      next.autoAnalyze = patch.autoAnalyze
    }
    if (patch.modelMode !== undefined) {
      if (patch.modelMode !== 'follow' && patch.modelMode !== 'fixed') throw new TypeError('modelMode must be "follow" or "fixed"')
      next.modelMode = patch.modelMode
    }
    for (const key of ['provider', 'model']) {
      if (patch[key] === undefined) continue
      if (patch[key] === null || patch[key] === '') { next[key] = null; continue }
      if (typeof patch[key] !== 'string') throw new TypeError(key + ' must be a string')
      const value = patch[key].trim()
      if (value.length > 200) throw new RangeError(key + ' is too long (200 characters at most)')
      next[key] = value || null
    }
    if (patch.strategy !== undefined) {
      if (patch.strategy !== 'basic' && patch.strategy !== 'deep') throw new TypeError('strategy must be "basic" or "deep"')
      next.strategy = patch.strategy
    }
    if (next.modelMode === 'fixed' && (next.provider === null || next.model === null)) {
      throw new TypeError('a fixed analysis model needs both a provider and a model')
    }

    const panel = { ...asObject(root.panel), autoAnalyze: next.autoAnalyze }
    const analysis = { ...asObject(root.analysis), modelMode: next.modelMode, provider: next.provider, model: next.model, strategy: next.strategy }
    return { next: { ...root, panel, analysis }, result: next }
  })
}

function providerId(info) {
  if (typeof info?.id === 'string' && info.id !== '') return info.id
  if (typeof info?.provider === 'string' && info.provider !== '') return info.provider
  return ''
}

/**
 * The host's model directory, shaped for the settings page.
 * One provider failing to list its models must not take the menu down: the
 * provider stays listed with its error so the page can say why it is unusable.
 */
export async function readModelCatalog(llm) {
  if (!llm || typeof llm.listProviders !== 'function') {
    return { available: false, error: '宿主没有提供模型目录（llm.listProviders 不可用）', providers: [] }
  }
  let listed
  try {
    listed = llm.listProviders()
  } catch {
    return { available: false, error: '读取模型目录失败', providers: [] }
  }
  const providers = []
  for (const info of Array.isArray(listed) ? listed : []) {
    const id = providerId(info)
    if (id === '') continue
    let models = []
    let error = null
    try {
      if (typeof llm.listModels === 'function') models = await llm.listModels(id)
      else error = '该宿主不支持列出模型'
    } catch {
      error = '读取提供方的模型列表失败'
    }
    providers.push({
      id,
      name: typeof info?.name === 'string' && info.name !== '' ? info.name : id,
      models: (Array.isArray(models) ? models : [])
        .filter((model) => model && typeof model.id === 'string' && model.id !== '')
        .map((model) => ({ id: model.id, name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id })),
      ...(error === null ? {} : { error }),
    })
  }
  return { available: true, providers }
}

/**
 * Is a configured fixed route still usable?
 *
 * A provider that is not registered cannot be routed at all, so it is refused
 * before any request is made. A model missing from a successfully read catalog
 * is refused too: that is how a retired model looks, and calling it once per
 * analysis only to fail would waste a minute. A catalog that throws proves
 * nothing, so the call is still attempted and its own error is reported.
 */
export async function checkFixedRoute(llm, provider, model) {
  const id = text(provider)
  const name = text(model)
  if (id === '' || name === '') return { ok: false, reason: '已配置固定分析模型，但 provider/model 为空' }
  const label = '已配置的固定模型 ' + id + '/' + name
  if (!llm) return { ok: true }
  if (typeof llm.listProviders === 'function') {
    let providers = null
    try {
      providers = llm.listProviders()
    } catch {
      providers = null
    }
    if (Array.isArray(providers)) {
      const ids = new Set(providers.map(providerId).filter((value) => value !== ''))
      if (!ids.has(id)) return { ok: false, reason: label + ' 不可用：provider「' + id + '」不在当前可路由的提供方里' }
    }
  }
  if (typeof llm.isModelInCatalog === 'function') {
    try {
      const present = await llm.isModelInCatalog(id, name)
      if (present === false) return { ok: false, reason: label + ' 不可用：它已不在当前模型目录中（可能已下线）' }
    } catch {
      /* a failed catalog read is not proof that the model is gone */
    }
  }
  return { ok: true }
}
