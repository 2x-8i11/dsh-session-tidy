import React from 'react'
import { diagnosticText, displayRelativePath, verifyCopies } from '../../diagnostics.js'
import { BTN, T, outlineButton, primaryButton, tint } from '../theme.js'
import { batchChevronIcon } from '../icons.js'
import { fmtBytes, formatTrashTime } from './format.js'
import {
  buildTrashSelectionView,
  DELETE_TOO_LARGE_NOTICE,
  restoreExcludedNotice,
  restoreHintText,
  RESTORE_SUMMARY_LIMIT_HINT,
  RESTORE_TOO_LARGE_NOTICE,
} from './restoreSelection.ts'

const dangerButton = (size, disabled) => Object.assign({}, BTN[size], {
  background: T.danger, color: T.onAccent, fontWeight: 500,
  cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.4 : 1,
})

const deleteTrashIcon = () => React.createElement('svg', {
  width: 12, height: 12, viewBox: '0 0 24 24', fill: 'none',
  stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round',
  'aria-hidden': 'true', focusable: 'false', style: { flex: '0 0 auto' },
},
React.createElement('path', { d: 'M3 6h18' }),
React.createElement('path', { d: 'M8 6V4h8v2' }),
React.createElement('path', { d: 'M19 6l-1 14H6L5 6' }),
React.createElement('path', { d: 'M10 11v6M14 11v6' }))

const deleteItemReason = (error) => {
  if (error === 'trash manifest update is awaiting verification') {
    return '回收站清单待核实，请先核对回收站中的文件'
  }
  const text = diagnosticText(error, '未知原因')
  return text.includes(verifyCopies) ? '回收站状态待核实，请先核对工作区和回收站中的文件' : text
}

