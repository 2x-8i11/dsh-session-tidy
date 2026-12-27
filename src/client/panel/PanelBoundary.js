import { diagnosticText } from '../../diagnostics.js'
import React from 'react'
import { T, outlineButton } from '../theme.js'
import { closePanel } from '../store.js'

/**
 * A throwing component blanks its slot entry on the host. Wrapping the panel
 * turns that silent disappearance into a readable message the user can act on.
 */
export class PanelBoundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch() { /* keep the message on screen; the console has the stack */ }

  render() {
    if (!this.state.error) return this.props.children
    return React.createElement('div', {
      style: { position: 'fixed', inset: 0, zIndex: 1000, background: T.mask, backdropFilter: T.maskBlur, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 },
    },
      React.createElement('div', {
        style: { maxWidth: 560, padding: 24, borderRadius: T.radiusPanel, background: T.surface, color: T.text, boxShadow: T.elevation, border: 0, fontSize: 14, lineHeight: '22px' },
      },
        React.createElement('div', { style: { fontWeight: 500, fontSize: 16, lineHeight: '24px', marginBottom: 8, color: T.danger } }, '清理面板出错了'),
        React.createElement('div', { style: { fontSize: 13, lineHeight: '20px', color: T.dim, whiteSpace: 'pre-wrap', wordBreak: 'break-all' } },
          diagnosticText(this.state.error)),
        React.createElement('div', { style: { marginTop: 12 } },
          React.createElement('button', {
            type: 'button',
            onClick: () => { this.setState({ error: null }); closePanel() },
            style: outlineButton('sm', false),
          }, '关闭'))))
  }
}
