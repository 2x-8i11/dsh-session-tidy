import React from 'react'
import { T } from '../theme.js'
import { checkIcon } from '../icons.js'

// The host searches every row in the archive scope before it caps the
// result, so a match older than the newest 100 rows is still returned. The
// same predicate stays here as a guard over the returned page (and keeps
// the old helper contract for tests): trim, case-insensitive substring over
// title, workspace path and session id, with regex punctuation read literally.
export const matchesSessionQuery = (row, query) => {
  const needle = String(query || '').trim().toLowerCase()
  if (needle === '') return true
  return [row && row.title, row && row.cwd, row && row.sessionId]
    .some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))
}

// Non-empty searches wait a short beat so typing one query sends one list
// request; clearing the box goes back to the uncapped default scope at once.
export const SESSION_SEARCH_DEBOUNCE_MS = 200
export const SESSION_DISPLAY_LIMIT = 100
export const sessionListKey = (archive, query) => archive + '\n' + String(query || '').trim()
export const emptySessionList = () => ({ status: 'idle', key: '', sessions: [], hasMore: false, total: 0, error: null })

const collator = typeof Intl !== 'undefined' && typeof Intl.Collator === 'function'
  ? new Intl.Collator('zh-Hans', { sensitivity: 'base', numeric: true })
  : null
const compareText = (left, right) => (collator ? collator.compare(left, right) : String(left).localeCompare(String(right)))
const compareOptional = (left, right) => {
  const hasLeft = typeof left === 'string' && left !== ''
  const hasRight = typeof right === 'string' && right !== ''
  if (!hasLeft && !hasRight) return 0
  if (!hasLeft) return 1
  if (!hasRight) return -1
  return compareText(left, right)
}
export const sessionTitle = (row) => (typeof row.title === 'string' && row.title.trim() !== '' ? row.title.trim() : String(row.sessionId || ''))

// Sorting is local: the list is already capped by the host, so a copy plus
// a comparator is cheaper than another request. Every field has its own
// default direction (newest first for times, A→Z for names); missing values
// sort last in either direction, and ties fall back to the title.
export const SESSION_SORT_FIELDS = [
  ['active', '最后活跃'],
  ['created', '创建时间'],
  ['title', '标题'],
  ['workspace-name', '工作区名'],
  ['workspace-path', '工作区路径'],
]
export const SESSION_SORT_DEFAULTS = {
  active: 'desc', created: 'desc', title: 'asc', 'workspace-name': 'asc', 'workspace-path': 'asc',
}
export const sessionSortDirection = (mode, direction) => (direction === 'asc' || direction === 'desc'
  ? direction
  : (SESSION_SORT_DEFAULTS[mode] || 'desc'))
