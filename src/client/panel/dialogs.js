import React from 'react'
import { BTN, T, outlineButton, primaryButton, tagStyle, tint } from '../theme.js'
import { fmtBytes, formatTrashTime, retentionPolicyText } from './format.js'

const dangerButton = (size, disabled) => Object.assign({}, BTN[size], {
  background: T.danger, color: T.onAccent, fontWeight: 500,
  cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.4 : 1,
})

export function trapTwoButtonFocus(event, cancelRef, confirmRef, isBusy) {
  if (event.preventDefault) event.preventDefault()
  if (event.stopPropagation) event.stopPropagation()
  if (isBusy) return
  const cancelNode = cancelRef.current
  const confirmNode = confirmRef.current
  const active = event.target && typeof event.target.focus === 'function'
    ? event.target
    : (typeof document !== 'undefined' && document.activeElement ? document.activeElement : null)
  const focusNode = (node) => { if (node && typeof node.focus === 'function') node.focus() }
  if (event.shiftKey) {
    if (active === confirmNode) focusNode(cancelNode)
    else focusNode(confirmNode)
  } else {
    if (active === cancelNode) focusNode(confirmNode)
    else focusNode(cancelNode)
  }
}

export function renderHandoffDialog({
  handoff,
  handoffTitle,
  handoffBusy,
  handoffDialogRef,
  handoffCancelRef,
  handoffConfirmRef,
  isSending,
  onCancel,
  onConfirm,
  onKeyDown,
}) {
  return React.createElement('div', {
    key: 'handoff-confirm',
    'data-cleanup-handoff-mask': 'true',
    onMouseDown: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (isSending()) return
      onCancel()
    },
    onClick: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.stopPropagation) event.stopPropagation()
    },
    style: {
      position: 'fixed', inset: 0, zIndex: 1100, background: T.mask, backdropFilter: T.maskBlur,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: '24px', boxSizing: 'border-box',
    },
  },
    React.createElement('div', {
      'data-cleanup-handoff-dialog': 'true',
      role: 'alertdialog', 'aria-modal': 'true',
      'aria-labelledby': 'cleanup-handoff-title', 'aria-describedby': 'cleanup-handoff-description',
      tabIndex: -1,
      ref: handoffDialogRef,
      onKeyDown,
      onMouseDown: (event) => { if (event.stopPropagation) event.stopPropagation() },
      style: {
        boxSizing: 'border-box', width: 'min(520px, 100%)', maxHeight: '100%', overflowY: 'auto',
        display: 'flex', flexDirection: 'column', gap: 14, padding: 24,
        background: T.surface, color: T.text, border: 0, borderRadius: T.radiusLg,
        boxShadow: T.elevation, fontSize: 14, lineHeight: '22px',
      },
    },
      React.createElement('div', {
        id: 'cleanup-handoff-title',
        style: { fontSize: 16, lineHeight: '24px', fontWeight: 600, color: T.text },
      }, '发送到被分析会话？'),
      React.createElement('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '10px 12px', borderRadius: T.radiusMd, background: T.layer },
      },
        handoffTitle
          ? React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
            React.createElement('span', { style: { flex: '0 0 auto', color: T.dim, fontSize: 12 } }, '目标会话'),
            React.createElement('span', { 'data-cleanup-handoff-title': 'true', style: { color: T.text, fontWeight: 500, overflowWrap: 'anywhere', minWidth: 0 } }, handoffTitle))
          : null,
        React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
          React.createElement('span', { style: { flex: '0 0 auto', color: T.dim, fontSize: 12 } }, 'Session ID'),
          React.createElement('span', {
            'data-cleanup-handoff-session-id': 'true',
            style: { color: T.text, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 12, lineHeight: '18px', overflowWrap: 'anywhere', minWidth: 0, userSelect: 'text' },
          }, handoff.sessionId)),
        React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          React.createElement('span', { style: { flex: '0 0 auto', color: T.dim, fontSize: 12 } }, '会话范围'),
          React.createElement('span', {
            'data-cleanup-handoff-scope': handoff.scope,
            title: handoff.scope === 'current' ? '当前打开的会话' : '不是当前打开的会话',
            style: Object.assign({}, tagStyle(T.dim, 10), { flex: '0 0 auto' }),
          }, handoff.scope === 'current' ? '当前会话' : '其他会话'))),
      React.createElement('div', {
        id: 'cleanup-handoff-description',
        style: { display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13, lineHeight: '20px', color: T.text },
      },
        React.createElement('div', { style: { padding: '10px 12px', borderRadius: T.radiusMd, background: tint(T.warn, 10) } },
          '确认后，会把清理流程（SOP）作为一条用户消息发送到这个会话，写入它的会话历史与上下文，并可能影响后续回复。'),
        React.createElement('div', { style: { color: T.dim } },
          '清理文件仍需在该会话里另行确认；这里不会删除、移动或清理任何文件。取消不会发送任何内容。')),
      React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 } },
        React.createElement('button', {
          type: 'button',
          'data-cleanup-handoff-cancel': 'true',
          ref: handoffCancelRef,
          autoFocus: true,
          disabled: handoffBusy,
          onClick: onCancel,
          style: outlineButton('md', handoffBusy),
        }, '取消'),
        React.createElement('button', {
          type: 'button',
          'data-cleanup-handoff-confirm': 'true',
          ref: handoffConfirmRef,
          disabled: handoffBusy,
          title: '把清理流程作为一条用户消息发送到上面显示的会话',
          onClick: () => { void onConfirm(handoff) },
          style: primaryButton('md', handoffBusy),
        }, handoffBusy ? '发送中…' : '确认发送'))))
}

