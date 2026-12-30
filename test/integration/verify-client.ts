export interface BrowserDiagnostic {
  kind: 'console' | 'pageerror' | 'requestfailed'
  type?: string
  text: string
  url?: string
  method?: string
  resourceType?: string
}

import type { Page, Request, Response } from 'playwright'

import { sanitizeText } from './sanitize.ts'

function isErrorDiagnostic(diagnostic: BrowserDiagnostic): boolean {
  if (diagnostic.kind === 'pageerror') return true
  if (diagnostic.kind === 'requestfailed') return true
  return diagnostic.kind === 'console' && (diagnostic.type === 'error' || diagnostic.type === 'assert')
}

/**
 * Keep host warnings out of the plugin verdict while surfacing any browser
 * error whose stack, text or resource URL identifies the candidate plugin.
 */
export function findPluginRuntimeErrors(diagnostics: readonly BrowserDiagnostic[], packageName: string): BrowserDiagnostic[] {
  const hints = [
    packageName.toLowerCase(),
    encodeURIComponent(packageName).toLowerCase(),
    'dsh-session-tidy',
    '会话清扫',
  ]
  return diagnostics.filter((diagnostic) => {
    if (!isErrorDiagnostic(diagnostic)) return false
    const haystack = `${diagnostic.text}\n${diagnostic.url ?? ''}`.toLowerCase()
    if (haystack.includes('favicon.ico')) return false
    return hints.some((hint) => haystack.includes(hint))
  })
}

export function assertNoPluginRuntimeErrors(diagnostics: readonly BrowserDiagnostic[], packageName: string): void {
  const errors = findPluginRuntimeErrors(diagnostics, packageName)
  if (errors.length > 0) {
    throw new Error('plugin runtime error(s) detected: ' + errors.map((item) => `${item.kind}: ${item.text}`).join(' | '))
  }
}

export interface BundleAudit {
  url: string
  status: number
  bytes: number
  containsModuleId: boolean
  containsLoader: boolean
}

export interface ClientBundleEvidence {
  resources: string[]
  audits: BundleAudit[]
}

/**
 * Inspect the resources actually loaded by the browser and fetch the plugin
 * bundle through the authenticated same-origin browser context. This proves
 * the DSH host served the candidate bundle rather than merely listing it.
 */
export async function collectClientBundleEvidence(page: Page, packageName: string): Promise<ClientBundleEvidence> {
  const resources = await page.evaluate(() => performance.getEntriesByType('resource').map((entry) => entry.name))
  const candidates = [...new Set(resources)]
    .filter((url) => {
      let decoded = url
      try { decoded = decodeURIComponent(url) } catch { /* use raw URL */ }
      if (decoded.includes('/__session-tidy-integration__/')) return false
      return decoded.includes('session-tidy') || decoded.includes('/plugins/') || decoded.includes('client-modules')
    })
    .slice(0, 30)
  const audits = await page.evaluate(async ({ urls, id }) => {
    const result: Array<{ url: string; status: number; bytes: number; containsModuleId: boolean; containsLoader: boolean }> = []
    for (const url of urls) {
      try {
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
        const text = await response.text()
        result.push({
          url,
          status: response.status,
          bytes: text.length,
          containsModuleId: text.includes(id),
          containsLoader: text.includes('__ModuleLoader__'),
        })
      } catch {
        result.push({ url, status: 0, bytes: 0, containsModuleId: false, containsLoader: false })
      }
    }
    return result
  }, { urls: candidates, id: packageName })
  return {
    resources: resources.map((url) => sanitizeText(url)),
    audits: audits.map((item) => ({ ...item, url: sanitizeText(item.url) })),
  }
}