export function renderTrashView({
  list,
  expanded,
  selectedBatchId,
  selectedPaths,
  selectionView,
  onRefresh,
  onToggleExpand,
  onToggleFile,
  onToggleBatchSelectAll,
  onClearSelection,
  onRestore,
  onDelete,
  restoreEntryRef,
  deleteEntryRef,
  restoreRefreshRef,
  trashInFlight,
  restoreNotice,
  deleteNotice,
  restoreReceipt,
  restoreRefreshWarning,
  restoreHint,
  restoreHintElementRef,
  onShowHint,
  onHideHint,
  onHintEnter,
  onHintKeyDown,
  onRetryRefresh,
}) {
  const batches = list && Array.isArray(list.batches) ? list.batches : []
  const summary = list && list.summary && typeof list.summary === 'object'
    ? list.summary : { batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0 }
  const loading = !list || list.status === 'idle' || list.status === 'loading'
  const failed = list && list.status === 'error'
  const ready = list && list.status === 'ready'
  const expandedSet = expanded instanceof Set ? expanded : new Set()
  const paths = selectedPaths instanceof Set ? selectedPaths : new Set()
  const effectiveSelection = selectionView || buildTrashSelectionView({
    batches,
    selectedBatchId: selectedBatchId === undefined ? null : selectedBatchId,
    selectedPaths: paths,
  })
  const selectedCount = effectiveSelection.selectedCount
  const selectedBytes = effectiveSelection.selectedBytes

  const header = React.createElement('div', {
    key: 'header',
    style: { display: 'flex', alignItems: 'center', gap: 8 },
  },
  React.createElement('div', { style: { fontSize: 14, lineHeight: '20px', fontWeight: 500, color: T.text } }, '回收站批次'),
  React.createElement('div', { style: { flex: 1 } }),
  React.createElement('button', {
    type: 'button',
    'data-cleanup-trash-refresh': 'true',
    ref: restoreRefreshRef,
    onClick: onRefresh,
    style: outlineButton('sm', false),
  }, '刷新'))

  const abnormal = summary.abnormal > 0 || summary.pending > 0
    ? React.createElement('div', {
      key: 'abnormal',
      'data-cleanup-trash-abnormal': 'true',
      style: {
        padding: '6px 10px', borderRadius: T.radiusSm,
        background: tint(T.warn, 10), color: T.warn,
        fontSize: 12, lineHeight: '18px',
      },
    }, '异常 ' + (summary.abnormal || 0) + ' 项 · 其中待核实 ' + (summary.pending || 0) + ' 项')
    : null

  const loadingNode = loading
    ? React.createElement('div', {
      key: 'loading',
      'data-cleanup-trash-loading': 'true',
      style: { padding: '12px 2px', color: T.dim, fontSize: 13, lineHeight: '20px' },
    }, '正在读取回收站批次…')
    : null

  const errorNode = failed
    ? React.createElement('div', {
      key: 'error',
      'data-cleanup-trash-error': 'true',
      style: {
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        padding: '10px 12px', borderRadius: T.radiusMd,
        background: tint(T.danger, 8), color: T.danger,
        fontSize: 13, lineHeight: '20px',
      },
    },
    React.createElement('span', null, '读取回收站失败：' + diagnosticText(list.error, '未知原因')),
    React.createElement('button', {
      type: 'button', onClick: onRefresh, style: outlineButton('sm', false),
    }, '重试'))
    : null

  const emptyNode = ready && batches.length === 0
    ? React.createElement('div', {
      key: 'empty',
      'data-cleanup-trash-empty': 'true',
      style: { padding: '18px 2px', color: T.dim, fontSize: 13, lineHeight: '20px' },
    }, '回收站里没有可恢复的批次。')
    : null

  const batchNodes = ready && batches.length > 0
    ? batches.map((batch) => {
      const isExpanded = expandedSet.has(batch.batchId)
      const files = Array.isArray(batch.files) ? batch.files : []
      const batchState = effectiveSelection.batches.get(batch.batchId) || null
      const batchDisabled = selectedBatchId !== null && selectedBatchId !== undefined
        && selectedBatchId !== batch.batchId
      const allSelected = batchState
        ? batchState.selectAllChecked
        : selectedBatchId === batch.batchId && files.length > 0 && files.every((file) => paths.has(file.path))
      const selectAllDisabled = batchState ? batchState.selectAllDisabled : batchDisabled
      const selectAllReason = batchState ? batchState.selectAllReason : (batchDisabled ? 'other-batch' : null)
      const selectAllHint = restoreHintText(selectAllReason)
      const selectAllKey = 'select-all:' + batch.batchId
      const selectAllInput = React.createElement('input', {
        type: 'checkbox',
        'data-cleanup-trash-select-batch': batch.batchId,
        checked: allSelected,
        disabled: selectAllDisabled,
        'aria-label': '全选本批 ' + batch.batchId,
        onChange: () => onToggleBatchSelectAll(batch.batchId),
        style: { margin: 0 },
      })
      const selectAllNode = React.createElement('span', {
        key: 'select-all',
        'data-cleanup-trash-select-wrap': batch.batchId,
        tabIndex: selectAllHint ? 0 : undefined,
        'aria-describedby': restoreHint && restoreHint.key === selectAllKey ? 'cleanup-restore-hint' : undefined,
        onMouseEnter: selectAllHint && typeof onShowHint === 'function'
          ? (event) => onShowHint(selectAllKey, selectAllReason, event, 'mouse') : undefined,
        onMouseLeave: selectAllHint && typeof onHideHint === 'function' ? (event) => onHideHint(event) : undefined,
        onFocus: selectAllHint && typeof onShowHint === 'function'
          ? (event) => onShowHint(selectAllKey, selectAllReason, event, 'focus') : undefined,
        onBlur: selectAllHint && typeof onHideHint === 'function' ? (event) => onHideHint(event) : undefined,
        onKeyDown: selectAllHint && typeof onHintKeyDown === 'function'
          ? (event) => onHintKeyDown(event) : undefined,
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: T.radiusSm,
          cursor: selectAllDisabled ? 'not-allowed' : 'pointer',
        },
      }, selectAllInput)
      const fileRows = isExpanded
        ? files.map((file, index) => {
          const fileState = batchState && batchState.files[index] && batchState.files[index].file.path === file.path
            ? batchState.files[index]
            : {
              file,
              displayable: displayRelativePath(file.path) !== null,
              checked: selectedBatchId === batch.batchId && paths.has(file.path),
              disabled: batchDisabled,
              reason: batchDisabled ? 'other-batch' : null,
              wouldExceedLimit: false,
            }
          const checked = fileState.checked
          const hintText = fileState.reason ? restoreHintText(fileState.reason) : null
          const hintKey = 'file:' + batch.batchId + ':' + file.path
          const displayName = fileState.displayable
            ? (displayRelativePath(file.path) ?? '（路径未显示）')
            : '路径无法安全显示'
          return React.createElement('label', {
            key: file.path,
            'data-cleanup-trash-file': file.path,
            tabIndex: hintText ? 0 : undefined,
            'aria-describedby': restoreHint && restoreHint.key === hintKey ? 'cleanup-restore-hint' : undefined,
            onMouseEnter: hintText && typeof onShowHint === 'function'
              ? (event) => onShowHint(hintKey, fileState.reason, event, 'mouse') : undefined,
            onMouseLeave: hintText && typeof onHideHint === 'function' ? (event) => onHideHint(event) : undefined,
            onFocus: hintText && typeof onShowHint === 'function'
              ? (event) => onShowHint(hintKey, fileState.reason, event, 'focus') : undefined,
            onBlur: hintText && typeof onHideHint === 'function' ? (event) => onHideHint(event) : undefined,
            onKeyDown: hintText && typeof onHintKeyDown === 'function'
              ? (event) => onHintKeyDown(event) : undefined,
            style: {
              display: 'grid', gridTemplateColumns: '20px minmax(0, 1fr) auto', gap: 8,
              alignItems: 'center', padding: '6px', borderRadius: T.radiusSm,
              cursor: fileState.disabled ? 'not-allowed' : 'pointer',
              color: fileState.disabled ? T.faint : T.text,
              background: checked ? T.ghostActiveFill : 'transparent',
            },
          },
          React.createElement('input', {
            type: 'checkbox', checked, disabled: fileState.disabled,
            onChange: () => onToggleFile(batch.batchId, file.path),
            style: { margin: 0, justifySelf: 'center' },
          }),
          React.createElement('span', {
            style: { minWidth: 0, fontSize: 13, lineHeight: '19px', wordBreak: 'break-all' },
          }, displayName),
          React.createElement('span', {
            style: { fontSize: 12, color: T.faint, fontVariantNumeric: 'tabular-nums' },
          }, fmtBytes(file.size)))
        })
        : null
      const excludedNode = batchState && batchState.showExcludedNotice
        ? React.createElement('div', {
          key: 'excluded',
          'data-cleanup-trash-excluded': batch.batchId,
          style: { padding: '4px 6px 2px 34px', fontSize: 12, lineHeight: '18px', color: T.dim },
        }, restoreExcludedNotice(batchState.excludedPathCount))
        : null
      return React.createElement('div', {
        key: batch.batchId,
        'data-cleanup-trash-batch': batch.batchId,
        style: {
          border: '1px solid ' + T.border, borderRadius: T.radiusMd,
          background: T.layer, padding: '8px 10px',
        },
      },
      React.createElement('div', {
        style: {
          display: 'grid', gridTemplateColumns: '20px minmax(0, 1fr)', gap: 8,
          alignItems: 'center', padding: '0 6px',
        },
      },
        selectAllNode,
        React.createElement('button', {
          type: 'button',
          'data-cleanup-trash-toggle': batch.batchId,
          'aria-expanded': isExpanded,
          onClick: () => onToggleExpand(batch.batchId),
          style: {
            minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 6,
            padding: 0, border: 'none', background: 'transparent', color: T.text,
            cursor: 'pointer', fontFamily: 'inherit', textAlign: 'left',
          },
        },
        batchChevronIcon(isExpanded),
        React.createElement('span', {
          style: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 8, minWidth: 0 },
        },
        React.createElement('span', { style: { fontSize: 13, lineHeight: '20px', fontWeight: 500, wordBreak: 'break-all' } }, batch.root),
        React.createElement('span', { style: { fontSize: 12, color: T.faint } }, formatTrashTime(batch.createdAt)),
        React.createElement('span', { style: { fontSize: 12, color: T.dim } }, files.length + ' 个文件'),
        React.createElement('span', { style: { fontSize: 12, color: T.dim, fontVariantNumeric: 'tabular-nums' } }, fmtBytes(batch.bytes))))),
      fileRows, excludedNode)
    })
    : null

  const noticeText = restoreNotice || deleteNotice
  const noticeNode = noticeText
    ? React.createElement('div', {
      key: 'notice',
      'data-cleanup-trash-notice': 'true',
      style: {
        padding: '8px 10px', borderRadius: T.radiusMd,
        background: tint(T.warn, 10), color: T.text,
        fontSize: 12, lineHeight: '18px',
      },
    }, noticeText)
    : null

  let receiptNode = null
  if (restoreReceipt && typeof restoreReceipt === 'object') {
    const state = restoreReceipt.state
    const receiptColor = state === 'success' ? T.success
      : state === 'failed' || state === 'rejected' ? T.danger
        : T.warn
    let itemNodes = []
    let message = ''
    if (restoreReceipt.kind === 'delete') {
      const deletedItems = Array.isArray(restoreReceipt.deleted) ? restoreReceipt.deleted : []
      const failedItems = Array.isArray(restoreReceipt.failed) ? restoreReceipt.failed : []
      const pendingItems = Array.isArray(restoreReceipt.pending) ? restoreReceipt.pending : []
      const freedBytes = Number.isSafeInteger(restoreReceipt.freedBytes) ? restoreReceipt.freedBytes : 0
      itemNodes = [
        ...deletedItems.map((item) => React.createElement('div', {
          key: 'deleted:' + item.path,
          'data-cleanup-trash-receipt-item': 'deleted',
          style: { color: T.text, fontSize: 12, lineHeight: '18px', wordBreak: 'break-all' },
        }, (displayRelativePath(item.path) ?? '（路径未显示）') + '：已删除（释放 ' + fmtBytes(item.size) + '）')),
        ...failedItems.map((item) => React.createElement('div', {
          key: 'failed:' + item.path,
          'data-cleanup-trash-receipt-item': 'failed',
          style: { color: T.danger, fontSize: 12, lineHeight: '18px', wordBreak: 'break-all' },
        }, (displayRelativePath(item.path) ?? '（路径未显示）') + '：' + deleteItemReason(item.error))),
        ...pendingItems.map((item) => React.createElement('div', {
          key: 'pending:' + item.path,
          'data-cleanup-trash-receipt-item': 'pending',
          style: { color: T.warn, fontSize: 12, lineHeight: '18px', wordBreak: 'break-all' },
        }, (displayRelativePath(item.path) ?? '（路径未显示）') + '：待核实（' + deleteItemReason(item.error) + '）'))
      ]
      if (state === 'pending') {
        const failedSuffix = failedItems.length > 0 ? '，失败 ' + failedItems.length + ' 项' : ''
        message = deletedItems.length > 0
          ? '待核实：已确认删除 ' + deletedItems.length + ' 个文件（释放 ' + fmtBytes(freedBytes) + '）' + failedSuffix + '，回收站状态待核实，请先核对工作区和回收站。'
          : '待核实：没有确认删除的文件' + failedSuffix + '，回收站状态待核实，请先核对工作区和回收站。'
      } else if (state === 'success') {
        message = '永久删除成功：已确认删除 ' + deletedItems.length + ' 个文件（释放 ' + fmtBytes(freedBytes) + '）。'
      } else if (state === 'partial') {
        message = '部分成功：已确认删除 ' + deletedItems.length + ' 个文件（释放 ' + fmtBytes(freedBytes)
          + '），失败 ' + failedItems.length + ' 项。'
      } else if (state === 'failed') {
        message = '永久删除失败：所选文件均未删除。'
      } else if (state === 'rejected') {
        message = restoreReceipt.tooLarge === true
          ? DELETE_TOO_LARGE_NOTICE
          : '永久删除请求被拒绝：' + diagnosticText(restoreReceipt.error, '未知原因') + '。未删除任何文件。'
      } else if (state === 'unknown') {
        message = '未收到有效永久删除回执（' + diagnosticText(restoreReceipt.error, '未知原因')
          + '），结果未知，请先核对工作区和回收站中的文件情况。不会自动重试，已刷新列表供核对。'
      }
    } else {
      const restored = Array.isArray(restoreReceipt.restored) ? restoreReceipt.restored : []
      const failedItems = Array.isArray(restoreReceipt.failed) ? restoreReceipt.failed : []
      itemNodes = [
        ...restored.map((item) => React.createElement('div', {
          key: 'restored:' + item.path,
          'data-cleanup-trash-receipt-item': 'restored',
          style: { color: T.text, fontSize: 12, lineHeight: '18px', wordBreak: 'break-all' },
        }, (() => {
          const source = displayRelativePath(item.path) ?? '（路径未显示）'
          const target = displayRelativePath(item.to) ?? '（路径未显示）'
          return item.to && item.to !== item.path ? source + ' → ' + target : source
        })())),
        ...failedItems.map((item) => React.createElement('div', {
          key: 'failed:' + item.path,
          'data-cleanup-trash-receipt-item': 'failed',
          style: { color: T.danger, fontSize: 12, lineHeight: '18px', wordBreak: 'break-all' },
        }, (displayRelativePath(item.path) ?? '（路径未显示）') + '：' + diagnosticText(item.error)))
      ]
      if (state === 'pending') {
        const failedSuffix = failedItems.length > 0 ? '，失败 ' + failedItems.length + ' 项' : ''
        message = restored.length > 0
          ? '待核实：已报告恢复 ' + restored.length + ' 个文件' + failedSuffix + '，回收站状态待核实。' + verifyCopies
          : '待核实：没有确认恢复的文件' + failedSuffix + '，回收站存在待核实记录。' + verifyCopies
      } else if (state === 'success') {
        message = '恢复成功：已恢复 ' + restored.length + ' 个文件。'
      } else if (state === 'partial') {
        message = '部分成功：已恢复 ' + restored.length + ' 个文件，' + failedItems.length + ' 项失败。'
      } else if (state === 'failed') {
        message = '恢复失败：所选文件均未恢复。'
      } else if (state === 'rejected') {
        message = restoreReceipt.tooLarge === true
          ? RESTORE_TOO_LARGE_NOTICE
          : '恢复请求被拒绝：' + diagnosticText(restoreReceipt.error, '未知原因') + '。未移动或恢复任何文件。'
      } else if (state === 'unknown') {
        message = '未收到有效恢复回执（' + diagnosticText(restoreReceipt.error, '未知原因')
          + '），结果未知，不会自动重试，已刷新列表供核对。' + verifyCopies
      }
    }
    const receiptChildren = [
      React.createElement('div', { key: 'message', style: { color: T.text, fontWeight: 500 } }, message),
    ]
    if (itemNodes.length > 0) {
      receiptChildren.push(React.createElement('div', {
        key: 'items',
        'data-cleanup-trash-receipt-items': 'true',
        style: { maxHeight: 140, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 4 },
      }, itemNodes))
    }
    receiptNode = React.createElement('div', {
      key: 'receipt',
      'data-cleanup-trash-receipt': state,
      style: {
        display: 'flex', flexDirection: 'column', gap: 6,
        padding: '10px 12px', borderRadius: T.radiusMd,
        border: '1px solid ' + T.border, background: tint(receiptColor, 8), color: T.text,
        fontSize: 13, lineHeight: '20px',
      },
    }, receiptChildren)
  }

  const warningNode = restoreRefreshWarning
    ? React.createElement('div', {
      key: 'refresh-warning',
      'data-cleanup-trash-refresh-warning': 'true',
      style: {
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
        padding: '8px 10px', borderRadius: T.radiusMd,
        background: tint(T.warn, 10), color: T.text,
        fontSize: 12, lineHeight: '18px',
      },
    },
    React.createElement('span', { style: { flex: 1, minWidth: 0 } },
      '刷新回收站列表失败：' + diagnosticText(restoreRefreshWarning, '未知原因') + '。'
      + (restoreReceipt && restoreReceipt.kind === 'delete' ? '本次删除回执已保留。' : '本次恢复回执已保留。')),
    React.createElement('button', {
      type: 'button',
      'data-cleanup-trash-refresh-retry': 'true',
      onClick: onRetryRefresh,
      style: outlineButton('sm', false),
    }, '重试刷新'))
    : null

  const restoreDisabled = selectedCount === 0 || Boolean(trashInFlight)
  const deleteDisabled = selectedCount === 0 || Boolean(trashInFlight)
    || effectiveSelection.deleteRequestAllowed !== true
  const selectionColumn = React.createElement('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: '1 1 180px' },
  },
  React.createElement('span', {
    'data-cleanup-trash-selection': 'true',
    style: { fontSize: 13, lineHeight: '20px', color: T.dim },
  }, '已选 ' + selectedCount + ' 个 · ' + fmtBytes(selectedBytes)),
  effectiveSelection.summaryLimitHint
    ? React.createElement('span', {
      'data-cleanup-trash-limit-hint': 'true',
      style: { fontSize: 12, lineHeight: '18px', color: T.warn },
    }, RESTORE_SUMMARY_LIMIT_HINT)
    : null)
  const clearStyle = Object.assign({}, outlineButton('sm', selectedCount === 0), { flex: '0 0 auto' })
  const restoreStyle = Object.assign({}, primaryButton('sm', restoreDisabled), { flex: '0 0 auto' })
  const deleteStyle = Object.assign({}, dangerButton('sm', deleteDisabled), { flex: '0 0 auto' })
  const footer = React.createElement('div', {
    key: 'footer',
    style: {
      display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
      paddingTop: 12, borderTop: '1px solid ' + T.border,
    },
  },
  selectionColumn,
  React.createElement('span', { style: { flex: 1 } }),
  React.createElement('button', {
    type: 'button',
    'data-cleanup-trash-clear': 'true',
    disabled: selectedCount === 0,
    onClick: onClearSelection,
    style: clearStyle,
  }, '取消选择'),
  React.createElement('button', {
    type: 'button',
    'data-cleanup-trash-restore': 'true',
    ref: restoreEntryRef,
    disabled: restoreDisabled,
    onClick: restoreDisabled || typeof onRestore !== 'function' ? undefined : () => onRestore(),
    style: restoreStyle,
  }, '恢复所选'),
  React.createElement('button', {
    type: 'button',
    'data-cleanup-trash-delete': 'true',
    ref: deleteEntryRef,
    disabled: deleteDisabled,
    onClick: deleteDisabled || typeof onDelete !== 'function' ? undefined : () => onDelete(),
    style: deleteStyle,
  }, deleteTrashIcon(), '永久删除所选'))

  const body = React.createElement('div', {
    key: 'body',
    style: { flex: 1, minHeight: 120, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 },
  }, loadingNode, errorNode, emptyNode, batchNodes)

  const hintNode = restoreHint && restoreHint.text
    ? React.createElement('div', {
      key: 'restore-hint',
      id: 'cleanup-restore-hint',
      role: 'tooltip',
      ref: restoreHintElementRef,
      'data-cleanup-trash-hint': restoreHint.reason,
      'data-cleanup-trash-placement': restoreHint.placement,
      onMouseEnter: typeof onHintEnter === 'function' ? (event) => onHintEnter(event) : undefined,
      onMouseLeave: typeof onHideHint === 'function' ? (event) => onHideHint(event) : undefined,
      style: {
        position: 'fixed',
        left: restoreHint.left,
        top: restoreHint.top,
        zIndex: 1300,
        width: restoreHint.width,
        maxWidth: restoreHint.maxWidth,
        maxHeight: restoreHint.maxHeight,
        overflowX: 'hidden',
        overflowY: restoreHint.scrollable ? 'auto' : 'visible',
        overscrollBehavior: 'contain',
        boxSizing: 'border-box',
        padding: '8px 10px',
        borderRadius: T.radiusSm,
        border: '1px solid ' + T.border,
        background: T.surface,
        color: T.text,
        boxShadow: T.elevation,
        fontSize: 12,
        lineHeight: '18px',
        whiteSpace: 'pre-line',
        pointerEvents: restoreHint.scrollable ? 'auto' : 'none',
      },
    }, restoreHint.text)
    : null

  return React.createElement('div', {
    'data-cleanup-trash-view': 'true',
    style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 12, padding: '0 24px 4px', color: T.text },
  }, header, abnormal, noticeNode, body, receiptNode, warningNode, footer, hintNode)
}
