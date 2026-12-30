import React from 'react'
import { deleteTrashBatchRequest, fetchTrashBatches, restoreTrashBatchRequest } from '../api.js'
import { panelState } from '../store.js'
import { trapTwoButtonFocus } from './dialogs.js'
import { restoreSelectionFingerprint, validDeleteReceipt, validRestoreReceipt } from './format.js'
import {
  buildTrashSelectionView,
  createRestoreSizeCache,
  deleteValidationNotice,
  resetRestoreSizeCache,
  restoreHintText,
  restoreValidationNotice,
  toggleRestoreFileSelection,
  toggleRestoreSelectAll,
  validateDeleteSubmission,
  validateRestoreSubmission,
} from './restoreSelection.ts'
import { positionRestoreTooltip, restoreTooltipWidth } from './restoreTooltip.ts'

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
const deleteInvalidNotice = '选择或回收站列表已变化，之前的永久删除确认已失效；未删除任何文件。请重新选择并点击「永久删除所选」。'
const RESTORE_HINT_CLOSE_DELAY_MS = 150
const RESTORE_HINT_SWITCH_DELAY_MS = 150

function readHintViewport(previous) {
  const fallbackWidth = previous && Number.isFinite(previous.width) && previous.width > 0 ? previous.width : 380
  const fallbackHeight = previous && Number.isFinite(previous.height) && previous.height > 0 ? previous.height : 600
  const width = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
    ? window.innerWidth : fallbackWidth
  const height = typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
    ? window.innerHeight : fallbackHeight
  return { width: Math.max(1, width), height: Math.max(1, height) }
}

function isInsideRestoreHint(node, target) {
  if (!node || !target) return false
  if (target === node) return true
  if (typeof node.contains === 'function') {
    try {
      return node.contains(target)
    } catch (error) {
      // event.target may be a non-Node object (for example Window or Document).
    }
  }
  let cursor = typeof target === 'object' && target !== null ? target.parentNode : null
  let depth = 0
  while (cursor && depth < 32) {
    if (cursor === node) return true
    cursor = typeof cursor === 'object' && cursor !== null ? cursor.parentNode : null
    depth += 1
  }
  return false
}

function measureRestoreHint(node, fallbackWidth, fallbackHeight) {
  if (!node || typeof node.getBoundingClientRect !== 'function') return null
  const rect = node.getBoundingClientRect()
  if (!rect) return null
  const rectWidth = Number.isFinite(rect.width) && rect.width > 0 ? rect.width : fallbackWidth
  const rectHeight = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 0
  const offsetHeight = Number.isFinite(node.offsetHeight) && node.offsetHeight > 0 ? node.offsetHeight : rectHeight
  const clientHeight = Number.isFinite(node.clientHeight) && node.clientHeight >= 0 ? node.clientHeight : offsetHeight
  const scrollHeight = Number.isFinite(node.scrollHeight) && node.scrollHeight > 0
    ? node.scrollHeight
    : Math.max(clientHeight, rectHeight, Number.isFinite(fallbackHeight) ? fallbackHeight : 0)
  const borderHeight = Math.max(0, offsetHeight - clientHeight)
  const naturalHeight = Math.max(clientHeight, scrollHeight) + borderHeight
  return {
    width: rectWidth,
    height: naturalHeight > 0 ? naturalHeight : Math.max(rectHeight, Number.isFinite(fallbackHeight) ? fallbackHeight : 0),
  }
}

