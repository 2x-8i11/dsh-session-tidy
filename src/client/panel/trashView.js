import React from 'react'
import { diagnosticText, displayRelativePath } from '../../diagnostics.js'
import { T, outlineButton, primaryButton, tint } from '../theme.js'
import { batchChevronIcon } from '../icons.js'
import { fmtBytes } from './format.js'

const formatTrashTime = (value) => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { hour12: false }) : String(value || '')
}

export function renderTrashView({
  list,
  expanded,
  selectedBatchId,
  selectedPaths,
  onRefresh,
  onToggleExpand,
  onToggleFile,
  onToggleBatchSelectAll,
  onClearSelection,
  onRestore,
}) {
  const batches = list && Array.isArray(list.batches) ? list.batches : []
  const summary = list && list.summary && typeof list.summary === 'object'
    ? list.summary : { batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0 }
  const loading = !list || list.status === 'idle' || list.status === 'loading'
  const failed = list && list.status === 'error'
  const ready = list && list.status === 'ready'
  const expandedSet = expanded instanceof Set ? expanded : new Set()
  const chosenBatch = selectedBatchId === null || selectedBatchId === undefined
    ? null : batches.find((batch) => batch.batchId === selectedBatchId) || null
  const paths = selectedPaths instanceof Set ? selectedPaths : new Set()
  const selectedCount = paths.size
  const selectedBytes = chosenBatch && Array.isArray(chosenBatch.files)
    ? chosenBatch.files.reduce((total, file) => total + (paths.has(file.path) ? (Number(file.size) || 0) : 0), 0)
    : 0

  const header = React.createElement('div', {
    key: 'header',
    style: { display: 'flex', alignItems: 'center', gap: 8 },
  },
  React.createElement('div', { style: { fontSize: 14, lineHeight: '20px', fontWeight: 500, color: T.text } }, '回收站批次'),
  React.createElement('div', { style: { flex: 1 } }),
  React.createElement('button', {
    type: 'button',
    'data-cleanup-trash-refresh': 'true',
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
      const batchDisabled = selectedBatchId !== null && selectedBatchId !== undefined
        && selectedBatchId !== batch.batchId
      const allSelected = selectedBatchId === batch.batchId && files.length > 0
        && files.every((file) => paths.has(file.path))
      const fileRows = isExpanded
        ? files.map((file) => {
          const checked = selectedBatchId === batch.batchId && paths.has(file.path)
          return React.createElement('label', {
            key: file.path,
            'data-cleanup-trash-file': file.path,
            style: {
              display: 'grid', gridTemplateColumns: '20px minmax(0, 1fr) auto', gap: 8,
              alignItems: 'center', padding: '6px 6px 6px 26px', borderRadius: T.radiusSm,
              cursor: batchDisabled ? 'not-allowed' : 'pointer',
              color: batchDisabled ? T.faint : T.text,
              background: checked ? T.ghostActiveFill : 'transparent',
            },
          },
          React.createElement('input', {
            type: 'checkbox', checked, disabled: batchDisabled,
            onChange: () => onToggleFile(batch.batchId, file.path),
          }),
          React.createElement('span', {
            style: { minWidth: 0, fontSize: 13, lineHeight: '19px', wordBreak: 'break-all' },
          }, displayRelativePath(file.path) ?? '（路径未显示）'),
          React.createElement('span', {
            style: { fontSize: 12, color: T.faint, fontVariantNumeric: 'tabular-nums' },
          }, fmtBytes(file.size)))
        })
        : null
      return React.createElement('div', {
        key: batch.batchId,
        'data-cleanup-trash-batch': batch.batchId,
        style: {
          border: '1px solid ' + T.border, borderRadius: T.radiusMd,
          background: T.layer, padding: '8px 10px',
        },
      },
      React.createElement('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
        React.createElement('button', {
          type: 'button',
          'data-cleanup-trash-toggle': batch.batchId,
          'aria-expanded': isExpanded,
          onClick: () => onToggleExpand(batch.batchId),
          style: {
            flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 6,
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
        React.createElement('span', { style: { fontSize: 12, color: T.dim, fontVariantNumeric: 'tabular-nums' } }, fmtBytes(batch.bytes)))),
        React.createElement('input', {
          type: 'checkbox',
          'data-cleanup-trash-select-batch': batch.batchId,
          checked: allSelected,
          disabled: batchDisabled,
          'aria-label': '全选本批 ' + batch.batchId,
          onChange: () => onToggleBatchSelectAll(batch.batchId),
        })),
      fileRows)
    })
    : null

  const restoreDisabled = selectedCount === 0 || typeof onRestore !== 'function'
  const footer = React.createElement('div', {
    key: 'footer',
    style: {
      display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
      paddingTop: 12, borderTop: '1px solid ' + T.border,
    },
  },
  React.createElement('span', {
    'data-cleanup-trash-selection': 'true',
    style: { fontSize: 13, lineHeight: '20px', color: T.dim },
  }, '已选 ' + selectedCount + ' 个 · ' + fmtBytes(selectedBytes)),
  React.createElement('span', { style: { flex: 1 } }),
  React.createElement('button', {
    type: 'button',
    'data-cleanup-trash-clear': 'true',
    disabled: selectedCount === 0,
    onClick: onClearSelection,
    style: outlineButton('sm', selectedCount === 0),
  }, '取消选择'),
  React.createElement('button', {
    type: 'button',
    'data-cleanup-trash-restore': 'true',
    disabled: restoreDisabled,
    onClick: restoreDisabled ? undefined : () => onRestore(),
    style: primaryButton('sm', restoreDisabled),
  }, '恢复所选'))

  const body = React.createElement('div', {
    key: 'body',
    style: { flex: 1, minHeight: 120, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 },
  }, loadingNode, errorNode, emptyNode, batchNodes)

  return React.createElement('div', {
    'data-cleanup-trash-view': 'true',
    style: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 12, padding: '0 24px 4px', color: T.text },
  }, header, abnormal, body, footer)
}
