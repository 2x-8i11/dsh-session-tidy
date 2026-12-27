// 0.6.22（R-41）：设置改成「改动即保存」，不再有手动保存按钮。每一项各自
// 维护草稿与成功快照：开关/单选/下拉立即写；数字与手填模型停输 800ms 或
// 失焦才写；非法、空白、不完整的草稿不写，只在行内提示。敏感改动先确认
// （深度分析会把会话内容发给分析模型；收紧回收站期限/容量可能提前清除
// 文件），确认框画在页面里，不依赖可能被 Electron 禁用的原生确认弹窗。
export const MIB = 1024 * 1024
export const DAYS_MAX = 3650
export const DAYS_DEFAULT = 30
// The host refuses any maxBytes above 10^13; an integer MB has to fit under it.
export const MB_MAX = Math.floor(1e13 / MIB)
export const BYTES_DEFAULT = 1024 * MIB

// Last positive limit seen this page session, so turning a limit back on can
// restore what the user had before switching it off (an old config's 0 carries
// no value to restore).
export const retentionMemory = { maxDays: null, maxBytes: null }
export const rememberedDays = () => (retentionMemory.maxDays > 0 ? retentionMemory.maxDays : DAYS_DEFAULT)
export const rememberedBytes = () => (retentionMemory.maxBytes > 0 ? retentionMemory.maxBytes : BYTES_DEFAULT)
export const resetRetentionMemory = () => {
  retentionMemory.maxDays = null
  retentionMemory.maxBytes = null
  return { ...retentionMemory }
}

// Tests shorten these; the numbers themselves are part of the requirement.
export const SETTINGS_TIMING = Object.freeze({ debounce: 800, toast: 8000, highlight: 2000 })
export const settingsTiming = { ...SETTINGS_TIMING }
export const setSettingsTiming = (patch) => {
  for (const key of Object.keys(settingsTiming)) delete settingsTiming[key]
  Object.assign(settingsTiming, SETTINGS_TIMING, patch || {})
  return { ...settingsTiming }
}

// Every settings write goes through one queue. A slow request can never land
// after a newer one, and a reopened page can wait for the queue before it
// reads the host, so an in-flight save is not shown as "not saved".
export const settingsQueue = { tail: Promise.resolve() }
export const enqueueSettingsWrite = (task) => {
  const run = settingsQueue.tail.then(task, task)
  settingsQueue.tail = run.then(() => undefined, () => undefined)
  return run
}

export const trimSetting = (value) => (typeof value === 'string' ? value.trim() : '')

export const DAYS_HINT = '保留天数要填 1 到 ' + DAYS_MAX + ' 之间的整数；要停用这条限制，请关掉开关'
export const MB_HINT = '容量上限要填 1 到 ' + MB_MAX + ' MB 之间的整数；要停用这条限制，请关掉开关'

// 0 is no longer an input: the separate switch stops a limit, and the host
// still reads 0 in an existing config as "unlimited".
export const parseRetentionDays = (raw) => {
  const value = String(raw === null || raw === undefined ? '' : raw).trim()
  if (value === '') return { ok: false, error: '保留天数不能为空；' + DAYS_HINT }
  const days = Number(value)
  if (!/^[0-9]+$/.test(value) || !Number.isInteger(days) || days < 1 || days > DAYS_MAX) return { ok: false, error: DAYS_HINT }
  return { ok: true, value: days }
}

export const parseRetentionMegabytes = (raw) => {
  const value = String(raw === null || raw === undefined ? '' : raw).trim()
  if (value === '') return { ok: false, error: '容量上限不能为空；' + MB_HINT }
  const megabytes = Number(value)
  if (!/^[0-9]+$/.test(value) || !Number.isInteger(megabytes) || megabytes < 1 || megabytes > MB_MAX) return { ok: false, error: MB_HINT }
  return { ok: true, value: megabytes }
}

// Display only. A non-integer-MB byte limit from an old config keeps its exact
// bytes when another item is saved.
export const formatMegabytes = (bytes) => {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '不限'
  if (value % MIB === 0) return String(value / MIB) + ' MB'
  return (value / MIB).toFixed(2) + ' MB'
}
export const megabytesText = (bytes) => {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0'
  return String(value / MIB)
}

export const parseModelDraft = (draft) => {
  const modelMode = draft && draft.modelMode === 'fixed' ? 'fixed' : 'follow'
  const provider = trimSetting(draft && draft.provider)
  const model = trimSetting(draft && draft.model)
  if (provider.length > 200 || model.length > 200) return { ok: false, error: 'Provider / Model 各不超过 200 个字符' }
  if (modelMode === 'fixed' && (provider === '' || model === '')) {
    return { ok: false, error: '固定模型要同时填 provider 与 model；也可以切回「跟随当前会话」' }
  }
  return { ok: true, value: { modelMode, provider: provider === '' ? null : provider, model: model === '' ? null : model } }
}

// 0 = 不限。从「不限」改成有限是收紧；有限之间变小也是收紧；改成 0 是放宽。
export const tightensLimit = (previous, next) => {
  const before = Number(previous)
  const after = Number(next)
  if (!Number.isFinite(before) || !Number.isFinite(after)) return false
  if (after === 0) return false
  if (before === 0) return true
  return after < before
}

export const SETTING_LABEL = {
  autoAnalyze: '打开面板时自动分析',
  strategy: '深度分析策略',
  model: '分析模型',
  maxDays: '保留天数',
  maxBytesMb: '容量上限',
}

export const settingValueText = (item, value) => {
  if (item === 'autoAnalyze') return value === true ? '开' : '关'
  if (item === 'strategy') return value === 'deep' ? '开启' : '关闭'
  if (item === 'model') {
    if (!value || value.modelMode !== 'fixed') return '跟随当前会话'
    return (value.provider || '未填') + '/' + (value.model || '未填')
  }
  if (item === 'maxDays') return Number(value) === 0 ? '不限' : String(value) + ' 天'
  if (item === 'maxBytesMb') return formatMegabytes(value)
  return String(value)
}

export const settingChangeText = (item, previous, value) =>
  SETTING_LABEL[item] + '：' + settingValueText(item, previous) + ' → ' + settingValueText(item, value)
