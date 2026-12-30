import { displayRelativePath } from '../../diagnostics.js'

export const RESTORE_REQUEST_LIMIT = 64 * 1024

export interface TrashFile {
  readonly path: string
  readonly size?: number
}

export interface TrashBatchInput {
  readonly batchId: string
  readonly root: string
  readonly createdAt?: string
  readonly revision?: string
  readonly files?: readonly TrashFile[]
}

export interface RestoreRequest {
  readonly batchId: string
  readonly root: string
  readonly paths: readonly string[]
}

export interface DeleteRequest extends RestoreRequest {
  readonly revision: string
}

export interface RestoreSelectionState {
  readonly batchId: string | null
  readonly paths: ReadonlySet<string>
}

export interface RestoreSizeCache {
  readonly emptyBodies: Map<string, number>
  readonly emptyDeleteBodies: Map<string, number>
  readonly serializedPaths: Map<string, number>
}

export function createRestoreSizeCache(): RestoreSizeCache {
  return { emptyBodies: new Map(), emptyDeleteBodies: new Map(), serializedPaths: new Map() }
}

const encoder = new TextEncoder()
const defaultCache = createRestoreSizeCache()

function utf8Length(text: string): number {
  return encoder.encode(text).byteLength
}

export function serializedPathBytes(path: string, cache?: RestoreSizeCache): number {
  const store = cache ? cache.serializedPaths : defaultCache.serializedPaths
  const hit = store.get(path)
  if (hit !== undefined) return hit
  const bytes = utf8Length(JSON.stringify(path))
  store.set(path, bytes)
  return bytes
}

export function resetRestoreSizeCache(cache?: RestoreSizeCache): void {
  const target = cache || defaultCache
  target.emptyBodies.clear()
  target.emptyDeleteBodies.clear()
  target.serializedPaths.clear()
}

export function emptyRequestBodyBytes(batchId: string, root: string, cache?: RestoreSizeCache): number {
  const store = cache ? cache.emptyBodies : defaultCache.emptyBodies
  const key = JSON.stringify([batchId, root])
  const hit = store.get(key)
  if (hit !== undefined) return hit
  const bytes = utf8Length(JSON.stringify({ batchId, root, paths: [] }))
  store.set(key, bytes)
  return bytes
}

export function requestBodyBytes(request: RestoreRequest): number {
  return utf8Length(JSON.stringify({ batchId: request.batchId, root: request.root, paths: request.paths }))
}

export function selectionRequestBytes(batchId: string, root: string, paths: readonly string[], cache?: RestoreSizeCache): number {
  const empty = emptyRequestBodyBytes(batchId, root, cache)
  if (paths.length === 0) return empty
  let bytes = empty
  for (const path of paths) bytes += serializedPathBytes(path, cache)
  return bytes + (paths.length - 1)
}

export const TRASH_REVISION_PATTERN = /^[0-9a-f]{64}$/

export function isTrashRevision(value: unknown): value is string {
  return typeof value === 'string' && TRASH_REVISION_PATTERN.test(value)
}

export function emptyDeleteRequestBodyBytes(batchId: string, root: string, revision: string, cache?: RestoreSizeCache): number {
  const store = cache ? cache.emptyDeleteBodies : defaultCache.emptyDeleteBodies
  const key = JSON.stringify([batchId, root, revision])
  const hit = store.get(key)
  if (hit !== undefined) return hit
  const bytes = utf8Length(JSON.stringify({ batchId, root, paths: [], revision }))
  store.set(key, bytes)
  return bytes
}

export function selectionDeleteRequestBytes(
  batchId: string,
  root: string,
  paths: readonly string[],
  revision: string,
  cache?: RestoreSizeCache,
): number {
  const empty = emptyDeleteRequestBodyBytes(batchId, root, revision, cache)
  if (paths.length === 0) return empty
  let bytes = empty
  for (const path of paths) bytes += serializedPathBytes(path, cache)
  return bytes + (paths.length - 1)
}

export interface RestoreRequestMetrics {
  readonly batchId: string | null
  readonly root: string | null
  readonly paths: readonly string[]
  readonly bytes: number
  readonly limit: number
  readonly allowed: boolean
}

