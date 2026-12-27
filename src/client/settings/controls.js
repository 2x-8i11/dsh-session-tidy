import React from 'react'
import { T, outlineButton, primaryButton } from '../theme.js'
import { settingValueText } from './model.js'

// R-50: this field sits in a vertical flex row, where a px flex-basis would
// become height. Keep a content-sized natural height and let the grid own width.
export const settingsField = (props) => React.createElement('label', {
  style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, flex: '0 0 auto' },
},
  React.createElement('span', { style: { fontSize: 12, color: T.dim } }, props.label),
  React.createElement('input', {
    type: 'number', inputMode: 'numeric', min: props.min, max: props.max, step: 1,
    value: props.value, disabled: props.disabled === true,
    onChange: (event) => props.onChange(event.target.value),
    onBlur: typeof props.onBlur === 'function' ? () => props.onBlur() : undefined,
    'aria-invalid': props.invalid === true ? 'true' : undefined,
    'data-cleanup-field': props.name,
    style: {
      height: 30, padding: '0 10px', borderRadius: 8,
      border: '1px solid ' + (props.invalid === true ? T.danger : T.border),
      background: T.layer, color: T.text, fontSize: 13, fontVariantNumeric: 'tabular-nums',
    },
  }),
  props.hint ? React.createElement('span', { style: { fontSize: 12, color: T.faint } }, props.hint) : null)

export const settingsButton = (props) => React.createElement('button', {
  type: 'button', onClick: props.onClick, disabled: props.disabled === true,
  style: props.primary ? primaryButton('md', props.disabled === true) : outlineButton('sm', props.disabled === true),
}, props.label)

export const settingsText = (props) => React.createElement('label', {
  style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 180, flex: '1 1 180px' },
},
  React.createElement('span', { style: { fontSize: 12, color: T.dim } }, props.label),
  React.createElement('input', {
    type: 'text', value: props.value, placeholder: props.placeholder || '', disabled: props.disabled === true,
    onChange: (event) => props.onChange(event.target.value),
    onBlur: typeof props.onBlur === 'function' ? () => props.onBlur() : undefined,
    'aria-invalid': props.invalid === true ? 'true' : undefined,
    'data-cleanup-field': props.name,
    style: {
      height: 30, padding: '0 10px', borderRadius: 8,
      border: '1px solid ' + (props.invalid === true ? T.danger : T.border),
      background: T.layer, color: T.text, fontSize: 13,
    },
  }),
  props.hint ? React.createElement('span', { style: { fontSize: 12, color: T.faint } }, props.hint) : null)

export const settingsSelect = (props) => React.createElement('label', {
  style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 180, flex: '1 1 180px' },
},
  React.createElement('span', { style: { fontSize: 12, color: T.dim } }, props.label),
  React.createElement('select', {
    value: props.value, disabled: props.disabled === true,
    onChange: (event) => props.onChange(event.target.value),
    'data-cleanup-field': props.name,
    style: { height: 30, padding: '0 8px', borderRadius: 8, border: '1px solid ' + T.border, background: T.layer, color: T.text, fontSize: 13 },
  }, (props.options || []).map((option) => React.createElement('option', { key: option.value, value: option.value }, option.label))))

export const settingsSwitch = (props) => React.createElement('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 10 } },
  React.createElement('button', {
    type: 'button', role: 'switch', 'aria-checked': props.checked === true, 'data-cleanup-switch': props.name,
    disabled: props.disabled === true,
    onClick: () => { if (props.disabled === true) return; props.onChange(props.checked !== true) },
    style: {
      position: 'relative', flex: '0 0 auto', width: 36, height: 20, marginTop: 1, padding: 0,
      border: 'none', borderRadius: 999, cursor: props.disabled === true ? 'not-allowed' : 'pointer',
      opacity: props.disabled === true ? 0.5 : 1,
      background: props.checked === true ? T.accent : T.borderStrong,
    },
  }, React.createElement('span', {
    style: {
      position: 'absolute', top: 2, left: props.checked === true ? 18 : 2, width: 16, height: 16,
      borderRadius: 999, background: 'var(--dsw-alias-label-primary-foreground, #fff)', transition: 'left .12s',
    },
  })),
  React.createElement('span', null,
    React.createElement('span', { style: { fontSize: 13 } }, props.label),
    props.hint ? React.createElement('span', { style: { display: 'block', fontSize: 12, color: T.faint, lineHeight: 1.5, marginTop: 2 } }, props.hint) : null))

