import React from 'react'
import { DEFAULT_LABEL, SESSION_MENU_LABEL } from './constants.js'
import { SESSION_MENU_ITEM_CSS, T, btnStyle } from './theme.js'
import { SparkleIcon } from './icons.js'
import { openPanel, openPanelForSession } from './store.js'

export function HeaderButton(props) {
  const sessionId = props && props.sessionId
  if (!sessionId) return null
  return React.createElement('button', {
    type: 'button',
    'data-session-tidy': 'idle',
    title: DEFAULT_LABEL,
    'aria-label': DEFAULT_LABEL,
    onClick: () => openPanel(sessionId),
    style: btnStyle,
  }, React.createElement(SparkleIcon, { key: 'icon', size: 16 }))
}

// Real Host contract (dsh-client-ui-workspace src/client/contract/slots.ts):
// a sidebar.workspaces.session.menu.item entry receives the clicked row's
// sessionId/displayTitle, the row's useMenuOpenState hook, and the global
// useSessions selector (dsh-client-ui-session provides `sessions` on the
// root standard seat). The main-view Session is the row the Host retains for
// mainView; read that metadata only — never activate, retain or switch one.
export const currentMainSessionId = (list) => {
  const byId = list && list.byId
  if (!byId || typeof byId !== 'object') return undefined
  let row = Object.values(byId).find((candidate) => candidate
    && candidate.retainedBy
    && Number(candidate.retainedBy.mainView) > 0)
  // Mirror the workspace browser: a subagent/side row highlights its
  // nearest non-side ancestor (dsh-client-ui-workspace tree.ts
  // currentRowSessionId). This is metadata only.
  const seen = new Set()
  while (row && (row.origin === 'subagent' || row.origin === 'side')
    && row.parentId !== undefined && !seen.has(row.id)) {
    seen.add(row.id)
    const parent = byId[row.parentId]
    if (!parent) break
    row = parent
  }
  return row && typeof row.id === 'string' && row.id !== '' ? row.id : undefined
}
export const selectCurrentMainSession = (list) => currentMainSessionId(list)

const sessionMenuItemStyle = {
  display: 'flex', alignItems: 'center', gap: 6, width: '100%', minHeight: 34,
  boxSizing: 'border-box', padding: '6px 8px', border: 'none', borderRadius: T.radiusMd,
  cursor: 'pointer', fontFamily: 'inherit', fontSize: 13,
  lineHeight: '20px', color: T.text, textAlign: 'left', whiteSpace: 'nowrap',
}
const sessionMenuItemIconStyle = {
  display: 'inline-flex', flex: 'none', width: 16, height: 16,
  alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-menu-icon, currentColor)',
}
const sessionMenuItemLabelStyle = {
  flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
}

// Hooks are called unconditionally before the empty-id guard: the host
// supplies both hooks on every occurrence of this slot. With no session id
// the entry renders nothing and so has no click action, no menu-close and
// no analysis request.
export function SessionMenuAnalysisItem(props) {
  const useMenuOpenState = props && props.useMenuOpenState
  const useSessions = props && props.useSessions
  const menuState = typeof useMenuOpenState === 'function' ? useMenuOpenState() : null
  const currentSessionId = typeof useSessions === 'function'
    ? useSessions(selectCurrentMainSession)
    : undefined
  const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId.trim() : ''
  if (sessionId === '') return null
  const closeMenu = menuState && typeof menuState[1] === 'function' ? menuState[1] : null
  return [
    React.createElement('style', {
      key: 'session-menu-item-css', 'data-cleanup-session-menu-style': 'true',
    }, SESSION_MENU_ITEM_CSS),
    React.createElement('button', {
      key: 'session-menu-item',
      type: 'button',
      role: 'menuitem',
      'data-cleanup-session-menu-item': 'true',
      'data-cleanup-session-id': sessionId,
      title: '直接分析这个会话的文件；不会切换当前会话，也不会发消息或写入它的上下文',
      style: sessionMenuItemStyle,
      onClick: () => {
        // The shared menu owns keyboard navigation and focus return; its
        // hook setter is the documented way for a row to dismiss it.
        if (closeMenu) closeMenu(false)
        openPanelForSession(sessionId, currentSessionId)
      },
    },
      React.createElement('span', {
        key: 'icon', 'data-cleanup-session-menu-icon': 'true', 'aria-hidden': true,
        style: sessionMenuItemIconStyle,
      }, React.createElement(SparkleIcon, { size: 16 })),
      React.createElement('span', { key: 'label', style: sessionMenuItemLabelStyle }, SESSION_MENU_LABEL)),
  ]
}