export function createSelectionMetrics(
  batchId: string | null,
  root: string | null,
  paths: readonly string[],
  cache?: RestoreSizeCache,
): RestoreRequestMetrics {
  const bytes = batchId !== null && root !== null
    ? selectionRequestBytes(batchId, root, paths, cache)
    : emptyRequestBodyBytes('', '', cache)
  return { batchId, root, paths, bytes, limit: RESTORE_REQUEST_LIMIT, allowed: bytes <= RESTORE_REQUEST_LIMIT }
}

export function bytesAfterAdding(metrics: RestoreRequestMetrics, path: string, cache?: RestoreSizeCache): number {
  const extra = serializedPathBytes(path, cache) + (metrics.paths.length > 0 ? 1 : 0)
  return metrics.bytes + extra
}

export function fitsAfterAdding(metrics: RestoreRequestMetrics, path: string, cache?: RestoreSizeCache): boolean {
  return bytesAfterAdding(metrics, path, cache) <= RESTORE_REQUEST_LIMIT
}

export function isRestorePathDisplayable(path: string): boolean {
  return typeof path === 'string' && displayRelativePath(path) !== null
}

export type FileDisableReason = 'path-unavailable' | 'other-batch' | 'request-limit'
export type SelectAllDisableReason = 'empty' | 'all-unavailable' | 'other-batch' | 'select-all-limit'
export type RestoreHintReason = FileDisableReason | SelectAllDisableReason

export const RESTORE_PATH_UNAVAILABLE_HINT = '文件路径包含无法安全显示的特殊字符，暂不支持面板恢复。\n请前往「设置 → 会话清扫 → 回收站」，\n点击「打开回收站文件夹」，\n找到对应批次，核对后手动复制文件进行恢复。'
export const RESTORE_ITEM_LIMIT_HINT = '加入此文件将超过单次恢复请求的大小限制（64 KiB）。\n请分次选择恢复。'
export const RESTORE_SELECT_ALL_LIMIT_HINT = '本批次文件的路径信息总量超过单次恢复请求的大小限制\n（64 KiB），请分次选择恢复。'
export const RESTORE_OTHER_BATCH_HINT = '已选择其他批次的文件，请先取消当前批次的选择，再选择此批次。'
export const RESTORE_ALL_UNAVAILABLE_HINT = '本批次所有文件路径均无法安全显示，暂不支持面板恢复。'
export const RESTORE_SUMMARY_LIMIT_HINT = '部分文件已达到单次恢复请求限制，请分次恢复。'
export const RESTORE_TOO_LARGE_NOTICE = '恢复请求内容过大，未移动或恢复任何文件。\n请减少勾选数量，分次恢复。'

export function restoreHintText(reason: RestoreHintReason | null): string | null {
  switch (reason) {
    case 'path-unavailable': return RESTORE_PATH_UNAVAILABLE_HINT
    case 'request-limit': return RESTORE_ITEM_LIMIT_HINT
    case 'select-all-limit': return RESTORE_SELECT_ALL_LIMIT_HINT
    case 'other-batch': return RESTORE_OTHER_BATCH_HINT
    case 'all-unavailable': return RESTORE_ALL_UNAVAILABLE_HINT
    default: return null
  }
}

export function restoreExcludedNotice(count: number): string {
  return '已排除 ' + count + ' 个路径无法安全显示的文件。'
}

function filesOf(batch: TrashBatchInput | null): readonly TrashFile[] {
  if (!batch || !Array.isArray(batch.files)) return []
  return batch.files.filter((file) => Boolean(file) && typeof file === 'object' && typeof file.path === 'string')
}

export interface RestoreFileSelectionState {
  readonly file: TrashFile
  readonly displayable: boolean
  readonly checked: boolean
  readonly disabled: boolean
  readonly reason: FileDisableReason | null
  readonly wouldExceedLimit: boolean
}

export interface BatchSelectionState {
  readonly batchId: string
  readonly root: string
  readonly files: readonly RestoreFileSelectionState[]
  readonly selectAllChecked: boolean
  readonly selectAllDisabled: boolean
  readonly selectAllReason: SelectAllDisableReason | null
  readonly excludedPathCount: number
  readonly selectedCount: number
  readonly selectedBytes: number
  readonly requestBytes: number
  readonly requestAllowed: boolean
  readonly hasLimitBlockedUnselected: boolean
  readonly showExcludedNotice: boolean
}

