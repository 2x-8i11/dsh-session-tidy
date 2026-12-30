import React from 'react'
import { diagnosticText, verifyCopies } from '../../diagnostics.js'
import { API } from '../constants.js'
import { SESSION_MENU_CSS, T } from '../theme.js'
import { fetchSessionTitle, postJSON, readJob } from '../api.js'
import { closePanel, panelState, preferences, usePanelState } from '../store.js'
import {
  approximateCount,
  fmtBytes,
  handoffJobFingerprint,
  jobOutcome,
  purgeCandidates,
  purgeSelectionFingerprint,
  selectionSummary,
  validPurgeReceipt,
} from './format.js'
import {
  ARCHIVE_FILTERS,
  SESSION_SEARCH_DEBOUNCE_MS,
  SESSION_SORT_FIELDS,
  emptySessionList,
  sessionListKey,
  sessionSortDirection,
} from './sessions.js'
import { renderDeleteConfirmDialog, renderHandoffDialog, renderPurgeConfirmDialog, renderRestoreConfirmDialog } from './dialogs.js'
import { useHandoff } from './useHandoff.js'
import { usePurgeConfirm } from './usePurgeConfirm.js'
import { useTrash } from './useTrash.js'
import { renderTrashView } from './trashView.js'
import {
  renderCurrentView,
  renderPurgeReport,
  renderRefreshWarning,
  renderSessionView,
  renderTabs,
} from './views.js'

