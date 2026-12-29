import fs from 'node:fs'
import path from 'node:path'

import { sanitizeText } from './sanitize.ts'

export interface HostLogObservation {
  label: string
  at: string
  pid: number
  port: number
  elapsedMs: number
  output: string
}

/**
 * Append-only view of sanitized host stdout/stderr across startup, the
 * stability window and shutdown. Every observation keeps its timestamp, PID
 * and port even when the same process is observed repeatedly.
 */
export class HostLogCollector {
  readonly pid: number
  readonly port: number
  readonly startedAtMs: number
  readonly observations: HostLogObservation[] = []

  constructor(options: { pid: number; port: number; startedAt?: string }) {
    this.pid = options.pid
    this.port = options.port
    this.startedAtMs = options.startedAt ? Date.parse(options.startedAt) : Date.now()
  }

  observe(label: string, output: string): HostLogObservation {
    const observation: HostLogObservation = {
      label,
      at: new Date().toISOString(),
      pid: this.pid,
      port: this.port,
      elapsedMs: Math.max(0, Date.now() - this.startedAtMs),
      output: sanitizeText(String(output ?? '')),
    }
    this.observations.push(observation)
    return observation
  }

  render(): string {
    const lines: string[] = [
      'startupLogSchema=1',
      `pid=${this.pid}`,
      `port=${this.port}`,
      `startedAt=${new Date(this.startedAtMs).toISOString()}`,
    ]
    for (const item of this.observations) {
      lines.push(
        `--- observation=${item.label} at=${item.at} elapsedMs=${item.elapsedMs} pid=${item.pid} port=${item.port} ---`,
        item.output.replace(/\r\n/g, '\n').replace(/\s+$/, ''),
        `--- end observation=${item.label} ---`,
      )
    }
    return lines.join('\n') + '\n'
  }

  write(file: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, this.render(), 'utf8')
  }
}

export interface HostLogAnalysis {
  ok: boolean
  pluginErrors: string[]
  sweepFailures: string[]
  hostErrors: string[]
  unrelatedWarnings: string[]
  failures: string[]
}

const PLUGIN_HINT = /(?:session-tidy|会话清扫)/i
const SWEEP_FAILURE = /(?:trash sweep failed|trash sweep incomplete|最近一次自动清退(?:已暂停|未完成|出错|因另一进程)|自动清退已暂停)/i
const PLUGIN_FAILURE = /(?:\b(?:error|failed|failure|incomplete|unavailable|exception|cannot find module|failed to load|load error)\b)/i
const HOST_ERROR = /(?:^|\s)(?:Uncaught|UnhandledPromiseRejection|Unhandled rejection|FATAL|TypeError:|ReferenceError:|SyntaxError:|RangeError:)/i
const WARNING = /(?:\bwarn(?:ing)?\b|ExperimentalWarning|DeprecationWarning)/i

/**
 * Classify delayed host output. Only plugin-related failures, explicit sweep
 * failures and real host errors fail the observation; unrelated host warnings
 * and informational plugin messages are retained without being misclassified.
 */
export function analyzeHostOutput(text: string): HostLogAnalysis {
  const pluginErrors: string[] = []
  const sweepFailures: string[] = []
  const hostErrors: string[] = []
  const unrelatedWarnings: string[] = []
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('startupLogSchema=') || /^(?:pid|port|startedAt)=/.test(line)) continue
    if (/^--- (?:observation|end observation)=/.test(line)) continue
    if (PLUGIN_HINT.test(line)) {
      if (SWEEP_FAILURE.test(line)) {
        sweepFailures.push(line)
        pluginErrors.push(line)
      } else if (PLUGIN_FAILURE.test(line)) {
        pluginErrors.push(line)
      } else if (HOST_ERROR.test(line)) {
        hostErrors.push(line)
      }
      continue
    }
    if (HOST_ERROR.test(line)) {
      hostErrors.push(line)
    } else if (WARNING.test(line)) {
      unrelatedWarnings.push(line)
    }
  }
  const failures = [
    ...sweepFailures.map((line) => `delayed sweep failure: ${line}`),
    ...pluginErrors.filter((line) => !sweepFailures.includes(line)).map((line) => `plugin host error: ${line}`),
    ...hostErrors.map((line) => `host runtime error: ${line}`),
  ]
  return {
    ok: failures.length === 0,
    pluginErrors: [...new Set(pluginErrors)],
    sweepFailures: [...new Set(sweepFailures)],
    hostErrors: [...new Set(hostErrors)],
    unrelatedWarnings: [...new Set(unrelatedWarnings)],
    failures: [...new Set(failures)],
  }
}