export function renderPurgeConfirmDialog({
  purgeConfirm,
  purgeConfirmBusy,
  purgeDialogRef,
  purgeCancelRef,
  purgeConfirmButtonRef,
  isSubmitting,
  onCancel,
  onConfirm,
  onKeyDown,
}) {
  return React.createElement('div', {
    key: 'purge-confirm',
    'data-cleanup-purge-mask': 'true',
    onMouseDown: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (isSubmitting()) return
      onCancel()
    },
    onClick: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.stopPropagation) event.stopPropagation()
    },
    style: {
      position: 'fixed', inset: 0, zIndex: 1100, background: T.mask, backdropFilter: T.maskBlur,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: '24px', boxSizing: 'border-box',
    },
  },
    React.createElement('div', {
      'data-cleanup-purge-dialog': 'true',
      role: 'alertdialog', 'aria-modal': 'true',
      'aria-labelledby': 'cleanup-purge-title', 'aria-describedby': 'cleanup-purge-description',
      tabIndex: -1,
      ref: purgeDialogRef,
      onKeyDown,
      onMouseDown: (event) => { if (event.stopPropagation) event.stopPropagation() },
      style: {
        boxSizing: 'border-box', width: 'min(520px, 100%)', maxHeight: '100%', overflowY: 'auto',
        display: 'flex', flexDirection: 'column', gap: 14, padding: 24,
        background: T.surface, color: T.text, border: 0, borderRadius: T.radiusLg,
        boxShadow: T.elevation, fontSize: 14, lineHeight: '22px',
      },
    },
      React.createElement('div', {
        id: 'cleanup-purge-title',
        style: { fontSize: 16, lineHeight: '24px', fontWeight: 600, color: T.text },
      }, '确认移入回收站？'),
      React.createElement('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: T.radiusMd, background: T.layer },
      },
        React.createElement('div', { style: { color: T.text, fontWeight: 500 } },
          '把 ' + purgeConfirm.summary.count + ' 个文件（' + fmtBytes(purgeConfirm.summary.bytes) + '）移进回收站'),
        purgeConfirm.summary.approx > 0
          ? React.createElement('div', {
            'data-cleanup-purge-approx': 'true',
            style: { padding: '8px 10px', borderRadius: T.radiusSm, background: tint(T.warn, 10), fontSize: 13, lineHeight: '20px', color: T.text },
          }, '其中 ' + purgeConfirm.summary.approx + ' 条是时间近似（按修改时间推断，可能是会话开始前就存在的文件），请逐条核对后再确认。')
          : null),
      React.createElement('div', {
        id: 'cleanup-purge-description',
        style: { display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13, lineHeight: '20px', color: T.text },
      },
        React.createElement('div', {
          'data-cleanup-purge-retention': purgeConfirm.retention.status,
          style: {
            padding: '10px 12px', borderRadius: T.radiusMd,
            background: purgeConfirm.retention.status === 'error' ? tint(T.warn, 10) : T.layer,
            color: T.text,
          },
        }, retentionPolicyText(purgeConfirm.retention)),
        React.createElement('div', { style: { color: T.dim } },
          '文件只会移入回收站，不会直接永久删除；取消不会改动任何文件。')),
      React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 } },
        React.createElement('button', {
          type: 'button',
          'data-cleanup-purge-cancel': 'true',
          ref: purgeCancelRef,
          autoFocus: true,
          disabled: purgeConfirmBusy,
          onClick: onCancel,
          style: outlineButton('md', purgeConfirmBusy),
        }, '取消'),
        React.createElement('button', {
          type: 'button',
          'data-cleanup-purge-confirm': 'true',
          ref: purgeConfirmButtonRef,
          disabled: purgeConfirmBusy,
          onClick: () => { void onConfirm(purgeConfirm) },
          style: primaryButton('md', purgeConfirmBusy),
        }, purgeConfirmBusy ? '处理中…' : '确认移入回收站'))))
}