export async function openPluginSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: '账号菜单' }).click()
  await page.getByRole('menuitem', { name: /设置/ }).first().click()
  const nav = page.getByRole('button', { name: '会话清扫', exact: true })
  await nav.first().waitFor({ state: 'visible', timeout: 30_000 })
  await nav.first().click()
  await page.locator('[data-cleanup-settings="ready"]').waitFor({ state: 'visible', timeout: 30_000 })
  await page.locator('[data-cleanup-settings-title]').waitFor({ state: 'visible', timeout: 10_000 })
  const title = (await page.locator('[data-cleanup-settings-title]').innerText()).trim()
  if (title !== '会话清扫') throw new Error(`plugin settings title is ${JSON.stringify(title)}`)
  const switchControl = page.locator('[data-cleanup-switch="autoAnalyze"]')
  if (await switchControl.count() !== 1) throw new Error('plugin settings autoAnalyze switch is missing')
  if (!await page.getByText('配置文件：config.json', { exact: false }).isVisible().catch(() => false)) {
    throw new Error('plugin settings page did not display its isolated config file')
  }
}

export async function setAutoAnalyze(page: Page, enabled: boolean): Promise<{ changed: boolean; before: boolean; after: boolean }> {
  const switchControl = page.locator('[data-cleanup-switch="autoAnalyze"]')
  const before = (await switchControl.getAttribute('aria-checked')) === 'true'
  let changed = false
  if (before !== enabled) {
    await switchControl.click()
    changed = true
    const deadline = Date.now() + 15_000
    let after = before
    while (Date.now() < deadline) {
      after = (await switchControl.getAttribute('aria-checked')) === 'true'
      if (after === enabled && await page.locator('[data-cleanup-saving="autoAnalyze"]').count() === 0) break
      await page.waitForTimeout(150)
    }
  }
  const after = (await switchControl.getAttribute('aria-checked')) === 'true'
  if (after !== enabled) throw new Error(`autoAnalyze switch stayed ${after}, expected ${enabled}`)
  await page.locator('[data-cleanup-saving="autoAnalyze"]').waitFor({ state: 'detached', timeout: 15_000 }).catch(() => {})
  return { changed, before, after }
}

export async function closePluginSettings(page: Page): Promise<void> {
  await page.keyboard.press('Escape')
  const settingsDialog = page.locator('[data-shortcut-modal="settings"]')
  await settingsDialog.waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => {})
  if (await settingsDialog.count() > 0 && await settingsDialog.first().isVisible().catch(() => false)) {
    const close = page.locator('[data-shortcut-modal="settings"] button').last()
    await close.click()
    await settingsDialog.waitFor({ state: 'hidden', timeout: 15_000 })
  }
}

export async function openSyntheticSession(page: Page, sessionId: string): Promise<void> {
  const row = page.locator(`[role="treeitem"][data-row-key*="${sessionId}"]`).first()
  if (await row.count() === 0) throw new Error(`synthetic session row is missing: ${sessionId}`)
  await row.click()
  await page.locator('[data-session-tidy]').first().waitFor({ state: 'visible', timeout: 30_000 })
}

export async function openAnalysisPanel(page: Page): Promise<{ sessionId: string; title: string; bodyText: string; tabs: string[] }> {
  const trigger = page.locator('[data-session-tidy]').first()
  await trigger.waitFor({ state: 'visible', timeout: 30_000 })
  await trigger.click()
  const dialog = page.locator('[role="dialog"][aria-label="会话清扫"]')
  await dialog.waitFor({ state: 'visible', timeout: 30_000 })
  await dialog.locator('[data-cleanup-tabs]').waitFor({ state: 'visible', timeout: 15_000 })
  const sessionNode = dialog.locator('[data-cleanup-session-id]').first()
  const sessionId = (await sessionNode.getAttribute('data-cleanup-session-id')) ?? ''
  if (sessionId === '') throw new Error('analysis panel did not display a session identity')
  const title = (await sessionNode.innerText()).trim()
  const selectedTab = dialog.locator('[role="tab"][aria-selected="true"]').first()
  if ((await selectedTab.innerText()).trim() !== '分析详情') throw new Error('analysis panel did not open on the analysis details tab')
  await Promise.all([
    dialog.getByText('自动分析已关闭', { exact: false }).first().waitFor({ state: 'visible', timeout: 30_000 }),
    dialog.getByRole('button', { name: '分析本会话', exact: true }).first().waitFor({ state: 'visible', timeout: 30_000 }),
  ])
  const bodyText = (await dialog.innerText()).replace(/\s+/g, ' ').trim()
  if (!bodyText.includes('自动分析已关闭') || !bodyText.includes('分析本会话')) {
    throw new Error('analysis panel did not render the disabled auto-analysis empty state')
  }
  if (await dialog.locator('[data-cleanup-panel="failed"]').count() > 0) throw new Error('analysis panel entered a failed state')
  const tabs = await dialog.locator('[role="tab"]').allInnerTexts()
  return { sessionId, title, bodyText: bodyText.slice(0, 1200), tabs: tabs.map((item) => item.trim()) }
}