export interface TrashSelectionView {
  readonly selectedBatchId: string | null
  readonly selectedBatch: TrashBatchInput | null
  readonly selectedRevision: string | null
  readonly selectedPaths: readonly string[]
  readonly selectedCount: number
  readonly selectedBytes: number
  readonly requestBytes: number
  readonly requestLimit: number
  readonly requestAllowed: boolean
  readonly revisionValid: boolean
  readonly deleteRequestBytes: number
  readonly deleteRequestAllowed: boolean
  readonly batches: ReadonlyMap<string, BatchSelectionState>
  readonly selectedBatchState: BatchSelectionState | null
  readonly summaryLimitHint: boolean
}

export interface TrashSelectionViewInput {
  readonly batches: readonly TrashBatchInput[]
  readonly selectedBatchId: string | null
  readonly selectedPaths: ReadonlySet<string>
  readonly cache?: RestoreSizeCache
}

function buildBatchSelectionState(
  batch: TrashBatchInput,
  selectedBatchId: string | null,
  selectedSet: ReadonlySet<string>,
  selectedMetrics: RestoreRequestMetrics,
  cache: RestoreSizeCache,
): BatchSelectionState {
  const files = filesOf(batch)
  const isSelectedBatch = selectedBatchId === batch.batchId
  const metrics = isSelectedBatch
    ? selectedMetrics
    : createSelectionMetrics(batch.batchId, batch.root, [], cache)
  const states: RestoreFileSelectionState[] = []
  const displayablePaths: string[] = []
  let selectedCount = 0
  let selectedBytes = 0
  let excludedPathCount = 0
  let anyLimitBlocked = false
  for (const file of files) {
    const displayable = isRestorePathDisplayable(file.path)
    const checked = isSelectedBatch && displayable && selectedSet.has(file.path)
    if (displayable) displayablePaths.push(file.path)
    else excludedPathCount += 1
    if (checked) {
      selectedCount += 1
      selectedBytes += Number(file.size) || 0
    }
    let reason: FileDisableReason | null = null
    let wouldExceedLimit = false
    if (!displayable) {
      reason = 'path-unavailable'
    } else if (selectedBatchId !== null && !isSelectedBatch) {
      reason = 'other-batch'
    } else if (!checked) {
      wouldExceedLimit = !fitsAfterAdding(metrics, file.path, cache)
      if (wouldExceedLimit) {
        reason = 'request-limit'
        anyLimitBlocked = true
      }
    }
    states.push({ file, displayable, checked, disabled: reason !== null, reason, wouldExceedLimit })
  }
  const allSelected = displayablePaths.length > 0
    && displayablePaths.every((path) => isSelectedBatch && selectedSet.has(path))
  const fullBytes = selectionRequestBytes(batch.batchId, batch.root, displayablePaths, cache)
  const fullAllowed = fullBytes <= RESTORE_REQUEST_LIMIT
  let selectAllReason: SelectAllDisableReason | null = null
  if (files.length === 0) selectAllReason = 'empty'
  else if (displayablePaths.length === 0) selectAllReason = 'all-unavailable'
  else if (selectedBatchId !== null && !isSelectedBatch) selectAllReason = 'other-batch'
  else if (!fullAllowed && !allSelected) selectAllReason = 'select-all-limit'
  return {
    batchId: batch.batchId,
    root: batch.root,
    files: states,
    selectAllChecked: allSelected,
    selectAllDisabled: selectAllReason !== null,
    selectAllReason,
    excludedPathCount,
    selectedCount,
    selectedBytes,
    requestBytes: metrics.bytes,
    requestAllowed: metrics.allowed,
    hasLimitBlockedUnselected: selectedCount > 0 && anyLimitBlocked,
    showExcludedNotice: isSelectedBatch && excludedPathCount > 0 && displayablePaths.length > 0 && allSelected,
  }
}

