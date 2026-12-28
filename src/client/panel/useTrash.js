import React from 'react'
import { fetchTrashBatches, restoreTrashBatchRequest } from '../api.js'
import { panelState } from '../store.js'
import { trapTwoButtonFocus } from './dialogs.js'
import { restoreSelectionFingerprint, validRestoreReceipt } from './format.js'

const emptySummary = () => ({ batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0 })

export const emptyTrashList = () => ({
  status: 'idle',
  batches: [],
  summary: emptySummary(),
  error: null,
  generation: 0,
})

export const sortTrashBatches = (batches) => [...(Array.isArray(batches) ? batches : [])].sort((left, right) => {
  const time = Date.parse(right && right.createdAt) - Date.parse(left && left.createdAt)
  if (Number.isFinite(time) && time !== 0) return time
  return String((right && right.batchId) || '').localeCompare(String((left && left.batchId) || ''))
})

const restoreInvalidNotice = '选择或回收站列表已变化，之前的恢复确认已失效；未恢复或移动任何文件。请重新选择并点击「恢复所选」。'

export function useTrash({ open, opening, tab }) {
  const [list, setList] = React.useState(emptyTrashList)
  const [expanded, setExpanded] = React.useState(() => new Set())
  const [selection, setSelection] = React.useState(() => ({ batchId: null, paths: new Set() }))
  const [restoreConfirm, setRestoreConfirm] = React.useState(null)
  const [restoreInFlight, setRestoreInFlight] = React.useState(false)
  const [restoreReceipt, setRestoreReceipt] = React.useState(null)
  const [restoreNotice, setRestoreNotice] = React.useState(null)
  const [restoreRefreshWarning, setRestoreRefreshWarning] = React.useState(null)

  const trashRun = React.useRef(0)
  const lifecycle = React.useRef({ open: false, opening: null, tab: 'current' })
  const restoreConfirmRef = React.useRef(null)
  const restoreSubmittingRef = React.useRef(false)
  const restoreCancelRef = React.useRef(null)
  const restoreConfirmButtonRef = React.useRef(null)
  const restoreEntryRef = React.useRef(null)
  const restoreRefreshRef = React.useRef(null)
  const restoreDialogRef = React.useRef(null)
  const restoreWasOpenRef = React.useRef(false)
  const restoreFocusRef = React.useRef(null)
  const restoreSeq = React.useRef(0)
  const restoreAttemptSeq = React.useRef(0)

  const batches = Array.isArray(list.batches) ? list.batches : []
  const selectedBatch = selection.batchId === null
    ? null : batches.find((batch) => batch.batchId === selection.batchId) || null
  const selectedPathsList = selectedBatch && Array.isArray(selectedBatch.files)
    ? selectedBatch.files.filter((file) => selection.paths.has(file.path)).map((file) => file.path)
    : []
  const selectedBytes = selectedBatch && Array.isArray(selectedBatch.files)
    ? selectedBatch.files.reduce((total, file) => total + (selection.paths.has(file.path) ? (Number(file.size) || 0) : 0), 0)
    : 0
  const snapshot = {
    open: Boolean(open),
    opening,
    tab,
    batchId: selection.batchId,
    root: selectedBatch ? selectedBatch.root : null,
    createdAt: selectedBatch ? selectedBatch.createdAt : null,
    paths: selectedPathsList,
    selectionKey: restoreSelectionFingerprint(selection.batchId, selectedBatch ? selectedBatch.root : null, selectedPathsList),
    generation: Number.isFinite(list.generation) ? list.generation : 0,
    count: selectedPathsList.length,
    bytes: selectedBytes,
  }
  const snapshotRef = React.useRef(snapshot)
  snapshotRef.current = snapshot

  const restoreSubmitting = Boolean(restoreConfirm && restoreConfirmRef.current
    && restoreConfirm.id === restoreConfirmRef.current.id && restoreSubmittingRef.current)
  const restoreLive = Boolean(restoreConfirm && restoreConfirmRef.current
    && restoreConfirm.id === restoreConfirmRef.current.id
    && panelState.open && panelState.opening === restoreConfirm.opening
    && open && opening === restoreConfirm.opening && tab === 'trash'
    && (restoreSubmitting || (
      snapshot.batchId === restoreConfirm.batchId
      && snapshot.root === restoreConfirm.root
      && snapshot.createdAt === restoreConfirm.createdAt
      && snapshot.selectionKey === restoreConfirm.selectionKey
      && snapshot.generation === restoreConfirm.generation
      && snapshot.count === restoreConfirm.count
      && snapshot.bytes === restoreConfirm.bytes
      && snapshot.paths.join('\n') === restoreConfirm.paths.join('\n')
    )))
  const restoreConfirmId = restoreLive ? restoreConfirm.id : null

  const refresh = React.useCallback(() => {
    const run = ++trashRun.current
    setSelection({ batchId: null, paths: new Set() })
    setRestoreRefreshWarning(null)
    setList((previous) => ({
      ...emptyTrashList(),
      status: 'loading',
      generation: previous.generation || 0,
    }))
    return (async () => {
      try {
        const data = await fetchTrashBatches()
        if (trashRun.current !== run) return false
        const nextBatches = sortTrashBatches(data.batches)
        setList((previous) => ({
          status: 'ready',
          batches: nextBatches,
          summary: data.summary,
          error: null,
          generation: (previous.generation || 0) + 1,
        }))
        const present = new Set(nextBatches.map((batch) => batch.batchId))
        setExpanded((previous) => {
          const next = new Set([...previous].filter((batchId) => present.has(batchId)))
          return next.size === previous.size ? previous : next
        })
        setRestoreRefreshWarning(null)
        return true
      } catch (error) {
        if (trashRun.current !== run) return false
        setList((previous) => ({
          ...emptyTrashList(),
          status: 'error',
          error: error && typeof error.message === 'string' ? error.message : String(error),
          generation: previous.generation || 0,
        }))
        return false
      }
    })()
  }, [])

  const refreshAfterRestore = React.useCallback(async () => {
    const run = ++trashRun.current
    try {
      const data = await fetchTrashBatches()
      if (trashRun.current !== run) return
      setSelection({ batchId: null, paths: new Set() })
      const nextBatches = sortTrashBatches(data.batches)
      setList((previous) => ({
        status: 'ready',
        batches: nextBatches,
        summary: data.summary,
        error: null,
        generation: (previous.generation || 0) + 1,
      }))
      const present = new Set(nextBatches.map((batch) => batch.batchId))
      setExpanded((previous) => {
        const next = new Set([...previous].filter((batchId) => present.has(batchId)))
        return next.size === previous.size ? previous : next
      })
      setRestoreRefreshWarning(null)
    } catch (error) {
      if (trashRun.current !== run) return
      setRestoreRefreshWarning(error && typeof error.message === 'string' ? error.message : String(error))
    }
  }, [])

  const retryRestoreRefresh = React.useCallback(() => {
    setSelection({ batchId: null, paths: new Set() })
    return refreshAfterRestore()
  }, [refreshAfterRestore])

  const toggleBatchExpand = React.useCallback((batchId) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(batchId)) next.delete(batchId)
      else next.add(batchId)
      return next
    })
  }, [])

  const clearSelection = React.useCallback(() => {
    setSelection({ batchId: null, paths: new Set() })
  }, [])

  const toggleFile = React.useCallback((batchId, filePath) => {
    setSelection((previous) => {
      if (previous.batchId !== null && previous.batchId !== batchId) return previous
      const next = new Set(previous.paths)
      if (next.has(filePath)) next.delete(filePath)
      else next.add(filePath)
      return { batchId: next.size === 0 ? null : batchId, paths: next }
    })
  }, [])

  const toggleBatchSelectAll = React.useCallback((batchId) => {
    setSelection((previous) => {
      if (previous.batchId !== null && previous.batchId !== batchId) return previous
      const batch = list.batches.find((item) => item.batchId === batchId)
      if (!batch || !Array.isArray(batch.files) || batch.files.length === 0) return previous
      const paths = batch.files.map((file) => file.path)
      const allSelected = previous.batchId === batchId && paths.every((filePath) => previous.paths.has(filePath))
      return allSelected
        ? { batchId: null, paths: new Set() }
        : { batchId, paths: new Set(paths) }
    })
  }, [list.batches])

  const openRestore = React.useCallback(() => {
    if (!panelState.open) return
    if (restoreConfirmRef.current || restoreSubmittingRef.current) return
    const current = snapshotRef.current
    if (!current.open || current.tab !== 'trash' || current.opening !== panelState.opening) return
    if (!current.batchId || current.count === 0 || !current.root || typeof current.createdAt !== 'string') return
    restoreSeq.current += 1
    const descriptor = {
      id: restoreSeq.current,
      opening: current.opening,
      batchId: current.batchId,
      root: current.root,
      createdAt: current.createdAt,
      paths: [...current.paths],
      selectionKey: current.selectionKey,
      generation: current.generation,
      count: current.count,
      bytes: current.bytes,
    }
    restoreConfirmRef.current = descriptor
    setRestoreConfirm(descriptor)
    setRestoreNotice(null)
    restoreFocusRef.current = null
  }, [])

  const cancelRestoreConfirm = React.useCallback(() => {
    if (!restoreConfirmRef.current || restoreSubmittingRef.current) return
    restoreFocusRef.current = 'restore'
    restoreConfirmRef.current = null
    setRestoreConfirm(null)
  }, [])

  const isRestoreSubmitting = React.useCallback(() => Boolean(restoreSubmittingRef.current), [])

  const onRestoreKeyDown = React.useCallback((event) => {
    if (!event || !restoreConfirmRef.current) return
    const busy = Boolean(restoreSubmittingRef.current)
    if (event.key === 'Escape') {
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (!busy) cancelRestoreConfirm()
      return
    }
    if (event.key === 'Tab') {
      trapTwoButtonFocus(event, restoreCancelRef, restoreConfirmButtonRef, busy)
    }
  }, [cancelRestoreConfirm])

  const confirmRestore = React.useCallback(async (descriptor) => {
    const current = restoreConfirmRef.current
    if (!descriptor || !current || current.id !== descriptor.id) return
    if (restoreSubmittingRef.current) return
    const live = snapshotRef.current
    const matches = panelState.open && live.open && live.opening === descriptor.opening
      && descriptor.opening === panelState.opening && live.tab === 'trash'
      && live.batchId === descriptor.batchId && live.root === descriptor.root
      && live.createdAt === descriptor.createdAt && live.selectionKey === descriptor.selectionKey
      && live.generation === descriptor.generation && live.count === descriptor.count
      && live.bytes === descriptor.bytes && live.paths.length === descriptor.paths.length
      && live.paths.every((relative, index) => relative === descriptor.paths[index])
    if (!matches) {
      restoreConfirmRef.current = null
      setRestoreConfirm(null)
      setRestoreNotice(restoreInvalidNotice)
      return
    }
    restoreSubmittingRef.current = true
    const attempt = ++restoreAttemptSeq.current
    setRestoreInFlight(true)
    setRestoreReceipt(null)
    setRestoreRefreshWarning(null)
    const isCurrentAttempt = () => panelState.open
      && panelState.opening === descriptor.opening
      && restoreAttemptSeq.current === attempt
      && snapshotRef.current.open === true
      && snapshotRef.current.opening === descriptor.opening
      && snapshotRef.current.tab === 'trash'
    try {
      let nextReceipt
      try {
        const data = await restoreTrashBatchRequest({
          batchId: descriptor.batchId,
          root: descriptor.root,
          paths: descriptor.paths,
        })
        if (!isCurrentAttempt()) return
        if (validRestoreReceipt(data, descriptor.batchId, descriptor.paths)) {
          const state = data.pending === true ? 'pending'
            : data.restored.length > 0 ? (data.failed.length === 0 ? 'success' : 'partial') : 'failed'
          nextReceipt = {
            state,
            batchId: descriptor.batchId,
            restored: data.restored.map(({ path: p, to }) => ({ path: p, to })),
            failed: data.failed.map(({ path: p, error }) => ({ path: p, error })),
          }
        } else {
          nextReceipt = {
            state: 'unknown',
            batchId: descriptor.batchId,
            restored: [],
            failed: [],
            error: 'invalid response',
          }
        }
      } catch (error) {
        if (!isCurrentAttempt()) return
        if (error && (error.status === 400 || error.status === 409)) {
          nextReceipt = {
            state: 'rejected',
            batchId: descriptor.batchId,
            restored: [],
            failed: [],
            error: error && typeof error.message === 'string' ? error.message : String(error),
          }
        } else {
          nextReceipt = {
            state: 'unknown',
            batchId: descriptor.batchId,
            restored: [],
            failed: [],
            error: error && typeof error.message === 'string' ? error.message : String(error),
          }
        }
      }
      restoreConfirmRef.current = null
      restoreFocusRef.current = 'refresh'
      setRestoreConfirm(null)
      setRestoreNotice(null)
      setRestoreReceipt(nextReceipt)
      setRestoreRefreshWarning(null)
      setSelection({ batchId: null, paths: new Set() })
      void refreshAfterRestore()
    } finally {
      if (restoreAttemptSeq.current === attempt) {
        restoreSubmittingRef.current = false
        setRestoreInFlight(false)
        if (restoreConfirmRef.current && restoreConfirmRef.current.id === descriptor.id) {
          restoreConfirmRef.current = null
          setRestoreConfirm(null)
        }
      }
    }
  }, [refreshAfterRestore])

  React.useEffect(() => {
    const previous = lifecycle.current
    const changed = previous.open !== open || previous.opening !== opening
    lifecycle.current = { open, opening, tab }
    if (changed) {
      trashRun.current += 1
      setList(emptyTrashList())
      setExpanded(new Set())
      setSelection({ batchId: null, paths: new Set() })
      restoreConfirmRef.current = null
      setRestoreConfirm(null)
      setRestoreReceipt(null)
      setRestoreNotice(null)
      setRestoreRefreshWarning(null)
      restoreFocusRef.current = null
    }
    if (!open) return
    if (tab === 'trash' && (changed || previous.tab !== 'trash')) void refresh()
  }, [open, opening, tab, refresh])

  React.useEffect(() => {
    if (!restoreConfirm || restoreLive) return
    if (restoreConfirmRef.current && restoreConfirmRef.current.id !== restoreConfirm.id) return
    if (restoreSubmittingRef.current) return
    if (!open || panelState.opening !== restoreConfirm.opening) return
    restoreFocusRef.current = tab === 'trash' ? 'restore' : null
    restoreConfirmRef.current = null
    setRestoreConfirm(null)
    setRestoreNotice(restoreInvalidNotice)
  }, [restoreConfirmId, restoreLive, open, tab, restoreConfirm])

  React.useEffect(() => {
    if (restoreConfirmId) {
      restoreWasOpenRef.current = true
      const node = restoreCancelRef.current
      if (node && typeof node.focus === 'function') node.focus()
      return
    }
    if (!restoreWasOpenRef.current) return
    restoreWasOpenRef.current = false
    const target = restoreFocusRef.current
    restoreFocusRef.current = null
    if (target === 'refresh') {
      if (open && tab === 'trash') {
        const node = restoreRefreshRef.current
        if (node && typeof node.focus === 'function') node.focus()
      }
      return
    }
    if (target === 'restore') {
      const node = restoreEntryRef.current
      if (node && typeof node.focus === 'function') node.focus()
    }
  }, [restoreConfirmId])

  return {
    list,
    expanded,
    selectedBatchId: selection.batchId,
    selectedPaths: selection.paths,
    toggleBatchExpand,
    toggleFile,
    toggleBatchSelectAll,
    clearSelection,
    refresh,
    retryRestoreRefresh,
    restoreConfirm,
    restoreConfirmId,
    restoreConfirmBusy: restoreSubmitting,
    restoreInFlight,
    restoreReceipt,
    restoreNotice,
    restoreRefreshWarning,
    restoreConfirmRef,
    restoreCancelRef,
    restoreConfirmButtonRef,
    restoreEntryRef,
    restoreRefreshRef,
    restoreDialogRef,
    openRestore,
    cancelRestoreConfirm,
    confirmRestore,
    onRestoreKeyDown,
    isRestoreSubmitting,
  }
}