export async function verifyTrashEmptyState(page: Page): Promise<{ text: string }> {
  const dialog = page.locator(TRASH_DIALOG_SELECTOR)
  const tab = dialog.getByRole('tab', { name: '回收站', exact: true })
  await tab.click()
  await waitForTrashReady(page)
  const empty = dialog.locator('[data-cleanup-trash-empty]')
  await empty.waitFor({ state: 'visible', timeout: 30_000 })
  const text = (await empty.innerText()).trim()
  if (text !== '回收站里没有可恢复的批次。') throw new Error(`unexpected trash empty state: ${text}`)
  if (await dialog.locator('[data-cleanup-trash-error]').count() > 0) throw new Error('trash tab displayed an error state')
  if (await dialog.locator('[data-cleanup-trash-batch]').count() > 0) throw new Error('trash tab still lists a batch')
  return { text }
}

const TRASH_DIALOG_SELECTOR = '[role="dialog"][aria-label="会话清扫"]'
const TRASH_DELETE_PATH = '/plugins/dsh-session-tidy/trash-delete'

function trashDialog(page: Page) {
  return page.locator(TRASH_DIALOG_SELECTOR)
}

function attrValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function formatExpectedBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return (unit === 0 ? String(value) : value.toFixed(1)) + ' ' + (units[unit] ?? 'B')
}

function sortedPaths(paths: readonly string[]): string[] {
  return [...paths].sort()
}

function samePaths(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

async function waitForTrashReady(page: Page): Promise<void> {
  const dialog = trashDialog(page)
  await dialog.locator('[data-cleanup-trash-view]').waitFor({ state: 'visible', timeout: 30_000 })
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const error = dialog.locator('[data-cleanup-trash-error]')
    if (await error.count() > 0) {
      throw new Error('trash tab displayed an error state: ' + (await error.first().innerText()).trim())
    }
    if (await dialog.locator('[data-cleanup-trash-loading]').count() === 0) {
      if (await dialog.locator('[data-cleanup-trash-batch], [data-cleanup-trash-empty]').count() > 0) return
    }
    await page.waitForTimeout(100)
  }
  throw new Error('trash tab did not become ready')
}

export async function openSyntheticSessionTrash(page: Page, sessionId: string): Promise<void> {
  await openSyntheticSession(page, sessionId)
  await openAnalysisPanel(page)
  const dialog = trashDialog(page)
  const tab = dialog.getByRole('tab', { name: '回收站', exact: true })
  await tab.click()
  await waitForTrashReady(page)
}

