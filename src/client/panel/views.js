import React from 'react'
import { diagnosticText, displayRelativePath } from '../../diagnostics.js'
import { T, outlineButton, primaryButton, tagStyle, tint } from '../theme.js'
import { filterIcon, sortDirectionIcon, sortFieldChevron } from '../icons.js'
import { preferences } from '../store.js'
import {
  approximateCount,
  entryGroups,
  fmtBytes,
  progressLabel,
  purgeItemReason,
  verdictSummary,
} from './format.js'
import {
  ARCHIVE_FILTERS,
  SESSION_DISPLAY_LIMIT,
  SESSION_SORT_FIELDS,
  archiveLabel,
  matchesSessionQuery,
  onSessionMenuButtonKeyDown,
  sessionDirectionTitle,
  sessionEmptyText,
  sessionFilterButtonStyle,
  sessionListKey,
  sessionMenu,
  sessionSortDirection,
  sessionSortFieldStyle,
  sessionSortFrameStyle,
  sessionDirectionZoneStyle,
  sortFieldLabel,
  sortSessions,
} from './sessions.js'

const modelSourceLabel = (value) => (value && value.source === 'fixed' ? '固定'
  : value && value.source === 'session' ? '跟随本会话'
    : value && value.source === 'default' ? '跟随默认' : '')

// Host SegmentedTabs geometry: 4px inset well on the module layer, the
// active segment is a layer-3 block with a hairline. No invented accent.
export function renderTabs(tab, setTab) {
  const tabButton = (key, label) => React.createElement('button', {
    type: 'button',
    role: 'tab',
    'aria-selected': tab === key,
    onClick: () => setTab(key),
    style: {
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      height: 30, padding: '0 12px', border: 'none', borderRadius: T.radiusMd,
      background: tab === key ? T.layer3 : 'transparent',
      boxShadow: tab === key ? 'inset 0 0 0 0.5px ' + T.border : 'none',
      color: tab === key ? T.text : T.dim,
      fontSize: 14, lineHeight: '20px', fontWeight: tab === key ? 500 : 400, cursor: 'pointer',
    },
  }, label)

  return React.createElement('div', {
    role: 'tablist',
    'data-cleanup-tabs': 'true',
    style: { display: 'inline-flex', alignItems: 'center', padding: 4, borderRadius: T.radiusLg, background: T.modulePlatform },
  }, tabButton('current', '分析详情'), tabButton('sessions', '全部会话'), tabButton('trash', '回收站'))
}

