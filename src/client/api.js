import { API } from './constants.js'
import { jobPayload, validRetentionPolicy } from './panel/format.js'

let remoteSession = null

export const getRemoteSession = () => remoteSession
export const setRemoteSession = (value) => { remoteSession = value }

export const postJSON = async (path, body) => {
  const response = await fetch(API + path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  })
  const data = await response.json().catch(() => ({}))
  if (!response.ok || data.error) {
    throw Object.assign(new Error(data.error || ('HTTP ' + response.status)), { status: response.status })
  }
  return data
}

// The detail header borrows the sidebar title for its actual target id.
// The route reads title metadata only; a response naming another session
// is refused so a late or mismatched reply cannot label the wrong row.
export const fetchSessionTitle = async (forSession) => {
  const response = await fetch(API + '/session-title?id=' + encodeURIComponent(forSession), { credentials: 'same-origin', cache: 'no-store' })
  const data = await response.json().catch(() => null)
  if (response.ok === false || !data || data.error) {
    throw new Error(String((data && data.error) || ('HTTP ' + response.status)))
  }
  if (String(data.sessionId || '') !== forSession) throw new Error('会话标题响应与目标不一致')
  return {
    title: typeof data.title === 'string' && data.title.trim() !== '' ? data.title.trim() : null,
    source: typeof data.source === 'string' ? data.source : null,
  }
}

export const fetchRetentionPolicy = async () => {
  const response = await fetch(API + '/retention?policyOnly=1', { credentials: 'same-origin', cache: 'no-store' })
  const data = await response.json().catch(() => null)
  if (response.ok === false || !data || data.error || !data.policy) {
    throw new Error(String((data && data.error) || ('HTTP ' + response.status)))
  }
  if (!validRetentionPolicy(data.policy)) throw new Error('invalid retention policy')
  const { maxDays, maxBytes } = data.policy
  return { status: 'ready', policy: { maxDays, maxBytes }, error: null }
}

export const fetchTrashBatches = async () => {
  const response = await fetch(API + '/trash-batches', { credentials: 'same-origin', cache: 'no-store' })
  const data = await response.json().catch(() => null)
  if (!response.ok || data?.error || !Array.isArray(data?.batches)
    || data.summary === null || typeof data?.summary !== 'object' || Array.isArray(data.summary)) {
    const message = data && data.error
      ? String(data.error)
      : !response.ok ? 'HTTP ' + response.status : 'invalid response'
    throw Object.assign(new Error(message), { status: response.status })
  }
  return data
}

export const restoreTrashBatchRequest = async ({ batchId, root, paths }) => {
  return postJSON('/restore', { batchId, root, paths })
}

export const deleteTrashBatchRequest = async ({ batchId, root, paths, revision }) => {
  return postJSON('/trash-delete', { batchId, root, paths, revision })
}

export const readJob = async (analysisId) => {
  const response = await fetch(API + '/analysis?id=' + encodeURIComponent(analysisId), { credentials: 'same-origin', cache: 'no-store' })
  const data = await response.json().catch(() => ({}))
  return jobPayload(response.status, data)
}
