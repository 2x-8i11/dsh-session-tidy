import { diagnosticText } from '../diagnostics.js'
import React from 'react'
import { API } from './constants.js'

// The header button and the overlay live in two slots; a tiny external store
// keeps them in sync without touching any Host API.
export const panelState = {
  open: false, nonce: 0, seedSessionId: null, opening: 0, explicit: false,
  // The session the Host's main view actually held when the panel opened.
  // A sidebar click on B while A is current must not relabel B as current.
  currentSessionId: null,
}
const listeners = new Set()
const subscribe = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
const snapshot = () => panelState.nonce
const publish = () => {
  panelState.nonce += 1
  for (const listener of listeners) listener()
}

// What the panel must know before it may spend tokens. The host owns the
// value; one read per opening is enough, so a settings change applies the
// next time the panel opens without a reload.
export const preferences = { value: null, error: null, loading: null }
export const loadPreferences = () => {
  if (preferences.loading) return preferences.loading
  preferences.loading = fetch(API + '/preferences', { credentials: 'same-origin', cache: 'no-store' })
    .then((response) => response.json())
    .then((data) => {
      if (data && data.error) throw new Error(data.error)
      preferences.value = (data && data.preferences) || { autoAnalyze: true, modelMode: 'follow', strategy: 'basic' }
      preferences.error = null
    })
    .catch((error) => {
      preferences.error = diagnosticText(error)
      // Reading the setting failed: behave like the default rather than
      // silently turning analysis off.
      if (!preferences.value) preferences.value = { autoAnalyze: true, modelMode: 'follow', strategy: 'basic' }
    })
    .finally(() => {
      preferences.loading = null
      publish()
    })
  return preferences.loading
}

const beginOpening = () => {
  panelState.open = true
  panelState.opening += 1
  // Each real opening reads the setting again; the cached value from a
  // previous opening must not decide whether this one may spend tokens.
  preferences.value = null
  preferences.error = null
  void loadPreferences()
}

// Header entry: the Host renders conversation.session.header.actions for
// the conversation on screen, so its sessionId is the current session.
export const openPanel = (sessionId) => {
  if (typeof sessionId === 'string' && sessionId !== '') {
    panelState.seedSessionId = sessionId
    panelState.currentSessionId = sessionId
  }
  panelState.explicit = false
  beginOpening()
  publish()
}

// Sidebar session menu entry: an explicit request to analyse the clicked
// session, whatever the automatic-analysis preference says. It never
// switches the current session; currentSessionId only labels the badge.
export const openPanelForSession = (sessionId, currentSessionId) => {
  if (typeof sessionId !== 'string' || sessionId === '') return
  panelState.seedSessionId = sessionId
  panelState.explicit = true
  panelState.currentSessionId = typeof currentSessionId === 'string' && currentSessionId !== ''
    ? currentSessionId
    : null
  beginOpening()
  publish()
}

export const closePanel = () => {
  panelState.open = false
  publish()
}

// React 18 has useSyncExternalStore; an older runtime falls back to a local
// subscription so the panel still opens instead of crashing its slot.
export const usePanelState = typeof React.useSyncExternalStore === 'function'
  ? () => React.useSyncExternalStore(subscribe, snapshot, snapshot)
  : () => {
    const [, force] = React.useState(0)
    React.useEffect(() => subscribe(() => force((count) => count + 1)), [])
    return panelState.nonce
  }