export function buildTrashSelectionView(input: TrashSelectionViewInput): TrashSelectionView {
  const cache = input.cache || defaultCache
  const batches = Array.isArray(input.batches) ? input.batches : []
  const selectedSet = input.selectedPaths instanceof Set ? input.selectedPaths : new Set<string>()
  const selectedBatch = input.selectedBatchId === null
    ? null
    : batches.find((batch) => Boolean(batch) && batch.batchId === input.selectedBatchId) || null
  const selectedFiles = selectedBatch ? filesOf(selectedBatch).filter((file) => selectedSet.has(file.path)) : []
  const selectedPaths = selectedFiles.map((file) => file.path)
  const metrics = selectedBatch
    ? createSelectionMetrics(selectedBatch.batchId, selectedBatch.root, selectedPaths, cache)
    : createSelectionMetrics(null, null, [], cache)
  const states = new Map<string, BatchSelectionState>()
  for (const batch of batches) {
    if (!batch || typeof batch.batchId !== 'string') continue
    states.set(batch.batchId, buildBatchSelectionState(batch, input.selectedBatchId, selectedSet, metrics, cache))
  }
  const selectedBatchState = selectedBatch ? states.get(selectedBatch.batchId) || null : null
  const selectedBytes = selectedFiles.reduce((total, file) => total + (Number(file.size) || 0), 0)
  const selectedRevision = selectedBatch && typeof selectedBatch.revision === 'string' ? selectedBatch.revision : null
  const revisionValid = isTrashRevision(selectedRevision)
  const deleteRequestBytes = selectedBatch && revisionValid && selectedRevision !== null
    ? selectionDeleteRequestBytes(selectedBatch.batchId, selectedBatch.root, selectedPaths, selectedRevision, cache)
    : 0
  return {
    selectedBatchId: input.selectedBatchId,
    selectedBatch,
    selectedRevision,
    selectedPaths,
    selectedCount: selectedPaths.length,
    selectedBytes,
    requestBytes: metrics.bytes,
    requestLimit: RESTORE_REQUEST_LIMIT,
    requestAllowed: metrics.allowed,
    revisionValid,
    deleteRequestBytes,
    deleteRequestAllowed: revisionValid && selectedPaths.length > 0 && deleteRequestBytes <= RESTORE_REQUEST_LIMIT,
    batches: states,
    selectedBatchState,
    summaryLimitHint: Boolean(selectedBatchState && selectedBatchState.hasLimitBlockedUnselected),
  }
}

export interface ToggleRestoreFileInput {
  readonly batch: TrashBatchInput | null
  readonly selection: RestoreSelectionState
  readonly filePath: string
  readonly cache?: RestoreSizeCache
}

export function toggleRestoreFileSelection(input: ToggleRestoreFileInput): RestoreSelectionState {
  const { batch, selection, filePath } = input
  if (!batch || typeof batch.batchId !== 'string' || typeof filePath !== 'string') return selection
  if (selection.batchId !== null && selection.batchId !== batch.batchId) return selection
  const next = new Set(selection.paths)
  if (next.has(filePath)) {
    next.delete(filePath)
    return next.size === 0
      ? { batchId: null, paths: new Set<string>() }
      : { batchId: batch.batchId, paths: next }
  }
  const files = filesOf(batch)
  const file = files.find((item) => item.path === filePath)
  if (!file || !isRestorePathDisplayable(filePath)) return selection
  const existingPaths = Array.from(selection.paths)
  const metrics = createSelectionMetrics(batch.batchId, batch.root, existingPaths, input.cache)
  if (!fitsAfterAdding(metrics, filePath, input.cache)) return selection
  next.add(filePath)
  return { batchId: batch.batchId, paths: next }
}

export interface ToggleRestoreSelectAllInput {
  readonly batch: TrashBatchInput | null
  readonly selection: RestoreSelectionState
  readonly cache?: RestoreSizeCache
}

export function toggleRestoreSelectAll(input: ToggleRestoreSelectAllInput): RestoreSelectionState {
  const { batch, selection } = input
  if (!batch || typeof batch.batchId !== 'string') return selection
  if (selection.batchId !== null && selection.batchId !== batch.batchId) return selection
  const displayablePaths = filesOf(batch)
    .filter((file) => isRestorePathDisplayable(file.path))
    .map((file) => file.path)
  if (displayablePaths.length === 0) return selection
  const allSelected = displayablePaths.every((path) => selection.paths.has(path))
  if (allSelected) return { batchId: null, paths: new Set<string>() }
  if (selectionRequestBytes(batch.batchId, batch.root, displayablePaths, input.cache) > RESTORE_REQUEST_LIMIT) return selection
  return { batchId: batch.batchId, paths: new Set(displayablePaths) }
}

