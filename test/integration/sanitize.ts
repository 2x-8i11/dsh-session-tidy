const SECRET = '[REDACTED]'
export const MAX_SANITIZE_DEPTH = 12
export const MAX_SANITIZE_INPUT = 2_000_000

const SENSITIVE_KEY_FRAGMENT = '(?:authorization|cookie|set[-_]?cookie|token|secret|password|passwd|credential|api[-_]?key|apikey|private[-_]?key|access[-_]?key|session[-_]?token|session[-_]?secret)'
const SENSITIVE_KEY_RE = new RegExp(SENSITIVE_KEY_FRAGMENT, 'i')

export class SanitizationLimitError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SanitizationLimitError'
  }
}

function checkLimits(input: string, depth: number): void {
  if (depth > MAX_SANITIZE_DEPTH) throw new SanitizationLimitError('nested evidence structure exceeds the safe sanitization depth limit')
  if (input.length > MAX_SANITIZE_INPUT) throw new SanitizationLimitError('evidence text exceeds the safe sanitization input limit')
}

function sensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key)
}

function isSafeEnvName(value: unknown): boolean {
  return typeof value === 'string' && /^[A-Z_][A-Z0-9_]{0,127}$/.test(value)
}

function sanitizePlainText(input: string, secrets: readonly string[], depth: number): string {
  checkLimits(input, depth)
  let text = input
  for (const secret of [...secrets].filter((item) => typeof item === 'string' && item.length >= 3).sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join(SECRET)
  }

  // Protect only the exact evidence safety fields with their expected scalar
  // types. Invalid strings/objects/arrays are deliberately not protected and
  // are redacted/rejected by the structured evidence validator instead.
  const safeValues: string[] = []
  const safePattern = /(?:"(credentialKeysPassed|credentialKeyCount)"|'(credentialKeysPassed|credentialKeyCount)'|\b(credentialKeysPassed|credentialKeyCount))(\s*[:=]\s*)(true|false|\d+)\b/g
  const restoreSafeValues = (value: string) => value.replace(/__DSH_SAFE_EVIDENCE_FIELD_(\d+)__/g, (_match, index: string) => safeValues[Number(index)] ?? _match)
  text = text.replace(safePattern, (match, q1: string | undefined, q2: string | undefined, plain: string | undefined, _separator: string, rawValue: string) => {
    const key = q1 ?? q2 ?? plain ?? ''
    const allowed = key === 'credentialKeysPassed'
      ? (rawValue === 'true' || rawValue === 'false')
      : /^\d+$/.test(rawValue)
    if (!allowed) return match
    const index = safeValues.push(match) - 1
    return `__DSH_SAFE_EVIDENCE_FIELD_${index}__`
  })

  // Redact unquoted HTTP header lines at start-of-line BEFORE embedded JSON
  // scanning so lines such as `Set-Cookie: [{"value":"secret"}]` are redacted
  // as HTTP headers instead of leaving JSON arrays behind.
  text = text.replace(
    /^(?!\s*["'])(\s*(?:proxy[-_]?authorization|authorization|cookie|set[-_]?cookie)\s*:\s*).*$/gim,
    `$1${SECRET}`,
  )

  // Sanitize embedded balanced JSON objects/arrays structurally and shield them
  // with placeholders so subsequent plain-text regexes cannot strip quotes or
  // corrupt valid JSON output.
  const embedded = sanitizeEmbeddedJson(text, secrets, depth)
  text = embedded.text
  const restoreEmbeddedJson = (value: string) => value.replace(/__DSH_SANITIZED_JSON_(\d+)__/g, (_match, index: string) => embedded.placeholders[Number(index)] ?? _match)

  // Escaped quoted sensitive fields in non-JSON or truncated log fragments.
  // Bounded backslash counts and non-overlapping character classes prevent ReDoS.
  const escapedDouble = new RegExp(`(\\\\{1,16}"[^"\\r\\n\\\\]{0,200}${SENSITIVE_KEY_FRAGMENT}[^"\\r\\n\\\\]{0,200}\\\\{1,16}"\\s*:\\s*)(\\\\{1,16}")((?:[^"\\\\\\r\\n]|\\\\["\\\\/bfnrt])*)(\\\\{1,16}")`, 'gi')
  text = text.replace(escapedDouble, `$1$2${SECRET}$4`)
  const escapedSingle = new RegExp(`(\\\\{1,16}'[^'\\r\\n\\\\]{0,200}${SENSITIVE_KEY_FRAGMENT}[^'\\r\\n\\\\]{0,200}\\\\{1,16}'\\s*:\\s*)(\\\\{1,16}')((?:[^'\\\\\\r\\n]|\\\\['\\\\/bfnrt])*)(\\\\{1,16}')`, 'gi')
  text = text.replace(escapedSingle, `$1$2${SECRET}$4`)

  // Quoted JSON-like key/value fragments (when JSON was truncated/broken),
  // preserving surrounding quotes so values stay syntactically clean.
  text = text.replace(
    new RegExp(`("(?:proxy[-_]?authorization|authorization|cookie|set[-_]?cookie)"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, 'gi'),
    `$1"${SECRET}"`,
  )
  text = text.replace(
    new RegExp(`('(?:proxy[-_]?authorization|authorization|cookie|set[-_]?cookie)'\\s*:\\s*)'(?:\\\\.|[^'\\\\])*'`, 'gi'),
    `$1'${SECRET}'`,
  )
  text = text.replace(
    new RegExp(`("(?:proxy[-_]?authorization|authorization|cookie|set[-_]?cookie)"\\s*:\\s*)\\[(?:\\s*"(?:\\\\.|[^"\\\\])*"\\s*,?)*\\]`, 'gi'),
    `$1"${SECRET}"`,
  )
  text = text.replace(
    new RegExp(`("[^"\\r\\n]{0,200}${SENSITIVE_KEY_FRAGMENT}[^"\\r\\n]{0,200}"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, 'gi'),
    `$1"${SECRET}"`,
  )
  text = text.replace(
    new RegExp(`('[^'\\r\\n]{0,200}${SENSITIVE_KEY_FRAGMENT}[^'\\r\\n]{0,200}'\\s*:\\s*)'(?:\\\\.|[^'\\\\])*'`, 'gi'),
    `$1'${SECRET}'`,
  )
  text = text.replace(
    new RegExp(`("[^"\\r\\n]{0,200}${SENSITIVE_KEY_FRAGMENT}[^"\\r\\n]{0,200}"\\s*:\\s*)\\[(?:\\s*"(?:\\\\.|[^"\\\\])*"\\s*,?)*\\]`, 'gi'),
    `$1"${SECRET}"`,
  )

  // Inline unquoted HTTP headers (not preceded by quotes).
  text = text.replace(
    /((?:^|[\s;])(?:proxy[-_]?authorization|authorization|cookie|set[-_]?cookie)\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gim,
    `$1${SECRET}`,
  )
  text = text.replace(
    new RegExp(`^(?!\\s*["'])(\\s*[A-Za-z0-9_.-]*${SENSITIVE_KEY_FRAGMENT}[A-Za-z0-9_.-]*\\s*:\\s*).*$`, 'gim'),
    `$1${SECRET}`,
  )

  text = text.replace(/([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password|passwd|auth|code|credential)=)[^&#\s"']+/gi, `$1${SECRET}`)
  text = text.replace(
    /\b(?!(?:credentialKeysPassed|credentialKeyCount)\b)[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIAL|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s]+)/gim,
    (match) => {
      const equals = match.indexOf('=')
      return match.slice(0, equals + 1) + SECRET
    },
  )
  // Unquoted key=value / key: value pairs; preserve quotes on already-quoted values.
  text = text.replace(
    new RegExp(`((?!(?:credentialKeysPassed|credentialKeyCount)\\b)[A-Za-z0-9_.-]*${SENSITIVE_KEY_FRAGMENT}[A-Za-z0-9_.-]*\\s*[:=]\\s*)(?!["'])(?=[^\\s,}\\]]+)[^"'\\r\\n,}\\s]+`, 'gi'),
    `$1${SECRET}`,
  )
  text = text.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${SECRET}`)
  return restoreSafeValues(restoreEmbeddedJson(text))
}

function sanitizeEmbeddedJson(input: string, secrets: readonly string[], depth: number): { text: string; placeholders: string[] } {
  const placeholders: string[] = []
  let output = ''
  let cursor = 0
  let index = 0
  while (index < input.length) {
    const char = input[index]
    if ((char !== '{' && char !== '[') || index < cursor) {
      index += 1
      continue
    }
    let nesting = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let probe = index; probe < input.length; probe += 1) {
      const current = input[probe]
      if (inString) {
        if (escaped) escaped = false
        else if (current === '\\') escaped = true
        else if (current === '"') inString = false
        continue
      }
      if (current === '"') inString = true
      else if (current === '{' || current === '[') nesting += 1
      else if (current === '}' || current === ']') {
        nesting -= 1
        if (nesting === 0) { end = probe; break }
      }
    }
    if (end < 0) {
      index += 1
      continue
    }
    const candidate = input.slice(index, end + 1)
    let parsed: unknown
    let isJson = false
    try {
      parsed = JSON.parse(candidate)
      isJson = parsed !== null && typeof parsed === 'object'
    } catch {
      isJson = false
    }
    if (isJson) {
      const sanitized = sanitizeParsed(parsed, secrets, depth + 1)
      const placeholderIndex = placeholders.push(JSON.stringify(sanitized)) - 1
      output += input.slice(cursor, index) + `__DSH_SANITIZED_JSON_${placeholderIndex}__`
      cursor = end + 1
      index = end + 1
      continue
    }
    index += 1
  }
  return { text: output + input.slice(cursor), placeholders }
}

function sanitizeStringValue(value: string, secrets: readonly string[], depth: number): string {
  checkLimits(value, depth)
  const trimmed = value.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    let parsed: unknown
    let isJson = false
    try {
      parsed = JSON.parse(trimmed)
      isJson = parsed !== null && typeof parsed === 'object'
    } catch {
      isJson = false
    }
    if (isJson) {
      return JSON.stringify(sanitizeParsed(parsed, secrets, depth + 1))
    }
  }
  return sanitizePlainText(value, secrets, depth)
}

function sanitizeParsed(value: unknown, secrets: readonly string[], depth: number): unknown {
  if (depth > MAX_SANITIZE_DEPTH) throw new SanitizationLimitError('nested evidence structure exceeds the safe sanitization depth limit')
  if (typeof value === 'string') return sanitizeStringValue(value, secrets, depth)
  if (Array.isArray(value)) return value.map((item) => sanitizeParsed(item, secrets, depth + 1))
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      if (key === 'credentialKeysPassed') {
        result[key] = typeof item === 'boolean' ? item : SECRET
      } else if (key === 'credentialKeyCount') {
        result[key] = typeof item === 'number' && Number.isInteger(item) && item >= 0 ? item : SECRET
      } else if (key === 'credentialKeys') {
        result[key] = Array.isArray(item) && item.every(isSafeEnvName) ? [...item] : SECRET
      } else if (sensitiveKey(key)) {
        result[key] = SECRET
      } else {
        result[key] = sanitizeParsed(item, secrets, depth + 1)
      }
    }
    return result
  }
  return value
}

export function sanitizeText(input: string, secrets: readonly string[] = []): string {
  const text = String(input ?? '')
  checkLimits(text, 0)
  const trimmed = text.trim()
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    let parsed: unknown
    let isJson = false
    try {
      parsed = JSON.parse(trimmed)
      isJson = parsed !== null && typeof parsed === 'object'
    } catch {
      isJson = false
    }
    if (isJson) {
      const start = text.indexOf(trimmed)
      const leading = text.slice(0, start)
      const trailing = text.slice(start + trimmed.length)
      return leading + JSON.stringify(sanitizeParsed(parsed, secrets, 0)) + trailing
    }
  }
  return sanitizePlainText(text, secrets, 0)
}

export function sanitizeValue(value: unknown, secrets: readonly string[] = []): unknown {
  return sanitizeParsed(value, secrets, 0)
}

function scanParsed(value: unknown, depth: number, findings: Set<string>): void {
  if (depth > MAX_SANITIZE_DEPTH) {
    throw new SanitizationLimitError('nested content exceeds the safe residual-scan depth limit')
  }
  if (typeof value === 'string') {
    checkLimits(value, depth)
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      let parsed: unknown
      let isJson = false
      try {
        parsed = JSON.parse(trimmed)
        isJson = parsed !== null && typeof parsed === 'object'
      } catch {
        isJson = false
      }
      if (isJson) {
        scanParsed(parsed, depth + 1, findings)
        return
      }
    }
    scanPlainText(value, findings)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) scanParsed(item, depth + 1, findings)
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'credentialKeysPassed') {
        if (typeof item !== 'boolean') findings.add('invalid credentialKeysPassed type')
      } else if (key === 'credentialKeyCount') {
        if (typeof item !== 'number' || !Number.isInteger(item) || item < 0) findings.add('invalid credentialKeyCount type')
      } else if (key === 'credentialKeys') {
        if (!Array.isArray(item) || !item.every(isSafeEnvName)) findings.add('unsafe credentialKeys list')
      } else if (sensitiveKey(key)) {
        const redacted = item === SECRET || (Array.isArray(item) && item.length === 0)
        if (!redacted) findings.add('unredacted sensitive JSON field')
      } else {
        scanParsed(item, depth + 1, findings)
      }
    }
  }
}

function scanPlainText(text: string, findings: Set<string>): void {
  if (text.length > MAX_SANITIZE_INPUT) {
    findings.add('content exceeds the safe residual-scan input limit')
    return
  }
  const value = text
  if (/\b(?:Bearer|Basic)\s+(?!\[REDACTED\]|\s*$)[A-Za-z0-9._~+/=-]+/i.test(value)) findings.add('unredacted Bearer/Basic credential')
  const fieldPattern = /(?:^|[\s{,;])["']?(proxy[-_]?authorization|authorization|cookie|set[-_]?cookie)["']?\s*[:=]\s*(.+)$/gim
  for (const match of value.matchAll(fieldPattern)) {
    const fieldValue = (match[2] ?? '').trim()
    if (fieldValue !== '' && !/^["']?\[REDACTED\]["']?/.test(fieldValue)) {
      findings.add('unredacted Authorization/Cookie field')
      break
    }
  }
  const jsonField = new RegExp(`"[^"\\r\\n]{0,200}${SENSITIVE_KEY_FRAGMENT}[^"\\r\\n]{0,200}"\\s*:\\s*"(?!\\[REDACTED\\]")(?:\\\\.|[^"\\\\])*"`, 'i')
  if (jsonField.test(value)) findings.add('unredacted sensitive JSON field')
  const escapedField = new RegExp(`\\\\{1,16}"[^"\\r\\n\\\\]{0,200}${SENSITIVE_KEY_FRAGMENT}[^"\\r\\n\\\\]{0,200}\\\\{1,16}"\\s*:\\s*\\\\{1,16}"(?!\\[REDACTED\\])`, 'i')
  if (escapedField.test(value)) findings.add('unredacted escaped sensitive field')
  if (/(?:[?&](?:token|access_token|refresh_token|api_key|apikey|secret|password|passwd|credential)=)(?!\[REDACTED\])[^&#\s"']+/i.test(value)) {
    findings.add('unredacted credential query parameter')
  }
  if (/\b(?!(?:credentialKeysPassed|credentialKeyCount)\b)[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIAL|ACCESS_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*(?!\[REDACTED\])[^\s]+/i.test(value)) {
    findings.add('unredacted credential assignment')
  }
  // Inspect balanced JSON segments inside arbitrary log text.
  let index = 0
  while (index < value.length) {
    const char = value[index]
    if (char !== '{' && char !== '[') { index += 1; continue }
    let nesting = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let probe = index; probe < value.length; probe += 1) {
      const current = value[probe]
      if (inString) {
        if (escaped) escaped = false
        else if (current === '\\') escaped = true
        else if (current === '"') inString = false
        continue
      }
      if (current === '"') inString = true
      else if (current === '{' || current === '[') nesting += 1
      else if (current === '}' || current === ']') {
        nesting -= 1
        if (nesting === 0) { end = probe; break }
      }
    }
    if (end < 0) { index += 1; continue }
    let parsed: unknown
    let isJson = false
    try {
      parsed = JSON.parse(value.slice(index, end + 1))
      isJson = parsed !== null && typeof parsed === 'object'
    } catch {
      isJson = false
    }
    if (isJson) {
      scanParsed(parsed, 1, findings)
      index = end + 1
    } else {
      index += 1
    }
  }
}

export function findResidualSecrets(text: string): string[] {
  const findings = new Set<string>()
  const value = String(text ?? '')
  try {
    if (value.length > MAX_SANITIZE_INPUT) {
      findings.add('content exceeds the safe residual-scan input limit')
      return [...findings]
    }
    const trimmed = value.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      let parsed: unknown
      let isJson = false
      try {
        parsed = JSON.parse(trimmed)
        isJson = parsed !== null && typeof parsed === 'object'
      } catch {
        isJson = false
      }
      if (isJson) {
        scanParsed(parsed, 1, findings)
        return [...findings]
      }
    }
    scanPlainText(value, findings)
  } catch (error) {
    if (error instanceof SanitizationLimitError) findings.add('content exceeds safe residual-scan limits')
    else findings.add('content could not be safely analyzed')
  }
  return [...findings]
}

export function assertNoResidualSecrets(text: string, label = 'evidence content'): void {
  const findings = findResidualSecrets(text)
  if (findings.length > 0) {
    throw new Error(`${label} contains content that could not be safely redacted: ${findings.join('; ')}`)
  }
}