export function renderCurrentView({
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
  clearSelected,
  selectedEntries,
  selectedBytes,
  selectedApprox,
  busy,
  cancel,
  retry,
  startAnalysis,
  openPurgeConfirm,
  purgeEntryRef,
  purgeConfirmId,
}) {
  // Both settled states end the spinner and offer the explicit retry; the
  // analysed session is retried, not necessarily the one the panel opened on.
  const settledView = (label, color) => React.createElement('div', { style: { padding: '8px 0', color, fontSize: 14, lineHeight: '22px' } },
    React.createElement('div', null, label),
    React.createElement('div', { style: { marginTop: 12 } },
      React.createElement('button', { type: 'button', onClick: retry, style: outlineButton('sm', false) }, '重新分析')))

  const rows = entryGroups(entries, selected, toggle)
  const summary = verdictSummary(entries)
  const strategyLabel = result
    ? ('策略：' + (result.strategy === 'deep' ? '深度' : '基础')
      + (result.strategy === 'deep' && result.transcript
        ? '（纳入 ' + result.transcript.included + ' 条会话消息'
          + (result.transcript.omitted > 0 ? '，较早的 ' + result.transcript.omitted + ' 条省略' : '')
          + '）'
        : ''))
    : ''

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 } },
    React.createElement('div', {
      style: { padding: '0 24px', fontSize: 13, lineHeight: '20px', color: T.dim, display: 'flex', gap: '4px 14px', flexWrap: 'wrap' },
    },
      React.createElement('span', {
        'data-cleanup-session-identity': 'true',
        style: { display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%', flex: '0 1 auto' },
      },
        React.createElement('span', { style: { flex: '0 0 auto', color: T.dim } }, '会话：'),
        React.createElement('span', {
          'data-cleanup-session-title': 'true',
          'data-cleanup-session-id': sessionId || '',
          title: sessionId
            ? (resolvedTitle ? resolvedTitle + '\nSession ID: ' + sessionId : 'Session ID: ' + sessionId)
            : undefined,
          style: {
            minWidth: 0, flex: '0 1 auto', color: T.text,
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          },
        }, resolvedTitle || sessionId || '—'),
        React.createElement('span', {
          'data-cleanup-session-scope': isCurrentSession ? 'current' : 'other',
          title: isCurrentSession ? '当前打开的会话' : '不是当前打开的会话，是从侧边栏会话菜单或「全部会话」里选来分析的',
          style: Object.assign({}, tagStyle(T.dim, 10), { marginLeft: 0, flex: '0 0 auto' }),
        }, isCurrentSession ? '当前会话' : '其他会话')),
      result ? React.createElement('span', null, '工作区：' + result.root) : null,
      result ? React.createElement('span', null, '规则：' + (result.rules.source === 'cleanup.json' ? '.dsh/cleanup.json' : '结构信号')) : null,
      result ? React.createElement('span', { 'data-cleanup-strategy': result.strategy || 'basic', title: result.transcript ? ('会话摘录来自 ' + result.transcript.origin + '，约 ' + result.transcript.chars + ' 字；推理块与系统提示不纳入，工具参数/结果已截断') : undefined }, strategyLabel) : null,
      result && result.model
        ? React.createElement('span', {
          style: result.modelError ? { color: T.danger } : undefined,
          title: result.modelError || undefined,
        }, '模型：' + (result.model.provider || '') + '/' + (result.model.model || '')
          + (modelSourceLabel(result.model) ? '（' + modelSourceLabel(result.model) + '）' : '')
          + (result.modelError ? ' · 不可用' : ''))
        : null,
      result && result.usage ? React.createElement('span', null, '用量：' + (result.usage.inputTokens || 0) + ' in / ' + (result.usage.outputTokens || 0) + ' out') : null,
      result && result.strategyNote
        ? React.createElement('span', { style: { color: T.warn, flexBasis: '100%' } }, result.strategyNote)
        : null),

    // The conclusion bar is the visual anchor: one line of counts in host
    // Tags instead of a wall of grey rows.
    result
      ? React.createElement('div', {
        style: { padding: '12px 24px 0', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13, lineHeight: '20px' },
      },
        React.createElement('span', { 'data-cleanup-summary': 'purge', style: Object.assign({}, tagStyle(T.danger, 10), { fontSize: 12, lineHeight: '20px', padding: '1px 10px' }) }, '建议清理 ' + summary.purge + ' 项'),
        React.createElement('span', { style: { color: T.dim } }, '可释放 ' + fmtBytes(summary.purgeBytes)),
        React.createElement('span', { 'data-cleanup-summary': 'unsure', style: Object.assign({}, tagStyle(T.warn, 12), { fontSize: 12, lineHeight: '20px', padding: '1px 10px' }) }, '待定 ' + summary.unsure + ' 项'),
        React.createElement('span', { style: { color: T.faint } }, '建议保留 ' + summary.keep + ' 项'))
      : null,

    result && result.approximate
      ? React.createElement('div', {
        style: { margin: '12px 24px 0', padding: '10px 12px', borderRadius: T.radiusMd, background: tint(T.warn, 8), display: 'flex', alignItems: 'flex-start', gap: 8, flex: '0 0 auto' },
      },
        React.createElement('span', { style: Object.assign({}, tagStyle(T.warn, 12), { flex: '0 0 auto', marginTop: 1 }) }, '时间近似'),
        React.createElement('span', { style: { fontSize: 13, lineHeight: '20px', color: T.text } },
          '这个会话没有可用基线（或基线拍得太晚）：共 ' + approximateCount(entries) + ' 条带「时间近似」徽章的条目，按修改时间推断；会话开始前就存在、只是被改过的文件也会混进来。点「选中建议清理」会一并选中它们，请逐条核对后再清理。'))
      : null,

    result && result.truncated === true
      ? React.createElement('div', {
        'data-cleanup-truncated-warning': 'true',
        role: 'status',
        style: { margin: '12px 24px 0', padding: '10px 12px', borderRadius: T.radiusMd, background: tint(T.warn, 8), display: 'flex', alignItems: 'flex-start', gap: 8, flex: '0 0 auto' },
      },
        React.createElement('span', { style: Object.assign({}, tagStyle(T.warn, 12), { flex: '0 0 auto', marginTop: 1 }) }, '清单可能不全'),
        React.createElement('span', { style: { fontSize: 13, lineHeight: '20px', color: T.text } },
          '本次文件清单可能不全：候选文件超过 4000 条上限，或工作区扫描预算耗尽。未列出的文件不会自动处理，建议缩小工作区范围或分批清理。'))
      : null,

    React.createElement('div', { style: { overflowY: 'auto', flex: 1, minHeight: 120, padding: '0 24px', marginTop: 8 } },
      !job && preferences.value === null
        ? React.createElement('div', { style: { padding: '8px 0', color: T.dim, fontSize: 14, lineHeight: '22px' } }, '正在读取设置…')
        : null,
      // The setting only suppresses the automatic start; the button below is
      // the explicit action that may always spend tokens.
      !job && preferences.value && preferences.value.autoAnalyze === false
        ? React.createElement('div', { style: { padding: '8px 0', color: T.dim, fontSize: 14, lineHeight: '22px' } },
          React.createElement('div', null, '自动分析已关闭，点下面的按钮再开始；分析会调用模型，产生 token 费用。'),
          React.createElement('div', { style: { marginTop: 12 } },
            React.createElement('button', {
              type: 'button',
              onClick: () => { void startAnalysis(seed, null) },
              style: primaryButton('md', false),
            }, '分析本会话')))
        : null,
      job && job.state === 'running'
        ? React.createElement('div', { style: { padding: '24px 0', textAlign: 'center', color: T.dim, fontSize: 14, lineHeight: '22px' } },
          progressLabel(job.progress, job.modelStartedAt, job.modelStage),
          React.createElement('div', { style: { marginTop: 12 } },
            React.createElement('button', { type: 'button', onClick: cancel, style: outlineButton('sm', false, true) }, '取消')))
        : null,
      job && job.state === 'cancelled'
        ? settledView('已取消这次分析，没有改动任何文件。', T.dim)
        : null,
      job && job.state === 'failed'
        ? settledView('分析失败：' + diagnosticText(job.error, '无法完成分析'), T.danger)
        : null,
      entries.length === 0 && job && job.state === 'done'
        ? React.createElement('div', { style: { padding: '16px 0', color: T.dim, fontSize: 14, lineHeight: '22px' } }, '这个会话没有需要清点的产物。')
        : null,
      entries.length > 0 ? React.createElement('div', null, rows) : null),

    result ? React.createElement('div', {
      style: { padding: '0 24px', display: 'flex', flexDirection: 'column', gap: 8 },
    },
      React.createElement('div', { style: { fontSize: 12, lineHeight: '18px', color: T.faint } }, '模型建议'),
      React.createElement('textarea', {
        readOnly: true,
        value: result.note || '',
        rows: 3,
        style: {
          width: '100%', boxSizing: 'border-box', resize: 'vertical', borderRadius: T.radiusMd, padding: '10px 12px',
          border: 'none', boxShadow: 'inset 0 0 0 0.5px ' + T.border, background: T.layer, color: T.text,
          fontSize: 13, lineHeight: '20px', fontFamily: 'inherit',
        },
      }))
    : null,

    React.createElement('div', {
      style: { padding: '4px 24px 0', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    },
      React.createElement('button', {
        type: 'button', onClick: selectAllPurge, disabled: busy || !selectable.length,
        title: selectableApprox > 0 ? '含 ' + selectableApprox + ' 条时间近似，将一并选中' : undefined,
        style: outlineButton('sm', busy || !selectable.length),
      }, '选中建议清理（' + selectable.length + '）'),
      selectableApprox > 0
        ? React.createElement('span', { style: { fontSize: 12, lineHeight: '18px', color: T.warn }, 'data-cleanup-selectable-approx': 'true' },
          '含 ' + selectableApprox + ' 条时间近似')
        : null,
      React.createElement('button', {
        type: 'button', onClick: clearSelected, disabled: busy || !selected.size,
        style: outlineButton('sm', busy || !selected.size, true),
      }, '取消勾选'),
      React.createElement('span', { style: { fontSize: 13, color: T.dim } },
        '已选 ' + selectedEntries.length + ' 项 · ' + fmtBytes(selectedBytes)),
      selectedApprox > 0
        ? React.createElement('span', { style: { fontSize: 12, lineHeight: '18px', color: T.warn } }, '含 ' + selectedApprox + ' 条时间近似，请核对')
        : null,
      React.createElement('span', { style: { flex: 1 } }),
      React.createElement('button', {
        type: 'button', ref: purgeEntryRef, onClick: openPurgeConfirm, disabled: busy || selectedEntries.length === 0,
        'data-cleanup-purge-entry': 'true',
        'aria-haspopup': 'dialog', 'aria-expanded': purgeConfirmId !== null,
        style: primaryButton('md', busy || selectedEntries.length === 0),
      }, busy ? '处理中…' : '清理所选')))
}

