// Every colour and size below comes from the installed DSH theme
// (design-platform.css + base.css + gradient-shadow-text.css); the literal
// fallback only covers the very first paint. The card is the same secondary
// layer a host Modal uses. The old bg-overlay was ~4x brighter in dark mode
// (rgb(97,102,107) vs rgb(44,44,46)) and made the warn/approx text unreadable.
export const T = {
  text: 'var(--dsw-alias-label-primary, #1f2328)',
  dim: 'var(--dsw-alias-label-secondary, #5c6672)',
  faint: 'var(--dsw-alias-label-tertiary, #8a929e)',
  border: 'var(--dsw-alias-border-l2, rgba(128,128,128,.22))',
  borderStrong: 'var(--dsw-alias-border-l3, rgba(128,128,128,.4))',
  borderStronger: 'var(--dsw-alias-border-l4, rgba(128,128,128,.5))',
  layer: 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06))',
  layer2: 'var(--dsw-alias-bg-layer-2, #2c2c2e)',
  layer3: 'var(--dsw-alias-bg-layer-3, rgba(128,128,128,.16))',
  modulePlatform: 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,.18))',
  hover: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12))',
  surface: 'var(--dsw-alias-bg-layer-2, #2c2c2e)',
  mask: 'var(--dsw-alias-bg-mask-1, rgba(0,0,0,.5))',
  maskBlur: 'var(--dsw-mask-blur, none)',
  accent: 'var(--dsw-alias-button-primary-fill, #1f2328)',
  accentHover: 'var(--dsw-alias-button-primary-hover, #444)',
  onAccent: 'var(--dsw-alias-label-primary-foreground, #fff)',
  success: 'var(--dsw-alias-state-success-primary, #2f9e5f)',
  warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
  danger: 'var(--dsw-alias-state-error-primary, #d33b3b)',
  ghostActiveFill: 'var(--dsw-alias-button-ghost-active-fill, rgba(128,128,128,.16))',
  ghostActiveBorder: 'var(--dsw-alias-button-ghost-active-border, rgba(128,128,128,.55))',
  radiusSm: 'var(--dsw-radius-sm, 8px)',
  radiusMd: 'var(--dsw-radius-md, 12px)',
  radiusLg: 'var(--dsw-radius-lg, 16px)',
  radiusPanel: 'var(--dsw-radius-panel, 28px)',
  elevation: 'var(--dsw-elevation-prominent, 0 0 0 0.5px rgba(128,128,128,.4), 0 3px 8px 0 rgba(0,0,0,.04), 0 0 20px 0 rgba(0,0,0,.05))',
}

// Host Tag fill: a tint of the semantic token itself (10%, warn 12%).
export const tint = (color, percent) => 'color-mix(in srgb, ' + color + ' ' + percent + '%, transparent)'
export const tagStyle = (color, percent) => ({
  display: 'inline-flex', alignItems: 'center', borderRadius: 999, padding: '1px 8px',
  fontSize: 11, lineHeight: '17px', fontWeight: 500, whiteSpace: 'nowrap',
  color, background: tint(color, percent),
})

// Host Button geometry (primitives Button.module.css): md 36/14, sm 28/12.
export const BTN = {
  sm: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4,
    boxSizing: 'border-box', height: 28, padding: '0 10px', border: 'none', borderRadius: T.radiusSm,
    fontSize: 12, lineHeight: '18px', fontFamily: 'inherit', whiteSpace: 'nowrap',
  },
  md: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4,
    boxSizing: 'border-box', height: 36, padding: '0 14px', border: 'none', borderRadius: T.radiusMd,
    fontSize: 14, lineHeight: '22px', fontFamily: 'inherit', whiteSpace: 'nowrap',
  },
}
export const outlineButton = (size, disabled, muted) => Object.assign({}, BTN[size], {
  background: 'transparent', color: muted ? T.dim : T.text,
  boxShadow: 'inset 0 0 0 0.5px ' + T.borderStrong,
  cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.4 : 1,
})
export const primaryButton = (size, disabled) => Object.assign({}, BTN[size], {
  background: T.accent, color: T.onAccent, fontWeight: 500,
  cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.4 : 1,
})

// Inline styles cannot express :hover / :focus-visible. This rule is rendered
// once inside the panel and is scoped to the session toolbar menus, so the
// two sort zones and every option row keep a visible pointer hover and a
// theme-token keyboard focus ring (no invented blue, no dependency).
export const SESSION_MENU_CSS = [
  '[data-cleanup-session-sort-control] > button:hover,',
  '[data-cleanup-session-sort-menu] [role="menuitemradio"]:hover,',
  '[data-cleanup-session-archive-menu] [role="menuitemradio"]:hover {',
  '  box-shadow: inset 0 0 0 999px ' + T.hover + ';',
  '}',
  '[data-cleanup-session-archive]:focus-visible,',
  '[data-cleanup-session-sort-control] > button:focus-visible,',
  '[data-cleanup-session-sort-menu] [role="menuitemradio"]:focus-visible,',
  '[data-cleanup-session-archive-menu] [role="menuitemradio"]:focus-visible {',
  '  outline: 2px solid ' + T.borderStronger + ';',
  '  outline-offset: -2px;',
  '}',
].join('\n')

export const btnStyle = {
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4,
  height: 28, minWidth: 28, padding: '0 6px', border: 'none', borderRadius: T.radiusSm,
  background: 'transparent', color: T.dim, cursor: 'pointer',
  fontSize: 12, lineHeight: 1, whiteSpace: 'nowrap',
}

// The host Menu row recipe (ui-primitives Menu.module.css .item): compact
// 13px text, 34px minimum row, radius-md and the shared hover fill. The
// base background lives only in this component-local stylesheet, never in
// the inline style, so the :hover / :focus-visible rules below can win.
// Keyboard focus keeps a visible theme-token ring as well as the fill.
export const SESSION_MENU_ITEM_CSS = [
  '[data-cleanup-session-menu-item] { background: transparent; }',
  '[data-cleanup-session-menu-item]:hover,',
  '[data-cleanup-session-menu-item]:focus-visible {',
  '  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12));',
  '}',
  '[data-cleanup-session-menu-item]:focus-visible {',
  '  outline: 2px solid var(--dsw-alias-border-l4, rgba(128,128,128,.5));',
  '  outline-offset: -2px;',
  '}',
].join('\n')

export const VERDICT = {
  purge: { label: '建议清理', color: T.danger, bg: tint(T.danger, 10) },
  keep: { label: '建议保留', color: T.success, bg: tint(T.success, 10) },
  unsure: { label: '待定', color: T.warn, bg: tint(T.warn, 12) },
}

export const VERDICT_ORDER = ['purge', 'unsure', 'keep']