export async function readTrashBatchUi(
  page: Page,
  batchId: string,
  expectedPaths?: readonly string[],
): Promise<{ headerText: string; filePaths: string[] }> {
  const deadline = Date.now() + 30_000
  let detail = `trash batch ${batchId} is not listed`
  while (Date.now() < deadline) {
    const dialog = trashDialog(page)
    const error = dialog.locator('[data-cleanup-trash-error]')
    if (await error.count() > 0) {
      throw new Error('trash tab displayed an error state: ' + (await error.first().innerText()).trim())
    }
    const batch = dialog.locator(`[data-cleanup-trash-batch="${attrValue(batchId)}"]`)
    if (await batch.count() === 1) {
      const toggle = batch.locator(`[data-cleanup-trash-toggle="${attrValue(batchId)}"]`)
      if (await toggle.getAttribute('aria-expanded') !== 'true') {
        await toggle.click().catch(() => {})
        await page.waitForTimeout(100)
        continue
      }
      const filePaths = (await batch.locator('[data-cleanup-trash-file]').evaluateAll((nodes) =>
        nodes.map((node) => node.getAttribute('data-cleanup-trash-file') ?? ''))).sort()
      if (!expectedPaths || samePaths(filePaths, sortedPaths(expectedPaths))) {
        const headerText = (await toggle.innerText()).replace(/\s+/g, ' ').trim()
        return { headerText, filePaths }
      }
      detail = `trash batch ${batchId} files are ${JSON.stringify(filePaths)}, expected ${JSON.stringify(sortedPaths(expectedPaths))}`
    }
    await page.waitForTimeout(150)
  }
  throw new Error(detail)
}

export async function selectTrashFile(page: Page, batchId: string, path: string): Promise<{ selectionText: string }> {
  const dialog = trashDialog(page)
  const batch = dialog.locator(`[data-cleanup-trash-batch="${attrValue(batchId)}"]`)
  await batch.waitFor({ state: 'visible', timeout: 30_000 })
  const toggle = batch.locator(`[data-cleanup-trash-toggle="${attrValue(batchId)}"]`)
  if (await toggle.getAttribute('aria-expanded') !== 'true') {
    await toggle.click()
    await batch.locator('[data-cleanup-trash-file]').first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {})
  }
  const row = batch.locator(`[data-cleanup-trash-file="${attrValue(path)}"]`)
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  const checkbox = row.locator('input[type="checkbox"]')
  if (!await checkbox.isChecked()) await checkbox.check()
  const deadline = Date.now() + 15_000
  let selectionText = ''
  while (Date.now() < deadline) {
    if (await checkbox.isChecked()) {
      selectionText = (await dialog.locator('[data-cleanup-trash-selection]').innerText()).replace(/\s+/g, ' ').trim()
      if (selectionText.startsWith('已选 1 个')) return { selectionText }
    }
    await page.waitForTimeout(100)
  }
  throw new Error(`trash file ${path} was not selected (selection=${JSON.stringify(selectionText)})`)
}

export async function selectAllTrashBatchFiles(
  page: Page,
  batchId: string,
  expectedCount: number,
): Promise<{ selectionText: string; selectedCount: number }> {
  const dialog = trashDialog(page)
  const checkbox = dialog.locator(`[data-cleanup-trash-select-batch="${attrValue(batchId)}"]`)
  await checkbox.waitFor({ state: 'visible', timeout: 30_000 })
  if (await checkbox.isDisabled()) throw new Error('select-all checkbox for the trash batch is disabled')
  if (!await checkbox.isChecked()) await checkbox.check()
  const deadline = Date.now() + 15_000
  let selectionText = ''
  while (Date.now() < deadline) {
    const checked = await checkbox.isChecked()
    selectionText = (await dialog.locator('[data-cleanup-trash-selection]').innerText()).replace(/\s+/g, ' ').trim()
    if (checked && selectionText.startsWith(`已选 ${expectedCount} 个`)) {
      return { selectionText, selectedCount: expectedCount }
    }
    await page.waitForTimeout(100)
  }
  throw new Error(`trash batch ${batchId} was not fully selected (selection=${JSON.stringify(selectionText)})`)
}

