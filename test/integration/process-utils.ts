import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const MAX_OUTPUT_BYTES = 16 * 1024 * 1024

export interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  label?: string
  onSpawn?: (pid: number) => void
  allowNonZero?: boolean
  shell?: boolean
  graceMs?: number
}

export interface ProcessResult {
  pid: number
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
}

export class ProcessError extends Error {
  readonly pid: number
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut = false

  constructor(message: string, result: ProcessResult) {
    super(message)
    this.name = 'ProcessError'
    this.pid = result.pid
    this.exitCode = result.exitCode
    this.signal = result.signal
    this.stdout = result.stdout
    this.stderr = result.stderr
  }
}

export class ProcessTimeoutError extends Error {
  readonly pid: number
  readonly timedOut = true
  readonly stdout: string
  readonly stderr: string

  constructor(message: string, result: Pick<ProcessResult, 'pid' | 'stdout' | 'stderr'>) {
    super(message)
    this.name = 'ProcessTimeoutError'
    this.pid = result.pid
    this.stdout = result.stdout
    this.stderr = result.stderr
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', () => finish(true))
  })
}

/**
 * Terminate only the child process tree created by this call. Unix children are
 * started as their own process group; Windows uses taskkill with the exact PID.
 */
export async function terminateProcessTree(child: ChildProcess, options: { graceMs?: number } = {}): Promise<void> {
  const pid = child.pid
  if (!pid) return
  const graceMs = options.graceMs ?? 1500
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    await waitForExit(child, graceMs)
    if (isProcessAlive(pid)) {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      await waitForExit(child, 1000)
    }
    return
  }
  const signalGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-pid, signal) } catch { try { child.kill(signal) } catch { /* already gone */ } }
  }
  signalGroup('SIGTERM')
  if (await waitForExit(child, graceMs)) return
  signalGroup('SIGKILL')
  await waitForExit(child, 1000)
}

export async function runProcess(command: string, args: readonly string[], options: RunOptions = {}): Promise<ProcessResult> {
  const started = Date.now()
  const label = options.label ?? command
  const timeoutMs = options.timeoutMs ?? 120_000
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    shell: options.shell === true,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  })
  const pid = child.pid
  if (!pid) throw new Error(`${label} failed to spawn a child process`)
  options.onSpawn?.(pid)
  let stdout = ''
  let stderr = ''
  let timedOut = false
  const append = (current: string, chunk: Buffer): string => {
    if (current.length >= MAX_OUTPUT_BYTES) return current
    return (current + chunk.toString('utf8')).slice(0, MAX_OUTPUT_BYTES)
  }
  child.stdout?.on('data', (chunk: Buffer) => { stdout = append(stdout, chunk) })
  child.stderr?.on('data', (chunk: Buffer) => { stderr = append(stderr, chunk) })
  let timer: NodeJS.Timeout | undefined
  const result = await new Promise<ProcessResult>((resolve, reject) => {
    let closed = false
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (closed) return
      closed = true
      if (timer) clearTimeout(timer)
      const value: ProcessResult = { pid, exitCode, signal, stdout, stderr, durationMs: Date.now() - started, timedOut }
      if (timedOut) {
        reject(new ProcessTimeoutError(`${label} timed out after ${timeoutMs}ms (pid ${pid})`, value))
      } else if (exitCode !== 0 && options.allowNonZero !== true) {
        reject(new ProcessError(`${label} exited with code ${exitCode}${signal ? ' signal ' + signal : ''}`, value))
      } else {
        resolve(value)
      }
    }
    child.once('error', (error) => {
      if (closed) return
      closed = true
      if (timer) clearTimeout(timer)
      reject(error)
    })
    child.once('close', (exitCode, signal) => finish(exitCode, signal))
    timer = setTimeout(() => {
      timedOut = true
      void terminateProcessTree(child, { graceMs: Math.min(options.graceMs ?? 1000, Math.max(250, timeoutMs)) })
        .catch(() => { /* the close event still settles the promise */ })
    }, timeoutMs)
  })
  return result
}

export function findNpmCli(): string | undefined {
  const candidates: Array<string | undefined> = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    '/usr/local/lib/node_modules/npm/bin/npm-cli.js',
    '/usr/lib/node_modules/npm/bin/npm-cli.js',
  ]
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return undefined
}

export function npmInvocation(args: readonly string[]): { command: string; args: string[]; shell?: boolean } {
  const cli = findNpmCli()
  if (cli) return { command: process.execPath, args: [cli, ...args] }
  if (process.platform === 'win32') return { command: 'npm.cmd', args: [...args], shell: true }
  return { command: 'npm', args: [...args] }
}

export async function runNpm(args: readonly string[], options: RunOptions = {}): Promise<ProcessResult> {
  const invocation = npmInvocation(args)
  return runProcess(invocation.command, invocation.args, { ...options, shell: invocation.shell })
}

export class ProcessRegistry {
  readonly instanceId: string
  private readonly processes = new Map<number, { label: string; token: string }>()

  constructor(instanceId: string) {
    this.instanceId = instanceId
  }

  register(pid: number, label: string): void {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('Cannot register an invalid PID: ' + pid)
    if (this.processes.has(pid)) throw new Error(`PID ${pid} is already registered in this instance`)
    this.processes.set(pid, { label, token: this.instanceId + ':' + label })
  }

  isOwned(pid: number): boolean {
    return this.processes.has(pid)
  }

  /**
   * Release only after exit is confirmed. Callers may pass confirmedExited
   * after observing the child exit, but a live PID is never forgotten.
   */
  release(pid: number, options: { confirmedExited?: boolean } = {}): boolean {
    if (!this.processes.has(pid)) return false
    if (options.confirmedExited !== true && isProcessAlive(pid)) return false
    if (isProcessAlive(pid)) return false
    return this.processes.delete(pid)
  }

  get size(): number {
    return this.processes.size
  }

  list(): Array<{ pid: number; label: string }> {
    return [...this.processes.entries()].map(([pid, entry]) => ({ pid, label: entry.label }))
  }

  async terminateAll(terminator: (pid: number, label: string) => Promise<boolean> | boolean): Promise<number[]> {
    const terminated: number[] = []
    for (const [pid, entry] of [...this.processes.entries()]) {
      try {
        const done = await terminator(pid, entry.label)
        if (done && !isProcessAlive(pid)) {
          this.processes.delete(pid)
          terminated.push(pid)
        }
      } catch {
        // A failed cleanup stays registered for the caller to report; never
        // widen the target set to process names or unrelated PIDs.
      }
    }
    return terminated
  }
}
