import React from 'react'
import { diagnosticText, retentionReadNotice, sweepNotice, trashStatsText } from '../../diagnostics.js'
import { API } from '../constants.js'
import { T, outlineButton, tint } from '../theme.js'
import { fmtBytes, validRetentionPolicy } from '../panel/format.js'
import {
  DAYS_HINT,
  DAYS_MAX,
  MB_HINT,
  MB_MAX,
  MIB,
  enqueueSettingsWrite,
  megabytesText,
  parseModelDraft,
  parseRetentionDays,
  parseRetentionMegabytes,
  rememberedBytes,
  rememberedDays,
  retentionMemory,
  settingChangeText,
  settingsQueue,
  settingsTiming,
  tightensLimit,
} from './model.js'
import {
  renderConfirmPanel,
  renderSettingsNotices,
  settingsButton,
  settingsField,
  settingsGroup,
  settingsRadio,
  settingsSelect,
  settingsSwitch,
  settingsText,
} from './controls.js'

async function readJsonResponse(response, allowError = false) {
  let data = null
  try {
    data = await response.json()
  } catch {
    if (response && response.ok === false) throw new Error('HTTP ' + response.status)
    throw new Error('invalid response')
  }
  if ((response && response.ok === false) || (!allowError && data && data.error)) {
    throw new Error((data && data.error) || ('HTTP ' + response.status))
  }
  return data
}

