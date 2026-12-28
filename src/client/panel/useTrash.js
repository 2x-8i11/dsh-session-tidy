import React from 'react'
import { fetchTrashBatches } from '../api.js'

const emptySummary = () => ({ batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0 })

export const emptyTrashList = () => ({
  status: 'idle',
  batches: [],
  summary: emptySummary(),
  error: null,
  generation: 0,
})

export const sortTrashBatches = (batches) => [...(Array.isArray(batches) ? batches : [])].sort((left, right) => {
  const time = Date.parse(right && right.createdAt) - Date.parse(left && left.createdAt)
  if (Number.isFinite(time) && time !== 0) return time
  return String((right && right.batchId) || '').localeCompare(String((left && left.batchId) || ''))
})

export function useTrash({ open, opening, tab }) {
  const [list, setList] = React.useState(emptyTrashList)
  const [expanded, setExpanded] = React.useState(() => new Set())
  const [selection, setSelection] = React.useState(() => ({ batchId: null, paths: new Set() }))
  const trashRun = React.useRef(0)
  const lifecycle = React.useRef({ open: false, opening: null, tab: 'current' })

  const refresh = React.useCallback(() => {
    const run = ++trashRun.current
    setSelection({ batchId: null, paths: new Set() })
    setList((previous) => ({
      ...emptyTrashList(),
      status: 'loading',
      generation: previous.generation || 0,
    }))
    return (async () => {
      try {
        const data = await fetchTrashBatches()
        if (trashRun.current !== run) return
        const batches = sortTrashBatches(data.batches)
        setList((previous) => ({
          status: 'ready',
          batches,
          summary: data.summary,
          error: null,
          generation: (previous.generation || 0) + 1,
        }))
        const present = new Set(batches.map((batch) => batch.batchId))
        setExpanded((previous) => {
          const next = new Set([...previous].filter((batchId) => present.has(batchId)))
          return next.size === previous.size ? previous : next
        })
      } catch (error) {
        if (trashRun.current !== run) return
        setList((previous) => ({
          ...emptyTrashList(),
          status: 'error',
          error: error && typeof error.message === 'string' ? error.message : String(error),
          generation: previous.generation || 0,
        }))
      }
    })()
  }, [])

  const toggleBatchExpand = React.useCallback((batchId) => {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(batchId)) next.delete(batchId)
      else next.add(batchId)
      return next
    })
  }, [])

  const clearSelection = React.useCallback(() => {
    setSelection({ batchId: null, paths: new Set() })
  }, [])

  const toggleFile = React.useCallback((batchId, filePath) => {
    setSelection((previous) => {
      if (previous.batchId !== null && previous.batchId !== batchId) return previous
      const next = new Set(previous.paths)
      if (next.has(filePath)) next.delete(filePath)
      else next.add(filePath)
      return { batchId: next.size === 0 ? null : batchId, paths: next }
    })
  }, [])

  const toggleBatchSelectAll = React.useCallback((batchId) => {
    setSelection((previous) => {
      if (previous.batchId !== null && previous.batchId !== batchId) return previous
      const batch = list.batches.find((item) => item.batchId === batchId)
      if (!batch || !Array.isArray(batch.files) || batch.files.length === 0) return previous
      const paths = batch.files.map((file) => file.path)
      const allSelected = previous.batchId === batchId && paths.every((filePath) => previous.paths.has(filePath))
      return allSelected
        ? { batchId: null, paths: new Set() }
        : { batchId, paths: new Set(paths) }
    })
  }, [list.batches])

  React.useEffect(() => {
    const previous = lifecycle.current
    const changed = previous.open !== open || previous.opening !== opening
    lifecycle.current = { open, opening, tab }
    if (changed) {
      trashRun.current += 1
      setList(emptyTrashList())
      setExpanded(new Set())
      setSelection({ batchId: null, paths: new Set() })
    }
    if (!open) return
    if (tab === 'trash' && previous.tab !== 'trash') void refresh()
  }, [open, opening, tab, refresh])

  return {
    list,
    expanded,
    selectedBatchId: selection.batchId,
    selectedPaths: selection.paths,
    toggleBatchExpand,
    toggleFile,
    toggleBatchSelectAll,
    clearSelection,
    refresh,
  }
}