export function Panel(props) {
  const panelNonce = usePanelState()
  const seed = (props && props.sessionId) || panelState.seedSessionId
  const [tab, setTab] = React.useState('current')
  const [target, setTarget] = React.useState(null)
  const [job, setJob] = React.useState(null)
  // Search results carry the archive/query key they belong to. A view whose
  // key does not match the current input is pending, never an empty result.
  const [sessionList, setSessionList] = React.useState(emptySessionList)
  const [sessionTitles, setSessionTitles] = React.useState({})
  const [sessionQuery, setSessionQuery] = React.useState('')
  const [sessionSort, setSessionSort] = React.useState('active')
  const [sessionDirection, setSessionDirection] = React.useState('desc')
  const [sessionArchive, setSessionArchive] = React.useState('unarchived')
  const [filterOpen, setFilterOpen] = React.useState(false)
  const [filterActive, setFilterActive] = React.useState(0)
  const filterButtonRef = React.useRef(null)
  const filterItemRefs = React.useRef({})
  const [sortOpen, setSortOpen] = React.useState(false)
  const [sortActive, setSortActive] = React.useState(0)
  const sortButtonRef = React.useRef(null)
  const sortItemRefs = React.useRef({})
  const [selected, setSelected] = React.useState(() => new Set())
  const [busy, setBusy] = React.useState(false)
  const [message, setMessage] = React.useState('')
  const [tone, setTone] = React.useState('dim')
  // P0-02: the purge receipt's unmoved items and a failed listing refresh
  // are separate notices from the purge result itself, so a successful
  // move is never rewritten as a failure when only the refresh failed.
  const [purgeReport, setPurgeReport] = React.useState(null)
  const [refreshWarning, setRefreshWarning] = React.useState('')
  const polling = React.useRef(0)
  // Every analysis start is a new generation. Async work (start response,
  // polling, cancel, purge refresh) may only touch the panel while its own
  // generation is still current, so a late callback cannot replace the
  // session the user is looking at now.
  const run = React.useRef(0)
  const autoStarted = React.useRef(false)
  const lifecycle = React.useRef({ open: false, seed: null, opening: 0, explicit: false, everOpened: false })
  const purgeRun = React.useRef(0)
  // Session-list reads are generation-stamped so a late reply for an older
  // archive mode or earlier opening cannot replace the list now selected.
  const sessionsRun = React.useRef(0)
  // The archive/query key the current render wants. Mirrored during render
  // so a reply that resolves between a render and its effect is still
  // recognised as belonging to a superseded query or mode.
  const sessionTargetKey = React.useRef('')
  const [, setTick] = React.useState(0)

  const open = panelState.open
  // Every openPanel/openPanelForSession call allocates an opening id, so a
  // sidebar click on the same session as the last opening still counts as
  // a fresh explicit request. "explicit" marks a sidebar menu click.
  const opening = panelState.opening
  const explicitOpening = panelState.explicit
  const currentSessionId = panelState.currentSessionId
  const trash = useTrash({ open, opening, tab })
  // A target left over from the previous opening or seed belongs to an
  // outdated lifecycle; until the reset effect catches up, the seed is the
  // only target this view may name or request a title for.
  const lifecycleCurrent = lifecycle.current.open && lifecycle.current.seed === seed
    && lifecycle.current.opening === opening
  const sessionId = target && lifecycleCurrent ? target.sessionId : seed
  const titleEntry = sessionId ? sessionTitles[sessionId] : null
  // The visible identity is the title when the host knows one; otherwise
  // the full id is the fallback.
  const resolvedTitle = titleEntry && typeof titleEntry.title === 'string' && titleEntry.title.trim() !== '' ? titleEntry.title.trim() : null
  // The badge names the Host's real current session captured at opening,
  // never the seed of a sidebar click. With no current session, a clicked
  // target is simply "other" and can still be analysed.
  const isCurrentSession = typeof sessionId === 'string' && sessionId !== ''
    && sessionId === currentSessionId
  const result = job && job.result ? job.result : null
  const entries = result ? [...result.entries] : []
  const order = { purge: 0, unsure: 1, keep: 2 }
  entries.sort((left, right) => (order[left.verdict] - order[right.verdict]) || left.path.localeCompare(right.path))
  const selection = selectionSummary(entries, selected)
  const selectedEntries = selection.chosen
  const selectedBytes = selection.bytes
  const selectedApprox = selection.approx
  const currentAnalysisId = (job && job.analysisId) || null
  const currentDigest = (result && result.digest) || null
  const currentSelectionKey = purgeSelectionFingerprint(selectedEntries)
  const currentJobKey = handoffJobFingerprint(job)

  const sharedHandoffRef = React.useRef(null)
  const purge = usePurgeConfirm({
    opening,
    sessionId,
    runRef: run,
    result,
    job,
    busy,
    selectedEntries,
    selection,
    currentAnalysisId,
    currentDigest,
    currentSelectionKey,
    handoffRef: sharedHandoffRef,
    setTone,
    setMessage,
  })
  const handoffState = useHandoff({
    opening,
    sessionId,
    resolvedTitle,
    isCurrentSession,
    currentJobKey,
    runRef: run,
    purgeConfirmRef: purge.purgeConfirmRef,
    setTone,
    setMessage,
  })
  sharedHandoffRef.current = handoffState.handoffRef.current

  const { handoffId } = handoffState
  const { purgeConfirmId } = purge
  const { restoreConfirmId, deleteConfirmId } = trash

  // While a job runs, tick once a second so the elapsed time is visible:
  // "模型复核中 42s" tells the user it is alive, not that it is stuck.
  // Every name the dependency array reads must already be declared above:
  // reading a `const` before its declaration throws during render and the
  // slot entry disappears without a visible error.
  React.useEffect(() => {
    if (!open || !job || job.state !== 'running') return undefined
    const timer = setInterval(() => setTick((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [open, job && job.state])

  // The effect below allocates the generation for each new (archive, query)
  // target, so a request that is still in flight when the input changes is
  // already stale even while the next debounce timer is waiting.
  const loadSessions = React.useCallback(async (archive, query, runId) => {
    const key = sessionListKey(archive, query)
    const isCurrent = () => sessionsRun.current === runId && sessionTargetKey.current === key
    let url = API + '/sessions?archive=' + encodeURIComponent(archive)
    if (query !== '') url += '&q=' + encodeURIComponent(query)
    try {
      const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
      const data = await response.json().catch(() => null)
      if (!isCurrent()) return
      if (response.ok === false || !data || data.error) {
        throw new Error(String((data && data.error) || ('HTTP ' + response.status)))
      }
      const rows = Array.isArray(data.sessions) ? data.sessions : []
      const total = typeof data.total === 'number' && Number.isFinite(data.total) && data.total >= 0 ? data.total : rows.length
      setSessionList({
        status: 'ready',
        key,
        sessions: rows,
        hasMore: data.hasMore === true,
        total,
        error: null,
      })
    } catch (error) {
      if (!isCurrent()) return
      // A failed request is an error state, never an empty result: keep the
      // previous rows in state and do not let the view claim "no matches".
      // The reason renders inside the list, so a later successful query
      // replaces it without leaving a stale footer error behind.
      const reason = diagnosticText(error)
      setSessionList((previous) => ({
        ...previous,
        status: 'error',
        key,
        error: reason,
      }))
    }
  }, [])

  const stopPolling = () => {
    if (polling.current) { clearTimeout(polling.current); polling.current = 0 }
  }

  const applyJob = (data, runId) => {
    if (runId !== undefined && runId !== run.current) return 'stale'
    handoffState.syncJobKey(handoffJobFingerprint(data))
    const outcome = jobOutcome(data)
    setJob(data)
    // The body of a settled panel already says what happened, so the footer
    // line is cleared instead of repeating the sentence in red.
    if (outcome.phase !== 'running' && outcome.phase !== 'idle') { setTone(outcome.tone); setMessage('') }
    if (outcome.phase === 'done') setSelected(new Set())
    return outcome.phase
  }

  // A real open, a close, or a new seed starts a new viewing lifecycle:
  // invalidate old callbacks and drop the previous target, result and ticks.
  // Without this a late response or a stale selection could leak into the
  // session the panel was just opened for.
  React.useEffect(() => {
    if (!open) {
      if (lifecycle.current.open) {
        lifecycle.current = {
          open: false, seed: null, opening: 0, explicit: false,
          everOpened: lifecycle.current.everOpened,
        }
        run.current += 1
        purgeRun.current += 1
        handoffState.clearHandoff()
        purge.clearPurgeConfirm()
        setBusy(false)
        // A closed panel must not receive a list reply from the old
        // lifecycle, and the next opening starts on the default view.
        sessionsRun.current += 1
        setPurgeReport(null)
        setRefreshWarning('')
        setTab('current')
        setSessionArchive('unarchived')
        setSessionList(emptySessionList())
        setFilterOpen(false)
        setSortOpen(false)
        stopPolling()
        autoStarted.current = false
      }
      return
    }
    if (!lifecycle.current.open || lifecycle.current.seed !== seed
      || lifecycle.current.opening !== opening) {
      const hadOpened = lifecycle.current.everOpened || lifecycle.current.open
      lifecycle.current = { open: true, seed, opening, explicit: explicitOpening, everOpened: true }
      run.current += 1
      purgeRun.current += 1
      handoffState.clearHandoff()
      purge.clearPurgeConfirm()
      setBusy(false)
      sessionsRun.current += 1
      stopPolling()
      autoStarted.current = false
      // A reopen (or a new seed while open) shows the detail tab again; the
      // very first mount has nothing to reset yet.
      if (hadOpened) setTab('current')
      // Every fresh opening starts on the default unarchived view; a filter
      // left behind by the previous lifecycle or seed must not carry over.
      setSessionArchive('unarchived')
      setSessionList(emptySessionList())
      setFilterOpen(false)
      setSortOpen(false)
      setTarget(null)
      setJob(null)
      setSelected(new Set())
      setSessionTitles({})
      setMessage('')
      setTone('dim')
      setPurgeReport(null)
      setRefreshWarning('')
    }
  }, [open, seed, opening])

  // The title is looked up for the actual target id as soon as the panel
  // opens (also with auto analysis off) and whenever the other-session pick
  // changes; it never waits for the capped session list. A fetch is scoped
  // to its own id: switching target, retrying or reopening cannot show the
  // previous target's title, and a failed/blank lookup stays on the full id.
  React.useEffect(() => {
    if (!open || !sessionId || titleEntry) return undefined
    let cancelled = false
    void (async () => {
      let entry
      try {
        entry = await fetchSessionTitle(sessionId)
      } catch {
        entry = { title: null, source: null }
      }
      if (cancelled) return
      setSessionTitles((previous) => {
        if (Object.prototype.hasOwnProperty.call(previous, sessionId)) return previous
        return { ...previous, [sessionId]: entry }
      })
    })()
    return () => { cancelled = true }
  }, [open, sessionId, titleEntry])

  const poll = React.useCallback((analysisId, runId) => {
    stopPolling()
    const tickOnce = async () => {
      if (run.current !== runId) return
      let outcome
      try {
        outcome = await readJob(analysisId)
      } catch (error) {
        if (run.current !== runId) return
        setTone('danger')
        setMessage('查询分析进度失败：' + diagnosticText(error))
        return
      }
      if (run.current !== runId) return
      // A 404 means the plugin reloaded and the job is gone: a dead
      // analysis, not a bad request.
      if (outcome.gone) {
        setTone('danger')
        applyJob({ state: 'failed', error: '这次分析已失效（插件重载过），重新打开面板即可' }, runId)
        return
      }
      if (outcome.error) {
        setTone('danger')
        setMessage('查询分析进度失败：' + diagnosticText(outcome.error))
        return
      }
      if (applyJob(outcome.job, runId) === 'running') polling.current = setTimeout(tickOnce, 700)
    }
    polling.current = setTimeout(tickOnce, 350)
  }, [])

  const startAnalysis = React.useCallback(async (forSession, title) => {
    if (!forSession) {
      setTone('danger')
      setMessage('这个窗口没有会话 id，没法分析')
      return
    }
    handoffState.clearHandoff()
    purge.clearPurgeConfirm()
    purgeRun.current += 1
    setBusy(false)
    run.current += 1
    const runId = run.current
    // Auto or explicit, this opening has now chosen an analysis target;
    // an automatic start may not replace it later.
    autoStarted.current = true
    stopPolling()
    setTarget({ sessionId: forSession, title: title || null })
    const runningJob = { state: 'running', progress: { phase: 'collecting' } }
    handoffState.syncJobKey(handoffJobFingerprint(runningJob))
    setJob(runningJob)
    setSelected(new Set())
    setMessage('')
    setTone('dim')
    setPurgeReport(null)
    setRefreshWarning('')
    try {
      const { analysisId } = await postJSON('/analyze', { sessionId: forSession })
      if (run.current !== runId) return
      poll(analysisId, runId)
    } catch (error) {
      if (run.current !== runId) return
      setJob({ state: 'failed', error: 'operation failed' })
      setTone('danger')
      setMessage('启动分析失败：' + diagnosticText(error))
    }
  }, [poll])

  // Opening the panel from the Host's conversation header starts the analysis for the
  // session it was opened from, unless the setting says otherwise. A click
  // on the sidebar's "分析会话文件" is an explicit request: it starts the
  // clicked session once, whether autoAnalyze is off or its preference read
  // is still in flight. The setting is read once per opening; an explicit
  // button on the empty state is always allowed to start one.
  React.useEffect(() => {
    if (!open) { stopPolling(); return }
    if (tab !== 'current') return
    const life = lifecycle.current
    if (!life.open || life.seed !== seed || life.opening !== opening) return
    if (autoStarted.current) return
    if (life.explicit) {
      autoStarted.current = true
      void startAnalysis(seed, null)
      return
    }
    const prefs = preferences.value
    if (prefs === null) return
    if (prefs.autoAnalyze === false) return
    autoStarted.current = true
    void startAnalysis(seed, null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab, seed, opening, panelNonce])

  // The other-session list is fetched for the chosen archive mode and query
  // whenever that tab is shown. Each change allocates a generation before
  // any debounce wait, so an in-flight reply or error for an older mode or
  // query is stale immediately. Clearing the box (or switching archive)
  // goes back to the uncapped list without the short search debounce.
  const sessionTrimmedQuery = sessionQuery.trim()
  sessionTargetKey.current = sessionListKey(sessionArchive, sessionTrimmedQuery)
  React.useEffect(() => {
    if (!open || tab !== 'sessions') return undefined
    const runId = ++sessionsRun.current
    const archive = sessionArchive
    const query = sessionTrimmedQuery
    if (query === '') {
      void loadSessions(archive, query, runId)
      return undefined
    }
    const timer = setTimeout(() => { void loadSessions(archive, query, runId) }, SESSION_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [open, tab, sessionArchive, sessionTrimmedQuery, panelNonce, loadSessions])

  React.useEffect(() => () => stopPolling(), [])

  React.useEffect(() => {
    if (!open) return undefined
    const onKey = (event) => {
      // Modal confirmations own Escape and Tab while open: Escape closes
      // only the confirmation and Tab stays inside it.
      if (trash.restoreConfirmRef.current) {
        if (event.key === 'Escape' || event.key === 'Tab') trash.onRestoreKeyDown(event)
        return
      }
      if (trash.deleteConfirmRef.current) {
        if (event.key === 'Escape' || event.key === 'Tab') trash.onDeleteKeyDown(event)
        return
      }
      if (purge.purgeConfirmRef.current) {
        if (event.key === 'Escape' || event.key === 'Tab') purge.onPurgeConfirmKeyDown(event)
        return
      }
      if (handoffState.handoffRef.current) {
        if (event.key === 'Escape' || event.key === 'Tab') handoffState.onHandoffKeyDown(event)
        return
      }
      if (event.key === 'Escape' && trash.restoreHintRef.current) {
        trash.dismissRestoreHint()
        return
      }
      if (event.key !== 'Escape') return
      // An open session menu owns the first Escape (the archive filter first,
      // though the two menus are mutually exclusive). Only a second Escape,
      // or one while both menus are closed, closes the panel.
      if (filterOpen) {
        setFilterOpen(false)
        const node = filterButtonRef.current
        if (node && typeof node.focus === 'function') node.focus()
        return
      }
      if (sortOpen) {
        setSortOpen(false)
        const node = sortButtonRef.current
        if (node && typeof node.focus === 'function') node.focus()
        return
      }
      closePanel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, filterOpen, sortOpen, handoffId, purgeConfirmId, restoreConfirmId, deleteConfirmId])

  // Leaving the sessions tab drops either open menu so it cannot swallow
  // Escape on the detail tab or linger into the next visit.
  React.useEffect(() => {
    if (tab !== 'sessions') {
      if (filterOpen) setFilterOpen(false)
      if (sortOpen) setSortOpen(false)
    }
  }, [tab, filterOpen, sortOpen])

  // Move focus with the roving active item while a menu is open. Both
  // menus use the same pattern; their item refs and active index differ.
  React.useEffect(() => {
    if (!open || tab !== 'sessions') return
    const refs = filterOpen ? filterItemRefs : sortOpen ? sortItemRefs : null
    const active = filterOpen ? filterActive : sortOpen ? sortActive : -1
    if (!refs) return
    const node = refs.current[active]
    if (node && typeof node.focus === 'function') node.focus()
  }, [open, tab, filterOpen, filterActive, sortOpen, sortActive])

  if (!open) return null

  const toggle = (relative) => {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(relative)) next.delete(relative)
      else next.add(relative)
      return next
    })
  }
  // Every purge suggestion is selectable in one click, including the
  // time-approximate ones; the row badge and the confirmation say how many.
  const selectable = purgeCandidates(entries)
  const selectableApprox = approximateCount(selectable)
  const selectAllPurge = () => setSelected(new Set(selectable.map((entry) => entry.path)))

  const confirmPurge = async (descriptor) => {
    const current = purge.purgeConfirmRef.current
    if (!descriptor || !current || current.id !== descriptor.id) return
    // Single-flight lock: double click, Enter repeat or replaying a stale
    // handler while in flight or after settlement never sends a second /purge.
    if (purge.purgeSubmittingRef.current === current.id) return
    if (!panelState.open || panelState.opening !== descriptor.opening
      || purge.purgeTargetRef.current !== descriptor.sessionId
      || run.current !== descriptor.runId
      || purge.purgeAnalysisIdRef.current !== descriptor.analysisId
      || purge.purgeDigestRef.current !== descriptor.digest
      || purge.purgeSelectionKeyRef.current !== descriptor.selectionKey
      || !result || !job || job.analysisId !== descriptor.analysisId) {
      purge.purgeConfirmRef.current = null
      purge.setPurgeConfirm(null)
      purge.setPurgeConfirmBusy(false)
      setTone('danger')
      setMessage('目标会话、分析结果或已选文件已变化，之前的清理确认已失效；未移动任何文件。请重新点击「清理所选」并确认。')
      return
    }
    const currentJob = job
    const currentResult = result
    const list = [...descriptor.paths]
    const runId = descriptor.runId
    purge.purgeSubmittingRef.current = current.id
    purgeRun.current += 1
    const purgeId = purgeRun.current
    const stale = () => run.current !== runId || purgeRun.current !== purgeId
    purge.setPurgeConfirmBusy(true)
    setBusy(true)
    setMessage('')
    setTone('dim')
    setPurgeReport(null)
    setRefreshWarning('')
    const closeThisConfirm = () => {
      if (purge.purgeConfirmRef.current && purge.purgeConfirmRef.current.id === current.id) {
        purge.purgeConfirmRef.current = null
        purge.setPurgeConfirm(null)
        purge.setPurgeConfirmBusy(false)
      }
      if (purge.purgeSubmittingRef.current === current.id) purge.purgeSubmittingRef.current = null
    }
    try {
      let data
      try {
        data = await postJSON('/purge', { analysisId: currentJob.analysisId, paths: list, digest: currentResult.digest })
        if (!validPurgeReceipt(data, list, currentResult.digest)) {
          throw new Error('invalid response')
        }
      } catch (error) {
        if (stale()) return
        closeThisConfirm()
        setTone('danger')
        const rejected = error?.status === 400 || error?.status === 409
        setMessage(rejected
          ? '清理请求已拒绝：' + diagnosticText(error)
          : '未收到有效清理回执：' + diagnosticText(error) + '。清理结果未知，已保留勾选。' + verifyCopies)
        return
      }
      if (stale()) return
      closeThisConfirm()

      // The receipt is authoritative for what happened on disk. Apply it to
      // the local listing and digest right away; the refresh below only
      // confirms it and must never turn a real move into "清理失败".
      const { moved, refused, failed, digest } = data
      const movedSet = new Set(moved.map((file) => file.path))
      const movedBytes = moved.reduce((sum, file) => sum + file.size, 0)
      const entriesAfter = (Array.isArray(currentResult.entries) ? currentResult.entries : [])
        .filter((entry) => !movedSet.has(entry.path))
      const countsAfter = { purge: 0, keep: 0, unsure: 0 }
      for (const entry of entriesAfter) countsAfter[entry.verdict] = (countsAfter[entry.verdict] || 0) + 1
      const updatedJob = {
        ...currentJob,
        result: {
          ...currentResult,
          entries: entriesAfter,
          counts: countsAfter,
          approximate: entriesAfter.some((entry) => entry.approx === true),
          digest,
        },
      }
      handoffState.syncJobKey(handoffJobFingerprint(updatedJob))
      setJob(updatedJob)
      // Only the entries that actually moved stop being selected; refused
      // and failed items stay checked (and stay in the listing) for retry.
      setSelected((previous) => {
        const next = new Set(previous)
        for (const relative of movedSet) next.delete(relative)
        return next
      })
      setPurgeReport({ moved: moved.length, bytes: movedBytes, refused, failed })
      const pending = data.pending === true
      const conflict = failed.some((item) => item.error === 'trash manifest update is awaiting verification')
      const partial = refused.length + failed.length > 0
      if (pending && moved.length === 0) {
        setTone('warn')
        setMessage('没有确认移入的文件，回收站存在待核实记录。' + verifyCopies)
      } else if (pending || (conflict && moved.length > 0)) {
        setTone('warn')
        setMessage('已移入回收站：' + moved.length + ' 个文件（' + fmtBytes(movedBytes) + '）。回收站清单待核实。' + verifyCopies)
      } else if (moved.length > 0) {
        setTone(partial ? 'warn' : 'success')
        setMessage((partial ? '部分成功。' : '全部成功。') + '已移入回收站：' + moved.length
          + ' 个文件（' + fmtBytes(movedBytes) + '），需要时可恢复。')
      } else {
        setTone('warn')
        setMessage('没有文件被移动：拒绝 ' + refused.length + ' 项，失败 ' + failed.length + ' 项；原因见下方')
      }

      // The listing refresh is a separate failure domain. The purge above
      // has already happened; a failed refresh keeps the success notice and
      // only says the listing could not be confirmed.
      const refreshFailed = (reason) => {
        const receipt = moved.length > 0 ? '已保留本次清理结果。' : pending || conflict ? '待核实状态已保留。' : '原有清单和勾选已保留。'
        setRefreshWarning('刷新清单失败：' + reason + '。' + receipt + '请重新分析查看最新清单。')
      }
      try {
        const fresh = await readJob(currentJob.analysisId)
        if (stale()) return
        if (fresh && fresh.job && fresh.job.state === 'done' && fresh.job.result) {
          handoffState.syncJobKey(handoffJobFingerprint(fresh.job))
          setJob(fresh.job)
        } else {
          const reason = fresh && fresh.gone
            ? '分析结果已过期（HTTP 404）'
            : fresh && fresh.error
              ? diagnosticText(fresh.error)
              : '未获得已完成的分析结果'
          refreshFailed(reason)
        }
      } catch (error) {
        if (stale()) return
        refreshFailed(diagnosticText(error))
      }
    } finally {
      if (purge.purgeSubmittingRef.current === current.id) purge.purgeSubmittingRef.current = null
      if (!purge.purgeConfirmRef.current || purge.purgeConfirmRef.current.id === current.id) purge.setPurgeConfirmBusy(false)
      if (purgeRun.current === purgeId) setBusy(false)
    }
  }

  const cancel = async () => {
    if (!job || !job.analysisId) return
    const analysisId = job.analysisId
    const runId = run.current
    stopPolling()
    // The click means "stop waiting": settle the panel on this frame, then
    // let the host's verdict replace it. Waiting for the next poll — or for
    // the model stream to notice the abort — is what users saw as "I
    // cancelled it and it is still waiting for output".
    applyJob({ ...job, state: 'cancelled', error: 'cancelled by user' }, runId)
    try { await postJSON('/analysis/cancel', { analysisId }) } catch { /* it may have settled already */ }
    if (run.current !== runId) return
    try {
      const outcome = await readJob(analysisId)
      if (run.current === runId && outcome && outcome.job) applyJob(outcome.job, runId)
    } catch { /* the settled state stays on screen */ }
  }

  const retry = () => { void startAnalysis(sessionId, target && target.title) }

  const openArchiveMenu = () => {
    const selectedIndex = ARCHIVE_FILTERS.findIndex(([value]) => value === sessionArchive)
    // The two menus are mutually exclusive: opening one closes the other.
    setSortOpen(false)
    setFilterActive(selectedIndex < 0 ? 0 : selectedIndex)
    setFilterOpen(true)
  }
  const closeArchiveMenu = (restoreFocus) => {
    setFilterOpen(false)
    if (restoreFocus) {
      const node = filterButtonRef.current
      if (node && typeof node.focus === 'function') node.focus()
    }
  }
  const chooseArchive = (value) => {
    closeArchiveMenu(true)
    if (!ARCHIVE_FILTERS.some(([key]) => key === value)) return
    if (value === sessionArchive) return
    setSessionArchive(value)
    // The previous mode's rows are keyed to that mode, so the view shows
    // the loading state until the archive-aware effect answers for this
    // one; the generation guard drops old replies and old errors.
  }
  const openSortMenu = () => {
    const selectedIndex = SESSION_SORT_FIELDS.findIndex(([value]) => value === sessionSort)
    setFilterOpen(false)
    setSortActive(selectedIndex < 0 ? 0 : selectedIndex)
    setSortOpen(true)
  }
  const closeSortMenu = (restoreFocus) => {
    setSortOpen(false)
    if (restoreFocus) {
      const node = sortButtonRef.current
      if (node && typeof node.focus === 'function') node.focus()
    }
  }
  const chooseSessionSort = (value) => {
    // Selecting an option (including the current one) closes the popover and
    // gives focus back to the field zone.
    closeSortMenu(true)
    if (!SESSION_SORT_FIELDS.some(([key]) => key === value)) return
    if (value === sessionSort) return
    setSessionSort(value)
    // A new field starts at its own default direction.
    setSessionDirection(sessionSortDirection(value))
  }
  const toggleSessionDirection = () => {
    // The direction zone is its own click target: it toggles without
    // opening the field menu, and any open menu closes on the way.
    setFilterOpen(false)
    setSortOpen(false)
    setSessionDirection((current) => (sessionSortDirection(sessionSort, current) === 'desc' ? 'asc' : 'desc'))
  }

  const tabs = renderTabs(tab, setTab)
  const currentView = tab === 'current'
    ? renderCurrentView({
      sessionId,
      seed,
      resolvedTitle,
      isCurrentSession,
      job,
      result,
      entries,
      selected,
      toggle,
      selectable,
      selectableApprox,
      selectAllPurge,
      clearSelected: () => setSelected(new Set()),
      selectedEntries,
      selectedBytes,
      selectedApprox,
      busy,
      cancel,
      retry,
      startAnalysis,
      openPurgeConfirm: () => {
        if (trash.restoreConfirmRef.current || trash.deleteConfirmRef.current || handoffState.handoffRef.current) return
        purge.openPurgeConfirm()
      },
      purgeEntryRef: purge.purgeEntryRef,
      purgeConfirmId,
    })
    : null
  const sessionView = tab === 'sessions'
    ? renderSessionView({
      sessionList,
      sessionQuery,
      setSessionQuery,
      sessionTrimmedQuery,
      sessionSort,
      sessionDirection,
      sessionArchive,
      filterOpen,
      filterActive,
      setFilterActive,
      filterButtonRef,
      filterItemRefs,
      sortOpen,
      sortActive,
      setSortActive,
      sortButtonRef,
      sortItemRefs,
      openArchiveMenu,
      closeArchiveMenu,
      chooseArchive,
      openSortMenu,
      closeSortMenu,
      chooseSessionSort,
      toggleSessionDirection,
      target,
      job,
      setTab,
      startAnalysis,
    })
    : null
  const trashView = tab === 'trash'
    ? renderTrashView({
      list: trash.list,
      expanded: trash.expanded,
      selectedBatchId: trash.selectedBatchId,
      selectedPaths: trash.selectedPaths,
      selectionView: trash.selectionView,
      onRefresh: trash.refresh,
      onToggleExpand: trash.toggleBatchExpand,
      onToggleFile: trash.toggleFile,
      onToggleBatchSelectAll: trash.toggleBatchSelectAll,
      onClearSelection: trash.clearSelection,
      onRestore: () => {
        if (handoffState.handoffRef.current || purge.purgeConfirmRef.current || trash.deleteConfirmRef.current) return
        trash.openRestore()
      },
      onDelete: () => {
        if (handoffState.handoffRef.current || purge.purgeConfirmRef.current || trash.restoreConfirmRef.current) return
        trash.openDeleteConfirm()
      },
      restoreEntryRef: trash.restoreEntryRef,
      deleteEntryRef: trash.deleteEntryRef,
      restoreRefreshRef: trash.restoreRefreshRef,
      trashInFlight: trash.trashInFlight,
      restoreNotice: trash.restoreNotice,
      deleteNotice: trash.deleteNotice,
      restoreReceipt: trash.restoreReceipt,
      restoreRefreshWarning: trash.restoreRefreshWarning,
      restoreHint: trash.restoreHint,
      restoreHintElementRef: trash.restoreHintElementRef,
      onShowHint: trash.showRestoreHint,
      onHideHint: trash.hideRestoreHint,
      onHintEnter: trash.onHintEnter,
      onHintKeyDown: trash.onRestoreHintKeyDown,
      onRetryRefresh: trash.retryRestoreRefresh,
    })
    : null

  return React.createElement('div', {
    'data-cleanup-panel-overlay': 'true',
    style: {
      position: 'fixed', inset: 0, zIndex: 1000, background: T.mask, backdropFilter: T.maskBlur,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: 'max(24px, var(--dsh-frame-overlay-top, 24px)) 24px', boxSizing: 'border-box',
    },
    onMouseDown: (event) => {
      // Any mousedown outside a menu root (clicks inside either root stop
      // propagation) closes only the open menu; clicking the mask still
      // closes the whole panel.
      if (filterOpen) setFilterOpen(false)
      if (sortOpen) setSortOpen(false)
      if (event.target === event.currentTarget) closePanel()
    },
  },
    React.createElement('div', {
      'data-cleanup-panel': job ? job.state : 'idle',
      role: 'dialog', 'aria-modal': 'true', 'aria-label': '会话清扫',
      style: {
        boxSizing: 'border-box', width: 'min(720px, 100%)', maxHeight: '100%', display: 'flex', flexDirection: 'column', gap: 20,
        padding: '0 0 24px', background: T.surface, color: T.text, border: 0,
        borderRadius: T.radiusPanel, boxShadow: T.elevation, overflow: 'hidden', fontSize: 14, lineHeight: '22px',
      },
    },
      React.createElement('style', { key: 'session-menu-css', 'data-cleanup-session-style': 'true' }, SESSION_MENU_CSS),
      React.createElement('div', {
        style: { display: 'flex', alignItems: 'center', gap: 10, padding: '22px 24px 12px' },
      },
        React.createElement('div', { style: { fontSize: 16, lineHeight: '24px', fontWeight: 500 } }, '会话清扫'),
        React.createElement('div', { style: { marginLeft: 8 } }, tabs),
        React.createElement('div', { style: { flex: 1 } }),
        React.createElement('button', {
          type: 'button', onClick: closePanel, title: '关闭', 'aria-label': '关闭',
          style: { flex: 'none', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, padding: 0, border: 'none', borderRadius: T.radiusSm, background: 'transparent', color: T.dim, cursor: 'pointer', fontSize: 14, lineHeight: 1 },
        }, '✕')),
      tab === 'current' ? currentView : tab === 'sessions' ? sessionView : trashView,
      message
        ? React.createElement('div', {
          'data-cleanup-message': tone,
          style: { padding: '0 24px', fontSize: 13, lineHeight: '20px', color: tone === 'danger' ? T.danger : tone === 'success' ? T.success : tone === 'warn' ? T.warn : T.faint },
        }, message)
        : null,
      renderPurgeReport(purgeReport),
      renderRefreshWarning(refreshWarning, retry),
      React.createElement('div', {
        style: { padding: '0 24px', display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, lineHeight: '18px', color: T.faint },
      },
        React.createElement('span', null, '分析结果不写入任何会话上下文；清理只进回收站。'),
        React.createElement('span', { style: { flex: 1 } }),
        React.createElement('button', {
          type: 'button', ref: handoffState.handoffEntryRef,
          onClick: () => {
            if (trash.restoreConfirmRef.current || trash.deleteConfirmRef.current || purge.purgeConfirmRef.current) return
            handoffState.openHandoff()
          },
          'data-cleanup-send-to-session': 'true',
          'aria-haspopup': 'dialog', 'aria-expanded': handoffId !== null,
          title: '交由被分析的会话自己处理：把清理流程发进被分析的会话，用它的完整上下文再判断一次。通常更精确，但会作为用户消息发进该会话的上下文。清理仍需你确认，不会自动执行。',
          'aria-label': '交由被分析的会话自行处理：把清理流程发进被分析的会话，用它的完整上下文再判断一次。通常更精确，但会作为用户消息发进该会话的上下文。清理仍需你确认，不会自动执行。',
          style: { background: 'transparent', border: 'none', color: T.faint, fontSize: 12, cursor: 'pointer', textDecoration: 'underline', padding: 0, fontFamily: 'inherit' },
        }, '交由被分析会话自行处理...'))),
    handoffId
      ? renderHandoffDialog({
        handoff: handoffState.handoff,
        handoffTitle: handoffState.handoffTitle,
        handoffBusy: handoffState.handoffBusy,
        handoffDialogRef: handoffState.handoffDialogRef,
        handoffCancelRef: handoffState.handoffCancelRef,
        handoffConfirmRef: handoffState.handoffConfirmRef,
        isSending: handoffState.isSending,
        onCancel: handoffState.cancelHandoff,
        onConfirm: handoffState.confirmHandoff,
        onKeyDown: handoffState.onHandoffKeyDown,
      })
      : null,
    purgeConfirmId
      ? renderPurgeConfirmDialog({
        purgeConfirm: purge.purgeConfirm,
        purgeConfirmBusy: purge.purgeConfirmBusy,
        purgeDialogRef: purge.purgeDialogRef,
        purgeCancelRef: purge.purgeCancelRef,
        purgeConfirmButtonRef: purge.purgeConfirmButtonRef,
        isSubmitting: purge.isSubmitting,
        onCancel: purge.cancelPurgeConfirm,
        onConfirm: confirmPurge,
        onKeyDown: purge.onPurgeConfirmKeyDown,
      })
      : null,
    restoreConfirmId
      ? renderRestoreConfirmDialog({
        restoreConfirm: trash.restoreConfirm,
        restoreInFlight: trash.restoreConfirmBusy,
        restoreDialogRef: trash.restoreDialogRef,
        restoreCancelRef: trash.restoreCancelRef,
        restoreConfirmButtonRef: trash.restoreConfirmButtonRef,
        isSubmitting: trash.isTrashSubmitting,
        onCancel: trash.cancelRestoreConfirm,
        onConfirm: trash.confirmRestore,
        onKeyDown: trash.onRestoreKeyDown,
      })
      : null,
    deleteConfirmId
      ? renderDeleteConfirmDialog({
        deleteConfirm: trash.deleteConfirm,
        deleteInFlight: trash.deleteConfirmBusy,
        deleteDialogRef: trash.deleteDialogRef,
        deleteCancelRef: trash.deleteCancelRef,
        deleteConfirmButtonRef: trash.deleteConfirmButtonRef,
        isSubmitting: trash.isTrashSubmitting,
        onCancel: trash.cancelDeleteConfirm,
        onConfirm: trash.confirmDelete,
        onKeyDown: trash.onDeleteKeyDown,
      })
      : null)
}