export type RestoreValidationReason =
  | 'empty'
  | 'batch-mismatch'
  | 'selection-mismatch'
  | 'snapshot-mismatch'
  | 'path-not-in-batch'
  | 'path-unavailable'
  | 'duplicate-path'
  | 'too-large'

export interface RestoreSubmissionValidationInput {
  readonly selectionBatchId: string | null
  readonly selectionPaths: readonly string[]
  readonly batchId: string | null
  readonly root: string | null
  readonly batchFiles: readonly TrashFile[]
  readonly request: RestoreRequest
  readonly snapshot?: RestoreRequest | null
}

export interface RestoreSubmissionValidation {
  readonly ok: boolean
  readonly reason: RestoreValidationReason | null
  readonly bytes: number
}

export function validateRestoreSubmission(input: RestoreSubmissionValidationInput): RestoreSubmissionValidation {
  const request = input.request
  const requestPaths = request && Array.isArray(request.paths) ? request.paths : []
  const rawBytes = request && typeof request.batchId === 'string' && typeof request.root === 'string'
    ? requestBodyBytes({ batchId: request.batchId, root: request.root, paths: requestPaths })
    : 0
  if (!input.batchId || !input.root || input.selectionBatchId !== input.batchId
    || !request || request.batchId !== input.batchId || request.root !== input.root) {
    return { ok: false, reason: 'batch-mismatch', bytes: rawBytes }
  }
  const selectionPaths = Array.isArray(input.selectionPaths) ? input.selectionPaths : []
  if (selectionPaths.length === 0 || requestPaths.length === 0) return { ok: false, reason: 'empty', bytes: rawBytes }
  const selectedSet = new Set(selectionPaths)
  const requestSet = new Set(requestPaths)
  if (selectedSet.size !== selectionPaths.length || requestSet.size !== requestPaths.length) {
    return { ok: false, reason: 'duplicate-path', bytes: rawBytes }
  }
  if (input.snapshot) {
    const snapshot = input.snapshot
    const snapshotPaths = Array.isArray(snapshot.paths) ? snapshot.paths : []
    if (snapshot.batchId !== request.batchId || snapshot.root !== request.root
      || snapshotPaths.length !== requestPaths.length
      || !snapshotPaths.every((path, index) => path === requestPaths[index])) {
      return { ok: false, reason: 'snapshot-mismatch', bytes: rawBytes }
    }
  }
  if (selectedSet.size !== requestSet.size || !requestPaths.every((path) => selectedSet.has(path))) {
    return { ok: false, reason: 'selection-mismatch', bytes: rawBytes }
  }
  const batchFiles = Array.isArray(input.batchFiles) ? input.batchFiles : []
  const batchPathSet = new Set(batchFiles
    .filter((file) => Boolean(file) && typeof file === 'object' && typeof file.path === 'string')
    .map((file) => file.path))
  for (const path of requestPaths) {
    if (typeof path !== 'string' || !isRestorePathDisplayable(path)) return { ok: false, reason: 'path-unavailable', bytes: rawBytes }
    if (!batchPathSet.has(path)) return { ok: false, reason: 'path-not-in-batch', bytes: rawBytes }
  }
  if (rawBytes > RESTORE_REQUEST_LIMIT) return { ok: false, reason: 'too-large', bytes: rawBytes }
  return { ok: true, reason: null, bytes: rawBytes }
}

export function restoreValidationNotice(reason: RestoreValidationReason | null): string {
  if (reason === 'too-large') {
    return '当前选择超过单次恢复请求的大小限制（64 KiB），无法提交恢复；未恢复或移动任何文件。请分次选择恢复。'
  }
  if (reason === 'path-unavailable') {
    return '当前选择包含路径无法安全显示的文件，无法提交恢复；未恢复或移动任何文件。请重新选择。'
  }
  return '当前选择与恢复确认不一致或已发生变化，之前的确认已失效；未恢复或移动任何文件。请重新选择并点击「恢复所选」。'
}

export type DeleteValidationReason =
  | 'empty'
  | 'batch-mismatch'
  | 'revision-mismatch'
  | 'selection-mismatch'
  | 'snapshot-mismatch'
  | 'path-not-in-batch'
  | 'path-unavailable'
  | 'duplicate-path'
  | 'too-large'