export function renderRestoreConfirmDialog({
  restoreConfirm,
  restoreInFlight,
  restoreDialogRef,
  restoreCancelRef,
  restoreConfirmButtonRef,
  isSubmitting,
  onCancel,
  onConfirm,
  onKeyDown,
}) {
  const busy = Boolean(restoreInFlight)
  return React.createElement('div', {
    key: 'restore-confirm',
    'data-cleanup-restore-mask': 'true',
    onMouseDown: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (isSubmitting && isSubmitting()) return
      onCancel()
    },
    onClick: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.stopPropagation) event.stopPropagation()
    },
    style: {
      position: 'fixed', inset: 0, zIndex: 1100, background: T.mask, backdropFilter: T.maskBlur,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: '24px', boxSizing: 'border-box',
    },
  },
  React.createElement('div', {
    'data-cleanup-restore-dialog': 'true',
    role: 'alertdialog', 'aria-modal': 'true',
    'aria-labelledby': 'cleanup-restore-title', 'aria-describedby': 'cleanup-restore-description',
    tabIndex: -1,
    ref: restoreDialogRef,
    onKeyDown,
    onMouseDown: (event) => { if (event.stopPropagation) event.stopPropagation() },
    style: {
      boxSizing: 'border-box', width: 'min(520px, 100%)', maxHeight: '100%', overflowY: 'auto',
      display: 'flex', flexDirection: 'column', gap: 14, padding: 24,
      background: T.surface, color: T.text, border: 0, borderRadius: T.radiusLg,
      boxShadow: T.elevation, fontSize: 14, lineHeight: '22px',
    },
  },
    React.createElement('div', {
      id: 'cleanup-restore-title',
      style: { fontSize: 16, lineHeight: '24px', fontWeight: 600, color: T.text },
    }, '确认恢复所选文件？'),
    React.createElement('div', {
      style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: T.radiusMd, background: T.layer },
    },
      React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
        React.createElement('span', { style: { flex: '0 0 auto', color: T.dim, fontSize: 12 } }, '批次工作区'),
        React.createElement('span', {
          'data-cleanup-restore-root': 'true',
          style: { color: T.text, fontWeight: 500, overflowWrap: 'anywhere', minWidth: 0 },
        }, restoreConfirm.root)),
      React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
        React.createElement('span', { style: { flex: '0 0 auto', color: T.dim, fontSize: 12 } }, '批次时间'),
        React.createElement('span', {
          'data-cleanup-restore-time': 'true',
          style: { color: T.text, fontSize: 12, lineHeight: '18px' },
        }, formatTrashTime(restoreConfirm.createdAt))),
      React.createElement('div', {
        'data-cleanup-restore-summary': 'true',
        style: { color: T.text, fontWeight: 500 },
      }, '恢复 ' + restoreConfirm.count + ' 个文件（' + fmtBytes(restoreConfirm.bytes) + '）')),
    React.createElement('div', {
      id: 'cleanup-restore-description',
      style: { display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13, lineHeight: '20px', color: T.text },
    },
      React.createElement('div', {
        style: { padding: '10px 12px', borderRadius: T.radiusMd, background: tint(T.warn, 10) },
      }, '目标位置已有同名文件时会自动改名（如 (restored 1)），不会覆盖现有文件。'),
      React.createElement('div', { style: { color: T.dim } },
        '取消不会改动任何文件。')),
    React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 } },
      React.createElement('button', {
        type: 'button',
        'data-cleanup-restore-cancel': 'true',
        ref: restoreCancelRef,
        autoFocus: true,
        disabled: busy,
        onClick: onCancel,
        style: outlineButton('md', busy),
      }, '取消'),
      React.createElement('button', {
        type: 'button',
        'data-cleanup-restore-confirm': 'true',
        ref: restoreConfirmButtonRef,
        disabled: busy,
        onClick: () => { void onConfirm(restoreConfirm) },
        style: primaryButton('md', busy),
      }, busy ? '恢复中…' : '确认恢复'))))
}