export const sessionDirectionText = (mode, direction) => {
  if (mode === 'active' || mode === 'created') return direction === 'desc' ? '降序（最新在前）' : '升序（最早在前）'
  return direction === 'asc' ? '升序（A → Z）' : '降序（Z → A）'
}
export const sessionDirectionTitle = (mode, direction) => {
  const current = sessionSortDirection(mode, direction)
  const next = current === 'desc' ? 'asc' : 'desc'
  return '当前：' + sessionDirectionText(mode, current) + '；点击切换为' + sessionDirectionText(mode, next)
}
const sessionText = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const sessionTime = (value) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null)
const sessionLastActive = (row) => sessionTime(row && row.lastActiveAt) || sessionTime(row && row.createdAt)
// Missing values stay last no matter which direction is selected.
const compareSessionValue = (left, right, compare, factor) => {
  const hasLeft = left !== null && left !== undefined
  const hasRight = right !== null && right !== undefined
  if (!hasLeft && !hasRight) return 0
  if (!hasLeft) return 1
  if (!hasRight) return -1
  return factor * compare(left, right)
}
export const sortSessions = (rows, mode, direction) => {
  const dir = sessionSortDirection(mode, direction)
  const factor = dir === 'desc' ? -1 : 1
  const copy = [...rows]
  const byTitle = (left, right) => {
    const titleOrder = compareOptional(sessionText(left && left.title), sessionText(right && right.title))
    if (titleOrder) return titleOrder
    return compareOptional(String((left && left.sessionId) || ''), String((right && right.sessionId) || ''))
  }
  const byId = (left, right) => compareOptional(String((left && left.sessionId) || ''), String((right && right.sessionId) || ''))
  if (mode === 'title') {
    copy.sort((left, right) => compareSessionValue(sessionText(left && left.title), sessionText(right && right.title), compareText, factor) || byId(left, right))
  } else if (mode === 'workspace-name') {
    copy.sort((left, right) => compareSessionValue(sessionText(left && left.workspaceName), sessionText(right && right.workspaceName), compareText, factor) || byTitle(left, right))
  } else if (mode === 'workspace-path') {
    copy.sort((left, right) => compareSessionValue(sessionText(left && left.cwd), sessionText(right && right.cwd), compareText, factor) || byTitle(left, right))
  } else if (mode === 'created') {
    copy.sort((left, right) => compareSessionValue(sessionTime(left && left.createdAt), sessionTime(right && right.createdAt), (a, b) => a - b, factor) || byTitle(left, right))
  } else {
    copy.sort((left, right) => compareSessionValue(sessionLastActive(left), sessionLastActive(right), (a, b) => a - b, factor) || byTitle(left, right))
  }
  return copy
}

// The archive filter values are the host's /sessions `archive` modes. Its
// sliders button sits between the search box and the sort controls and uses
// the same host-token styling as the sort dropdown.
export const ARCHIVE_FILTERS = [
  ['unarchived', '未归档'],
  ['archived', '已归档'],
  ['all', '全部'],
]
export const archiveLabel = (value) => {
  const found = ARCHIVE_FILTERS.find(([key]) => key === value)
  return found ? found[1] : '全部'
}

// The standalone filter button and the sort control's outer frame share one
// host-token surface: 32px high, one thin inset border, radius-sm corners and
// the layer-1 background. The sort direction and field zones live inside
// that frame with no gap and no border/background of their own, so they read
// as a single control that never splits across toolbar lines.
const sessionSurfaceStyle = {
  height: 32, borderRadius: T.radiusSm, border: 'none',
  boxShadow: 'inset 0 0 0 0.5px ' + T.border, background: T.layer, color: T.text, fontSize: 13, flex: '0 0 auto',
}
export const sessionFilterButtonStyle = Object.assign({}, sessionSurfaceStyle, {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6,
  padding: '0 8px', boxSizing: 'border-box', cursor: 'pointer', fontFamily: 'inherit', lineHeight: '18px', whiteSpace: 'nowrap',
})
export const sessionSortFrameStyle = Object.assign({}, sessionSurfaceStyle, {
  display: 'inline-flex', alignItems: 'stretch', boxSizing: 'border-box',
  whiteSpace: 'nowrap', overflow: 'hidden',
})
const sessionSortZoneStyle = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', height: '100%', margin: 0, padding: 0,
  boxSizing: 'border-box', border: 'none', background: 'transparent', color: T.text,
  cursor: 'pointer', fontFamily: 'inherit', fontSize: 13, lineHeight: '18px', whiteSpace: 'nowrap',
}
export const sessionDirectionZoneStyle = Object.assign({}, sessionSortZoneStyle, { width: 28, flex: '0 0 auto' })
export const sessionSortFieldStyle = Object.assign({}, sessionSortZoneStyle, { gap: 4, padding: '0 8px 0 7px', flex: '0 0 auto' })
export const sortFieldLabel = (value) => {
  const found = SESSION_SORT_FIELDS.find(([key]) => key === value)
  return found ? found[1] : '最后活跃'
}