export interface DeleteSubmissionValidationInput {
  readonly selectionBatchId: string | null
  readonly selectionPaths: readonly string[]
  readonly batchId: string | null
  readonly root: string | null
  readonly revision: string | null
  readonly batchFiles: readonly TrashFile[]
  readonly request: DeleteRequest | null | undefined
  readonly snapshot?: DeleteRequest | null
}

export interface DeleteSubmissionValidation {
  readonly ok: boolean
  readonly reason: DeleteValidationReason | null
  readonly bytes: number
}

export const DELETE_TOO_LARGE_NOTICE = '永久删除请求内容过大，未删除任何文件。\n请减少勾选数量后重试。'

export function validateDeleteSubmission(input: DeleteSubmissionValidationInput): DeleteSubmissionValidation {
  const request = input.request
  const requestPaths = request && Array.isArray(request.paths) ? request.paths : []
  const rawBytes = request && typeof request.batchId === 'string' && typeof request.root === 'string'
    ? (typeof request.revision === 'string'
      ? utf8Length(JSON.stringify({ batchId: request.batchId, root: request.root, paths: requestPaths, revision: request.revision }))
      : requestBodyBytes({ batchId: request.batchId, root: request.root, paths: requestPaths }))
    : 0
  if (!input.batchId || !input.root || input.selectionBatchId !== input.batchId
    || !request || request.batchId !== input.batchId || request.root !== input.root) {
    return { ok: false, reason: 'batch-mismatch', bytes: rawBytes }
  }
  if (!isTrashRevision(input.revision) || !isTrashRevision(request.revision) || request.revision !== input.revision) {
    return { ok: false, reason: 'revision-mismatch', bytes: rawBytes }
  }
  const selectionPaths = Array.isArray(input.selectionPaths) ? input.selectionPaths : []
  if (selectionPaths.length === 0 || requestPaths.length === 0) return { ok: false, reason: 'empty', bytes: rawBytes }
  const selectedSet = new Set(selectionPaths)
  const requestSet = new Set(requestPaths)
  if (selectedSet.size !== selectionPaths.length || requestSet.size !== requestPaths.length) {
    return { ok: false, reason: 'duplicate-path', bytes: rawBytes }
  }
  if (input.snapshot) {
    const snapshot = input.snapshot
    const snapshotPaths = Array.isArray(snapshot.paths) ? snapshot.paths : []
    if (snapshot.batchId !== request.batchId || snapshot.root !== request.root
      || snapshot.revision !== request.revision
      || snapshotPaths.length !== requestPaths.length
      || !snapshotPaths.every((path, index) => path === requestPaths[index])) {
      return { ok: false, reason: 'snapshot-mismatch', bytes: rawBytes }
    }
  }
  if (selectedSet.size !== requestSet.size || !requestPaths.every((path) => selectedSet.has(path))) {
    return { ok: false, reason: 'selection-mismatch', bytes: rawBytes }
  }
  const batchFiles = Array.isArray(input.batchFiles) ? input.batchFiles : []
  const batchPathSet = new Set(batchFiles
    .filter((file) => Boolean(file) && typeof file === 'object' && typeof file.path === 'string')
    .map((file) => file.path))
  for (const path of requestPaths) {
    if (typeof path !== 'string' || !isRestorePathDisplayable(path)) return { ok: false, reason: 'path-unavailable', bytes: rawBytes }
    if (!batchPathSet.has(path)) return { ok: false, reason: 'path-not-in-batch', bytes: rawBytes }
  }
  if (rawBytes > RESTORE_REQUEST_LIMIT) return { ok: false, reason: 'too-large', bytes: rawBytes }
  return { ok: true, reason: null, bytes: rawBytes }
}

export function deleteValidationNotice(reason: DeleteValidationReason | null): string {
  if (reason === 'too-large') {
    return '当前选择超过单次永久删除请求的大小限制（64 KiB），无法提交永久删除；未删除任何文件。请减少勾选数量后重试。'
  }
  if (reason === 'path-unavailable') {
    return '当前选择包含路径无法安全显示的文件，无法提交永久删除；未删除任何文件。请重新选择。'
  }
  if (reason === 'revision-mismatch') {
    return '回收站批次版本缺失或已失效，无法提交永久删除；未删除任何文件。请刷新后重新选择并点击「永久删除所选」。'
  }
  return '当前选择或回收站列表已变化，之前的永久删除确认已失效；未删除任何文件。请重新选择并点击「永久删除所选」。'
}
