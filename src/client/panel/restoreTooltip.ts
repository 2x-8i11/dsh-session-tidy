export interface RestoreTooltipRect {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

export interface RestoreTooltipSize {
  readonly width: number
  readonly height: number
}

export interface RestoreTooltipViewport {
  readonly width: number
  readonly height: number
}

export interface RestoreTooltipPositionInput {
  readonly trigger: RestoreTooltipRect
  readonly tooltip: RestoreTooltipSize
  readonly viewport: RestoreTooltipViewport
  readonly margin?: number
  readonly gap?: number
}

export interface RestoreTooltipPosition {
  readonly left: number
  readonly top: number
  readonly maxWidth: number
  readonly maxHeight: number
  readonly placement: 'top' | 'bottom'
  readonly scrollable: boolean
}

export const RESTORE_TOOLTIP_MARGIN = 8
export const RESTORE_TOOLTIP_GAP = 6

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function safeMargin(viewport: number, requested: number): number {
  const limit = Math.max(0, Math.floor((viewport - 1) / 2))
  return Math.min(Math.max(0, requested), limit)
}

export function restoreTooltipWidth(viewportWidth: number, margin = RESTORE_TOOLTIP_MARGIN): number {
  const viewport = Math.max(1, finiteNumber(viewportWidth, 380))
  const marginX = safeMargin(viewport, finiteNumber(margin, RESTORE_TOOLTIP_MARGIN))
  const maxWidth = Math.max(0, viewport - marginX * 2)
  const preferred = Math.min(360, Math.max(200, viewport - RESTORE_TOOLTIP_MARGIN * 2))
  return Math.max(0, Math.min(preferred, maxWidth))
}

export function positionRestoreTooltip(input: RestoreTooltipPositionInput): RestoreTooltipPosition {
  const requestedMargin = Math.max(0, finiteNumber(input.margin, RESTORE_TOOLTIP_MARGIN))
  const gap = Math.max(0, finiteNumber(input.gap, RESTORE_TOOLTIP_GAP))
  const viewportWidth = Math.max(1, finiteNumber(input.viewport && input.viewport.width, 380))
  const viewportHeight = Math.max(1, finiteNumber(input.viewport && input.viewport.height, 600))
  const marginX = safeMargin(viewportWidth, requestedMargin)
  const marginY = safeMargin(viewportHeight, requestedMargin)
  const maxWidth = Math.max(0, viewportWidth - marginX * 2)
  const rawTooltipWidth = Math.max(0, finiteNumber(input.tooltip && input.tooltip.width, 0))
  const tooltipWidth = Math.min(rawTooltipWidth, maxWidth)
  const height = Math.max(0, finiteNumber(input.tooltip && input.tooltip.height, 0))
  const triggerLeft = finiteNumber(input.trigger && input.trigger.left, marginX)
  const triggerTop = finiteNumber(input.trigger && input.trigger.top, marginY)
  const triggerBottom = finiteNumber(input.trigger && input.trigger.bottom, triggerTop)
  const maxLeft = Math.max(marginX, viewportWidth - marginX - tooltipWidth)
  const left = Math.max(marginX, Math.min(triggerLeft, maxLeft))
  const belowSpace = Math.max(0, viewportHeight - marginY - (triggerBottom + gap))
  const aboveSpace = Math.max(0, triggerTop - gap - marginY)
  let placement: 'top' | 'bottom'
  let maxHeight: number
  let top: number
  if (belowSpace >= height) {
    placement = 'bottom'
    maxHeight = belowSpace
    top = triggerBottom + gap
  } else if (aboveSpace >= height) {
    placement = 'top'
    maxHeight = aboveSpace
    top = triggerTop - gap - height
  } else {
    placement = aboveSpace > belowSpace ? 'top' : 'bottom'
    maxHeight = Math.max(0, placement === 'top' ? aboveSpace : belowSpace)
    top = placement === 'top' ? triggerTop - gap - maxHeight : triggerBottom + gap
  }
  const occupiedHeight = Math.min(height, maxHeight)
  const maxTop = Math.max(marginY, viewportHeight - marginY - occupiedHeight)
  top = Math.max(marginY, Math.min(top, maxTop))
  return {
    left,
    top,
    maxWidth,
    maxHeight,
    placement,
    scrollable: height > maxHeight,
  }
}
