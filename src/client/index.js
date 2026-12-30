// dsh-session-tidy — Client half.
//
// One header button opens an analysis panel. The panel asks the Host to analyse
// this session (or any session listed in it) and shows what the session produced
// with a verdict and a reason per file. Nothing is written into any conversation:
// the Host calls the model directly, so the panel costs no session context.
import React from 'react'
import {
  HEADER_SLOT,
  OVERLAY_SLOT,
  PLUGIN_ID,
  ROW_ID,
  SESSION_MENU_SLOT,
  SETTINGS_ICON_SLOT,
  SETTINGS_SECTION_SLOT,
} from './constants.js'
import { setRemoteSession } from './api.js'
import { openPanel } from './store.js'
import { HeaderButton, SessionMenuAnalysisItem, currentMainSessionId } from './entries.js'
import { SettingsIcon } from './icons.js'
import { PanelBoundary } from './panel/PanelBoundary.js'
import { Panel } from './panel/Panel.js'
import {
  approximateCount,
  entryGroups,
  entryRows,
  formatRetentionBytes,
  jobOutcome,
  jobPayload,
  purgeCandidates,
  purgeConfirmText,
  purgeItemReason,
  retentionPolicyText,
  selectionSummary,
  verdictSummary,
} from './panel/format.js'
import { matchesSessionQuery, sortSessions } from './panel/sessions.js'
import {
  DAYS_MAX,
  MB_MAX,
  formatMegabytes,
  megabytesText,
  parseModelDraft,
  parseRetentionDays,
  parseRetentionMegabytes,
  resetRetentionMemory,
  retentionMemory,
  setSettingsTiming,
  settingChangeText,
  settingsTiming,
  tightensLimit,
} from './settings/model.js'
import { SettingsPage } from './settings/SettingsPage.js'
import { validateRestoreSubmission } from './panel/restoreSelection.ts'
import { positionRestoreTooltip } from './panel/restoreTooltip.ts'

function apply(ctx) {
  try {
    ctx.inject(['remote', 'remote.session'], (sub) => {
      try { setRemoteSession(sub.remote.session) } catch { setRemoteSession(null) }
    })
  } catch {
    setRemoteSession(null)
  }

  ctx.slots.inject(HEADER_SLOT, () => ctx.slots.register({
    name: HEADER_SLOT,
    id: ROW_ID,
    order: 29,
  }, HeaderButton))

  // One overlay: the panel itself decides whether it is open.
  ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
    name: OVERLAY_SLOT,
    id: ROW_ID,
  }, () => React.createElement(PanelBoundary, null, React.createElement(Panel))))

  ctx.slots.inject(SETTINGS_SECTION_SLOT, () => ctx.slots.register({
    name: SETTINGS_SECTION_SLOT,
    id: PLUGIN_ID,
    order: 36,
    label: () => '会话清扫',
  }, SettingsPage))

  ctx.slots.inject(SETTINGS_ICON_SLOT, () => ctx.slots.register({
    name: SETTINGS_ICON_SLOT,
    id: PLUGIN_ID,
  }, SettingsIcon))

  const bundleConfigSlot = 'plugins.bundle.config'
  try {
    ctx.slots.inject(bundleConfigSlot, () => ctx.slots.register({
      name: bundleConfigSlot,
      key: '@2x-8i11/dsh-session-tidy',
    }, SettingsPage))
  } catch {
    // Older hosts may reject the bundle settings slot synchronously.
  }

  // Sidebar session menu entry (R-63). slots.inject waits for the slot's
  // declaration and simply never runs when an older Host does not declare
  // it; the guard also keeps a synchronous unknown-slot refusal from
  // breaking the header, overlay and settings registrations above.
  try {
    ctx.slots.inject(SESSION_MENU_SLOT, () => ctx.slots.register({
      name: SESSION_MENU_SLOT,
      id: ROW_ID,
      order: 500,
    }, SessionMenuAnalysisItem))
  } catch {
    // Slot missing on this Host: the existing entries still work.
  }
}

// `__test` exposes the pure settings helpers and a timing override to the
// node smoke test; the host never reads it.
export default {
  apply,
  inject: ['slots'],
  __test: {
    openPanel,
    matchesSessionQuery,
    sortSessions,
    jobPayload,
    jobOutcome,
    purgeCandidates,
    selectionSummary,
    purgeConfirmText,
    retentionPolicyText,
    formatRetentionBytes,
    approximateCount,
    purgeItemReason,
    entryRows,
    entryGroups,
    verdictSummary,
    currentMainSessionId,
    SessionMenuAnalysisItem,
    settingsTiming,
    setSettingsTiming,
    parseRetentionDays,
    parseRetentionMegabytes,
    parseModelDraft,
    tightensLimit,
    settingChangeText,
    MB_MAX,
    DAYS_MAX,
    retentionMemory,
    resetRetentionMemory,
    formatMegabytes,
    megabytesText,
    validateRestoreSubmission,
    positionRestoreTooltip,
  },
}
