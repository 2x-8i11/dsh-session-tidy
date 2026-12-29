export interface RawHttpResponse {
  status: number
  contentType: string
  body: string
  url: string
  redirected: boolean
}

export class HttpVerificationError extends Error {
  readonly kind: string
  readonly status: number

  constructor(message: string, kind: string, status: number) {
    super(message)
    this.name = 'HttpVerificationError'
    this.kind = kind
    this.status = status
  }
}

/**
 * Turn a same-origin HTTP response into verified JSON. Login redirects and an
 * HTML fallback page are treated as failures, never as an empty success.
 */
export function validateJsonResponse(response: RawHttpResponse, options: { endpoint: string }): unknown {
  const { endpoint } = options
  if (response.status === 401 || response.status === 403) {
    throw new HttpVerificationError(`authentication failed for ${endpoint}: HTTP ${response.status}`, 'authentication', response.status)
  }
  if (response.status !== 200) {
    throw new HttpVerificationError(`HTTP ${response.status} for ${endpoint}`, 'status', response.status)
  }
  if (response.redirected) {
    throw new HttpVerificationError(`unexpected redirect/login page for ${endpoint}: ${response.url}`, 'redirect', response.status)
  }
  const contentType = response.contentType.toLowerCase()
  if (!contentType.includes('application/json')) {
    throw new HttpVerificationError(`expected JSON for ${endpoint} but received ${response.contentType || 'unknown content type'} (possible HTML login page)`, 'content-type', response.status)
  }
  try {
    return JSON.parse(response.body) as unknown
  } catch (error) {
    throw new HttpVerificationError(`invalid JSON from ${endpoint}: ${error instanceof Error ? error.message : String(error)}`, 'json', response.status)
  }
}
