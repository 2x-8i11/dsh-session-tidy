import React from 'react'
import { T } from './theme.js'

// The header sparkle is drawn here instead of requiring
// @deepseek-ai/dsh-client-ui-primitives: its API moves with DSH releases and a
// failed require would blank the whole slot. Same 1.6 stroke as SettingsIcon.
export const SparkleIcon = (props) => {
  const size = (props && props.size) || 16
  return React.createElement('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
    React.createElement('path', { d: 'M11 3.5l1.9 5.1 5.1 1.9-5.1 1.9L11 17.5l-1.9-5.1L4 10.5l5.1-1.9L11 3.5z', stroke: 'currentColor', strokeWidth: 1.6, strokeLinejoin: 'round' }),
    React.createElement('path', { d: 'M18.5 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8.8-2.2z', stroke: 'currentColor', strokeWidth: 1.4, strokeLinejoin: 'round' }))
}

// The archive filter uses the DSH ui-primitives Regular artwork
// `sliders-two-outline` inlined here, never a dropdown caret, so the panel
// keeps depending on `react` alone.
export const filterIcon = () => React.createElement('svg', {
  width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  'data-cleanup-session-filter-icon': 'true',
  style: { flex: '0 0 auto', display: 'block', color: 'currentColor' },
},
  React.createElement('path', {
    key: 'sliders', d: 'M1.5 5H8.5M11.5 5H14.5M1.5 11H4.5M7.5 11H14.5',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke',
  }),
  React.createElement('circle', {
    key: 'slider-top', cx: 10, cy: 5, r: 1.5,
    fill: 'none', stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke',
  }),
  React.createElement('circle', {
    key: 'slider-bottom', cx: 6, cy: 11, r: 1.5,
    fill: 'none', stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke',
  }))

// Up lights for descending, down lights for ascending; the unused chevron
// stays visible but dimmed so the pair reads as one toggle. Geometry is the
// DSH ui-primitives Regular artwork `chevrons-up-down-outline`.
export const sortDirectionIcon = (direction) => React.createElement('svg', {
  width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  'data-cleanup-session-direction-icon': 'true', style: { display: 'block' },
},
  React.createElement('path', {
    key: 'up', 'data-cleanup-sort-arrow': 'up', d: 'm5.1 6 2.9-2.9L10.9 6',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round',
    color: direction === 'desc' ? T.text : T.faint, opacity: direction === 'desc' ? 1 : 0.45,
  }),
  React.createElement('path', {
    key: 'down', 'data-cleanup-sort-arrow': 'down', d: 'm5.1 10 2.9 2.9 2.9-2.9',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round', strokeLinejoin: 'round',
    color: direction === 'asc' ? T.text : T.faint, opacity: direction === 'asc' ? 1 : 0.45,
  }))

// The sort field's small down chevron reuses the lower half of the same
// DSH chevrons artwork, kept inline with no component dependency.
export const sortFieldChevron = () => React.createElement('svg', {
  width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  'data-cleanup-session-sort-chevron': 'true',
  style: { flex: '0 0 auto', display: 'block', color: 'currentColor' },
},
React.createElement('path', {
  d: 'm5.1 10 2.9 2.9 2.9-2.9', fill: 'none', stroke: 'currentColor', strokeWidth: 1,
  strokeLinecap: 'round', strokeLinejoin: 'round',
}))

// The menu check is the DSH ui-primitives Regular artwork `check-outline`.
// Only the selected option renders it; the empty slot keeps the same width.
export const checkIcon = () => React.createElement('svg', {
  width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  'data-cleanup-session-check-icon': 'true',
  style: { flex: '0 0 auto', display: 'block', color: 'currentColor' },
},
  React.createElement('path', {
    d: 'M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1, vectorEffect: 'non-scaling-stroke',
  }))

export function SettingsIcon(props) {
  const size = (props && props.size) || 16
  return React.createElement('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true },
    React.createElement('path', { d: 'M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' }),
    React.createElement('path', { d: 'M10 11v5M14 11v5', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round' }))
}

export const batchChevronIcon = (expanded) => React.createElement('svg', {
  width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
  'data-cleanup-trash-chevron': expanded ? 'expanded' : 'collapsed',
  style: { flex: '0 0 auto', display: 'block', color: 'currentColor' },
},
React.createElement('path', {
  d: expanded ? 'm4 6 4 4 4-4' : 'm6 4 4 4-4 4',
  fill: 'none', stroke: 'currentColor', strokeWidth: 1,
  strokeLinecap: 'round', strokeLinejoin: 'round',
}))