export function SettingsPage() {
  const [phase, setPhase] = React.useState('loading')
  const [draft, setDraft] = React.useState({
    autoAnalyze: true, strategy: 'basic', modelMode: 'follow', provider: '', model: '',
    maxDays: '30', daysEnabled: true, maxBytesMb: '1024', bytesEnabled: true,
  })
  const [usage, setUsage] = React.useState(null)
  const [sweep, setSweep] = React.useState(null)
  const [retentionUnavailable, setRetentionUnavailable] = React.useState(false)
  const [file, setFile] = React.useState('')
  const [note, setNote] = React.useState('')
  const [tone, setTone] = React.useState('dim')
  const [itemStatus, setItemStatus] = React.useState({})
  const [fieldErrors, setFieldErrors] = React.useState({})
  const [confirmBox, setConfirmBox] = React.useState(null)
  const [notices, setNotices] = React.useState([])
  const [highlight, setHighlight] = React.useState({})
  const [catalog, setCatalog] = React.useState({ available: false, error: '读取中…', providers: [] })

  // The ref mirrors the draft so a chain of events in one tick (an edit and
  // the save it triggers) reads the value that was just chosen, not the one
  // from the render React has not committed yet.
  const draftRef = React.useRef(draft)
  draftRef.current = draft
  const saved = React.useRef({
    autoAnalyze: true, strategy: 'basic', modelMode: 'follow', provider: '', model: '',
    maxDays: 30, maxBytes: 1024 * MIB,
  })
  // Last value this page asked the host to store (mirrors the queue).
  const planned = React.useRef({
    autoAnalyze: true,
    strategy: 'basic',
    model: { modelMode: 'follow', provider: null, model: null },
    maxDays: 30,
    maxBytes: 1024 * MIB,
  })
  const versions = React.useRef({})
  const debounceTimers = React.useRef({})
  const noticeTimers = React.useRef({})
  const highlightTimers = React.useRef({})
  const retryPlans = React.useRef({})
  const booted = React.useRef(false)
  const cleaned = React.useRef(false)
  const mountedRef = React.useRef(true)
  const noticeSeq = React.useRef(0)
  const confirmRef = React.useRef(null)
  const noticesRef = React.useRef([])
  // R-44: the confirmation is rendered next to the control that opened it;
  // this ref lets the page bring it into view inside the host scroller.
  const confirmAnchor = React.useRef(null)
  confirmRef.current = confirmBox
  noticesRef.current = notices

  const catalogProviders = catalog.providers || []
  const activeProvider = catalogProviders.find((entry) => entry.id === draft.provider) || null
  const providerOptions = catalogProviders.map((entry) => ({ value: entry.id, label: entry.name || entry.id }))
  if (draft.provider !== '' && !providerOptions.some((option) => option.value === draft.provider)) {
    providerOptions.push({ value: draft.provider, label: draft.provider + '（已不在目录中）' })
  }
  const modelOptions = (activeProvider && Array.isArray(activeProvider.models) ? activeProvider.models : [])
    .map((entry) => ({ value: entry.id, label: entry.name || entry.id }))
  if (draft.model !== '' && !modelOptions.some((option) => option.value === draft.model)) {
    modelOptions.push({ value: draft.model, label: draft.model + '（已不在目录中）' })
  }

  const versionOf = (item) => versions.current[item] || 0
  const bumpVersion = (item) => { versions.current[item] = versionOf(item) + 1 }
  const applyDraft = (next) => { draftRef.current = next; setDraft(next) }
  const clearFieldError = (item) => setFieldErrors((current) => {
    if (!(item in current)) return current
    const next = { ...current }
    delete next[item]
    return next
  })
  const setFieldError = (item, message) => setFieldErrors((current) => ({ ...current, [item]: message }))
  const setStatus = (item, value) => setItemStatus((current) => {
    const next = { ...current }
    if (value === null) delete next[item]
    else next[item] = value
    return next
  })
  const patchDraft = (item, patch) => {
    bumpVersion(item)
    applyDraft({ ...draftRef.current, ...patch })
    clearFieldError(item)
  }
  const clearConfirm = () => {
    confirmRef.current = null
    setConfirmBox(null)
  }
  const clearConfirmFor = (item) => {
    if (!confirmRef.current || confirmRef.current.item !== item) return
    clearConfirm()
  }
  // One confirmation at a time: opening another one puts the first item's
  // unconfirmed draft back to what the page last asked the host to store.
  const openConfirm = (box) => {
    const current = confirmRef.current
    if (current && current.item !== box.item) applySettingDraft(current.item, current.previous)
    confirmRef.current = box
    setConfirmBox(box)
  }
  const clearDebounce = (item) => {
    const timer = debounceTimers.current[item]
    if (timer !== undefined) {
      clearTimeout(timer)
      delete debounceTimers.current[item]
    }
  }
  const plannedOf = (item) => {
    if (item === 'model') return planned.current.model
    if (item === 'maxBytesMb') return planned.current.maxBytes
    return planned.current[item]
  }
  const savedPlanned = (item) => {
    if (item === 'model') return { modelMode: saved.current.modelMode, provider: saved.current.provider || null, model: saved.current.model || null }
    if (item === 'maxDays') return Number(saved.current.maxDays)
    if (item === 'maxBytesMb') return Number(saved.current.maxBytes)
    return saved.current[item]
  }
  const setPlanned = (item, value) => {
    if (item === 'model') planned.current.model = value
    else if (item === 'maxBytesMb') planned.current.maxBytes = value
    else planned.current[item] = value
  }
  const sameSetting = (item, left, right) => {
    if (item === 'model') {
      const a = left || {}
      const b = right || {}
      return (a.modelMode || 'follow') === (b.modelMode || 'follow') &&
        (a.provider || '') === (b.provider || '') &&
        (a.model || '') === (b.model || '')
    }
    if (item === 'maxDays' || item === 'maxBytesMb') return Number(left) === Number(right)
    return left === right
  }
  const inspectItem = (item, override) => {
    if (item === 'autoAnalyze') {
      const value = typeof override === 'boolean' ? override : draftRef.current.autoAnalyze === true
      return { ok: true, value }
    }
    if (item === 'strategy') {
      const value = override === 'deep' || override === 'basic' ? override : (draftRef.current.strategy === 'deep' ? 'deep' : 'basic')
      return { ok: true, value }
    }
    if (item === 'model') return parseModelDraft(override && typeof override === 'object' ? override : draftRef.current)
    // A switch or an undo hands in a canonical number (0 = stop the limit);
    // typing in the field hands in a string that must be a positive integer.
    if (item === 'maxDays') {
      if (override !== undefined) {
        const days = Number(override)
        if (!Number.isInteger(days) || days < 0 || days > DAYS_MAX) return { ok: false, error: DAYS_HINT }
        return { ok: true, value: days }
      }
      return parseRetentionDays(draftRef.current.maxDays)
    }
    if (item === 'maxBytesMb') {
      if (override !== undefined) {
        const bytes = Number(override)
        if (!Number.isInteger(bytes) || bytes < 0 || bytes > 1e13) return { ok: false, error: MB_HINT }
        return { ok: true, value: bytes }
      }
      const parsed = parseRetentionMegabytes(draftRef.current.maxBytesMb)
      return parsed.ok ? { ok: true, value: parsed.value * MIB } : parsed
    }
    return { ok: false, error: '未知设置项' }
  }
  const needsConfirm = (item, previous, value) => {
    if (item === 'strategy') return previous !== 'deep' && value === 'deep'
    if (item === 'maxDays' || item === 'maxBytesMb') return tightensLimit(previous, value)
    return false
  }

  const adoptPreferences = (value, versionsAt, onlyItem) => {
    if (!value) return
    const next = {
      autoAnalyze: value.autoAnalyze !== false,
      strategy: value.strategy === 'deep' ? 'deep' : 'basic',
      modelMode: value.modelMode === 'fixed' ? 'fixed' : 'follow',
      provider: value.provider || '',
      model: value.model || '',
    }
    // A write's exact snapshot is recorded inside the queued task; only a
    // load (no single item) refreshes it here.
    if (onlyItem === null) saved.current = { ...saved.current, ...next }
    const fresh = (item) => (versionsAt[item] || 0) === versionOf(item)
    if (fresh('autoAnalyze') && (onlyItem === null || onlyItem === 'autoAnalyze')) planned.current.autoAnalyze = next.autoAnalyze
    if (fresh('strategy') && (onlyItem === null || onlyItem === 'strategy')) planned.current.strategy = next.strategy
    if (fresh('model') && (onlyItem === null || onlyItem === 'model')) {
      planned.current.model = { modelMode: next.modelMode, provider: next.provider || null, model: next.model || null }
    }
    // Only the item this response belongs to may touch the draft. A response
    // for autoAnalyze must not write back an older model/strategy value that
    // another field still holds as an unsent draft.
    const patch = {}
    if (fresh('autoAnalyze') && (onlyItem === null || onlyItem === 'autoAnalyze')) patch.autoAnalyze = next.autoAnalyze
    if (fresh('strategy') && (onlyItem === null || onlyItem === 'strategy')) patch.strategy = next.strategy
    if (fresh('model') && (onlyItem === null || onlyItem === 'model')) {
      patch.modelMode = next.modelMode
      patch.provider = next.provider
      patch.model = next.model
    }
    if (Object.keys(patch).length > 0) applyDraft({ ...draftRef.current, ...patch })
  }

  const adoptRetention = (view, versionsAt, onlyItem) => {
    if (!view || !view.policy) return
    const policy = view.policy
    const next = { maxDays: Number(policy.maxDays), maxBytes: Number(policy.maxBytes) }
    // Exact bytes, not rounded MB: an old config's byte limit must survive a
    // change to the other field untouched. As with preferences, only a load
    // records the snapshot here; writes do it inside their queued task.
    if (onlyItem === null) {
      saved.current = { ...saved.current, ...next }
      // Only remember values the input itself would accept, so turning a
      // limit back on cannot hand the host something it refuses.
      if (Number.isInteger(next.maxDays) && next.maxDays > 0 && next.maxDays <= DAYS_MAX) retentionMemory.maxDays = next.maxDays
      if (Number.isInteger(next.maxBytes) && next.maxBytes > 0 && next.maxBytes <= 1e13) retentionMemory.maxBytes = next.maxBytes
    }
    const fresh = (item) => (versionsAt[item] || 0) === versionOf(item)
    const applyDays = fresh('maxDays') && (onlyItem === null || onlyItem === 'maxDays')
    const applyBytes = fresh('maxBytesMb') && (onlyItem === null || onlyItem === 'maxBytesMb')
    if (applyDays) planned.current.maxDays = next.maxDays
    if (applyBytes) planned.current.maxBytes = next.maxBytes
    setUsage(view.trash ?? null)
    setSweep(view.sweep ?? null)
    if (view.file === 'config.json') setFile(view.file)
    const patch = {}
    if (applyDays) {
      patch.daysEnabled = next.maxDays > 0
      patch.maxDays = next.maxDays > 0 ? String(next.maxDays) : String(rememberedDays())
    }
    if (applyBytes) {
      patch.bytesEnabled = next.maxBytes > 0
      patch.maxBytesMb = next.maxBytes > 0 ? megabytesText(next.maxBytes) : megabytesText(rememberedBytes())
    }
    if (Object.keys(patch).length > 0) applyDraft({ ...draftRef.current, ...patch })
  }

  const clearNoticeTimer = (item) => {
    const entry = noticeTimers.current[item]
    if (!entry) return
    clearTimeout(entry.id)
    delete noticeTimers.current[item]
  }
  // A notice is bound to the change that produced it: if a newer notice for
  // the same item replaced it, an old undo must not close the newer one.
  const dismissNotice = (item, key) => {
    const current = (noticesRef.current || []).find((notice) => notice.item === item)
    if (!current) return
    if (key !== undefined && current.key !== key) return
    clearNoticeTimer(item)
    setNotices((list) => list.filter((notice) => notice.item !== item))
  }
  const scheduleNoticeDismiss = (item) => {
    clearNoticeTimer(item)
    const delay = settingsTiming.toast
    noticeTimers.current[item] = {
      id: setTimeout(() => dismissNotice(item), delay),
      due: Date.now() + delay,
      remaining: delay,
      paused: false,
    }
  }
  const pauseNotice = (item) => {
    const entry = noticeTimers.current[item]
    if (!entry || entry.paused) return
    clearTimeout(entry.id)
    entry.remaining = Math.max(0, entry.due - Date.now())
    entry.paused = true
  }
  const resumeNotice = (item) => {
    const entry = noticeTimers.current[item]
    if (!entry || !entry.paused) return
    entry.paused = false
    entry.due = Date.now() + entry.remaining
    entry.id = setTimeout(() => dismissNotice(item), entry.remaining)
  }
  const addNotice = (item, previous, value) => {
    const text = '已保存：' + settingChangeText(item, previous, value)
    setNotices((current) => {
      const others = current.filter((notice) => notice.item !== item)
      noticeSeq.current += 1
      return [...others, { item, text, previous, value, key: noticeSeq.current }]
    })
    scheduleNoticeDismiss(item)
  }
  const markHighlight = (item) => {
    setHighlight((current) => ({ ...current, [item]: true }))
    if (highlightTimers.current[item] !== undefined) clearTimeout(highlightTimers.current[item])
    highlightTimers.current[item] = setTimeout(() => {
      delete highlightTimers.current[item]
      setHighlight((current) => {
        if (!current[item]) return current
        const next = { ...current }
        delete next[item]
        return next
      })
    }, settingsTiming.highlight)
  }

  const writeItem = async (item, value) => {
    if (item === 'maxDays' || item === 'maxBytesMb') {
      // The host route replaces both limits, so the other one comes from the
      // last value the host confirmed at execution time. The optimistic plan
      // may still hold a queued edit, and a failed earlier write must not be
      // carried into this request. Exact bytes are sent, never rounded MB.
      const body = {
        maxDays: item === 'maxDays' ? value : saved.current.maxDays,
        maxBytes: item === 'maxBytesMb' ? value : saved.current.maxBytes,
      }
      const response = await fetch(API + '/retention', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const view = await readJsonResponse(response)
      // Update the snapshot here, inside the queued task: the next queued
      // write runs before the caller's .then handlers, and it must see this
      // result even if the page has already unmounted.
      const policy = view && view.policy ? view.policy : {}
      const days = Number(policy.maxDays)
      const bytes = Number(policy.maxBytes)
      if (Number.isFinite(days) && Number.isFinite(bytes)) {
        saved.current = { ...saved.current, maxDays: days, maxBytes: bytes }
        if (Number.isInteger(days) && days > 0 && days <= DAYS_MAX) retentionMemory.maxDays = days
        if (Number.isInteger(bytes) && bytes > 0 && bytes <= 1e13) retentionMemory.maxBytes = bytes
      }
      return { section: 'retention', view }
    }
    const body = item === 'autoAnalyze'
      ? { autoAnalyze: value }
      : item === 'strategy'
        ? { strategy: value }
        : { modelMode: value.modelMode, provider: value.provider, model: value.model }
    const response = await fetch(API + '/preferences', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const view = await readJsonResponse(response)
    const prefs = view && view.preferences ? view.preferences : null
    if (prefs) {
      saved.current = {
        ...saved.current,
        autoAnalyze: prefs.autoAnalyze !== false,
        strategy: prefs.strategy === 'deep' ? 'deep' : 'basic',
        modelMode: prefs.modelMode === 'fixed' ? 'fixed' : 'follow',
        provider: prefs.provider || '',
        model: prefs.model || '',
      }
    }
    return { section: 'preferences', view }
  }

  const commit = (item, value, previous, options = {}) => {
    const versionsAt = { ...versions.current }
    const undoNotice = options.undoNotice || null
    setStatus(item, { phase: 'saving' })
    clearConfirmFor(item)
    retryPlans.current[item] = null
    setPlanned(item, value)
    enqueueSettingsWrite(() => writeItem(item, value)).then(
      (result) => {
        if (!mountedRef.current) return
        const latest = (versionsAt[item] || 0) === versionOf(item)
        if (result.section === 'preferences') adoptPreferences(result.view.preferences, versionsAt, item)
        else adoptRetention(result.view, versionsAt, item)
        // A superseded response may not clear the newest "saving" badge, nor
        // leave an undo for a value the user has already moved past.
        if (!latest) return
        setStatus(item, null)
        markHighlight(item)
        if (undoNotice) dismissNotice(undoNotice.item, undoNotice.key)
        else addNotice(item, previous, value)
        retryPlans.current[item] = null
      },
      (error) => {
        if (!mountedRef.current) return
        // Only the newest attempt owns the row status and the retry plan.
        if ((versionsAt[item] || 0) !== versionOf(item)) return
        setStatus(item, { phase: 'error', message: diagnosticText(error) })
        retryPlans.current[item] = { value, previous, undoNotice }
        // The failed value never reached the host; put the plan back so a
        // later edit is judged against what is actually stored.
        setPlanned(item, savedPlanned(item))
      },
    )
  }

  const scheduleDebouncedSave = (item) => {
    clearDebounce(item)
    debounceTimers.current[item] = setTimeout(() => {
      delete debounceTimers.current[item]
      requestSave(item)
    }, settingsTiming.debounce)
  }

  const requestSave = (item, valueOverride) => {
    if (phase !== 'ready') return
    const check = inspectItem(item, valueOverride)
    if (!check.ok) {
      clearDebounce(item)
      clearConfirmFor(item)
      setFieldError(item, check.error)
      return
    }
    clearFieldError(item)
    const previous = plannedOf(item)
    if (sameSetting(item, previous, check.value)) {
      // Back to the stored value: nothing to write, and any failure badge from
      // an earlier attempt is no longer meaningful.
      clearConfirmFor(item)
      setStatus(item, null)
      retryPlans.current[item] = null
      return
    }
    if (needsConfirm(item, previous, check.value)) {
      openConfirm({ item, value: check.value, previous, undoNotice: null })
      return
    }
    commit(item, check.value, previous)
  }

  const flushItem = (item) => {
    if (debounceTimers.current[item] === undefined) return
    clearDebounce(item)
    requestSave(item)
  }

  const retryItem = (item) => {
    const plan = retryPlans.current[item]
    const check = inspectItem(item)
    if (!check.ok) {
      setFieldError(item, check.error)
      return
    }
    clearFieldError(item)
    if (!plan || !sameSetting(item, plan.value, check.value)) {
      requestSave(item)
      return
    }
    commit(item, plan.value, plan.previous, { undoNotice: plan.undoNotice })
  }

  const applySettingDraft = (item, value) => {
    bumpVersion(item)
    clearFieldError(item)
    const current = draftRef.current
    if (item === 'model') applyDraft({ ...current, modelMode: value.modelMode, provider: value.provider || '', model: value.model || '' })
    else if (item === 'maxDays') {
      applyDraft({ ...current, maxDays: value > 0 ? String(value) : String(rememberedDays()), daysEnabled: value > 0 })
    } else if (item === 'maxBytesMb') {
      applyDraft({ ...current, maxBytesMb: value > 0 ? megabytesText(value) : megabytesText(rememberedBytes()), bytesEnabled: value > 0 })
    } else applyDraft({ ...current, [item]: value })
  }

  const requestUndo = (notice) => {
    if (phase !== 'ready' || !notice) return
    const item = notice.item
    const check = inspectItem(item, notice.previous)
    if (!check.ok) {
      setFieldError(item, check.error)
      return
    }
    applySettingDraft(item, check.value)
    const previous = plannedOf(item)
    if (sameSetting(item, previous, check.value)) {
      dismissNotice(item, notice.key)
      return
    }
    if (needsConfirm(item, previous, check.value)) {
      openConfirm({ item, value: check.value, previous, undoNotice: notice })
      return
    }
    commit(item, check.value, previous, { undoNotice: notice })
  }

  const acceptConfirm = () => {
    const box = confirmBox
    if (!box) return
    clearConfirm()
    commit(box.item, box.value, box.previous, { undoNotice: box.undoNotice })
  }

  const cancelConfirm = () => {
    const box = confirmBox
    if (!box) return
    clearConfirm()
    applySettingDraft(box.item, box.previous)
  }

  // Leaving the page keeps ordinary, valid edits: flush the debounce at once
  // (the queue survives the unmount). Sensitive values are never written
  // without the confirmation the user did not give.
  const flushOnLeave = () => {
    const items = Object.keys(debounceTimers.current)
    for (const item of items) clearDebounce(item)
    for (const item of items) {
      const check = inspectItem(item)
      if (!check.ok) continue
      const previous = plannedOf(item)
      if (sameSetting(item, previous, check.value)) continue
      if (needsConfirm(item, previous, check.value)) continue
      commit(item, check.value, previous)
    }
  }

  const load = React.useCallback(() => {
    setPhase('loading')
    setNote('')
    setSweep(null)
    clearConfirm()
    for (const item of Object.keys(debounceTimers.current)) clearDebounce(item)
    const versionsAt = { ...versions.current }
    // Reads wait for the queue: a page reopened while a save is in flight
    // must not show the pre-save value it would then overwrite.
    Promise.resolve(settingsQueue.tail)
      .then(() => Promise.allSettled([
        fetch(API + '/retention', { cache: 'no-store', credentials: 'same-origin' }).then(readJsonResponse),
        fetch(API + '/preferences', { cache: 'no-store', credentials: 'same-origin' }).then(readJsonResponse),
        fetch(API + '/models', { cache: 'no-store', credentials: 'same-origin' }).then((response) => readJsonResponse(response, true)),
      ]))
      .then(([retentionResult, prefsResult, modelsResult]) => {
        if (!mountedRef.current) return
        const retention = retentionResult.status === 'fulfilled' ? retentionResult.value : null
        const prefs = prefsResult.status === 'fulfilled' ? prefsResult.value : null
        const retentionFailed = retentionResult.status === 'rejected' || !validRetentionPolicy(retention?.policy)
        const prefsFailed = prefsResult.status === 'rejected' || !prefs || typeof prefs.preferences !== 'object'
        if (retentionFailed) {
          setRetentionUnavailable(true)
          setPhase('error')
          if (prefsFailed) {
            setTone('danger')
            setNote('读取失败：' + diagnosticText(prefsResult.reason, '无法读取设置'))
          }
          return
        }
        setRetentionUnavailable(false)
        if (prefsFailed) throw prefsResult.reason || new Error('invalid response')
        const models = modelsResult.status === 'fulfilled' ? modelsResult.value : null
        adoptRetention(retention, versionsAt, null)
        adoptPreferences(prefs.preferences, versionsAt, null)
        setCatalog(models && Array.isArray(models.providers)
          ? models
          : { available: false, error: diagnosticText(modelsResult.reason, '模型目录不可用'), providers: [] })
        setPhase('ready')
      })
      .catch((error) => {
        if (!mountedRef.current) return
        setPhase('error')
        setTone('danger')
        setNote('读取失败：' + diagnosticText(error))
      })
  }, [])

  React.useEffect(() => {
    // A dev-mode double mount runs the cleanup once before the effects come
    // back: re-arm the liveness flags so that pass can still show its data.
    mountedRef.current = true
    cleaned.current = false
    if (booted.current) return
    booted.current = true
    load()
  }, [load])

  React.useEffect(() => () => {
    if (cleaned.current) return
    cleaned.current = true
    mountedRef.current = false
    flushOnLeave()
    for (const item of Object.keys(noticeTimers.current)) clearTimeout(noticeTimers.current[item].id)
    noticeTimers.current = {}
    for (const item of Object.keys(highlightTimers.current)) clearTimeout(highlightTimers.current[item])
    highlightTimers.current = {}
  }, [])

  // A confirmation opens inline, which can be below the visible part of the
  // host settings scroller (the old page-bottom box was the bug). Center it
  // as soon as it exists so its text and both buttons are immediately
  // visible, and keep the scroll margins clear of the sticky notices below.
  React.useLayoutEffect(() => {
    if (!confirmBox) return undefined
    const node = confirmAnchor.current
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
    return undefined
  }, [confirmBox])

  const openTrash = async () => {
    setNote('')
    try {
      const response = await fetch(API + '/reveal-trash', {
        method: 'POST', credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      await readJsonResponse(response)
      setTone('success')
      setNote('已在文件管理器打开回收站')
    } catch (error) {
      setTone('danger')
      setNote('打开回收站失败：' + diagnosticText(error))
    }
  }

  const changeDays = (raw) => {
    if (!draftRef.current.daysEnabled) return
    patchDraft('maxDays', { maxDays: raw })
    const check = parseRetentionDays(raw)
    if (!check.ok) {
      clearDebounce('maxDays')
      clearConfirmFor('maxDays')
      setFieldError('maxDays', check.error)
      return
    }
    scheduleDebouncedSave('maxDays')
  }

  const changeMegabytes = (raw) => {
    if (!draftRef.current.bytesEnabled) return
    patchDraft('maxBytesMb', { maxBytesMb: raw })
    const check = parseRetentionMegabytes(raw)
    if (!check.ok) {
      clearDebounce('maxBytesMb')
      clearConfirmFor('maxBytesMb')
      setFieldError('maxBytesMb', check.error)
      return
    }
    scheduleDebouncedSave('maxBytesMb')
  }

  // Each limit has its own switch. Off writes 0 (the host's "unlimited"), which
  // is a relaxation and needs no confirmation. On restores the last positive
  // value this page session saw and is a tightening, so it asks first.
  const changeDaysEnabled = (enabled) => {
    if (phase !== 'ready') return
    clearDebounce('maxDays')
    if (enabled) {
      const target = rememberedDays()
      patchDraft('maxDays', { daysEnabled: true, maxDays: String(target) })
      requestSave('maxDays', target)
      return
    }
    patchDraft('maxDays', { daysEnabled: false })
    requestSave('maxDays', 0)
  }

  const changeBytesEnabled = (enabled) => {
    if (phase !== 'ready') return
    clearDebounce('maxBytesMb')
    if (enabled) {
      const target = rememberedBytes()
      patchDraft('maxBytesMb', { bytesEnabled: true, maxBytesMb: megabytesText(target) })
      requestSave('maxBytesMb', target)
      return
    }
    patchDraft('maxBytesMb', { bytesEnabled: false })
    requestSave('maxBytesMb', 0)
  }

  const changeModelField = (field, value) => {
    patchDraft('model', field === 'provider' ? { provider: value } : { model: value })
    const check = parseModelDraft(draftRef.current)
    if (!check.ok) {
      clearDebounce('model')
      clearConfirmFor('model')
      setFieldError('model', check.error)
      return
    }
    scheduleDebouncedSave('model')
  }

  const changeProvider = (id) => {
    const entry = catalogProviders.find((candidate) => candidate.id === id)
    const models = entry && Array.isArray(entry.models) ? entry.models : []
    const current = draftRef.current
    const nextModel = models.some((candidate) => candidate.id === current.model) ? current.model : (models[0] ? models[0].id : '')
    patchDraft('model', { provider: id, model: nextModel })
    clearDebounce('model')
    requestSave('model')
  }

  const changeModel = (id) => {
    patchDraft('model', { model: id })
    clearDebounce('model')
    requestSave('model')
  }

  const chooseFixed = () => {
    const current = draftRef.current
    let provider = current.provider
    let model = current.model
    if (catalogProviders.length > 0) {
      const entry = catalogProviders.find((candidate) => candidate.id === provider) || catalogProviders[0]
      provider = entry.id
      const models = Array.isArray(entry.models) ? entry.models : []
      if (!models.some((candidate) => candidate.id === model)) model = models[0] ? models[0].id : ''
    }
    patchDraft('model', { modelMode: 'fixed', provider, model })
    clearDebounce('model')
    requestSave('model')
  }

  const chooseFollow = () => {
    patchDraft('model', { modelMode: 'follow' })
    clearDebounce('model')
    requestSave('model')
  }

  const noteColor = tone === 'danger' ? T.danger : tone === 'success' ? T.success : T.faint
  const inlineButtonStyle = Object.assign({}, outlineButton('sm', false), { height: 22, padding: '0 8px' })

  const rowStyle = (item) => ({
    display: 'flex', flexDirection: 'column', gap: 6, margin: '0 -6px', padding: '6px 6px',
    borderRadius: T.radiusSm, transition: 'background-color .7s ease, box-shadow .7s ease',
    background: highlight[item] ? tint(T.accent, 10) : 'transparent',
    boxShadow: highlight[item] ? 'inset 0 0 0 0.5px ' + T.borderStrong : 'none',
  })
  const row = (item, children, extra) => React.createElement('div', Object.assign({
    'data-cleanup-setting-row': item,
  }, highlight[item] ? { 'data-cleanup-highlight': 'true' } : {}, {
    style: Object.assign(rowStyle(item), extra || {}),
  }), children)

  const feedback = (item) => {
    const state = itemStatus[item]
    const error = fieldErrors[item]
    if (!state && !error) return null
    const children = []
    if (state && state.phase === 'saving') {
      children.push(React.createElement('span', { key: 'saving', 'data-cleanup-saving': item, style: { color: T.faint } }, '保存中…'))
    }
    if (state && state.phase === 'error') {
      children.push(React.createElement('span', { key: 'error', 'data-cleanup-save-error': item, style: { color: T.danger } }, '保存失败：' + state.message + ' '))
      children.push(React.createElement('button', { key: 'retry', type: 'button', 'data-cleanup-retry': item, onClick: () => retryItem(item), style: inlineButtonStyle }, '重试'))
    }
    if (error) {
      children.push(React.createElement('span', { key: 'field', 'data-cleanup-field-error': item, style: { color: T.danger, lineHeight: 1.5 } }, error))
    }
    return React.createElement('div', { 'data-cleanup-item-feedback': item, style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12, lineHeight: '18px' } }, children)
  }

  return React.createElement('div', {
    'data-cleanup-settings': phase,
    style: { display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 720, fontSize: 13, color: T.text },
  },
    // R-51: mirror the host model settings page — one left-aligned,
    // semantic heading in body text, no default heading margin, then the
    // unchanged two-line intro 6px below. Wrapping both keeps the original
    // 14px gap from the intro to the analysis group.
    React.createElement('div', { 'data-cleanup-settings-header': 'true', style: { display: 'flex', flexDirection: 'column' } },
      React.createElement('h2', {
        'data-cleanup-settings-title': 'true',
        style: { margin: 0, fontSize: 16, fontWeight: 600, lineHeight: '24px', color: T.text, textAlign: 'left' },
      }, '会话清扫'),
      React.createElement('div', { 'data-cleanup-settings-intro': 'true', style: { fontSize: 13, color: T.dim, lineHeight: 1.6, marginTop: 6 } },
        React.createElement('div', null, '查看会话生成的文件，将不再需要的文件移入回收站。'),
        React.createElement('div', null, '可在下方设置分析策略、分析模型和回收站自动清理规则。'))),
    settingsGroup('分析', [
      row('autoAnalyze', [
        settingsSwitch({
          name: 'autoAnalyze', checked: draft.autoAnalyze, disabled: phase !== 'ready',
          onChange: (on) => { patchDraft('autoAnalyze', { autoAnalyze: on }); requestSave('autoAnalyze') },
          label: '打开面板时自动分析',
          hint: '开启后分析详情页会自动调用设置的模型分析。',
        }),
        feedback('autoAnalyze'),
      ]),
      row('strategy', [
        settingsSwitch({
          name: 'deepStrategy', checked: draft.strategy === 'deep', disabled: phase !== 'ready',
          onChange: (on) => { patchDraft('strategy', { strategy: on ? 'deep' : 'basic' }); requestSave('strategy') },
          label: '深度分析策略（读取会话内容）',
          hint: '关闭时是基础策略：只看文件清单与元数据，不读会话内容。开启后，分析模型还会读到被分析会话的对话、工具调用与结果摘录（较长会截断），判断更准；会增加输入 token，并把这些会话内容发给所选分析模型。分析结果仍不写回任何会话。',
        }),
        feedback('strategy'),
      ]),
      renderConfirmPanel(confirmBox, 'strategy', confirmAnchor, acceptConfirm, cancelConfirm),
      row('model', [
        React.createElement('div', { style: { fontSize: 12, color: T.dim, marginTop: 2 } }, '分析模型'),
        settingsRadio({
          name: 'follow', checked: draft.modelMode === 'follow', onChange: chooseFollow, disabled: phase !== 'ready',
          label: '跟随当前会话（默认）',
          hint: '优先用该会话自己的模型；没有时可退回 DSH 的默认模型，每次分析重新解析。',
        }),
        settingsRadio({
          name: 'fixed', checked: draft.modelMode === 'fixed', onChange: chooseFixed, disabled: phase !== 'ready',
          label: '固定模型',
          hint: '所有分析都用这一对；配置不可用时如实降级并写明原因，不静默换回默认。',
        }),
        draft.modelMode === 'fixed'
          ? (catalog.available && catalogProviders.length > 0
            ? React.createElement('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
              settingsSelect({ name: 'provider', label: 'Provider', value: draft.provider, options: providerOptions, disabled: phase !== 'ready', onChange: changeProvider }),
              settingsSelect({ name: 'model', label: 'Model', value: draft.model, options: modelOptions, disabled: phase !== 'ready', onChange: changeModel }))
            : React.createElement('div', { style: { display: 'flex', gap: 12, flexWrap: 'wrap' } },
              settingsText({ name: 'provider', label: 'Provider', value: draft.provider, disabled: phase !== 'ready', invalid: Boolean(fieldErrors.model), onChange: (value) => changeModelField('provider', value), onBlur: () => flushItem('model'), hint: '模型目录不可用，手动填 provider id' }),
              settingsText({ name: 'model', label: 'Model', value: draft.model, disabled: phase !== 'ready', invalid: Boolean(fieldErrors.model), onChange: (value) => changeModelField('model', value), onBlur: () => flushItem('model'), hint: '手动填 model id' })))
          : null,
        phase === 'ready' && !catalog.available
          ? React.createElement('div', { style: { fontSize: 12, color: T.warn, lineHeight: 1.5 } },
            '模型目录不可用：' + diagnosticText(catalog.error) + '。固定模型可手填；跟随模式不受影响。')
          : null,
        draft.modelMode === 'fixed' && catalog.available && activeProvider && activeProvider.error
          ? React.createElement('div', { style: { fontSize: 12, color: T.warn, lineHeight: 1.5 } },
            'Provider「' + activeProvider.id + '」的模型列表读取失败：' + diagnosticText(activeProvider.error))
          : null,
        feedback('model'),
      ]),
    ]),
    settingsGroup('回收站', [
      retentionUnavailable ? React.createElement('div', { role: 'status', style: { color: T.warn } }, retentionReadNotice) : null,
      retentionUnavailable ? null : React.createElement('div', {
        'data-cleanup-retention-grid': 'true',
        // Two columns when the host section is wide enough, one column when
        // it is not; both columns start at the same top edge (R-45 / R-46).
        style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))', columnGap: 16, rowGap: 8, alignItems: 'start' },
      },
        row('maxDays', [
          settingsSwitch({
            name: 'maxDaysEnabled', checked: draft.daysEnabled, disabled: phase !== 'ready',
            onChange: changeDaysEnabled,
            label: '启用天数限制',
          }),
          settingsField({
            name: 'maxDays', label: '保留天数', value: draft.maxDays, min: 1, max: DAYS_MAX,
            // The disabled note lives under the input, never in the switch
            // label, so the four switch combinations keep the same header
            // height and both inputs start on the same row (R-46).
            hint: draft.daysEnabled ? '超过这个天数的整批回收站内容会被删除' : '已停用，关闭时不按天数清理；重新打开时恢复上一次的有效值',
            disabled: phase !== 'ready' || !draft.daysEnabled, invalid: Boolean(fieldErrors.maxDays),
            onChange: changeDays, onBlur: () => flushItem('maxDays'),
          }),
          feedback('maxDays'),
        ], { margin: 0, padding: '4px 0 0', minWidth: 0 }),
        row('maxBytesMb', [
          settingsSwitch({
            name: 'maxBytesEnabled', checked: draft.bytesEnabled, disabled: phase !== 'ready',
            onChange: changeBytesEnabled,
            label: '启用容量限制',
          }),
          settingsField({
            name: 'maxBytesMb', label: '容量上限（MB）', value: draft.maxBytesMb, min: 1, max: MB_MAX,
            hint: !draft.bytesEnabled
              ? '已停用，关闭时不按容量清理；重新打开时恢复上一次的有效值'
              : (saved.current.maxBytes > 0 && saved.current.maxBytes % MIB !== 0
                ? '当前上限按字节保存为 ' + saved.current.maxBytes + ' B，不是整 MB；不修改就不会被改写'
                : '回收站超过这个体积时，从最旧的一批开始删'),
            disabled: phase !== 'ready' || !draft.bytesEnabled, invalid: Boolean(fieldErrors.maxBytesMb),
            onChange: changeMegabytes, onBlur: () => flushItem('maxBytesMb'),
          }),
          feedback('maxBytesMb'),
        ], { margin: 0, padding: '4px 0 0', minWidth: 0 })),
      renderConfirmPanel(confirmBox, 'maxDays', confirmAnchor, acceptConfirm, cancelConfirm),
      renderConfirmPanel(confirmBox, 'maxBytesMb', confirmAnchor, acceptConfirm, cancelConfirm),
      React.createElement('div', { 'data-cleanup-retention-stats': 'true', style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13 } },
        React.createElement('span', { style: { color: T.dim } }, '当前回收站：'),
        React.createElement('span', { style: { fontVariantNumeric: 'tabular-nums' } },
          phase === 'loading' ? '正在读取统计…' : phase === 'error' ? '回收站统计无法读取' : trashStatsText(usage, fmtBytes)),
        phase === 'ready' && sweepNotice(sweep) ? React.createElement('span', { style: { color: T.warn } }, sweepNotice(sweep)) : null),
      phase === 'ready' && usage?.abnormal > 0
        ? React.createElement('div', { style: { fontSize: 13, color: T.warn } },
          '点下方「打开回收站文件夹」，按批次目录的时间查找。用清理或恢复回执里的相对路径在批次的 files 文件夹中找副本；没有回执时，可只读查看该批次的 manifest.json。先核对工作区和回收站两份可能不完整的文件的大小与内容，确认前保留两份文件和批次记录。')
        : null,
    ], { gap: 8 }),
    React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
      settingsButton({ label: phase === 'loading' ? '读取中…' : '重新读取', disabled: phase === 'loading', onClick: load }),
      settingsButton({ label: '打开回收站文件夹', disabled: phase === 'loading', onClick: openTrash }),
      note ? React.createElement('span', { style: { fontSize: 12, color: noteColor } }, note) : null),
    renderSettingsNotices(notices, { pauseNotice, resumeNotice, requestUndo, dismissNotice }),
    file ? React.createElement('div', { style: { fontSize: 12, color: T.faint, wordBreak: 'break-all' } }, '配置文件：' + file) : null)
}