export function renderSessionView({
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
}) {
  // Only rows loaded for the current archive/query key are ready to show.
  // Any other key (typing, debounce, archive switch, closing) is a pending
  // state, so the empty-state sentence can never flash before an answer.
  const currentSessionKey = sessionListKey(sessionArchive, sessionTrimmedQuery)
  const sessionListReady = sessionList.status === 'ready' && sessionList.key === currentSessionKey
  const sessionListFailed = sessionList.status === 'error' && sessionList.key === currentSessionKey
  // The host already matched every row in scope before the cap; filtering
  // the returned page with the same predicate is a cheap guard and keeps
  // the helper's old local behavior.
  const sessionMatches = (sessionListReady ? sessionList.sessions : []).filter((row) => matchesSessionQuery(row, sessionTrimmedQuery))
  const sessionRows = sortSessions(sessionMatches, sessionSort, sessionDirection).map((row) => React.createElement('div', {
    key: row.sessionId,
    style: {
      display: 'grid', gridTemplateColumns: 'minmax(0,1fr) 130px 74px', gap: 10,
      alignItems: 'center', padding: '10px 10px', borderRadius: T.radiusMd,
      background: target && target.sessionId === row.sessionId ? T.ghostActiveFill : 'transparent',
    },
  },
    React.createElement('div', { style: { minWidth: 0 } },
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        React.createElement('span', { style: { minWidth: 0, fontSize: 14, lineHeight: '20px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          (row.title || row.sessionId.slice(0, 14)) + (row.running ? ' · 进行中' : '')),
        row.archived === true
          ? React.createElement('span', {
            'data-cleanup-archived-badge': 'true',
            title: '已归档的会话：仍可查看它的文件清单，不会改动归档状态',
            style: Object.assign({}, tagStyle(T.dim, 10), { flex: '0 0 auto' }),
          }, '已归档')
          : null),
      React.createElement('div', { style: { fontSize: 12, lineHeight: '18px', color: T.faint, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        (row.workspaceName ? row.workspaceName + ' · ' : '') + (row.cwd || '未知工作区'))),
    React.createElement('div', { style: { fontSize: 12, lineHeight: '18px', color: row.hasBaseline ? T.success : T.warn } },
      row.hasBaseline ? '有基线' : '无基线（时间近似）'),
    React.createElement('button', {
      type: 'button',
      disabled: Boolean(job && job.state === 'running') || !row.cwd,
      onClick: () => { setTab('current'); void startAnalysis(row.sessionId, row.title) },
      style: outlineButton('sm', Boolean(job && job.state === 'running') || !row.cwd),
    }, '分析')))

  const currentArchiveLabel = archiveLabel(sessionArchive)
  const currentSortDirection = sessionSortDirection(sessionSort, sessionDirection)
  const currentSortDirectionTitle = sessionDirectionTitle(sessionSort, currentSortDirection)
  const searched = sessionTrimmedQuery !== ''
  const sessionCountText = searched
    ? (sessionListReady
      ? currentArchiveLabel + ' · 匹配 ' + sessionList.total + ' 个会话' + (sessionList.hasMore ? ' · 仅显示前 ' + SESSION_DISPLAY_LIMIT + ' 个' : '')
      : sessionListFailed ? currentArchiveLabel + ' · 读取失败' : currentArchiveLabel + ' · 搜索中…')
    : sessionListReady
      ? (sessionList.hasMore ? '前 ' + SESSION_DISPLAY_LIMIT + ' 个会话' : sessionList.sessions.length + ' 个会话')
      : ''
  const filterMenuId = 'cleanup-session-archive-menu'
  const sortMenuId = 'cleanup-session-sort-menu'
  const currentSortLabel = sortFieldLabel(sessionSort)
  const archiveFilter = React.createElement('div', {
    key: 'archive-filter',
    'data-cleanup-session-filter-root': 'true',
    style: { position: 'relative', flex: '0 0 auto' },
    // Clicks inside the filter (button or menu) must not reach the overlay's
    // outside-click handler, which closes an open menu/panel.
    onMouseDown: (event) => { if (typeof event.stopPropagation === 'function') event.stopPropagation() },
  },
    React.createElement('button', {
      type: 'button',
      ref: filterButtonRef,
      'data-cleanup-session-archive': 'true',
      'data-cleanup-session-archive-value': sessionArchive,
      'aria-label': '归档状态：' + currentArchiveLabel,
      'aria-haspopup': 'menu',
      'aria-expanded': filterOpen,
      'aria-controls': filterOpen ? filterMenuId : undefined,
      title: '筛选归档状态，当前：' + currentArchiveLabel,
      onClick: () => { if (filterOpen) closeArchiveMenu(false); else openArchiveMenu() },
      onKeyDown: (event) => onSessionMenuButtonKeyDown(event, filterOpen, openArchiveMenu, closeArchiveMenu),
      style: sessionFilterButtonStyle,
    }, filterIcon(), React.createElement('span', null, currentArchiveLabel)),
    filterOpen
      ? sessionMenu({
        id: filterMenuId,
        label: '归档状态',
        menuAttr: 'data-cleanup-session-archive-menu',
        optionAttr: 'data-cleanup-session-archive-option',
        checkedAttr: 'data-cleanup-session-archive-checked',
        items: ARCHIVE_FILTERS.map(([value, label]) => ({ value, label })),
        value: sessionArchive,
        active: filterActive,
        setActive: setFilterActive,
        refs: filterItemRefs,
        choose: chooseArchive,
        close: closeArchiveMenu,
      })
      : null
  )

  const sortControl = React.createElement('div', {
    key: 'sort',
    'data-cleanup-session-sort-root': 'true',
    style: { position: 'relative', flex: '0 0 auto' },
    // Keep clicks on either zone away from the overlay handler; opening a
    // menu or toggling direction closes the other menu explicitly.
    onMouseDown: (event) => { if (typeof event.stopPropagation === 'function') event.stopPropagation() },
  },
    React.createElement('div', {
      'data-cleanup-session-sort-control': 'true',
      style: sessionSortFrameStyle,
    },
      React.createElement('button', {
        type: 'button',
        'data-cleanup-session-direction-toggle': 'true',
        'data-cleanup-session-direction': currentSortDirection,
        title: currentSortDirectionTitle,
        'aria-label': currentSortDirectionTitle + '（排序方向）',
        onClick: toggleSessionDirection,
        style: sessionDirectionZoneStyle,
      }, sortDirectionIcon(currentSortDirection)),
      React.createElement('button', {
        type: 'button',
        ref: sortButtonRef,
        'data-cleanup-session-sort': 'true',
        'data-cleanup-session-sort-value': sessionSort,
        'aria-label': '会话排序：' + currentSortLabel,
        'aria-haspopup': 'menu',
        'aria-expanded': sortOpen,
        'aria-controls': sortOpen ? sortMenuId : undefined,
        title: '切换排序字段，当前：' + currentSortLabel,
        onClick: () => { if (sortOpen) closeSortMenu(false); else openSortMenu() },
        onKeyDown: (event) => onSessionMenuButtonKeyDown(event, sortOpen, openSortMenu, closeSortMenu),
        style: sessionSortFieldStyle,
      },
        React.createElement('span', { key: 'label' }, currentSortLabel),
        sortFieldChevron())),
    sortOpen
      ? sessionMenu({
        id: sortMenuId,
        label: '会话排序',
        menuAttr: 'data-cleanup-session-sort-menu',
        optionAttr: 'data-cleanup-session-sort-option',
        checkedAttr: 'data-cleanup-session-sort-checked',
        align: 'right',
        items: SESSION_SORT_FIELDS.map(([value, label]) => ({ value, label })),
        value: sessionSort,
        active: sortActive,
        setActive: setSortActive,
        refs: sortItemRefs,
        choose: chooseSessionSort,
        close: closeSortMenu,
      })
      : null
  )

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 160, padding: '0 24px' } },
    React.createElement('div', {
      'data-cleanup-session-toolbar': 'true',
      // One line on the normal panel width; controls wrap instead of
      // overflowing when the panel gets narrow.
      style: { display: 'flex', alignItems: 'center', gap: 8, paddingBottom: 8, flexWrap: 'wrap' },
    },
      React.createElement('input', {
        type: 'search',
        value: sessionQuery,
        placeholder: '按标题、工作区或会话 id 搜索',
        'aria-label': '搜索会话',
        'data-cleanup-session-search': 'true',
        onChange: (event) => setSessionQuery(event.target.value),
        style: {
          flex: '1 1 180px', minWidth: 0, boxSizing: 'border-box', height: 32, padding: '0 10px', borderRadius: T.radiusSm,
          border: 'none', boxShadow: 'inset 0 0 0 0.5px ' + T.border, background: T.layer, color: T.text, fontSize: 13,
        },
      }),
      archiveFilter,
      sortControl,
      React.createElement('span', {
        'data-cleanup-session-count': 'true',
        style: { fontSize: 12, lineHeight: '18px', color: T.faint, whiteSpace: 'normal', flex: '0 1 auto', minWidth: 0 },
      }, sessionCountText)),
    React.createElement('div', { style: { padding: '0 0 8px', fontSize: 12, lineHeight: '18px', color: T.dim, whiteSpace: 'normal', overflowWrap: 'anywhere' } },
      '分析另一个会话不会给它发消息，也不会写入它的上下文；只读取它的工作区文件清单。'),
    React.createElement('div', { style: { overflowY: 'auto', flex: 1, minHeight: 120, display: 'flex', flexDirection: 'column', gap: 4 } },
      sessionListFailed
        ? React.createElement('div', { 'data-cleanup-session-error': 'true', style: { padding: '16px 0', color: T.danger, fontSize: 14, lineHeight: '22px' } },
          '读取会话列表失败：' + String(sessionList.error || '未知错误'))
        : !sessionListReady
          ? React.createElement('div', { 'data-cleanup-session-loading': 'true', style: { padding: '16px 0', color: T.dim, fontSize: 14, lineHeight: '22px' } },
            searched ? '正在搜索会话…' : '读取会话列表…')
          : sessionMatches.length === 0
            ? React.createElement('div', { style: { padding: '16px 0', color: T.dim, fontSize: 14, lineHeight: '22px' } },
              sessionEmptyText(sessionArchive, sessionQuery))
            : sessionRows))
}

export function renderPurgeReport(purgeReport) {
  if (!purgeReport || (purgeReport.refused.length === 0 && purgeReport.failed.length === 0)) return null
  return React.createElement('div', {
    'data-cleanup-purge-report': 'true',
    style: {
      margin: '0 24px', padding: '10px 12px', borderRadius: T.radiusMd, background: tint(T.warn, 8),
      display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13, lineHeight: '20px', color: T.text,
      flex: '0 1 auto', minHeight: 0, boxSizing: 'border-box',
    },
  },
    React.createElement('div', { style: { color: T.warn, fontWeight: 500, flex: '0 0 auto' } },
      '本次未移动 ' + (purgeReport.refused.length + purgeReport.failed.length) + ' 项：拒绝 ' + purgeReport.refused.length + ' 项，失败 ' + purgeReport.failed.length + ' 项；仍保留在上方清单和勾选中，可处理后重试'),
    // Dozens of unmoved items must not push the reasons or the
    // refresh-retry button out of the clipped panel: only this list
    // scrolls, and long paths wrap inside their row.
    React.createElement('div', {
      'data-cleanup-purge-items': 'true',
      role: 'region', 'aria-label': '未移动项目明细', tabIndex: 0,
      style: {
        display: 'flex', flexDirection: 'column', gap: 4,
        maxHeight: 168, overflowY: 'auto', overflowX: 'hidden',
        minHeight: 0, paddingRight: 4, overscrollBehavior: 'contain',
      },
    },
      ...purgeReport.refused.map((item, index) => React.createElement('div', {
        key: 'refused-' + index,
        'data-cleanup-purge-item': 'refused',
        style: { wordBreak: 'break-all', overflowWrap: 'anywhere', whiteSpace: 'normal', flex: '0 0 auto' },
      }, '拒绝 ' + (displayRelativePath(item.path) ?? '（路径未显示）') + '：' + purgeItemReason(item.error))),
      ...purgeReport.failed.map((item, index) => React.createElement('div', {
        key: 'failed-' + index,
        'data-cleanup-purge-item': 'failed',
        style: { wordBreak: 'break-all', overflowWrap: 'anywhere', whiteSpace: 'normal', flex: '0 0 auto' },
      }, '失败 ' + (displayRelativePath(item.path) ?? '（路径未显示）') + '：' + purgeItemReason(item.error)))))
}

export function renderRefreshWarning(refreshWarning, retry) {
  if (!refreshWarning) return null
  return React.createElement('div', {
    'data-cleanup-refresh-warning': 'true',
    style: {
      margin: '0 24px', padding: '10px 12px', borderRadius: T.radiusMd, background: tint(T.warn, 8),
      display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 13, lineHeight: '20px', color: T.text,
      flex: '0 0 auto', boxSizing: 'border-box',
    },
  },
    React.createElement('span', { style: { color: T.warn, flex: '1 1 240px' } }, refreshWarning),
    React.createElement('button', {
      type: 'button', 'data-cleanup-refresh-retry': 'true', onClick: retry, style: outlineButton('sm', false),
    }, '重新分析'))
}