export async function openTrashDeleteDialog(
  page: Page,
  expected: { count: number; root: string; createdAt: string; bytes: number },
): Promise<void> {
  const dialog = trashDialog(page)
  const button = dialog.locator('[data-cleanup-trash-delete]')
  await button.waitFor({ state: 'visible', timeout: 15_000 })
  if (await button.isDisabled()) throw new Error('permanent delete button is disabled')
  await button.click()
  const confirmDialog = page.locator('[data-cleanup-delete-dialog]')
  await confirmDialog.waitFor({ state: 'visible', timeout: 15_000 })
  const summary = (await confirmDialog.locator('[data-cleanup-delete-summary]').innerText()).replace(/\s+/g, ' ').trim()
  const root = (await confirmDialog.locator('[data-cleanup-delete-root]').innerText()).trim()
  const expectedSummary = `永久删除 ${expected.count} 个文件（${formatExpectedBytes(expected.bytes)}）`
  if (summary !== expectedSummary) {
    throw new Error(`unexpected delete confirmation summary: ${summary}`)
  }
  if (root !== expected.root) throw new Error('delete confirmation root does not match the batch workspace')
  const bodyText = (await confirmDialog.innerText()).replace(/\s+/g, ' ').trim()
  for (const warning of ['永久删除后不可恢复', '工作区中的原文件不受影响', '取消不会删除任何文件。']) {
    if (!bodyText.includes(warning)) throw new Error(`delete confirmation warning is missing: ${warning}`)
  }
  const timeLocator = confirmDialog.locator('[data-cleanup-delete-time]')
  const time = (await timeLocator.innerText()).trim()
  const expectedTime = await timeLocator.evaluate((node, iso) => new Date(Date.parse(iso)).toLocaleString('zh-CN', { hour12: false }), expected.createdAt)
  if (time === '' || time !== expectedTime) throw new Error(`delete confirmation batch time is ${JSON.stringify(time)}, expected ${JSON.stringify(expectedTime)}`)
  const cancel = confirmDialog.locator('[data-cleanup-delete-cancel]')
  const confirm = confirmDialog.locator('[data-cleanup-delete-confirm]')
  await cancel.waitFor({ state: 'visible', timeout: 10_000 })
  await confirm.waitFor({ state: 'visible', timeout: 10_000 })
  if (await cancel.isDisabled() || await confirm.isDisabled()) throw new Error('delete confirmation buttons are disabled')
  const focusDeadline = Date.now() + 3000
  let cancelFocused = false
  while (Date.now() < focusDeadline) {
    cancelFocused = await cancel.evaluate((node) => document.activeElement === node)
    if (cancelFocused) break
    await page.waitForTimeout(50)
  }
  if (!cancelFocused) throw new Error('delete confirmation did not focus the cancel button by default')
}

export async function cancelTrashDeleteDialog(page: Page): Promise<void> {
  const confirmDialog = page.locator('[data-cleanup-delete-dialog]')
  await confirmDialog.locator('[data-cleanup-delete-cancel]').click()
  await confirmDialog.waitFor({ state: 'hidden', timeout: 15_000 })
}

export async function confirmTrashDeleteDialog(page: Page): Promise<void> {
  const confirmDialog = page.locator('[data-cleanup-delete-dialog]')
  await confirmDialog.locator('[data-cleanup-delete-confirm]').click()
  await confirmDialog.waitFor({ state: 'hidden', timeout: 30_000 })
}

export async function waitForTrashDeleteReceipt(
  page: Page,
  expected: { count: number; paths: readonly string[] },
): Promise<{ message: string }> {
  const dialog = trashDialog(page)
  const deadline = Date.now() + 30_000
  let detail = 'delete receipt did not appear'
  while (Date.now() < deadline) {
    const receipt = dialog.locator('[data-cleanup-trash-receipt]')
    if (await receipt.count() > 0) {
      const node = receipt.first()
      const state = (await node.getAttribute('data-cleanup-trash-receipt')) ?? ''
      const message = (await node.innerText()).replace(/\s+/g, ' ').trim()
      if (['failed', 'partial', 'pending', 'rejected', 'unknown'].includes(state)) {
        throw new Error(`trash delete receipt is ${state}: ${message.slice(0, 500)}`)
      }
      const deletedItems = await node.locator('[data-cleanup-trash-receipt-item="deleted"]').allInnerTexts()
      const failedCount = await node.locator('[data-cleanup-trash-receipt-item="failed"]').count()
      const pendingCount = await node.locator('[data-cleanup-trash-receipt-item="pending"]').count()
      const expectedMessage = `永久删除成功：已确认删除 ${expected.count} 个文件`
      if (state === 'success' && message.includes(expectedMessage)
        && deletedItems.length === expected.count && failedCount === 0 && pendingCount === 0
        && expected.paths.every((item) => deletedItems.some((text) => text.includes(item)))) {
        return { message }
      }
      detail = `unexpected delete receipt: state=${state} message=${message.slice(0, 500)}`
    }
    await page.waitForTimeout(150)
  }
  throw new Error(detail)
}