// Both session popovers (archive filter and sort field) share this surface:
// layer-2 background, md radius, the host elevation + hairline shadow, the
// same option geometry and the same 12px check slot. Only ids, data markers,
// items and selection differ between them.
const sessionMenuStyle = {
  position: 'absolute', top: 'calc(100% + 4px)', zIndex: 2, minWidth: 132,
  padding: 4, boxSizing: 'border-box', display: 'flex', flexDirection: 'column', gap: 2,
  background: T.layer2, color: T.text, borderRadius: T.radiusMd,
  boxShadow: '0 0 0 0.5px ' + T.borderStrong + ', ' + T.elevation,
}
const sessionMenuOptionStyle = (selected) => ({
  display: 'flex', alignItems: 'center', gap: 6, width: '100%', boxSizing: 'border-box',
  height: 28, padding: '0 8px', border: 'none', borderRadius: T.radiusSm,
  background: selected ? T.ghostActiveFill : 'transparent', color: T.text,
  cursor: 'pointer', fontSize: 13, lineHeight: '18px', textAlign: 'left', fontFamily: 'inherit',
  whiteSpace: 'nowrap',
})
export const onSessionMenuButtonKeyDown = (event, isOpen, open, close) => {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (!isOpen) open()
    return
  }
  if (event.key === 'Escape' && isOpen) {
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (typeof event.stopPropagation === 'function') event.stopPropagation()
    close(true)
  }
}
const onSessionMenuOptionKeyDown = (event, index, count, setActive, choose, close) => {
  const key = event.key
  if (key === 'ArrowDown' || key === 'ArrowUp') {
    if (typeof event.preventDefault === 'function') event.preventDefault()
    const step = key === 'ArrowDown' ? 1 : -1
    setActive((index + step + count) % count)
    return
  }
  if (key === 'Home' || key === 'End') {
    if (typeof event.preventDefault === 'function') event.preventDefault()
    setActive(key === 'Home' ? 0 : count - 1)
    return
  }
  if (key === 'Escape') {
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (typeof event.stopPropagation === 'function') event.stopPropagation()
    close(true)
    return
  }
  if (key === 'Enter' || key === ' ' || key === 'Spacebar') {
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (typeof event.stopPropagation === 'function') event.stopPropagation()
    choose(index)
    return
  }
  if (key === 'Tab') close(false)
}
// Shared option rows: one check slot, the native check SVG only when
// selected, roving tabIndex and the shared menu keyboard handler.
export const sessionMenu = (menu) => React.createElement('div', {
  key: 'menu',
  id: menu.id,
  role: 'menu',
  'aria-label': menu.label,
  [menu.menuAttr]: 'true',
  style: Object.assign({}, sessionMenuStyle, menu.align === 'right' ? { left: 'auto', right: 0 } : { left: 0 }),
}, menu.items.map((item, index) => {
  const selected = item.value === menu.value
  return React.createElement('button', {
    key: item.value,
    type: 'button',
    role: 'menuitemradio',
    'aria-checked': selected,
    [menu.optionAttr]: item.value,
    [menu.checkedAttr]: selected,
    tabIndex: menu.active === index ? 0 : -1,
    ref: (node) => {
      if (node) menu.refs.current[index] = node
      else delete menu.refs.current[index]
    },
    onClick: () => menu.choose(item.value),
    onKeyDown: (event) => onSessionMenuOptionKeyDown(event, index, menu.items.length, menu.setActive,
      (at) => menu.choose(menu.items[at].value), menu.close),
    style: sessionMenuOptionStyle(selected),
  },
    React.createElement('span', {
      key: 'check', 'data-cleanup-session-check-slot': 'true', 'aria-hidden': true,
      style: {
        width: 12, height: 12, flex: '0 0 auto', display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', color: selected ? T.text : 'transparent',
      },
    }, selected ? checkIcon() : null),
    React.createElement('span', { key: 'label' }, item.label))
}))

export const sessionEmptyText = (archive, query) => {
  const searched = String(query || '').trim()
  const label = archive === 'archived' ? '已归档' : archive === 'unarchived' ? '未归档' : ''
  if (searched !== '') return '没有匹配「' + searched + '」的' + label + '会话。'
  return label ? '没有' + label + '的会话。' : '没有可分析的会话。'
}
