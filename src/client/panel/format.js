import React from 'react'
import { diagnosticText, displayRelativePath, retentionReadNotice } from '../../diagnostics.js'
import { T, VERDICT, VERDICT_ORDER, tagStyle, tint } from '../theme.js'

export const fmtBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
  return (unit === 0 ? String(value) : value.toFixed(1)) + ' ' + units[unit]
}

export const formatTrashTime = (value) => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : String(value || '')
}

export const restoreSelectionFingerprint = (batchId, root, paths) => JSON.stringify([
  String(batchId || ''),
  String(root || ''),
  Array.from(new Set(Array.isArray(paths) ? paths : [])).sort(),
])

export function validRestoreReceipt(receipt, batchId, requestedPaths) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return false
  if (receipt.batchId !== batchId || typeof receipt.pending !== 'boolean') return false
  if (!Array.isArray(receipt.restored) || !Array.isArray(receipt.failed)) return false
  const requested = new Set(Array.isArray(requestedPaths) ? requestedPaths : [])
  if (requested.size === 0) return false
  const seen = new Set()
  for (const item of receipt.restored) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    if (typeof item.path !== 'string' || displayRelativePath(item.path) === null) return false
    if (typeof item.to !== 'string' || displayRelativePath(item.to) === null) return false
    if (!requested.has(item.path) || seen.has(item.path)) return false
    seen.add(item.path)
  }
  for (const item of receipt.failed) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    if (typeof item.path !== 'string' || displayRelativePath(item.path) === null) return false
    if (typeof item.error !== 'string' || item.error.trim() === '') return false
    if (!requested.has(item.path) || seen.has(item.path)) return false
    seen.add(item.path)
  }
  if (seen.size !== requested.size) return false
  for (const relative of requested) if (!seen.has(relative)) return false
  return true
}

export function validDeleteReceipt(receipt, batchId, requestedPaths, expectedSizes) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return false
  if (receipt.batchId !== batchId) return false
  if (!Array.isArray(receipt.deleted) || !Array.isArray(receipt.failed) || !Array.isArray(receipt.pending)) return false
  const requested = new Set(Array.isArray(requestedPaths) ? requestedPaths : [])
  if (requested.size === 0) return false
  const sizes = expectedSizes instanceof Map ? expectedSizes : null
  if (!sizes || sizes.size !== requested.size) return false
  const seen = new Set()
  const claim = (item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    if (typeof item.path !== 'string' || displayRelativePath(item.path) === null) return false
    if (!requested.has(item.path) || seen.has(item.path)) return false
    seen.add(item.path)
    return true
  }
  let freed = 0
  for (const item of receipt.deleted) {
    if (!claim(item)) return false
    if (!Number.isSafeInteger(item.size) || item.size < 0) return false
    if (sizes.get(item.path) !== item.size) return false
    freed += item.size
    if (!Number.isSafeInteger(freed)) return false
  }
  for (const item of receipt.failed) {
    if (!claim(item)) return false
    if (typeof item.error !== 'string' || item.error.trim() === '') return false
  }
  for (const item of receipt.pending) {
    if (!claim(item)) return false
    if (typeof item.error !== 'string' || item.error.trim() === '') return false
  }
  if (seen.size !== requested.size) return false
  for (const relative of requested) if (!seen.has(relative)) return false
  if (!Number.isSafeInteger(receipt.freedBytes) || receipt.freedBytes < 0) return false
  return receipt.freedBytes === freed
}

export const progressLabel = (progress, modelStartedAt, modelStage) => {
  const elapsed = (from) => {
    if (!from) return ''
    const seconds = Math.max(0, Math.round((Date.now() - from) / 1000))
    return '（已 ' + seconds + 's）'
  }
  if (!progress) return '准备中…'
  if (progress.phase === 'collecting') return '正在读取工作区文件…'
  if (progress.phase === 'rules') return '按规则初筛 ' + (progress.done || 0) + ' 条…'
  if (progress.phase === 'model') {
    const stage = modelStage === 'first-chunk' ? '已收到模型输出' : modelStage === 'prepared' ? '已连接模型，等待输出' : '正在连接模型'
    return '模型复核中（' + (progress.total || 0) + ' 条待定）· ' + stage + ' ' + elapsed(modelStartedAt)
  }
  return '分析中…'
}

// A job payload always carries `state`; an error envelope from the route
// (`{ error }`) never does. Reading the state first keeps a settled job's own
// error text — "cancelled by user", a provider failure — out of the
// transport-error path, which is what left the panel spinning for ever.
export const jobPayload = (status, data) => {
  if (status === 404) return { gone: true }
  if (!data || typeof data.state !== 'string') return { error: String((data && data.error) || ('HTTP ' + status)) }
  return { job: data }
}

// A settled job gets one line on screen: cancelled and failed both stop the
// spinner and offer a fresh run, and neither is a request failure.
export const jobOutcome = (job) => {
  if (!job) return { phase: 'idle', tone: 'dim', message: '' }
  if (job.state === 'running') return { phase: 'running', tone: 'dim', message: '' }
  if (job.state === 'done') return { phase: 'done', tone: 'dim', message: '' }
  if (job.state === 'cancelled') return { phase: 'cancelled', tone: 'dim', message: '分析已取消（没有改动任何文件）' }
  return { phase: 'failed', tone: 'danger', message: '分析失败：' + diagnosticText(job.error, '无法完成分析') }
}