export function renderDeleteConfirmDialog({
  deleteConfirm,
  deleteInFlight,
  deleteDialogRef,
  deleteCancelRef,
  deleteConfirmButtonRef,
  isSubmitting,
  onCancel,
  onConfirm,
  onKeyDown,
}) {
  const busy = Boolean(deleteInFlight)
  return React.createElement('div', {
    key: 'delete-confirm',
    'data-cleanup-delete-mask': 'true',
    onMouseDown: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.preventDefault) event.preventDefault()
      if (event.stopPropagation) event.stopPropagation()
      if (isSubmitting && isSubmitting()) return
      onCancel()
    },
    onClick: (event) => {
      if (event.target !== event.currentTarget) return
      if (event.stopPropagation) event.stopPropagation()
    },
    style: {
      position: 'fixed', inset: 0, zIndex: 1100, background: T.mask, backdropFilter: T.maskBlur,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      padding: '24px', boxSizing: 'border-box',
    },
  },
  React.createElement('div', {
    'data-cleanup-delete-dialog': 'true',
    role: 'alertdialog', 'aria-modal': 'true',
    'aria-labelledby': 'cleanup-delete-title', 'aria-describedby': 'cleanup-delete-description',
    tabIndex: -1,
    ref: deleteDialogRef,
    onKeyDown,
    onMouseDown: (event) => { if (event.stopPropagation) event.stopPropagation() },
    style: {
      boxSizing: 'border-box', width: 'min(520px, 100%)', maxHeight: '100%', overflowY: 'auto',
      display: 'flex', flexDirection: 'column', gap: 14, padding: 24,
      background: T.surface, color: T.text, border: 0, borderRadius: T.radiusLg,
      boxShadow: T.elevation, fontSize: 14, lineHeight: '22px',
    },
  },
    React.createElement('div', {
      id: 'cleanup-delete-title',
      style: { fontSize: 16, lineHeight: '24px', fontWeight: 600, color: T.text },
    }, '确认永久删除所选回收站副本？'),
    React.createElement('div', {
      style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', borderRadius: T.radiusMd, background: T.layer },
    },
      React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
        React.createElement('span', { style: { flex: '0 0 auto', color: T.dim, fontSize: 12 } }, '批次工作区'),
        React.createElement('span', {
          'data-cleanup-delete-root': 'true',
          style: { color: T.text, fontWeight: 500, overflowWrap: 'anywhere', minWidth: 0 },
        }, deleteConfirm.root)),
      React.createElement('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } },
        React.createElement('span', { style: { flex: '0 0 auto', color: T.dim, fontSize: 12 } }, '批次时间'),
        React.createElement('span', {
          'data-cleanup-delete-time': 'true',
          style: { color: T.text, fontSize: 12, lineHeight: '18px' },
        }, formatTrashTime(deleteConfirm.createdAt))),
      React.createElement('div', {
        'data-cleanup-delete-summary': 'true',
        style: { color: T.text, fontWeight: 500 },
      }, '永久删除 ' + deleteConfirm.count + ' 个文件（' + fmtBytes(deleteConfirm.bytes) + '）')),
    React.createElement('div', {
      id: 'cleanup-delete-description',
      style: { display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13, lineHeight: '20px', color: T.text },
    },
      React.createElement('div', {
        style: { padding: '10px 12px', borderRadius: T.radiusMd, background: tint(T.danger, 10) },
      }, '永久删除后不可恢复：这些回收站副本将被直接移除，无法通过回收站恢复。工作区中的原文件不受影响。'),
      React.createElement('div', { style: { color: T.dim } },
        '取消不会删除任何文件。')),
    React.createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2, flexWrap: 'wrap' } },
      React.createElement('button', {
        type: 'button',
        'data-cleanup-delete-cancel': 'true',
        ref: deleteCancelRef,
        autoFocus: true,
        disabled: busy,
        onClick: onCancel,
        style: outlineButton('md', busy),
      }, '取消'),
      React.createElement('button', {
        type: 'button',
        'data-cleanup-delete-confirm': 'true',
        ref: deleteConfirmButtonRef,
        disabled: busy,
        onClick: () => { void onConfirm(deleteConfirm) },
        style: dangerButton('md', busy),
      }, busy ? '删除中…' : '确认永久删除'))))
}