export function useTrash({ open, opening, tab }) {
  const [list, setList] = React.useState(emptyTrashList)
  const [expanded, setExpanded] = React.useState(() => new Set())
  const [selection, setSelection] = React.useState(() => ({ batchId: null, paths: new Set() }))
  const [restoreConfirm, setRestoreConfirm] = React.useState(null)
  const [deleteConfirm, setDeleteConfirm] = React.useState(null)
  const [operationInFlight, setOperationInFlight] = React.useState(false)
  const [restoreReceipt, setRestoreReceipt] = React.useState(null)
  const [restoreNotice, setRestoreNotice] = React.useState(null)
  const [deleteNotice, setDeleteNotice] = React.useState(null)
  const [restoreRefreshWarning, setRestoreRefreshWarning] = React.useState(null)
  const [restoreHint, setRestoreHint] = React.useState(null)

  const trashRun = React.useRef(0)
  const lifecycle = React.useRef({ open: false, opening: null, tab: 'current' })
  const restoreConfirmRef = React.useRef(null)
  const deleteConfirmRef = React.useRef(null)
  const trashSubmittingRef = React.useRef(false)
  const restoreCancelRef = React.useRef(null)
  const restoreConfirmButtonRef = React.useRef(null)
  const restoreEntryRef = React.useRef(null)
  const restoreRefreshRef = React.useRef(null)
  const restoreDialogRef = React.useRef(null)
  const restoreWasOpenRef = React.useRef(false)
  const restoreFocusRef = React.useRef(null)
  const deleteCancelRef = React.useRef(null)
  const deleteConfirmButtonRef = React.useRef(null)
  const deleteEntryRef = React.useRef(null)
  const deleteDialogRef = React.useRef(null)
  const deleteWasOpenRef = React.useRef(false)
  const deleteFocusRef = React.useRef(null)
  const restoreSeq = React.useRef(0)
  const trashAttemptSeq = React.useRef(0)
  const listRef = React.useRef(list)
  listRef.current = list
  const selectionRef = React.useRef(selection)
  selectionRef.current = selection
  const restoreHintRef = React.useRef(null)
  const restoreHintElementRef = React.useRef(null)
  const restoreHintAnchorRef = React.useRef(null)
  const restoreHintCloseTimerRef = React.useRef(null)
  const restoreHintCloseTokenRef = React.useRef(0)
  const restoreHintSwitchTimerRef = React.useRef(null)
  const restoreHintSwitchTokenRef = React.useRef(0)
  const restoreSizeCacheRef = React.useRef(null)
  if (!restoreSizeCacheRef.current) restoreSizeCacheRef.current = createRestoreSizeCache()

  const batches = Array.isArray(list.batches) ? list.batches : []
  const selectionView = buildTrashSelectionView({
    batches,
    selectedBatchId: selection.batchId,
    selectedPaths: selection.paths,
    cache: restoreSizeCacheRef.current,
  })
  const selectedBatch = selectionView.selectedBatch
  const selectedPathsList = selectionView.selectedPaths
  const selectedBytes = selectionView.selectedBytes
  const requestBytes = selectionView.requestBytes
  const snapshot = {
    open: Boolean(open),
    opening,
    tab,
    batchId: selection.batchId,
    root: selectedBatch ? selectedBatch.root : null,
    createdAt: selectedBatch ? selectedBatch.createdAt : null,
    revision: selectedBatch && typeof selectedBatch.revision === 'string' ? selectedBatch.revision : null,
    revisionValid: selectionView.revisionValid,
    paths: selectedPathsList,
    selectionKey: restoreSelectionFingerprint(selection.batchId, selectedBatch ? selectedBatch.root : null, selectedPathsList),
    generation: Number.isFinite(list.generation) ? list.generation : 0,
    count: selectedPathsList.length,
    bytes: selectedBytes,
    requestBytes,
    deleteRequestBytes: selectionView.deleteRequestBytes,
  }
  const snapshotRef = React.useRef(snapshot)
  snapshotRef.current = snapshot

  const restoreSubmitting = Boolean(restoreConfirm && restoreConfirmRef.current
    && restoreConfirm.id === restoreConfirmRef.current.id && trashSubmittingRef.current)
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
      && snapshot.requestBytes === restoreConfirm.requestBytes
      && snapshot.paths.join('\n') === restoreConfirm.paths.join('\n')
    )))
  const restoreConfirmId = restoreLive ? restoreConfirm.id : null
  const deleteSubmitting = Boolean(deleteConfirm && deleteConfirmRef.current
    && deleteConfirm.id === deleteConfirmRef.current.id && trashSubmittingRef.current)
  const deleteLive = Boolean(deleteConfirm && deleteConfirmRef.current
    && deleteConfirm.id === deleteConfirmRef.current.id
    && panelState.open && panelState.opening === deleteConfirm.opening
    && open && opening === deleteConfirm.opening && tab === 'trash'
    && (deleteSubmitting || (
      snapshot.batchId === deleteConfirm.batchId
      && snapshot.root === deleteConfirm.root
      && snapshot.createdAt === deleteConfirm.createdAt
      && snapshot.revision === deleteConfirm.revision
      && snapshot.selectionKey === deleteConfirm.selectionKey
      && snapshot.generation === deleteConfirm.generation
      && snapshot.count === deleteConfirm.count
      && snapshot.bytes === deleteConfirm.bytes
      && snapshot.requestBytes === deleteConfirm.requestBytes
      && snapshot.deleteRequestBytes === deleteConfirm.deleteRequestBytes
      && snapshot.paths.join('\n') === deleteConfirm.paths.join('\n')
    )))
  const deleteConfirmId = deleteLive ? deleteConfirm.id : null
  const restoreHintHasMeasuredHeight = Boolean(restoreHint
    && restoreHint.measuredHeight !== null && restoreHint.measuredHeight !== undefined)
  const restoreHintPlacement = restoreHint
    ? positionRestoreTooltip({
      trigger: restoreHint.trigger,
      tooltip: {
        width: restoreHint.measuredWidth !== null && restoreHint.measuredWidth !== undefined
          ? restoreHint.measuredWidth : restoreHint.width,
        height: restoreHintHasMeasuredHeight ? restoreHint.measuredHeight : 0,
      },
      viewport: restoreHint.viewport,
    })
    : null
  const restoreHintView = restoreHint && restoreHintPlacement ? {
    ...restoreHint,
    ...restoreHintPlacement,
    maxHeight: restoreHintHasMeasuredHeight ? restoreHintPlacement.maxHeight : 'none',
  } : null
  restoreHintRef.current = restoreHintView
  const hintOpen = Boolean(restoreHint)

  const cancelRestoreHintClose = React.useCallback(() => {
    restoreHintCloseTokenRef.current += 1
    if (restoreHintCloseTimerRef.current !== null) {
      if (typeof clearTimeout === 'function') clearTimeout(restoreHintCloseTimerRef.current)
      restoreHintCloseTimerRef.current = null
    }
  }, [])

  const cancelRestoreHintSwitch = React.useCallback(() => {
    restoreHintSwitchTokenRef.current += 1
    if (restoreHintSwitchTimerRef.current !== null) {
      if (typeof clearTimeout === 'function') clearTimeout(restoreHintSwitchTimerRef.current)
      restoreHintSwitchTimerRef.current = null
    }
  }, [])

  const cancelRestoreHintTimers = React.useCallback(() => {
    cancelRestoreHintClose()
    cancelRestoreHintSwitch()
  }, [cancelRestoreHintClose, cancelRestoreHintSwitch])

  const applyRestoreHint = React.useCallback((key, reason, text, node) => {
    const rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
    const left = rect && Number.isFinite(rect.left) ? rect.left : 16
    const top = rect && Number.isFinite(rect.top) ? rect.top : 80
    const right = rect && Number.isFinite(rect.right) ? rect.right : left
    const bottom = rect && Number.isFinite(rect.bottom) ? rect.bottom : top
    restoreHintAnchorRef.current = node && typeof node.getBoundingClientRect === 'function' ? node : null
    const viewport = readHintViewport(null)
    const width = restoreTooltipWidth(viewport.width)
    const trigger = { left, top, right, bottom }
    setRestoreHint((previous) => (previous && previous.key === key && previous.reason === reason
      && previous.text === text && previous.trigger.left === trigger.left
      && previous.trigger.top === trigger.top && previous.trigger.right === trigger.right
      && previous.trigger.bottom === trigger.bottom && previous.viewport.width === viewport.width
      && previous.viewport.height === viewport.height && previous.width === width
      ? previous : { key, reason, text, trigger, viewport, width, measuredWidth: null, measuredHeight: null }))
  }, [])

  const dismissRestoreHint = React.useCallback(() => {
    cancelRestoreHintTimers()
    restoreHintAnchorRef.current = null
    setRestoreHint(null)
  }, [cancelRestoreHintTimers])

  const hideRestoreHint = React.useCallback((event) => {
    const related = event && event.relatedTarget
    if (isInsideRestoreHint(restoreHintElementRef.current, related)) {
      cancelRestoreHintTimers()
      return
    }
    cancelRestoreHintSwitch()
    const current = restoreHintRef.current
    if (current && current.scrollable) {
      cancelRestoreHintClose()
      const token = restoreHintCloseTokenRef.current
      const expectedKey = current.key
      const timer = setTimeout(() => {
        restoreHintCloseTimerRef.current = null
        if (restoreHintCloseTokenRef.current !== token) return
        restoreHintCloseTokenRef.current += 1
        restoreHintAnchorRef.current = null
        setRestoreHint((previous) => (previous && previous.key === expectedKey ? null : previous))
      }, RESTORE_HINT_CLOSE_DELAY_MS)
      restoreHintCloseTimerRef.current = timer
      return
    }
    dismissRestoreHint()
  }, [cancelRestoreHintClose, cancelRestoreHintSwitch, cancelRestoreHintTimers, dismissRestoreHint])

  const showRestoreHint = React.useCallback((key, reason, event, source = 'mouse') => {
    const text = restoreHintText(reason)
    if (!text) return
    const node = event && event.currentTarget
    const current = restoreHintRef.current
    // Crossing adjacent disabled rows must not move a scrollable hint out from
    // under the pointer. Keep it open and let a deliberate mouse hover switch
    // after a short, cancellable delay; focus and same-trigger events stay immediate.
    if (source === 'mouse' && current && current.scrollable && current.key !== key) {
      cancelRestoreHintClose()
      cancelRestoreHintSwitch()
      const token = restoreHintSwitchTokenRef.current
      const currentKey = current.key
      const timer = setTimeout(() => {
        restoreHintSwitchTimerRef.current = null
        if (restoreHintSwitchTokenRef.current !== token) return
        restoreHintSwitchTokenRef.current += 1
        const active = restoreHintRef.current
        if (!active || active.key !== currentKey) return
        const validNode = node && typeof node.getBoundingClientRect === 'function'
          && (typeof node.isConnected !== 'boolean' || node.isConnected)
        if (!validNode) {
          restoreHintAnchorRef.current = null
          setRestoreHint((previous) => (previous && previous.key === currentKey ? null : previous))
          return
        }
        applyRestoreHint(key, reason, text, node)
      }, RESTORE_HINT_SWITCH_DELAY_MS)
      restoreHintSwitchTimerRef.current = timer
      return
    }
    cancelRestoreHintTimers()
    applyRestoreHint(key, reason, text, node)
  }, [applyRestoreHint, cancelRestoreHintClose, cancelRestoreHintSwitch, cancelRestoreHintTimers])

  const onRestoreHintKeyDown = React.useCallback((event) => {
    if (!event) return
    const current = restoreHintRef.current
    if (event.key === 'Escape') {
      if (!current) return
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      dismissRestoreHint()
      return
    }
    if (!current || !current.scrollable) return
    cancelRestoreHintTimers()
    const node = restoreHintElementRef.current
    if (!node) return
    const viewportHeight = typeof node.clientHeight === 'number' && node.clientHeight > 0 ? node.clientHeight : 120
    let delta = null
    if (event.key === 'ArrowDown') delta = 32
    else if (event.key === 'ArrowUp') delta = -32
    else if (event.key === 'PageDown') delta = Math.max(32, viewportHeight * 0.8)
    else if (event.key === 'PageUp') delta = -Math.max(32, viewportHeight * 0.8)
    else if (event.key === 'Home') {
      if (event.preventDefault) event.preventDefault()
      if (typeof node.scrollTop === 'number') node.scrollTop = 0
      return
    } else if (event.key === 'End') {
      if (event.preventDefault) event.preventDefault()
      if (typeof node.scrollHeight === 'number') node.scrollTop = node.scrollHeight
      return
    } else return
    if (event.preventDefault) event.preventDefault()
    if (event.stopPropagation) event.stopPropagation()
    if (typeof node.scrollBy === 'function') node.scrollBy(0, delta)
    else if (typeof node.scrollTop === 'number') node.scrollTop = Math.max(0, node.scrollTop + delta)
  }, [cancelRestoreHintTimers, dismissRestoreHint])

  React.useLayoutEffect(() => {
    if (!restoreHint) return
    const node = restoreHintElementRef.current
    const measured = measureRestoreHint(node, restoreHint.width, restoreHint.measuredHeight)
    if (!measured) return
    if (restoreHint.measuredWidth === measured.width && restoreHint.measuredHeight === measured.height) return
    setRestoreHint((previous) => (previous && previous.key === restoreHint.key && previous.text === restoreHint.text
      ? { ...previous, measuredWidth: measured.width, measuredHeight: measured.height } : previous))
  })

  React.useEffect(() => {
    if (!hintOpen) return undefined
    const onResize = () => {
      setRestoreHint((previous) => {
        if (!previous) return previous
        const anchor = restoreHintAnchorRef.current
        const rect = anchor && typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null
        if (!rect || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)
          || !Number.isFinite(rect.right) || !Number.isFinite(rect.bottom)) {
          restoreHintAnchorRef.current = null
          return null
        }
        const viewport = readHintViewport(previous.viewport)
        const node = restoreHintElementRef.current
        const measured = measureRestoreHint(node, previous.width, previous.measuredHeight)
        const measuredWidth = measured ? measured.width : previous.measuredWidth
        const measuredHeight = measured ? measured.height : previous.measuredHeight
        const width = restoreTooltipWidth(viewport.width)
        const trigger = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
        if (previous.trigger.left === trigger.left && previous.trigger.top === trigger.top
          && previous.trigger.right === trigger.right && previous.trigger.bottom === trigger.bottom
          && previous.viewport.width === viewport.width && previous.viewport.height === viewport.height
          && previous.width === width && previous.measuredWidth === measuredWidth
          && previous.measuredHeight === measuredHeight) return previous
        return { ...previous, trigger, viewport, width, measuredWidth, measuredHeight }
      })
    }
    const onScroll = (event) => {
      // Internal scrolling (including late/trackpad scroll events) is passive:
      // it must neither close the hint nor cancel a pending pointer-left close.
      if (isInsideRestoreHint(restoreHintElementRef.current, event && event.target)) {
        return
      }
      dismissRestoreHint()
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
      cancelRestoreHintTimers()
      restoreHintAnchorRef.current = null
    }
  }, [hintOpen, cancelRestoreHintTimers, dismissRestoreHint])

  const refresh = React.useCallback(() => {
    const run = ++trashRun.current
    setSelection({ batchId: null, paths: new Set() })
    setRestoreRefreshWarning(null)
    dismissRestoreHint()
    const cache = restoreSizeCacheRef.current
    if (cache) resetRestoreSizeCache(cache)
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
  }, [dismissRestoreHint])

  const refreshAfterRestore = React.useCallback(async () => {
    const run = ++trashRun.current
    dismissRestoreHint()
    const cache = restoreSizeCacheRef.current
    if (cache) resetRestoreSizeCache(cache)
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
  }, [dismissRestoreHint])

  const retryRestoreRefresh = React.useCallback(() => {
    setSelection({ batchId: null, paths: new Set() })
    return refreshAfterRestore()
  }, [refreshAfterRestore])

  const toggleBatchExpand = React.useCallback((batchId) => {
    dismissRestoreHint()
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(batchId)) next.delete(batchId)
      else next.add(batchId)
      return next
    })
  }, [dismissRestoreHint])

  const clearSelection = React.useCallback(() => {
    setSelection({ batchId: null, paths: new Set() })
    dismissRestoreHint()
  }, [dismissRestoreHint])

  const toggleFile = React.useCallback((batchId, filePath) => {
    dismissRestoreHint()
    setSelection((previous) => {
      const currentList = listRef.current
      const batchesNow = currentList && Array.isArray(currentList.batches) ? currentList.batches : []
      const batch = batchesNow.find((item) => Boolean(item) && item.batchId === batchId) || null
      return toggleRestoreFileSelection({
        batch,
        selection: previous,
        filePath,
        cache: restoreSizeCacheRef.current,
      })
    })
  }, [dismissRestoreHint])

  const toggleBatchSelectAll = React.useCallback((batchId) => {
    dismissRestoreHint()
    setSelection((previous) => {
      const currentList = listRef.current
      const batchesNow = currentList && Array.isArray(currentList.batches) ? currentList.batches : []
      const batch = batchesNow.find((item) => Boolean(item) && item.batchId === batchId) || null
      return toggleRestoreSelectAll({
        batch,
        selection: previous,
        cache: restoreSizeCacheRef.current,
      })
    })
  }, [dismissRestoreHint])

  const openRestore = React.useCallback(() => {
    if (!panelState.open) return
    if (restoreConfirmRef.current || deleteConfirmRef.current || trashSubmittingRef.current) return
    const current = snapshotRef.current
    if (!current.open || current.tab !== 'trash' || current.opening !== panelState.opening) return
    if (!current.batchId || current.count === 0 || !current.root || typeof current.createdAt !== 'string') return
    dismissRestoreHint()
    const currentBatches = listRef.current && Array.isArray(listRef.current.batches) ? listRef.current.batches : []
    const batch = currentBatches.find((item) => Boolean(item) && item.batchId === current.batchId) || null
    const validation = validateRestoreSubmission({
      selectionBatchId: selectionRef.current.batchId,
      selectionPaths: Array.from(selectionRef.current.paths),
      batchId: batch ? batch.batchId : null,
      root: batch ? batch.root : null,
      batchFiles: batch && Array.isArray(batch.files) ? batch.files : [],
      request: { batchId: current.batchId, root: current.root, paths: current.paths },
      snapshot: { batchId: current.batchId, root: current.root, paths: current.paths },
    })
    if (!validation.ok) {
      restoreConfirmRef.current = null
      setRestoreConfirm(null)
      setRestoreNotice(restoreValidationNotice(validation.reason))
      return
    }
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
      requestBytes: current.requestBytes,
    }
    restoreConfirmRef.current = descriptor
    setRestoreConfirm(descriptor)
    setRestoreNotice(null)
    setDeleteNotice(null)
    restoreFocusRef.current = null
  }, [dismissRestoreHint])

  const cancelRestoreConfirm = React.useCallback(() => {
    if (!restoreConfirmRef.current || trashSubmittingRef.current) return
    restoreFocusRef.current = 'restore'
    restoreConfirmRef.current = null
    setRestoreConfirm(null)
  }, [])

  const isTrashSubmitting = React.useCallback(() => Boolean(trashSubmittingRef.current), [])
  const isRestoreSubmitting = isTrashSubmitting

  const onRestoreKeyDown = React.useCallback((event) => {
    if (!event || !restoreConfirmRef.current) return
    const busy = Boolean(trashSubmittingRef.current)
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

  const openDeleteConfirm = React.useCallback(() => {
    if (!panelState.open) return
    if (restoreConfirmRef.current || deleteConfirmRef.current || trashSubmittingRef.current) return
    const current = snapshotRef.current
    if (!current.open || current.tab !== 'trash' || current.opening !== panelState.opening) return
    if (!current.batchId || current.count === 0 || !current.root || typeof current.createdAt !== 'string') return
    dismissRestoreHint()
    const currentBatches = listRef.current && Array.isArray(listRef.current.batches) ? listRef.current.batches : []
    const batch = currentBatches.find((item) => Boolean(item) && item.batchId === current.batchId) || null
    const revision = batch && typeof batch.revision === 'string' ? batch.revision : null
    const requestRevision = typeof current.revision === 'string' ? current.revision : ''
    const validation = validateDeleteSubmission({
      selectionBatchId: selectionRef.current.batchId,
      selectionPaths: Array.from(selectionRef.current.paths),
      batchId: batch ? batch.batchId : null,
      root: batch ? batch.root : null,
      revision,
      batchFiles: batch && Array.isArray(batch.files) ? batch.files : [],
      request: { batchId: current.batchId, root: current.root, paths: current.paths, revision: requestRevision },
      snapshot: { batchId: current.batchId, root: current.root, paths: current.paths, revision: requestRevision },
    })
    if (!validation.ok) {
      deleteConfirmRef.current = null
      setDeleteConfirm(null)
      setDeleteNotice(deleteValidationNotice(validation.reason))
      return
    }
    const batchFiles = batch && Array.isArray(batch.files) ? batch.files : []
    const sizeByPath = new Map()
    for (const file of batchFiles) {
      if (file && typeof file.path === 'string') sizeByPath.set(file.path, Number(file.size) || 0)
    }
    restoreSeq.current += 1
    const descriptor = {
      id: restoreSeq.current,
      opening: current.opening,
      batchId: current.batchId,
      root: current.root,
      createdAt: current.createdAt,
      revision,
      paths: [...current.paths],
      sizes: current.paths.map((path) => sizeByPath.get(path) || 0),
      selectionKey: current.selectionKey,
      generation: current.generation,
      count: current.count,
      bytes: current.bytes,
      requestBytes: current.requestBytes,
      deleteRequestBytes: current.deleteRequestBytes,
    }
    deleteConfirmRef.current = descriptor
    setDeleteConfirm(descriptor)
    setDeleteNotice(null)
    setRestoreNotice(null)
    deleteFocusRef.current = null
  }, [dismissRestoreHint])

  const cancelDeleteConfirm = React.useCallback(() => {
    if (!deleteConfirmRef.current || trashSubmittingRef.current) return
    deleteFocusRef.current = 'delete'
    deleteConfirmRef.current = null
    setDeleteConfirm(null)
  }, [])

  const onDeleteKeyDown = React.useCallback((event) => {
    if (!event || !deleteConfirmRef.current) return
    const busy = Boolean(trashSubmittingRef.current)
    if (event.key === 'Escape') {
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (!busy) cancelDeleteConfirm()
      return
    }
    if (event.key === 'Tab') {
      trapTwoButtonFocus(event, deleteCancelRef, deleteConfirmButtonRef, busy)
    }
  }, [cancelDeleteConfirm])

  const confirmRestore = React.useCallback(async (descriptor) => {
    const current = restoreConfirmRef.current
    if (!descriptor || !current || current.id !== descriptor.id) return
    if (trashSubmittingRef.current) return
    const live = snapshotRef.current
    const matches = panelState.open && live.open && live.opening === descriptor.opening
      && descriptor.opening === panelState.opening && live.tab === 'trash'
      && live.batchId === descriptor.batchId && live.root === descriptor.root
      && live.createdAt === descriptor.createdAt && live.selectionKey === descriptor.selectionKey
      && live.generation === descriptor.generation && live.count === descriptor.count
      && live.bytes === descriptor.bytes && live.requestBytes === descriptor.requestBytes
      && live.paths.length === descriptor.paths.length
      && live.paths.every((relative, index) => relative === descriptor.paths[index])
    if (!matches) {
      restoreConfirmRef.current = null
      setRestoreConfirm(null)
      setRestoreNotice(restoreInvalidNotice)
      return
    }
    const currentBatches = listRef.current && Array.isArray(listRef.current.batches) ? listRef.current.batches : []
    const batch = currentBatches.find((item) => Boolean(item) && item.batchId === descriptor.batchId) || null
    const validation = validateRestoreSubmission({
      selectionBatchId: selectionRef.current.batchId,
      selectionPaths: Array.from(selectionRef.current.paths),
      batchId: batch ? batch.batchId : null,
      root: batch ? batch.root : null,
      batchFiles: batch && Array.isArray(batch.files) ? batch.files : [],
      request: { batchId: descriptor.batchId, root: descriptor.root, paths: descriptor.paths },
      snapshot: { batchId: live.batchId, root: live.root, paths: live.paths },
    })
    if (!validation.ok) {
      restoreConfirmRef.current = null
      setRestoreConfirm(null)
      setRestoreNotice(restoreValidationNotice(validation.reason))
      return
    }
    trashSubmittingRef.current = true
    const attempt = ++trashAttemptSeq.current
    setOperationInFlight(true)
    setRestoreReceipt(null)
    setRestoreRefreshWarning(null)
    setDeleteNotice(null)
    const isCurrentAttempt = () => panelState.open
      && panelState.opening === descriptor.opening
      && trashAttemptSeq.current === attempt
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
            kind: 'restore',
            state,
            batchId: descriptor.batchId,
            restored: data.restored.map(({ path: p, to }) => ({ path: p, to })),
            failed: data.failed.map(({ path: p, error }) => ({ path: p, error })),
          }
        } else {
          nextReceipt = {
            kind: 'restore',
            state: 'unknown',
            batchId: descriptor.batchId,
            restored: [],
            failed: [],
            error: 'invalid response',
          }
        }
      } catch (error) {
        if (!isCurrentAttempt()) return
        if (error && error.status === 413) {
          nextReceipt = {
            kind: 'restore',
            state: 'rejected',
            tooLarge: true,
            batchId: descriptor.batchId,
            restored: [],
            failed: [],
            error: error && typeof error.message === 'string' ? error.message : String(error),
          }
        } else if (error && (error.status === 400 || error.status === 409)) {
          nextReceipt = {
            kind: 'restore',
            state: 'rejected',
            batchId: descriptor.batchId,
            restored: [],
            failed: [],
            error: error && typeof error.message === 'string' ? error.message : String(error),
          }
        } else {
          nextReceipt = {
            kind: 'restore',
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
      setDeleteNotice(null)
      setRestoreReceipt(nextReceipt)
      setRestoreRefreshWarning(null)
      setSelection({ batchId: null, paths: new Set() })
      void refreshAfterRestore()
    } finally {
      if (trashAttemptSeq.current === attempt) {
        trashSubmittingRef.current = false
        setOperationInFlight(false)
        if (restoreConfirmRef.current && restoreConfirmRef.current.id === descriptor.id) {
          restoreConfirmRef.current = null
          setRestoreConfirm(null)
        }
      }
    }
  }, [refreshAfterRestore])

  const confirmDelete = React.useCallback(async (descriptor) => {
    const current = deleteConfirmRef.current
    if (!descriptor || !current || current.id !== descriptor.id) return
    if (trashSubmittingRef.current) return
    const live = snapshotRef.current
    const matches = panelState.open && live.open && live.opening === descriptor.opening
      && descriptor.opening === panelState.opening && live.tab === 'trash'
      && live.batchId === descriptor.batchId && live.root === descriptor.root
      && live.createdAt === descriptor.createdAt && live.revision === descriptor.revision
      && live.selectionKey === descriptor.selectionKey
      && live.generation === descriptor.generation && live.count === descriptor.count
      && live.bytes === descriptor.bytes && live.requestBytes === descriptor.requestBytes
      && live.deleteRequestBytes === descriptor.deleteRequestBytes
      && live.paths.length === descriptor.paths.length
      && live.paths.every((relative, index) => relative === descriptor.paths[index])
    if (!matches) {
      deleteConfirmRef.current = null
      setDeleteConfirm(null)
      setDeleteNotice(deleteInvalidNotice)
      return
    }
    const currentBatches = listRef.current && Array.isArray(listRef.current.batches) ? listRef.current.batches : []
    const batch = currentBatches.find((item) => Boolean(item) && item.batchId === descriptor.batchId) || null
    const batchRevision = batch && typeof batch.revision === 'string' ? batch.revision : null
    const validation = validateDeleteSubmission({
      selectionBatchId: selectionRef.current.batchId,
      selectionPaths: Array.from(selectionRef.current.paths),
      batchId: batch ? batch.batchId : null,
      root: batch ? batch.root : null,
      revision: batchRevision,
      batchFiles: batch && Array.isArray(batch.files) ? batch.files : [],
      request: { batchId: descriptor.batchId, root: descriptor.root, paths: descriptor.paths, revision: descriptor.revision },
      snapshot: { batchId: live.batchId, root: live.root, paths: live.paths, revision: live.revision },
    })
    if (!validation.ok) {
      deleteConfirmRef.current = null
      setDeleteConfirm(null)
      setDeleteNotice(deleteValidationNotice(validation.reason))
      return
    }
    const batchFiles = batch && Array.isArray(batch.files) ? batch.files : []
    const sizeByPath = new Map()
    for (const file of batchFiles) {
      if (file && typeof file.path === 'string') sizeByPath.set(file.path, Number(file.size) || 0)
    }
    if (!descriptor.paths.every((path, index) => sizeByPath.get(path) === descriptor.sizes[index])) {
      deleteConfirmRef.current = null
      setDeleteConfirm(null)
      setDeleteNotice(deleteValidationNotice('snapshot-mismatch'))
      return
    }
    trashSubmittingRef.current = true
    const attempt = ++trashAttemptSeq.current
    setOperationInFlight(true)
    setRestoreReceipt(null)
    setRestoreRefreshWarning(null)
    setRestoreNotice(null)
    const isCurrentAttempt = () => panelState.open
      && panelState.opening === descriptor.opening
      && trashAttemptSeq.current === attempt
      && snapshotRef.current.open === true
      && snapshotRef.current.opening === descriptor.opening
      && snapshotRef.current.tab === 'trash'
    try {
      let nextReceipt
      try {
        const data = await deleteTrashBatchRequest({
          batchId: descriptor.batchId,
          root: descriptor.root,
          paths: descriptor.paths,
          revision: descriptor.revision,
        })
        if (!isCurrentAttempt()) return
        const expectedSizes = new Map(descriptor.paths.map((path, index) => [path, descriptor.sizes[index]]))
        if (validDeleteReceipt(data, descriptor.batchId, descriptor.paths, expectedSizes)) {
          const deleted = data.deleted.map(({ path: p, size }) => ({ path: p, size }))
          const failed = data.failed.map(({ path: p, error }) => ({ path: p, error }))
          const pending = data.pending.map(({ path: p, error }) => ({ path: p, error }))
          const state = pending.length > 0 ? 'pending'
            : deleted.length === descriptor.paths.length && failed.length === 0 ? 'success'
              : deleted.length > 0 ? 'partial' : 'failed'
          nextReceipt = {
            kind: 'delete',
            state,
            batchId: descriptor.batchId,
            deleted,
            failed,
            pending,
            freedBytes: data.freedBytes,
          }
        } else {
          nextReceipt = {
            kind: 'delete',
            state: 'unknown',
            batchId: descriptor.batchId,
            deleted: [],
            failed: [],
            pending: [],
            freedBytes: 0,
            error: 'invalid response',
          }
        }
      } catch (error) {
        if (!isCurrentAttempt()) return
        const message = error && typeof error.message === 'string' ? error.message : String(error)
        if (error && error.status === 413) {
          nextReceipt = {
            kind: 'delete',
            state: 'rejected',
            tooLarge: true,
            batchId: descriptor.batchId,
            deleted: [],
            failed: [],
            pending: [],
            freedBytes: 0,
            error: message,
          }
        } else if (error && (error.status === 400 || error.status === 409)) {
          nextReceipt = {
            kind: 'delete',
            state: 'rejected',
            batchId: descriptor.batchId,
            deleted: [],
            failed: [],
            pending: [],
            freedBytes: 0,
            error: message,
          }
        } else {
          nextReceipt = {
            kind: 'delete',
            state: 'unknown',
            batchId: descriptor.batchId,
            deleted: [],
            failed: [],
            pending: [],
            freedBytes: 0,
            error: message,
          }
        }
      }
      deleteConfirmRef.current = null
      deleteFocusRef.current = 'refresh'
      setDeleteConfirm(null)
      setDeleteNotice(null)
      setRestoreNotice(null)
      setRestoreReceipt(nextReceipt)
      setRestoreRefreshWarning(null)
      setSelection({ batchId: null, paths: new Set() })
      void refreshAfterRestore()
    } finally {
      if (trashAttemptSeq.current === attempt) {
        trashSubmittingRef.current = false
        setOperationInFlight(false)
        if (deleteConfirmRef.current && deleteConfirmRef.current.id === descriptor.id) {
          deleteConfirmRef.current = null
          setDeleteConfirm(null)
        }
      }
    }
  }, [refreshAfterRestore])

  React.useEffect(() => {
    const previous = lifecycle.current
    const changed = previous.open !== open || previous.opening !== opening
    lifecycle.current = { open, opening, tab }
    dismissRestoreHint()
    if (changed) {
      trashRun.current += 1
      const cache = restoreSizeCacheRef.current
      if (cache) resetRestoreSizeCache(cache)
      setList(emptyTrashList())
      setExpanded(new Set())
      setSelection({ batchId: null, paths: new Set() })
      restoreConfirmRef.current = null
      setRestoreConfirm(null)
      deleteConfirmRef.current = null
      setDeleteConfirm(null)
      setRestoreReceipt(null)
      setRestoreNotice(null)
      setDeleteNotice(null)
      setRestoreRefreshWarning(null)
      restoreFocusRef.current = null
      deleteFocusRef.current = null
    }
    if (!open) return
    if (tab === 'trash' && (changed || previous.tab !== 'trash')) void refresh()
  }, [open, opening, tab, refresh, dismissRestoreHint])

  React.useEffect(() => {
    if (!restoreConfirm || restoreLive) return
    if (restoreConfirmRef.current && restoreConfirmRef.current.id !== restoreConfirm.id) return
    if (trashSubmittingRef.current) return
    if (!open || panelState.opening !== restoreConfirm.opening) return
    restoreFocusRef.current = tab === 'trash' ? 'restore' : null
    restoreConfirmRef.current = null
    setRestoreConfirm(null)
    setRestoreNotice(restoreInvalidNotice)
  }, [restoreConfirmId, restoreLive, open, tab, restoreConfirm])

  React.useEffect(() => {
    if (!deleteConfirm || deleteLive) return
    if (deleteConfirmRef.current && deleteConfirmRef.current.id !== deleteConfirm.id) return
    if (trashSubmittingRef.current) return
    if (!open || panelState.opening !== deleteConfirm.opening) return
    deleteFocusRef.current = tab === 'trash' ? 'delete' : null
    deleteConfirmRef.current = null
    setDeleteConfirm(null)
    setDeleteNotice(deleteInvalidNotice)
  }, [deleteConfirmId, deleteLive, open, tab, deleteConfirm])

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

  React.useEffect(() => {
    if (deleteConfirmId) {
      deleteWasOpenRef.current = true
      const node = deleteCancelRef.current
      if (node && typeof node.focus === 'function') node.focus()
      return
    }
    if (!deleteWasOpenRef.current) return
    deleteWasOpenRef.current = false
    const target = deleteFocusRef.current
    deleteFocusRef.current = null
    if (target === 'refresh') {
      if (open && tab === 'trash') {
        const node = restoreRefreshRef.current
        if (node && typeof node.focus === 'function') node.focus()
      }
      return
    }
    if (target === 'delete') {
      const node = deleteEntryRef.current
      if (node && typeof node.focus === 'function') node.focus()
    }
  }, [deleteConfirmId])

  return {
    list,
    expanded,
    selectionView,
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
    deleteConfirm,
    deleteConfirmId,
    deleteConfirmBusy: deleteSubmitting,
    trashInFlight: operationInFlight,
    restoreInFlight: operationInFlight,
    restoreReceipt,
    restoreNotice,
    deleteNotice,
    restoreRefreshWarning,
    restoreHint: restoreHintView,
    restoreHintRef,
    restoreHintElementRef,
    showRestoreHint,
    hideRestoreHint,
    dismissRestoreHint,
    onHintEnter: cancelRestoreHintTimers,
    onRestoreHintKeyDown,
    restoreConfirmRef,
    deleteConfirmRef,
    restoreCancelRef,
    restoreConfirmButtonRef,
    restoreEntryRef,
    restoreRefreshRef,
    restoreDialogRef,
    deleteCancelRef,
    deleteConfirmButtonRef,
    deleteEntryRef,
    deleteDialogRef,
    openRestore,
    cancelRestoreConfirm,
    confirmRestore,
    onRestoreKeyDown,
    openDeleteConfirm,
    cancelDeleteConfirm,
    confirmDelete,
    onDeleteKeyDown,
    isTrashSubmitting,
    isRestoreSubmitting,
  }
}