// R-64: the fingerprint identifies the analysis a confirmation was opened
// for. It ignores progress-only poll updates (same analysis, same state,
// same result) but changes when the run, its state or its result changes,
// so an old confirmation can never speak for a later analysis.
export const handoffJobFingerprint = (value) => {
  if (!value) return 'none'
  const result = value.result
  const entries = result && Array.isArray(result.entries)
    ? result.entries.map((entry) => String(entry && entry.path) + ':' + String(entry && entry.verdict)).join(',')
    : ''
  return [value.analysisId || '', value.state || '', result && result.digest || '', entries].join('|')
}

// Time-approximate entries (`approx: true`) are purge suggestions like any
// other. On 2026-12-16 the user chose: "select them all, but say so loudly".
// The button count, the selected total and the confirmation text all derive
// from the same list, so they cannot disagree with each other.
export const purgeCandidates = (entries) => entries.filter((entry) => entry.verdict === 'purge')
export const selectionSummary = (entries, selected) => {
  const chosen = entries.filter((entry) => selected.has(entry.path))
  return {
    chosen,
    count: chosen.length,
    bytes: chosen.reduce((total, entry) => total + (entry.size || 0), 0),
    approx: chosen.filter((entry) => entry.approx === true).length,
  }
}

export const GIB = 1024 * 1024 * 1024
export const KIB = 1024
export const formatRetentionBytes = (bytes) => {
  const value = Number(bytes)
  if (!Number.isFinite(value) || value <= 0) return '0 B'
  if (value % GIB === 0) return String(value / GIB) + ' GiB'
  if (value % (1024 * 1024) === 0) return String(value / (1024 * 1024)) + ' MB'
  if (value % KIB === 0) return String(value / KIB) + ' KB'
  return fmtBytes(value) + '（' + value + ' B）'
}

// Retention wording comes from the host's live /retention policy: never
// hardcode "30 天内可恢复", omit any disabled (0) limit, always explain
// oldest-batch eviction + newest-batch preservation, and refuse to promise
// specific limits if the policy could not be read.
export const validRetentionPolicy = (policy) => Number.isInteger(policy?.maxDays)
  && policy.maxDays >= 0 && policy.maxDays <= 3650
  && Number.isInteger(policy?.maxBytes) && policy.maxBytes >= 0 && policy.maxBytes <= 1e13

export const retentionPolicyText = (retention) => {
  if (!retention || retention.status === 'loading') {
    return '正在读取当前回收站保留策略…移入及恢复情况以实际回执为准。'
  }
  if (retention.status !== 'ready' || !validRetentionPolicy(retention.policy)) {
    return retentionReadNotice + ' 移入及恢复情况以实际回执为准。请前往「设置 → 会话清扫」重试读取。'
  }
  const { maxDays: days, maxBytes: bytes } = retention.policy
  if (days > 0 && bytes > 0) {
    return '回收站当前策略：超过 ' + days + ' 天或总容量超过 ' + formatRetentionBytes(bytes) + ' 时，会从最旧的一批开始整批清除；最新一批始终保留。'
  }
  if (days > 0) {
    return '回收站当前策略：超过 ' + days + ' 天的整批内容会被自动清除；最新一批始终保留。'
  }
  if (bytes > 0) {
    return '回收站当前策略：总容量超过 ' + formatRetentionBytes(bytes) + ' 时，会从最旧的一批开始整批清除；最新一批始终保留。'
  }
  return '回收站当前策略：未启用自动清理限制，移入回收站的文件会一直保留（最新一批始终保留），需要时可恢复。'
}

export const purgeSelectionFingerprint = (chosen) => chosen
  .map((entry) => String(entry && entry.path) + ':' + String((entry && entry.size) || 0) + ':' + (entry && entry.approx === true ? '1' : '0'))
  .join('\n')

export const purgeConfirmText = (summary, retention) => '把 ' + summary.count + ' 个文件（' + fmtBytes(summary.bytes) + '）移进回收站？\n'
  + retentionPolicyText(retention)
  + (summary.approx > 0 ? '\n其中 ' + summary.approx + ' 条是时间近似（按修改时间推断，可能是会话开始前就存在的文件）。' : '')

export const approximateCount = (entries) => entries.filter((entry) => entry.approx === true).length

export const purgeItemReason = (error) => diagnosticText(error, '未知原因（没有可显示的诊断信息）')

