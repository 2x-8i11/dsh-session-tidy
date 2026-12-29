export interface BrowserDiagnostic {
  kind: 'console' | 'pageerror' | 'requestfailed'
  type?: string
  text: string
  url?: string
  method?: string
  resourceType?: string
}

import type { Page } from 'playwright'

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
  const bodyText = (await dialog.innerText()).replace(/\s+/g, ' ').trim()
  if (!bodyText.includes('自动分析已关闭') || !bodyText.includes('分析本会话')) {
    throw new Error('analysis panel did not render the disabled auto-analysis empty state')
  }
  if (await dialog.locator('[data-cleanup-panel="failed"]').count() > 0) throw new Error('analysis panel entered a failed state')
  const tabs = await dialog.locator('[role="tab"]').allInnerTexts()
  return { sessionId, title, bodyText: bodyText.slice(0, 1200), tabs: tabs.map((item) => item.trim()) }
}

export async function verifyTrashEmptyState(page: Page): Promise<{ text: string }> {
  const dialog = page.locator('[role="dialog"][aria-label="会话清扫"]')
  const tab = dialog.getByRole('tab', { name: '回收站', exact: true })
  await tab.click()
  const empty = dialog.locator('[data-cleanup-trash-empty]')
  await empty.waitFor({ state: 'visible', timeout: 30_000 })
  const text = (await empty.innerText()).trim()
  if (text !== '回收站里没有可恢复的批次。') throw new Error(`unexpected trash empty state: ${text}`)
  if (await dialog.locator('[data-cleanup-trash-error]').count() > 0) throw new Error('trash tab displayed an error state')
  return { text }
}