export const settingsRadio = (props) => React.createElement('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, cursor: 'pointer' } },
  React.createElement('input', {
    type: 'radio', name: 'cleanup-analysis-mode', checked: props.checked === true,
    'data-cleanup-radio': props.name, disabled: props.disabled === true,
    onChange: () => { if (props.disabled === true) return; props.onChange() },
    style: { marginTop: 2 },
  }),
  React.createElement('span', null,
    React.createElement('span', { style: { fontSize: 13 } }, props.label),
    props.hint ? React.createElement('span', { style: { display: 'block', fontSize: 12, color: T.faint, lineHeight: 1.5 } }, props.hint) : null))

export const settingsGroup = (title, children, extraStyle) => React.createElement('div', {
  style: Object.assign({ display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 14px', borderRadius: 10, border: '1px solid ' + T.border, background: T.layer }, extraStyle || {}),
},
  React.createElement('div', { style: { fontSize: 13, fontWeight: 600 } }, title),
  ...children)

export const confirmText = (box) => {
  const undo = box.undoNotice !== null && box.undoNotice !== undefined
  const from = settingValueText(box.item, box.previous)
  const to = settingValueText(box.item, box.value)
  if (box.item === 'strategy') {
    return (undo ? '撤销会把深度分析策略重新开启：' : '开启深度分析策略后：') +
      '分析模型会读取被分析会话的对话、工具调用与结果摘录，并把这些内容发送给所选分析模型（仍不写回任何会话），输入 token 会增加。确认' + (undo ? '撤销' : '开启') + '吗？'
  }
  if (box.item === 'maxDays') {
    return (undo ? '撤销会把保留天数从 ' + from + ' 改回 ' + to : '保留天数将从 ' + from + ' 改为 ' + to) +
      '，回收站里超过新期限的整批内容可能被提前清除，且无法恢复。确认' + (undo ? '撤销' : '保存') + '吗？'
  }
  if (box.item === 'maxBytesMb') {
    return (undo ? '撤销会把容量上限从 ' + from + ' 改回 ' + to : '容量上限将从 ' + from + ' 改为 ' + to) +
      '，回收站超过新上限时会从最旧的一批开始清除，可能被提前清除且无法恢复。确认' + (undo ? '撤销' : '保存') + '吗？'
  }
  return '确认' + (undo ? '撤销' : '保存') + '这次修改吗？'
}

// The single confirmation is drawn next to the setting that asked for it
// (R-44) instead of after every group and the action buttons at page bottom.
export function renderConfirmPanel(confirmBox, item, confirmAnchor, acceptConfirm, cancelConfirm) {
  if (!confirmBox || confirmBox.item !== item) return null
  return React.createElement('div', {
    'data-cleanup-confirm': confirmBox.item,
    ref: confirmAnchor,
    role: 'alertdialog',
    style: {
      display: 'flex', flexDirection: 'column', gap: 10, margin: '0 -6px', padding: '12px 14px',
      borderRadius: 10, border: '1px solid ' + T.borderStrong, background: T.layer2, boxShadow: T.elevation,
      scrollMarginTop: 16, scrollMarginBottom: 120,
    },
  },
    React.createElement('div', { 'data-cleanup-confirm-text': 'true', style: { fontSize: 13, lineHeight: 1.6 } }, confirmText(confirmBox)),
    React.createElement('div', { style: { display: 'flex', gap: 8 } },
      React.createElement('button', { type: 'button', 'data-cleanup-confirm-accept': 'true', onClick: acceptConfirm, style: primaryButton('sm', false) }, '确认'),
      React.createElement('button', { type: 'button', 'data-cleanup-confirm-cancel': 'true', onClick: cancelConfirm, style: outlineButton('sm', false) }, '取消')))
}

export function renderSettingsNotices(notices, { pauseNotice, resumeNotice, requestUndo, dismissNotice }) {
  if (!notices.length) return null
  return React.createElement('div', {
    'data-cleanup-notices': 'true',
    style: {
      position: 'sticky', bottom: 0, zIndex: 2, display: 'flex', flexDirection: 'column', gap: 8,
      padding: '10px 12px', borderRadius: 10, border: '1px solid ' + T.border, background: T.layer2, boxShadow: T.elevation,
    },
  }, notices.map((notice) => React.createElement('div', {
    key: notice.item,
    'data-cleanup-notice': notice.item,
    onMouseEnter: () => pauseNotice(notice.item),
    onMouseLeave: () => resumeNotice(notice.item),
    style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12, lineHeight: '18px' },
  },
    React.createElement('span', { 'data-cleanup-notice-text': notice.item, style: { flex: '1 1 260px' } }, notice.text),
    React.createElement('button', { type: 'button', 'data-cleanup-undo': notice.item, onClick: () => requestUndo(notice), style: outlineButton('sm', false) }, '撤销'),
    React.createElement('button', { type: 'button', 'data-cleanup-notice-close': notice.item, onClick: () => dismissNotice(notice.item, notice.key), style: outlineButton('sm', true) }, '关闭'))))
}