export async function readTrashSelectionState(
  page: Page,
  batchId: string,
  path: string,
): Promise<{ selectionText: string; checked: boolean }> {
  const dialog = trashDialog(page)
  const batch = dialog.locator(`[data-cleanup-trash-batch="${attrValue(batchId)}"]`)
  const row = batch.locator(`[data-cleanup-trash-file="${attrValue(path)}"]`)
  await row.waitFor({ state: 'visible', timeout: 15_000 })
  const checked = await row.locator('input[type="checkbox"]').isChecked()
  const selectionText = (await dialog.locator('[data-cleanup-trash-selection]').innerText()).replace(/\s+/g, ' ').trim()
  return { selectionText, checked }
}

export interface TrashDeleteExchange {
  url: string
  method: string
  sameOrigin: boolean
  requestBody: unknown
  response?: { status: number; contentType: string; body: unknown }
}

export interface TrashDeleteMonitor {
  readonly requests: TrashDeleteExchange[]
  waitForResponse(count: number, timeoutMs?: number): Promise<TrashDeleteExchange>
  dispose(): void
}

export function monitorTrashDeleteRequests(page: Page, origin: string): TrashDeleteMonitor {
  const expectedOrigin = new URL(origin).origin
  const requests: TrashDeleteExchange[] = []
  const byRequest = new Map<Request, TrashDeleteExchange>()
  const matches = (url: URL, method: string): boolean => method === 'POST' && url.pathname === TRASH_DELETE_PATH
  const onRequest = (request: Request) => {
    if (request.method() !== 'POST') return
    let parsed: URL
    try { parsed = new URL(request.url()) } catch { return }
    if (!matches(parsed, request.method())) return
    let requestBody: unknown = null
    try { requestBody = request.postDataJSON() } catch { requestBody = request.postData() }
    const exchange: TrashDeleteExchange = {
      url: sanitizeText(request.url()),
      method: request.method(),
      sameOrigin: parsed.origin === expectedOrigin,
      requestBody,
    }
    requests.push(exchange)
    byRequest.set(request, exchange)
  }
  const onResponse = (response: Response) => {
    const request = response.request()
    let parsed: URL
    try { parsed = new URL(response.url()) } catch { return }
    if (!matches(parsed, request.method())) return
    const exchange = byRequest.get(request) ?? requests.find((item) => item.response === undefined && item.url === sanitizeText(response.url()))
    if (!exchange) return
    const contentType = response.headers()['content-type'] ?? ''
    void (async () => {
      let body: unknown = null
      try {
        const text = await response.text()
        try { body = JSON.parse(text) } catch { body = text }
      } catch { body = null }
      exchange.response = { status: response.status(), contentType, body }
    })()
  }
  page.on('request', onRequest)
  page.on('response', onResponse)
  const waitForResponse = async (count: number, timeoutMs: number): Promise<TrashDeleteExchange> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (requests.length >= count) {
        const exchange = requests[count - 1]
        if (exchange?.response) return exchange
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`expected ${count} same-origin POST /trash-delete request(s) with response, observed ${requests.length}`)
  }
  return {
    requests,
    waitForResponse: (count, timeoutMs = 30_000) => waitForResponse(count, timeoutMs),
    dispose: () => {
      page.off('request', onRequest)
      page.off('response', onResponse)
    },
  }
}
