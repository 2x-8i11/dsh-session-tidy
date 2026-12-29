import net from 'node:net'

export interface CleanupStep {
  name: string
  run: () => Promise<void> | void
}

export interface CleanupSummary {
  failures: string[]
  errors: Array<{ name: string; message: string }>
}

/** Run every independent cleanup operation even when an earlier one throws. */
export async function runCleanupSteps(steps: readonly CleanupStep[]): Promise<CleanupSummary> {
  const errors: Array<{ name: string; message: string }> = []
  for (const step of steps) {
    try {
      await step.run()
    } catch (error) {
      errors.push({ name: step.name, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return {
    errors,
    failures: errors.map((item) => `${item.name}: ${item.message}`),
  }
}

export interface FirstBrowserCloseResult {
  browserClosed: boolean
  tempDirsRemaining: readonly string[]
  errors?: readonly string[]
  tempCleanupErrors?: readonly string[]
}

export interface FirstStopResult {
  exited: boolean
  stillAlive?: boolean
  wasAlive?: boolean
  exitCode?: number | null
  signal?: string | null
  error?: string
}

export interface ColdStartPreconditions {
  firstBrowserClose: FirstBrowserCloseResult
  firstStop: FirstStopResult
  firstStopPortClosed: boolean
  firstPidAlive: boolean
  firstRegistryEmpty: boolean
}

export interface ColdStartDecision {
  ok: boolean
  failures: string[]
  exitCode: 0 | 1
}

/**
 * All first-instance shutdown facts are mandatory before mutating the
 * synthetic fixture or reusing the isolated profile for a cold start.
 */
export function evaluateColdStartPreconditions(input: ColdStartPreconditions): ColdStartDecision {
  const failures: string[] = []
  if (!input.firstStop.exited || input.firstStop.stillAlive === true || input.firstPidAlive) {
    failures.push(`first DSH process has not been confirmed exited (exited=${String(input.firstStop.exited)}, stillAlive=${String(input.firstStop.stillAlive ?? input.firstPidAlive)}, pidAlive=${String(input.firstPidAlive)})`)
  }
  if (input.firstStop.error) failures.push(`first DSH stop reported an error: ${input.firstStop.error}`)
  if (!input.firstStopPortClosed) failures.push('first DSH listening port is still open or release was not confirmed; cold start is blocked without terminating any unknown process')
  if (!input.firstBrowserClose.browserClosed) failures.push('first Chromium browser process was not confirmed exited')
  if ((input.firstBrowserClose.tempDirsRemaining.length ?? 0) > 0) {
    failures.push(`first Chromium temporary profile directories remain: ${input.firstBrowserClose.tempDirsRemaining.join(', ')}`)
  }
  for (const message of [...(input.firstBrowserClose.errors ?? []), ...(input.firstBrowserClose.tempCleanupErrors ?? [])]) {
    failures.push(`first browser cleanup error: ${message}`)
  }
  if (!input.firstRegistryEmpty) failures.push('first-instance process registry still contains registered processes')
  return { ok: failures.length === 0, failures, exitCode: failures.length === 0 ? 0 : 1 }
}

export interface ColdStartHandoffResult {
  preconditions: ColdStartDecision
  ok: boolean
  failures: string[]
  exitCode: 0 | 1
  syntheticWrites: number
  coldStarts: number
  error?: unknown
}

/**
 * The single handoff path from first-instance shutdown to cold start. When
 * any precondition fails, neither fixture mutation nor a second instance
 * start callback is invoked, and the returned exit code is non-zero.
 */
export async function performColdStartHandoff(input: ColdStartPreconditions & {
  createSynthetic: () => Promise<void> | void
  startCold: () => Promise<void> | void
}): Promise<ColdStartHandoffResult> {
  const preconditions = evaluateColdStartPreconditions(input)
  if (!preconditions.ok) {
    return {
      preconditions,
      ok: false,
      failures: preconditions.failures,
      exitCode: 1,
      syntheticWrites: 0,
      coldStarts: 0,
    }
  }
  let syntheticWrites = 0
  let coldStarts = 0
  try {
    await input.createSynthetic()
    syntheticWrites += 1
    await input.startCold()
    coldStarts += 1
    return { preconditions, ok: true, failures: [], exitCode: 0, syntheticWrites, coldStarts }
  } catch (error) {
    return {
      preconditions,
      ok: false,
      failures: [error instanceof Error ? error.message : String(error)],
      exitCode: 1,
      syntheticWrites,
      coldStarts,
      error,
    }
  }
}

export function isLoopbackPortOpen(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(700)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function waitForLoopbackPortClosed(port: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!await isLoopbackPortOpen(port)) return true
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return !await isLoopbackPortOpen(port)
}
