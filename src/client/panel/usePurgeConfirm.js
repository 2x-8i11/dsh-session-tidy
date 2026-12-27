import React from 'react'
import { fetchRetentionPolicy } from '../api.js'
import { panelState } from '../store.js'
import { trapTwoButtonFocus } from './dialogs.js'

// P1-06: in-panel purge confirmation replaces the native browser confirm
// dialog. It binds the opening, target session, analysis run/id/digest and
// selection fingerprint, reads live /retention on open, and locks submission single-flight.
export function usePurgeConfirm({
  opening,
  sessionId,
  runRef,
  result,
  job,
  busy,
  selectedEntries,
  selection,
  currentAnalysisId,
  currentDigest,
  currentSelectionKey,
  handoffRef,
  setTone,
  setMessage,
}) {
  const [purgeConfirm, setPurgeConfirm] = React.useState(null)
  const [purgeConfirmBusy, setPurgeConfirmBusy] = React.useState(false)
  const purgeConfirmRef = React.useRef(null)
  const purgeConfirmSeq = React.useRef(0)
  const purgeSubmittingRef = React.useRef(null)
  const purgeCancelRef = React.useRef(null)
  const purgeConfirmButtonRef = React.useRef(null)
  const purgeEntryRef = React.useRef(null)
  const purgeDialogRef = React.useRef(null)
  const purgeConfirmWasOpenRef = React.useRef(false)
  const purgeTargetRef = React.useRef(null)
  const purgeAnalysisIdRef = React.useRef(null)
  const purgeDigestRef = React.useRef(null)
  const purgeSelectionKeyRef = React.useRef('')

  purgeTargetRef.current = sessionId || null
  purgeAnalysisIdRef.current = currentAnalysisId
  purgeDigestRef.current = currentDigest
  purgeSelectionKeyRef.current = currentSelectionKey

  const purgeConfirmSubmitting = Boolean(purgeConfirm && purgeConfirmRef.current
    && purgeConfirm.id === purgeConfirmRef.current.id
    && purgeSubmittingRef.current === purgeConfirm.id)
  const purgeConfirmLive = Boolean(purgeConfirm && purgeConfirmRef.current
    && purgeConfirm.id === purgeConfirmRef.current.id
    && panelState.open && panelState.opening === purgeConfirm.opening
    && sessionId === purgeConfirm.sessionId && runRef.current === purgeConfirm.runId
    && (purgeConfirmSubmitting || (
      currentAnalysisId === purgeConfirm.analysisId
      && currentDigest === purgeConfirm.digest
      && currentSelectionKey === purgeConfirm.selectionKey
      && selectedEntries.length > 0
    )))
  const purgeConfirmId = purgeConfirmLive ? purgeConfirm.id : null

  const clearPurgeConfirm = () => {
    purgeConfirmRef.current = null
    purgeSubmittingRef.current = null
    setPurgeConfirm(null)
    setPurgeConfirmBusy(false)
  }

  const cancelPurgeConfirm = () => {
    const current = purgeConfirmRef.current
    if (!current) return
    if (purgeSubmittingRef.current === current.id) return
    purgeConfirmRef.current = null
    setPurgeConfirm(null)
    setPurgeConfirmBusy(false)
  }

  const openPurgeConfirm = () => {
    if (!selectedEntries.length || !result || !job || !job.analysisId || busy) return
    if (purgeConfirmRef.current || handoffRef.current) return
    purgeConfirmSeq.current += 1
    const descriptor = {
      id: purgeConfirmSeq.current,
      opening,
      sessionId,
      runId: runRef.current,
      analysisId: job.analysisId,
      digest: result.digest,
      selectionKey: currentSelectionKey,
      paths: selectedEntries.map((entry) => entry.path),
      summary: { count: selection.count, bytes: selection.bytes, approx: selection.approx },
      retention: { status: 'loading', policy: null, error: null },
    }
    purgeConfirmRef.current = descriptor
    setPurgeConfirm(descriptor)
    setPurgeConfirmBusy(false)
    // Always read the live host retention policy when opening confirmation
    // so a settings change applies immediately without reloading the panel.
    void fetchRetentionPolicy()
      .catch(() => ({
        status: 'error',
        policy: null,
        error: '无法读取保留策略',
      }))
      .then((retention) => {
        const active = purgeConfirmRef.current
        if (!active || active.id !== descriptor.id) return
        const updated = { ...active, retention }
        purgeConfirmRef.current = updated
        setPurgeConfirm(updated)
      })
  }

  const onPurgeConfirmKeyDown = (event) => {
    if (!event || !purgeConfirmRef.current) return
    const submitting = purgeSubmittingRef.current === purgeConfirmRef.current.id
    if (event.key === 'Escape') {
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (!submitting) cancelPurgeConfirm()
      return
    }
    if (event.key === 'Tab') {
      trapTwoButtonFocus(event, purgeCancelRef, purgeConfirmButtonRef, submitting)
      return
    }
    // Enter on the dialog surface is not intercepted: default focus is on
    // Cancel, so blank Enter never submits /purge.
  }

  // An unsubmitted purge confirmation is invalidated as soon as the target,
  // analysis, digest, selection or lifecycle it was opened for changes.
  React.useEffect(() => {
    if (!purgeConfirm || purgeConfirmLive) return
    if (purgeConfirmRef.current && purgeConfirmRef.current.id !== purgeConfirm.id) return
    if (purgeSubmittingRef.current === purgeConfirm.id) return
    if (purgeConfirmRef.current && purgeConfirmRef.current.id === purgeConfirm.id) purgeConfirmRef.current = null
    setPurgeConfirm(null)
    setPurgeConfirmBusy(false)
    setTone('danger')
    setMessage('目标会话、分析结果或已选文件已变化，之前的清理确认已失效；未移动任何文件。请重新点击「清理所选」并确认。')
  }, [purgeConfirmId, purgeConfirmLive])

  // Default focus starts on Cancel; closing returns focus to 清理所选.
  React.useEffect(() => {
    if (purgeConfirmId) {
      purgeConfirmWasOpenRef.current = true
      const node = purgeCancelRef.current
      if (node && typeof node.focus === 'function') node.focus()
      return
    }
    if (purgeConfirmWasOpenRef.current) {
      purgeConfirmWasOpenRef.current = false
      const node = purgeEntryRef.current
      if (node && typeof node.focus === 'function') node.focus()
    }
  }, [purgeConfirmId])

  const isSubmitting = () => Boolean(purgeSubmittingRef.current && purgeConfirmRef.current && purgeSubmittingRef.current === purgeConfirmRef.current.id)

  return {
    purgeConfirm,
    purgeConfirmId,
    purgeConfirmBusy,
    setPurgeConfirm,
    setPurgeConfirmBusy,
    purgeConfirmRef,
    purgeSubmittingRef,
    purgeCancelRef,
    purgeConfirmButtonRef,
    purgeEntryRef,
    purgeDialogRef,
    purgeTargetRef,
    purgeAnalysisIdRef,
    purgeDigestRef,
    purgeSelectionKeyRef,
    openPurgeConfirm,
    cancelPurgeConfirm,
    clearPurgeConfirm,
    onPurgeConfirmKeyDown,
    isSubmitting,
  }
}
