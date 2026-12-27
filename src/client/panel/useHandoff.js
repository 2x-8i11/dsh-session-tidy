import { diagnosticText } from '../../diagnostics.js'
import React from 'react'
import { SOP, newRequestId } from '../constants.js'
import { getRemoteSession } from '../api.js'
import { panelState } from '../store.js'
import { trapTwoButtonFocus } from './dialogs.js'

// R-64: the bottom handoff entry never messages a session directly. A
// click only opens this plugin's own confirmation; handoffRef is the
// authoritative live descriptor that an explicit confirmation must match.
export function useHandoff({
  opening,
  sessionId,
  resolvedTitle,
  isCurrentSession,
  currentJobKey,
  runRef,
  purgeConfirmRef,
  setTone,
  setMessage,
}) {
  const [handoff, setHandoff] = React.useState(null)
  const [handoffBusy, setHandoffBusy] = React.useState(false)
  const handoffRef = React.useRef(null)
  const handoffSeq = React.useRef(0)
  const handoffSendingRef = React.useRef(null)
  const handoffCancelRef = React.useRef(null)
  const handoffConfirmRef = React.useRef(null)
  const handoffEntryRef = React.useRef(null)
  const handoffDialogRef = React.useRef(null)
  const handoffWasOpenRef = React.useRef(false)
  const handoffSessionIdRef = React.useRef(null)
  const handoffJobKeyRef = React.useRef('none')

  // Render-time mirrors for event-time checks of captured confirm handlers.
  // They are also updated synchronously by the analysis helpers below.
  handoffSessionIdRef.current = sessionId || null
  handoffJobKeyRef.current = currentJobKey

  // Once the user confirmed, the one prompt is already committed. Polling
  // that finishes (or changes the result) may change the job key while the
  // receipt is pending; that submitted confirmation must stay "sending" for
  // the same opening/target/run instead of being invalidated as if it had
  // never been sent. An unsubmitted confirmation still binds the job key.
  const handoffSending = Boolean(handoff && handoffRef.current && handoff.id === handoffRef.current.id
    && handoffSendingRef.current === handoff.id)
  const handoffLive = Boolean(handoff && handoffRef.current && handoff.id === handoffRef.current.id
    && panelState.open && panelState.opening === handoff.opening
    && sessionId === handoff.sessionId && runRef.current === handoff.runId
    && (handoffSending || currentJobKey === handoff.jobKey))
  const handoffId = handoffLive ? handoff.id : null
  // The title may arrive after the confirmation was opened; it names the
  // same target and is shown as soon as the host knows it.
  const handoffTitle = handoffLive ? (handoff.title || resolvedTitle) : null

  const clearHandoff = () => {
    handoffRef.current = null
    setHandoff(null)
    setHandoffBusy(false)
  }

  const cancelHandoff = () => {
    const current = handoffRef.current
    if (!current) return
    // Once the user confirmed, the prompt is already in flight; closing
    // the dialog cannot retract it, so it waits for that one send to settle.
    if (handoffSendingRef.current === current.id) return
    handoffRef.current = null
    setHandoff(null)
    setHandoffBusy(false)
  }

  const openHandoff = () => {
    const remoteSession = getRemoteSession()
    if (!sessionId) {
      setTone('danger')
      setMessage('没有可发送的目标会话：请先打开或选择一个会话。没有发送任何消息。')
      return
    }
    if (!remoteSession || typeof remoteSession.prompt !== 'function') {
      setTone('danger')
      setMessage('宿主的消息通道还没就绪，无法发送；没有发出任何消息。请稍后再试。')
      return
    }
    // A repeated click while this confirmation is already showing must not
    // create a second offer (or a second chance to send it twice).
    if (handoffRef.current || purgeConfirmRef.current) return
    handoffSeq.current += 1
    const descriptor = {
      id: handoffSeq.current, opening, sessionId,
      title: resolvedTitle, scope: isCurrentSession ? 'current' : 'other',
      runId: runRef.current, jobKey: handoffJobKeyRef.current,
    }
    handoffRef.current = descriptor
    setHandoff(descriptor)
    setHandoffBusy(false)
    setTone('dim')
    setMessage('')
  }

  const confirmHandoff = async (descriptor) => {
    const current = handoffRef.current
    if (!descriptor || !current || current.id !== descriptor.id) return
    // A double click on the same confirmation, or a replay of its handler
    // after it was already used, never sends a second message.
    if (handoffSendingRef.current === current.id) return
    if (!panelState.open || panelState.opening !== descriptor.opening
      || handoffSessionIdRef.current !== descriptor.sessionId
      || runRef.current !== descriptor.runId
      || handoffJobKeyRef.current !== descriptor.jobKey) {
      handoffRef.current = null
      setHandoff(null)
      setHandoffBusy(false)
      setTone('danger')
      setMessage('目标会话或分析已经变化，之前的确认已失效；没有发送任何消息。请重新点击入口并确认。')
      return
    }
    const remoteSession = getRemoteSession()
    if (!remoteSession || typeof remoteSession.prompt !== 'function') {
      handoffRef.current = null
      setHandoff(null)
      setHandoffBusy(false)
      setTone('danger')
      setMessage('宿主的消息通道还没就绪，无法发送；没有发出任何消息。请稍后再试。')
      return
    }
    handoffSendingRef.current = current.id
    setHandoffBusy(true)
    const forSession = descriptor.sessionId
    const attemptRun = descriptor.runId
    try {
      const result = await remoteSession.prompt({
        requestId: newRequestId(), sessionId: forSession, mode: 'queue', content: [{ type: 'text', text: SOP }],
      })
      if (result && result.ok === false) throw new Error(String((result.error && (result.error.code || result.error.kind)) || 'rejected'))
      if (runRef.current !== attemptRun) return
      if (handoffRef.current && handoffRef.current.id === current.id) {
        handoffRef.current = null
        setHandoff(null)
        setTone('success')
        setMessage('已把清理流程发进被分析的会话（会进入它的上下文）')
      }
    } catch (error) {
      if (runRef.current !== attemptRun) return
      if (handoffRef.current && handoffRef.current.id === current.id) {
        handoffRef.current = null
        setHandoff(null)
        setTone('danger')
        setMessage('投递失败：' + diagnosticText(error) + '。需要重试请重新点击入口并再次确认。')
      }
    } finally {
      if (handoffSendingRef.current === current.id) handoffSendingRef.current = null
      if (!handoffRef.current || handoffRef.current.id === current.id) setHandoffBusy(false)
    }
  }

  const onHandoffKeyDown = (event) => {
    if (!event || !handoffRef.current) return
    const sending = handoffSendingRef.current === handoffRef.current.id
    if (event.key === 'Escape') {
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (!sending) cancelHandoff()
      return
    }
    if (event.key === 'Tab') {
      trapTwoButtonFocus(event, handoffCancelRef, handoffConfirmRef, sending)
      return
    }
    // Any other key, notably Enter, is left to the focused button. The
    // default focus is Cancel, so Enter alone never sends.
  }

  // An unsubmitted confirmation is dismissed as soon as the target, analysis
  // or viewing lifecycle it was opened for changes; nothing is sent.
  React.useEffect(() => {
    if (!handoff || handoffLive) return
    // A newer confirmation already replaced this stale state: leave it be.
    if (handoffRef.current && handoffRef.current.id !== handoff.id) return
    // The prompt is already committed. Never clear it or claim that nothing
    // was sent because polling changed the analysis: its own receipt settles
    // the dialog. Closing/target changes clear it through clearHandoff, and
    // the run guard keeps late receipts out of a newer panel.
    if (handoffSendingRef.current === handoff.id) return
    if (handoffRef.current && handoffRef.current.id === handoff.id) handoffRef.current = null
    setHandoff(null)
    setHandoffBusy(false)
    setTone('danger')
    setMessage('目标会话或分析已经变化，之前的确认已失效；没有发送任何消息。请重新点击入口并确认。')
  }, [handoffId, handoffLive])

  // Focus starts on the safe action (autoFocus on Cancel covers the mount;
  // this is the explicit fallback) and returns to the footer entry when the
  // dialog closes for any reason.
  React.useEffect(() => {
    if (handoffId) {
      handoffWasOpenRef.current = true
      const node = handoffCancelRef.current
      if (node && typeof node.focus === 'function') node.focus()
      return
    }
    if (handoffWasOpenRef.current) {
      handoffWasOpenRef.current = false
      const node = handoffEntryRef.current
      if (node && typeof node.focus === 'function') node.focus()
    }
  }, [handoffId])

  const syncJobKey = (key) => { handoffJobKeyRef.current = key }
  const isSending = () => Boolean(handoffSendingRef.current && handoffRef.current && handoffSendingRef.current === handoffRef.current.id)

  return {
    handoff,
    handoffId,
    handoffTitle,
    handoffBusy,
    handoffRef,
    handoffCancelRef,
    handoffConfirmRef,
    handoffEntryRef,
    handoffDialogRef,
    openHandoff,
    cancelHandoff,
    clearHandoff,
    confirmHandoff,
    onHandoffKeyDown,
    syncJobKey,
    isSending,
  }
}