export function validPurgeReceipt(receipt, requested, previousDigest) {
  if (!receipt || typeof receipt.digest !== 'string' || !/^[a-z0-9-]+$/i.test(receipt.digest)
    || (receipt.pending !== undefined && typeof receipt.pending !== 'boolean')) return false

  const remaining = new Set(requested)
  let bytes = 0
  for (const kind of ['moved', 'refused', 'failed']) {
    const items = receipt[kind]
    if (!Array.isArray(items)) return false
    for (const item of items) {
      if (!item || typeof item.path !== 'string' || !remaining.delete(item.path)) return false
      if (kind === 'moved') {
        if (!Number.isSafeInteger(item.size) || item.size < 0) return false
        bytes += item.size
      } else if (typeof item.error !== 'string' || item.error.trim() === '') {
        return false
      }
    }
  }
  if (remaining.size > 0 || !Number.isSafeInteger(bytes)) return false
  const { moved, pending, manifest, digest } = receipt
  if (moved.length === 0 && digest !== previousDigest) return false
  if (pending || moved.length === 0) return manifest === null
  return typeof manifest?.id === 'string' && /^[a-z0-9-]+$/i.test(manifest.id)
    && manifest.files === moved.length && manifest.bytes === bytes
}

// Row rendering lives outside the Panel so the client test can walk the
// element tree without a browser.
export const verdictBadge = (verdict) => React.createElement('span', {
  'data-cleanup-verdict': verdict,
  style: tagStyle(VERDICT[verdict].color, verdict === 'unsure' ? 12 : 10),
}, VERDICT[verdict].label)

// The old marker was a bare "? " in the same size and colour as the path,
// which readers did not notice. A warning Tag, a tinted row and a plain
// sentence under the reason say what "time-approximate" means.
export const approxBadge = () => React.createElement('span', {
  'data-cleanup-approx': 'true',
  title: '时间近似：按修改时间推断，会话开始前就存在、只是被改过的文件也会混进来',
  style: Object.assign({}, tagStyle(T.warn, 12), { marginRight: 6, verticalAlign: '1px' }),
}, '时间近似')

export const entryRows = (entries, selected, onToggle) => entries.map((entry) => {
  const isSelected = selected.has(entry.path)
  return React.createElement('label', {
    key: entry.path,
    'data-cleanup-approx-row': entry.approx ? 'true' : undefined,
    style: {
      display: 'grid', gridTemplateColumns: '20px minmax(0,1fr) 72px 84px', gap: 10,
      alignItems: 'start', padding: '10px 10px', borderRadius: T.radiusMd,
      cursor: 'pointer',
      // Host Pill's active recipe (no invented blue): ghost-active fill plus a
      // 1px inset border. An unselected approximate row keeps a faint warn tint.
      background: isSelected ? T.ghostActiveFill : entry.approx ? tint(T.warn, 6) : 'transparent',
      boxShadow: isSelected ? 'inset 0 0 0 1px ' + T.ghostActiveBorder : undefined,
    },
  },
    React.createElement('input', {
      type: 'checkbox', checked: isSelected, onChange: () => onToggle(entry.path),
      style: { marginTop: 3 },
    }),
    React.createElement('span', { style: { minWidth: 0 } },
      React.createElement('div', null,
        entry.approx ? approxBadge() : null,
        React.createElement('span', { style: { fontSize: 14, lineHeight: '20px', wordBreak: 'break-all' } }, entry.path)),
      React.createElement('span', { style: { display: 'block', fontSize: 13, lineHeight: '19px', color: T.dim, marginTop: 2 } },
        entry.reason, entry.by === 'model' ? '（模型判断）' : '（规则判断）'),
      entry.approx
        ? React.createElement('span', { style: { display: 'block', fontSize: 12, lineHeight: '18px', color: T.warn, marginTop: 2 } },
          '按修改时间推断：会话开始前就存在、只是被改过的文件也会混进来，请核对')
        : null),
    React.createElement('span', { style: { fontSize: 12, color: T.faint, fontVariantNumeric: 'tabular-nums' } }, fmtBytes(entry.size)),
    React.createElement('span', null, verdictBadge(entry.verdict)))
})

// Total per verdict, derived from the same entries the list shows.
export const verdictSummary = (entries) => {
  const total = { purge: 0, unsure: 0, keep: 0, purgeBytes: 0 }
  for (const entry of entries) {
    if (entry.verdict === 'purge') { total.purge += 1; total.purgeBytes += entry.size || 0 }
    else if (entry.verdict === 'unsure') total.unsure += 1
    else total.keep += 1
  }
  return total
}

// The list is grouped by verdict with whitespace instead of a full-width
// rule under every row: only the purge group sits on a faint danger tint so
// the group that would actually change the disk stands out.
export const entryGroups = (entries, selected, onToggle) => VERDICT_ORDER.map((verdict) => {
  const group = entries.filter((entry) => entry.verdict === verdict)
  if (group.length === 0) return null
  return React.createElement('div', {
    key: verdict,
    'data-cleanup-group': verdict,
    style: {
      marginTop: 12, padding: verdict === 'purge' ? 6 : 0, borderRadius: T.radiusMd,
      background: verdict === 'purge' ? tint(T.danger, 6) : 'transparent',
    },
  },
    React.createElement('div', {
      style: { display: 'flex', alignItems: 'center', gap: 8, padding: '0 4px 6px', fontSize: 13, lineHeight: '18px', color: T.dim },
    }, React.createElement('span', null, VERDICT[verdict].label + ' · ' + group.length + ' 项')),
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      entryRows(group, selected, onToggle)))
})
