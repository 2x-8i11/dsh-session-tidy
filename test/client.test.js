import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test, { beforeEach } from 'node:test'

// A minimal React that behaves like the real one for the parts this bundle uses:
// hooks keep their position, and a `const` read before its declaration still
// throws exactly as it would in the browser. That is what caught the panel
// regression, so the smoke test runs without a browser.
function createRuntime() {
  let hooks = []
  let index = 0
  let effects = []
  let cleanups = []

  class Component {
    constructor(props) { this.props = props; this.state = {} }
    setState(patch) { this.state = { ...this.state, ...patch } }
  }

  const React = {
    Component,
    createElement(type, props, ...children) {
      const merged = { ...(props || {}) }
      if (children.length > 0) merged.children = children.length === 1 ? children[0] : children
      return { type, props: merged }
    },
    useState(initial) {
      const slot = index++
      if (!(slot in hooks)) hooks[slot] = typeof initial === 'function' ? initial() : initial
      return [hooks[slot], (value) => { hooks[slot] = typeof value === 'function' ? value(hooks[slot]) : value }]
    },
    useEffect(fn) { index++; effects.push(fn) },
    useLayoutEffect(fn) { index++; effects.push(fn) },
    useCallback(fn) { index++; return fn },
    useMemo(fn) { index++; return fn() },
    useRef(value) {
      const slot = index++
      if (!(slot in hooks)) hooks[slot] = { current: value }
      return hooks[slot]
    },
    useSyncExternalStore(_subscribe, getSnapshot) { index++; return getSnapshot() },
  }

  return {
    React,
    render(component, props, options = {}) {
      // `keep: true` re-renders with the hook state left behind by a previous
      // render — the smoke runtime does not re-render by itself when state changes.
      if (!options.keep) { hooks = []; cleanups = [] }
      index = 0
      effects = []
      const tree = component(props)
      return {
        tree,
        // Effects run like React's mount pass; a returned function is the cleanup
        // that `unmount` invokes (the settings page flushes pending edits there).
        flush: () => {
          for (const effect of effects) {
            const cleanup = effect()
            if (typeof cleanup === 'function') cleanups.push(cleanup)
          }
        },
        unmount: () => {
          for (const cleanup of cleanups.splice(0).reverse()) cleanup()
        },
      }
    },
  }
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node === 'object') {
    if (typeof node.type === 'function' || (node.type && node.type.prototype)) return textOf(node.props?.children)
    return textOf(node.props?.children)
  }
  return ''
}

// Load the browser half under a stub module loader.
const runtime = createRuntime()
let moduleFactory = null
let moduleId = null
globalThis.window = {
  __ModuleLoader__: { load(definition) { moduleId = definition.id; moduleFactory = definition.factory } },
  addEventListener() {},
  removeEventListener() {},
}
const source = fs.readFileSync(path.join(process.cwd(), 'dist', 'client.js'), 'utf8')
// The bundle is an ESM file that only calls the stub; evaluating it is enough.
const evaluate = new Function('window', 'globalThis', source + '\n//# sourceURL=client.js')
evaluate(globalThis.window, globalThis)
assert.equal(moduleId, '@2x-8i11/dsh-session-tidy', 'the client bundle registers under @2x-8i11/dsh-session-tidy')
assert.ok(moduleFactory, 'the client bundle registers a module factory')

// The bundle must load with `react` alone now: the header sparkle is an inline
// SVG, so a require of @deepseek-ai/dsh-client-ui-primitives would throw here.
const factory = moduleFactory((name) => {
  if (name === 'react') return runtime.React
  throw new Error('unexpected require: ' + name)
})
assert.equal(typeof factory.apply, 'function')

const slots = new Map()
const ctx = {
  inject(_names, callback) { callback({ remote: { session: { prompt: async () => ({ ok: true }) } } }) },
  slots: {
    inject(name, callback) { callback() },
    register(definition, component) { slots.set(definition.name + ':' + (definition.id ?? definition.key), { definition, component }); return () => {} },
  },
}
factory.apply(ctx)

beforeEach(() => {
  factory.__test.setSettingsTiming()
  factory.__test.resetRetentionMemory()
})

test('the bundle registers the header button, the panel overlay and both settings entries', () => {
  const names = [...slots.keys()]
  assert.ok(names.includes('conversation.session.header.actions:session-tidy'))
  assert.ok(names.includes('shell.overlay:session-tidy'))
  assert.ok(names.includes('settings.section:dsh-session-tidy'))
  assert.ok(names.includes('settings.section.icon:dsh-session-tidy'))
  const bundleSettings = slots.get('plugins.bundle.config:@2x-8i11/dsh-session-tidy')
  assert.deepEqual(bundleSettings?.definition, {
    name: 'plugins.bundle.config',
    key: '@2x-8i11/dsh-session-tidy',
  })
  assert.equal(bundleSettings.component, slots.get('settings.section:dsh-session-tidy').component)
})

/** The overlay is wrapped in the error boundary; render what the boundary shows. */
function renderPanel(sessionId) {
  const overlay = slots.get('shell.overlay:session-tidy').component
  const shell = runtime.render(overlay, { sessionId }).tree
  assert.ok(shell && typeof shell.type === 'function', 'the boundary element is rendered')
  const boundary = new shell.type(shell.props)
  const child = boundary.render()
  assert.ok(child && typeof child.type === 'function', 'the boundary passes the panel through')
  return runtime.render(child.type, child.props).tree
}

test('the panel renders nothing while closed and a titled panel once opened', () => {
  const header = slots.get('conversation.session.header.actions:session-tidy').component

  assert.equal(renderPanel('session-x'), null, 'closed: the overlay renders nothing')

  // The header button is the only entry point; clicking it opens the panel.
  const button = runtime.render(header, { sessionId: 'session-x' }).tree
  assert.equal(typeof button.props.onClick, 'function')
  button.props.onClick()

  const text = textOf(renderPanel('session-x'))
  assert.match(text, /会话清扫/, 'the panel title is on screen')
  assert.match(text, /分析详情/, 'the current tab is named for what it shows, not for which session it is')
  assert.match(text, /全部会话/)
})
function findElement(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate)
      if (hit) return hit
    }
    return null
  }
  if (predicate(node)) return node
  return findElement(node.props && node.props.children, predicate)
}

function jsonResponse(body) {
  return Promise.resolve({ ok: true, status: 200, json: async () => body })
}

function tick(ms = 25) { return new Promise((resolve) => setTimeout(resolve, ms)) }

const settingsPage = () => slots.get('settings.section:dsh-session-tidy').component

function byData(tree, key, value) {
  return findElement(tree, (node) => node.props && node.props[key] === value)
}

function findAll(node, predicate, found = []) {
  if (node === null || node === undefined || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  return findAll(node.props && node.props.children, predicate, found)
}

function switchOf(tree, name) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-switch'] === name)
}

function fieldOf(tree, name) {
  return findElement(tree, (node) => (node.type === 'input' || node.type === 'select') && node.props && node.props['data-cleanup-field'] === name)
}

function radioOf(tree, name) {
  return findElement(tree, (node) => node.type === 'input' && node.props && node.props['data-cleanup-radio'] === name)
}

function rowOf(tree, item) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-setting-row'] === item)
}

function childNodes(node) {
  const value = node && node.props ? node.props.children : undefined
  if (Array.isArray(value)) return value.filter((child) => child !== null && child !== undefined && child !== false)
  return value === undefined || value === null ? [] : [value]
}

function groupOf(tree, title) {
  return findElement(tree, (node) => {
    if (!node.props || !Array.isArray(node.props.children) || !node.props.style || node.props.style.flexDirection !== 'column') return false
    const kids = childNodes(node)
    return kids.length > 0 && textOf(kids[0]) === title
  })
}

function noticeItems(tree) {
  return findAll(tree, (node) => node.props && node.props['data-cleanup-notice'] !== undefined)
    .map((node) => node.props['data-cleanup-notice'])
}

function typeField(tree, name, value) {
  const field = fieldOf(tree, name)
  assert.ok(field, 'the ' + name + ' field is rendered')
  field.props.onChange({ target: { value } })
}

function blurField(tree, name) {
  const field = fieldOf(tree, name)
  assert.ok(field, 'the ' + name + ' field is rendered')
  assert.equal(typeof field.props.onBlur, 'function')
  field.props.onBlur()
}

// A tiny host stand-in for the three settings routes. The optional handle hook
// may intercept a call (returning a deferred promise, a failure or undefined).
function makeSettingsServer(options = {}) {
  const calls = []
  const state = {
    preferences: { autoAnalyze: false, modelMode: 'follow', provider: null, model: null, strategy: 'basic', ...(options.preferences || {}) },
    retention: {
      policy: { maxDays: options.maxDays === undefined ? 30 : options.maxDays, maxBytes: options.maxBytes === undefined ? 1073741824 : options.maxBytes },
      trash: { available: true, batches: 1, files: 2, bytes: 3, abnormal: 0, pending: 0, eligibleBatches: 1, eligibleBytes: 3 },
      file: 'policy.json',
    },
    models: options.models || { available: true, providers: [{ id: 'test', name: 'Test', models: [{ id: 'm1', name: 'M1' }] }] },
  }
  const fetchImpl = (url, fetchOptions) => {
    const call = { url: String(url), options: fetchOptions || {} }
    call.method = call.options.method || 'GET'
    calls.push(call)
    if (options.handle) {
      const handled = options.handle(call, state)
      if (handled !== undefined) return handled
    }
    if (call.url.endsWith('/retention')) {
      if (call.method === 'POST') {
        const body = JSON.parse(call.options.body)
        state.retention = { ...state.retention, policy: { maxDays: body.maxDays, maxBytes: body.maxBytes } }
        return jsonResponse({ saved: true, ...state.retention })
      }
      return jsonResponse(state.retention)
    }
    if (call.url.endsWith('/preferences')) {
      if (call.method === 'POST') {
        const body = JSON.parse(call.options.body)
        const next = { ...state.preferences, ...body }
        if (next.modelMode === 'fixed' && (!next.provider || !next.model)) {
          return Promise.resolve({ ok: false, status: 400, json: async () => ({ error: 'a fixed analysis model needs both a provider and a model' }) })
        }
        state.preferences = next
        return jsonResponse({ saved: true, preferences: state.preferences, file: 'policy.json' })
      }
      return jsonResponse({ preferences: state.preferences, file: 'policy.json' })
    }
    if (call.url.endsWith('/models')) return jsonResponse(state.models)
    if (call.url.endsWith('/reveal-trash')) return jsonResponse({ opened: true, path: 'C:\\trash' })
    throw new Error('unexpected fetch: ' + call.url)
  }
  return { calls, state, fetch: fetchImpl }
}

async function mountSettings() {
  let mounted = runtime.render(settingsPage(), undefined)
  mounted.flush()
  await tick(20)
  mounted = runtime.render(settingsPage(), undefined, { keep: true })
  return mounted
}

function rerenderSettings() {
  return runtime.render(settingsPage(), undefined, { keep: true })
}

test('the settings section is renamed and autosaves each item without a manual save button', async () => {
  const definition = slots.get('settings.section:dsh-session-tidy').definition
  assert.equal(definition.label(), '会话清扫')

  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const text = textOf(mounted.tree)
    assert.match(text, /打开面板时自动分析/)
    assert.match(text, /跟随当前会话/)
    assert.match(text, /固定模型/)
    assert.match(text, /保留天数/)
    assert.doesNotMatch(text, /修改后自动保存|下一次分析或清理即按新值生效/)
    assert.equal(findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-autosave-hint']), null)
    assert.equal(findElement(mounted.tree, (node) => node.type === 'button' && textOf(node) === '保存'), null, 'the manual save button is gone')
    assert.equal(findElement(mounted.tree, (node) => node.type === 'button' && textOf(node) === '保存中…'), null)
    assert.equal(server.calls.some((call) => call.method === 'POST'), false, 'loading never writes')

    const auto = switchOf(mounted.tree, 'autoAnalyze')
    assert.equal(auto.props['aria-checked'], false)
    auto.props.onClick()
    await tick(20)
    const posted = server.calls.filter((call) => call.method === 'POST')
    assert.equal(posted.length, 1, 'one change, one write')
    assert.ok(posted[0].url.endsWith('/preferences'))
    assert.deepEqual(JSON.parse(posted[0].options.body), { autoAnalyze: true }, 'only the changed item is sent')
    mounted = rerenderSettings()
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props['aria-checked'], true)
    const notice = byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze')
    assert.ok(notice, 'the change leaves a notice at the bottom')
    assert.match(textOf(notice), /打开面板时自动分析：关 → 开/)
    assert.ok(findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-notice-close'] === 'autoAnalyze'))

    const openTrashButton = findElement(mounted.tree, (node) => node.type === 'button' && textOf(node) === '打开回收站文件夹')
    assert.ok(openTrashButton, 'the open-trash button is rendered')
    await openTrashButton.props.onClick()
    assert.ok(server.calls.some((call) => call.url.endsWith('/reveal-trash') && call.method === 'POST'), 'opening the trash posts to the host route')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('the settings page shows one semantic title above the two-line intro', () => {
  const SettingsPage = slots.get('settings.section:dsh-session-tidy').component
  const mounted = runtime.render(SettingsPage)
  const header = findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-settings-header'] === 'true')
  assert.ok(header, 'the title and intro sit in one header block')
  const headings = findAll(mounted.tree, (node) => (typeof node.type === 'string' && /^h[1-6]$/.test(node.type)) || (node.props && node.props.role === 'heading'))
  assert.equal(headings.length, 1, 'the settings page has exactly one semantic heading')
  const title = headings[0]
  assert.equal(title.type, 'h2')
  assert.equal(textOf(title), '会话清扫')
  assert.equal(textOf(mounted.tree).split('会话清扫').length - 1, 1, 'the title text appears once on the settings page')
  assert.deepEqual(title.props.style, {
    margin: 0, fontSize: 16, fontWeight: 600, lineHeight: '24px', color: 'var(--dsw-alias-label-primary, #1f2328)', textAlign: 'left',
  })
  assert.equal(mounted.tree.props.children[0], header, 'the header is the first thing on the page')
  assert.equal(header.props.children[0], title, 'the title comes first')
  const intro = findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-settings-intro'] === 'true')
  assert.ok(intro, 'the intro paragraph is rendered on the settings page')
  assert.equal(header.props.children[1], intro, 'the intro follows the title')
  assert.equal(intro.props.style.marginTop, 6, 'the intro sits about 6px below the title')
  assert.equal(mounted.tree.props.style.gap, 14, 'the intro-to-analysis gap keeps its original spacing')
  assert.equal(mounted.tree.props.children[1], groupOf(mounted.tree, '分析'), 'the analysis group directly follows the header')
  assert.deepEqual(
    intro.props.children.map((line) => textOf(line)),
    [
      '查看会话生成的文件，将不再需要的文件移入回收站。',
      '可在下方设置分析策略、分析模型和回收站自动清理规则。',
    ],
  )
  assert.equal(textOf(intro).includes('上下文'), false, 'the intro no longer mentions context')
  assert.equal(source.includes('所有分析均不写入任何会话上下文'), false, 'the old context-first intro copy is gone')
  assert.equal(source.includes('这里改的是本插件自己的两份设置'), false, 'the old intro copy is gone')
  assert.equal(source.includes('基础策略不读会话内容，深度策略会读取被分析会话'), false, 'the old strategy disclosure in the intro is gone')
  const settingsText = textOf(mounted.tree)
  assert.ok(settingsText.includes('打开面板时自动分析'), 'the auto-analyse switch keeps its label')
  for (const hint of [
    '打开分析详情页时自动开始分析。',
    '关闭仅分析文件信息。开启后将向分析模型发送会话及工具调用摘要，提高判断准确性，但会增加 Token 消耗。结果不写入会话。',
    '优先使用会话模型，不可用时使用 DSH 默认模型。',
    '始终使用指定模型，不可用时提示原因，不自动切换。',
  ]) {
    assert.ok(settingsText.includes(hint), hint)
  }
  assert.equal(settingsText.includes('开启后分析详情页会自动调用会话的模型分析。'), false, 'the previous switch hint is gone')
  assert.equal(source.includes('开启后分析详情页会自动调用会话的模型分析。'), false)
  assert.equal(settingsText.includes('会调用模型，产生 token 费用；「全部会话」页签里每行的「分析」按钮不受影响。'), false, 'the old switch hint is gone')
  assert.equal(source.includes('会调用模型，产生 token 费用；「全部会话」页签里每行的「分析」按钮不受影响。'), false)
})

test('a disabled auto-analyse starts nothing when the panel opens, and manual analysis still works', async () => {
  const seed = 'session-auto-off'
  const other = 'session-other'
  const server = makePanelServer({
    autoAnalyze: false,
    sessions: [
      { sessionId: other, title: 'Other session', cwd: 'E:\\work\\session-other', hasBaseline: true, running: false, lastActiveAt: 2, createdAt: 1 },
    ],
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.settle(450)
    assert.deepEqual(analyzeSessions(server), [], 'no analysis starts without an explicit click')
    const text = textOf(app.tree())
    assert.match(text, /自动分析已关闭/)
    const manual = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '分析本会话')
    assert.ok(manual, 'the manual action is offered')
    manual.props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'the manual analysis of the seed session')
    assert.deepEqual(analyzeSessions(server), [seed], 'the explicit action may still spend tokens')

    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Other session'), 'the session list')
    findAnalyzeRow(app.tree(), 'Other session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'the manual analysis of another session')
    assert.deepEqual(analyzeSessions(server), [seed, other])
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: a prompt pending while polling completes stays 发送中…, sends once and keeps its success receipt', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions, jobState: () => 'running' })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const gate = deferred()
  const app = makeInteractivePanel({ prompt: () => gate.promise })
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => Boolean(byData(tree, 'data-cleanup-panel', 'running')), 'A running')
    const runningId = server.state.jobs.keys().next().value
    assert.ok(runningId, 'the running analysis was registered')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()), 'the confirmation opens before the send')
    handoffControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 1, 'confirm submits exactly one prompt')
    assert.equal(textOf(handoffControl(app.tree(), 'confirm')), '发送中…')
    // Same target, same run: polling completes while the submitted prompt is still pending.
    server.state.jobs.get(runningId).job = panelJob('session-a', runningId, 'done')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'the completed analysis arrives while the prompt is pending')
    assert.ok(handoffDialog(app.tree()), 'polling completion must not invalidate the submitted confirmation')
    assert.equal(textOf(handoffControl(app.tree(), 'confirm')), '发送中…', 'the submitted confirmation stays in the sending state')
    assert.equal(handoffControl(app.tree(), 'confirm').props.disabled, true)
    assert.equal(handoffControl(app.tree(), 'cancel').props.disabled, true)
    assert.equal(app.promptCalls.length, 1, 'polling completion never submits a second prompt')
    assert.doesNotMatch(textOf(app.tree()), /没有发送任何消息/, 'a submitted send is never reported as unsent')
    assert.doesNotMatch(textOf(app.tree()), /之前的确认已失效/, 'the submitted confirmation is not dismissed as stale')
    assert.equal(feedbackNode(app.tree()), null, 'no premature success or failure feedback while the receipt is pending')
    // Replaying the pending confirm handler and clicking the entry behind it change nothing.
    handoffControl(app.tree(), 'confirm').props.onClick()
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 1, 'no duplicate send or new confirmation while the receipt is pending')
    assert.equal(findAll(app.tree(), (node) => node.props && node.props['data-cleanup-handoff-dialog'] === 'true').length, 1)
    // The receipt arrives: the dialog closes and the real success is reported.
    gate.resolve({ ok: true })
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'the pending prompt was the only send')
    assert.equal(handoffDialog(app.tree()), null, 'the receipt closes the dialog')
    const feedback = feedbackNode(app.tree())
    assert.ok(feedback, 'the receipt feedback is shown')
    assert.equal(feedback.props['data-cleanup-message'], 'success')
    assert.match(textOf(feedback), /已把清理流程发进被分析的会话/, 'the success receipt is preserved')
    assert.doesNotMatch(textOf(app.tree()), /没有发送任何消息/)
    assert.equal(app.promptCalls[0].sessionId, 'session-a')
    assert.equal(app.promptCalls[0].mode, 'queue')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    assert.match(textOf(app.tree()), /session-a\.log/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: switching the target while a submitted prompt is pending keeps the old receipt out of the newer panel', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const gate = deferred()
  const app = makeInteractivePanel({ prompt: () => gate.promise })
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    handoffControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 1, 'A confirm submitted once')
    assert.ok(handoffDialog(app.tree()), 'A is sending')
    // Choose B from the list behind the sending dialog (a newer run/target).
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B done')
    assert.equal(app.promptCalls.length, 1, 'switching the target never sends anything')
    assert.equal(handoffDialog(app.tree()), null, 'the old sending dialog is not carried to B')
    // B gets its own fresh confirmation and submits while A's prompt is still pending.
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()))
    assert.equal(textOf(handoffControl(app.tree(), 'session-id')), 'session-b')
    handoffControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 2, 'B confirm submits its own prompt once')
    assert.equal(app.promptCalls[1].sessionId, 'session-b')
    // Both receipts arrive: A's stale receipt must not clear B's send or label the panel.
    gate.resolve({ ok: true })
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 2, 'the late receipt never sends anything')
    assert.equal(handoffDialog(app.tree()), null, 'B own receipt closes its dialog')
    const feedback = feedbackNode(app.tree())
    assert.ok(feedback, 'B receipt feedback is shown')
    assert.equal(feedback.props['data-cleanup-message'], 'success')
    assert.match(textOf(feedback), /已把清理流程发进被分析的会话/)
    assert.equal(app.promptCalls[1].sessionId, 'session-b')
    assert.match(textOf(app.tree()), /session-b\.log/)
    assert.doesNotMatch(textOf(app.tree()), /没有发送任何消息/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: closing the panel while a submitted prompt is pending keeps its late receipt out of the reopened panel', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const gate = deferred()
  const app = makeInteractivePanel({ prompt: () => gate.promise })
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    handoffControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 1, 'the first confirm submitted once')
    assert.ok(handoffDialog(app.tree()), 'the first dialog is sending')
    // Close the panel (programmatically behind the modal) while the receipt is pending.
    const closeButton = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
    assert.ok(closeButton)
    closeButton.props.onClick()
    app.mounted.flush()
    assert.equal(app.tree(), null, 'the panel closes')
    assert.equal(app.promptCalls.length, 1)
    // Reopen the same session and submit a fresh confirmation while the old receipt is still pending.
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done after reopening')
    assert.equal(handoffDialog(app.tree()), null, 'the reopened panel starts without the old dialog')
    assert.equal(feedbackNode(app.tree()), null, 'the old pending send leaves no feedback on the reopened panel')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()), 'the reopened panel has its own confirmation')
    handoffControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 2, 'the reopened panel sent its own prompt once')
    // Both receipts arrive: the old one must not clear the new lock, busy state or feedback.
    gate.resolve({ ok: true })
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 2, 'the late receipt never submits anything')
    assert.equal(handoffDialog(app.tree()), null, 'the reopened panel own receipt closes its dialog')
    const feedback = feedbackNode(app.tree())
    assert.ok(feedback, 'the reopened panel receipt feedback is shown')
    assert.equal(feedback.props['data-cleanup-message'], 'success')
    assert.match(textOf(feedback), /已把清理流程发进被分析的会话/)
    assert.doesNotMatch(textOf(app.tree()), /没有发送任何消息/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})
test('the session filter matches title, workspace and id without case sensitivity', () => {
  const { matchesSessionQuery } = factory.__test
  const row = { sessionId: 'session-abc', title: '修 ACL 问题', cwd: 'E:\\Docs\\scheduled-tasks', running: true }
  assert.equal(matchesSessionQuery(row, ''), true)
  assert.equal(matchesSessionQuery(row, '   '), true)
  assert.equal(matchesSessionQuery(row, 'acl'), true)
  assert.equal(matchesSessionQuery(row, 'SCHEDULED'), true)
  assert.equal(matchesSessionQuery(row, 'abc'), true)
  assert.equal(matchesSessionQuery(row, 'cleanup'), false)
  assert.equal(matchesSessionQuery({ sessionId: 'only-id' }, 'only'), true)
})
test('the session sorter honours activity, title, workspace name and path', () => {
  const { sortSessions } = factory.__test
  const rows = [
    { sessionId: 's1', title: 'Bravo', workspaceName: 'mike', cwd: 'E:\\a', lastActiveAt: 100, createdAt: 1 },
    { sessionId: 's2', title: 'alpha', workspaceName: 'alpha', cwd: 'E:\\z', lastActiveAt: 300, createdAt: 2 },
    { sessionId: 's3', title: 'Charlie', workspaceName: 'zulu', cwd: 'E:\\m', lastActiveAt: 200, createdAt: 3 },
    { sessionId: 's4', title: null, workspaceName: null, cwd: null, lastActiveAt: 0, createdAt: 0 },
  ]
  const ids = (mode) => sortSessions(rows, mode).map((row) => row.sessionId)
  assert.deepEqual(ids('active'), ['s2', 's3', 's1', 's4'])
  assert.deepEqual(ids('title'), ['s2', 's1', 's3', 's4'])
  assert.deepEqual(ids('workspace-name'), ['s2', 's1', 's3', 's4'])
  assert.deepEqual(ids('workspace-path'), ['s1', 's3', 's2', 's4'])
  assert.deepEqual(rows.map((row) => row.sessionId), ['s1', 's2', 's3', 's4'], 'the source list is not mutated')
})
test("a settled job is read as a job, not as a failed request", () => {
  const { jobPayload, jobOutcome } = factory.__test
  // The host puts the job's own error in the payload ("cancelled by user", a
  // provider failure). Reading that as a transport failure left the spinner
  // running after Cancel and hid the failure behind "查询分析进度失败".
  const cancelled = jobPayload(200, { state: 'cancelled', error: 'cancelled by user' })
  assert.equal(cancelled.error, undefined, 'a job error is not a request error')
  assert.equal(cancelled.job.state, 'cancelled')
  assert.equal(jobOutcome(cancelled.job).phase, 'cancelled', 'cancel settles the spinner')
  assert.match(jobOutcome(cancelled.job).message, /已取消/)

  const failed = jobPayload(200, { state: 'failed', error: '分析超时：没有在 12 秒内完成（模型可能没有返回）' })
  assert.equal(failed.error, undefined)
  assert.equal(jobOutcome(failed.job).phase, 'failed')
  assert.equal(jobOutcome(failed.job).tone, 'danger')
  assert.match(jobOutcome(failed.job).message, /模型可能没有返回/)

  // Running keeps polling; done and idle are not errors either.
  assert.equal(jobOutcome(jobPayload(200, { state: 'running', progress: { phase: 'model' } }).job).phase, 'running')
  assert.equal(jobOutcome(jobPayload(200, { state: 'done', result: {} }).job).phase, 'done')
  assert.equal(jobOutcome(null).phase, 'idle')

  // Real request failures still surface: 404 means the job expired, and anything
  // else without a state is the route's error envelope.
  assert.deepEqual(jobPayload(404, { error: 'no such analysis' }), { gone: true })
  assert.deepEqual(jobPayload(500, { error: 'boom' }), { error: 'boom' })
  assert.deepEqual(jobPayload(502, { message: 'bad gateway' }), { error: 'HTTP 502' })
})
test('select-all includes time-approximate purge entries and the confirmation says so', () => {
  const { purgeCandidates, selectionSummary, purgeConfirmText, approximateCount } = factory.__test
  const entries = [
    { path: 'a.log', size: 100, verdict: 'purge', approx: true },
    { path: 'b.log', size: 200, verdict: 'purge', approx: true },
    { path: 'c.bin', size: 50, verdict: 'purge', approx: false },
    { path: 'd.md', size: 10, verdict: 'keep', approx: false },
    { path: 'e.tmp', size: 20, verdict: 'unsure', approx: true },
  ]
  // The screenshot case: every purge suggestion is time-approximate. The button
  // used to filter them out, count 0 and stay disabled.
  const allApprox = entries.filter((entry) => entry.verdict === 'purge' && entry.approx)
  assert.equal(purgeCandidates(allApprox).length, 2, 'approximate purge entries are selectable')
  const selectable = purgeCandidates(entries)
  assert.deepEqual(selectable.map((entry) => entry.path), ['a.log', 'b.log', 'c.bin'])
  assert.equal(approximateCount(entries), 3, 'counts every approximate entry, not only purge ones')
  const summary = selectionSummary(entries, new Set(selectable.map((entry) => entry.path)))
  assert.equal(summary.count, 3)
  assert.equal(summary.approx, 2)
  assert.equal(summary.bytes, 350)
  const confirm = purgeConfirmText(summary, { status: 'ready', policy: { maxDays: 30, maxBytes: 1024 * 1024 * 1024 } })
  assert.match(confirm, /把 3 个文件（350 B）移进回收站/)
  assert.match(confirm, /其中 2 条是时间近似/)
  assert.match(confirm, /30 天/)
  assert.match(confirm, /1 GiB/)
  assert.doesNotMatch(confirm, /30 天内可恢复/, 'retention text comes from the live policy, not the old hardcoded 30-day promise')
  const plain = purgeConfirmText(selectionSummary(entries, new Set(['c.bin'])), { status: 'ready', policy: { maxDays: 14, maxBytes: 5 * 1024 * 1024 } })
  assert.match(plain, /把 1 个文件/)
  assert.match(plain, /14 天/)
  assert.match(plain, /5 MB/)
  assert.doesNotMatch(plain, /时间近似/, 'no approximate notice when nothing approximate is chosen')
  const unknown = purgeConfirmText(summary, { status: 'error' })
  assert.doesNotMatch(unknown, /30 天/, 'a failed retention read never promises 30 days')
})

test('time-approximate rows carry a visible badge and explanation, normal rows do not', () => {
  const { entryRows } = factory.__test
  const entries = [
    { path: 'a.log', size: 100, verdict: 'purge', approx: true, reason: '日志或备份类文件', by: 'model' },
    { path: 'b.bin', size: 50, verdict: 'purge', approx: false, reason: '临时产物', by: 'rule' },
  ]
  const rows = entryRows(entries, new Set(), () => {})
  assert.equal(rows.length, 2)
  const approxText = textOf(rows[0])
  assert.match(approxText, /时间近似/, 'an approximate row says so in words, not just a question mark')
  assert.match(approxText, /按修改时间推断/)
  assert.match(approxText, /a\.log/)
  assert.equal(rows[0].props['data-cleanup-approx-row'], 'true')
  assert.match(rows[0].props.style.background, /state-warn-primary/, 'approximate rows carry a host warn tint')
  assert.match(rows[0].props.style.background, /color-mix\(in srgb/, 'the tint is the host Tag recipe, not a fixed rgba')
  assert.equal(findElement(rows[0], (node) => node.props && node.props['data-cleanup-approx'] === 'true') !== null, true)
  assert.doesNotMatch(textOf(rows[1]), /时间近似/)
  assert.equal(rows[1].props['data-cleanup-approx-row'], undefined)
  // The bare "? " prefix is gone from the path itself.
  const pathSpan = findElement(rows[0], (node) => node.type === 'span' && node.props.children === 'a.log')
  assert.ok(pathSpan, 'the path is rendered without a hidden ? prefix')
  // The checkbox still toggles the right path.
  let toggled = null
  const live = entryRows([entries[0]], new Set(), (relative) => { toggled = relative })
  findElement(live[0], (node) => node.type === 'input').props.onChange()
  assert.equal(toggled, 'a.log')
})
test('the panel is skinned with host modal tokens, not the old overlay layer', () => {
  const header = slots.get('conversation.session.header.actions:session-tidy').component
  const button = runtime.render(header, { sessionId: 'session-skin' }).tree
  button.props.onClick()
  const tree = renderPanel('session-skin')
  const card = findElement(tree, (node) => node.props && node.props['data-cleanup-panel'] !== undefined)
  assert.ok(card, 'the panel card is rendered')
  const style = card.props.style
  assert.match(style.background, /--dsw-alias-bg-layer-2/, 'the card sits on the host dialog surface')
  assert.doesNotMatch(style.background, /bg-overlay/, 'the brighter overlay layer is gone')
  assert.match(style.borderRadius, /--dsw-radius-panel/)
  assert.match(style.boxShadow, /--dsw-elevation-prominent/)
  assert.equal(style.width, 'min(720px, 100%)')
  assert.equal(style.maxHeight, '100%')
  assert.equal(style.padding, '0 0 24px')
  assert.equal(style.gap, 20)
  assert.equal(style.border, 0)
  // Overlay: host mask token + mask blur, and under toasts/menus (1000, not a
  // hand-picked 2147483000).
  assert.equal(tree.props.style.zIndex, 1000)
  assert.match(tree.props.style.background, /--dsw-alias-bg-mask-1/)
  assert.match(tree.props.style.backdropFilter, /--dsw-mask-blur/)
  const tabs = findElement(tree, (node) => node.props && node.props['data-cleanup-tabs'] === 'true')
  assert.ok(tabs, 'segmented tabs are rendered')
  assert.equal(tabs.props.role, 'tablist')
  assert.match(tabs.props.style.borderRadius, /--dsw-radius-lg/)
  assert.equal(tabs.props.children.length, 3)
  const title = findElement(tree, (node) => node.props && node.props.children === '会话清扫' && node.props.style && node.props.style.fontSize === 16)
  assert.ok(title, 'the title uses the 16px dialog title scale')
})

test('verdict groups use host semantic tints, and only the purge group is tinted', () => {
  const { entryGroups, verdictSummary } = factory.__test
  const entries = [
    { path: 'a', size: 100, verdict: 'purge', approx: false, reason: 'r', by: 'rule' },
    { path: 'b', size: 200, verdict: 'purge', approx: true, reason: 'r', by: 'model' },
    { path: 'c', size: 5, verdict: 'unsure', approx: false, reason: 'r', by: 'rule' },
    { path: 'd', size: 7, verdict: 'keep', approx: false, reason: 'r', by: 'rule' },
  ]
  const groups = entryGroups(entries, new Set(), () => {})
  assert.equal(groups.length, 3)
  assert.equal(groups[0].props['data-cleanup-group'], 'purge')
  assert.match(groups[0].props.style.background, /color-mix/)
  assert.match(groups[0].props.style.background, /state-error-primary/)
  assert.equal(groups[1].props.style.background, 'transparent')
  assert.equal(groups[2].props.style.background, 'transparent')
  assert.match(textOf(groups[0]), /建议清理 · 2 项/)
  const summary = verdictSummary(entries)
  assert.deepEqual(summary, { purge: 2, unsure: 1, keep: 1, purgeBytes: 300 })
})

test('issue #5: temp files with updated rule reason render under 建议清理 with exact casing', () => {
  const { entryGroups } = factory.__test
  const entries = [
    { path: 'SubDir/Draft.TMP', size: 12, verdict: 'purge', approx: false, reason: '临时、日志或备份类文件', by: 'rule' },
  ]
  const groups = entryGroups(entries, new Set(), () => {})
  assert.equal(groups.length, 3)
  assert.equal(groups[0].props['data-cleanup-group'], 'purge')
  const text = textOf(groups[0])
  assert.match(text, /建议清理 · 1 项/)
  assert.match(text, /SubDir\/Draft\.TMP/)
  assert.match(text, /临时、日志或备份类文件/)
})

test('a selected row uses the host ghost-active recipe, not an invented blue', () => {
  const { entryRows } = factory.__test
  const entry = { path: 'a.log', size: 10, verdict: 'purge', approx: false, reason: 'r', by: 'rule' }
  const [row] = entryRows([entry], new Set(['a.log']), () => {})
  assert.match(row.props.style.background, /button-ghost-active-fill/)
  assert.match(row.props.style.boxShadow, /button-ghost-active-border/)
  assert.doesNotMatch(row.props.style.background, /59,110,245/)
})

test('badges follow the host Tag recipe (color-mix over the semantic token)', () => {
  const { entryRows } = factory.__test
  const [row] = entryRows([{ path: 'a', size: 1, verdict: 'purge', approx: true, reason: 'r', by: 'rule' }], new Set(), () => {})
  const approx = findElement(row, (node) => node.props && node.props['data-cleanup-approx'] === 'true')
  assert.match(approx.props.style.background, /^color-mix\(in srgb, var\(--dsw-alias-state-warn-primary/)
  const verdict = findElement(row, (node) => node.props && node.props['data-cleanup-verdict'] === 'purge')
  assert.match(verdict.props.style.color, /--dsw-alias-state-error-primary/)
  assert.match(verdict.props.style.background, /color-mix/)
  // The old token does not exist in the installed theme; never go back to it.
  assert.equal(source.includes('state-warning-secondary'), false)
})

test('the client bundle has no runtime dependency on the primitives package', () => {
  assert.equal(/require\([^)]*dsh-client-ui-primitives/.test(source), false, 'no require of the primitives package')
  assert.match(source, /(?:var|const|function) SparkleIcon\b/, 'the header sparkle is an inline SVG')
})

test('the deep-strategy switch asks before reading session content, and cancelling leaves it off', async () => {
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const strategySwitch = () => switchOf(mounted.tree, 'deepStrategy')
    assert.equal(strategySwitch().props['aria-checked'], false, 'basic is the default')
    strategySwitch().props.onClick()
    mounted = rerenderSettings()
    assert.equal(strategySwitch().props['aria-checked'], true, 'the switch shows the pending choice')
    assert.equal(server.calls.some((call) => call.method === 'POST'), false, 'nothing is written before the user confirms')
    let confirm = byData(mounted.tree, 'data-cleanup-confirm', 'strategy')
    assert.ok(confirm, 'opening the deep strategy asks first')
    const disclosure = textOf(confirm)
    assert.match(disclosure, /读取被分析会话的对话/)
    assert.match(disclosure, /发送给所选分析模型/)
    findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    mounted = rerenderSettings()
    assert.equal(strategySwitch().props['aria-checked'], false, 'cancel restores the previous value')
    assert.equal(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'), null)
    assert.equal(server.calls.some((call) => call.method === 'POST'), false, 'cancel writes nothing')

    strategySwitch().props.onClick()
    mounted = rerenderSettings()
    confirm = byData(mounted.tree, 'data-cleanup-confirm', 'strategy')
    assert.ok(confirm)
    findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-accept'] === 'true').props.onClick()
    await tick(20)
    const posted = server.calls.filter((call) => call.method === 'POST')
    assert.equal(posted.length, 1)
    assert.deepEqual(JSON.parse(posted[0].options.body), { strategy: 'deep' })
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'), null)
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-notice', 'strategy')), /深度分析策略：关闭 → 开启/)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('numbers save 800ms after typing stops or on blur, and invalid or empty input is never written', async () => {
  assert.equal(factory.__test.settingsTiming.debounce, 800, 'the debounce is 800ms by default')
  factory.__test.setSettingsTiming({ debounce: 40 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const retentionPosts = () => server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(retentionPosts().length, 0)

    typeField(mounted.tree, 'maxDays', '45')
    await tick(15)
    assert.equal(retentionPosts().length, 0, 'typing alone does not write yet')
    await tick(45)
    assert.equal(retentionPosts().length, 1, 'stopping input for the debounce writes once')
    assert.equal(JSON.parse(retentionPosts()[0].options.body).maxDays, 45)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-notice', 'maxDays'))

    typeField(mounted.tree, 'maxDays', '')
    mounted = rerenderSettings()
    const emptyError = byData(mounted.tree, 'data-cleanup-field-error', 'maxDays')
    assert.ok(emptyError, 'an empty number is reported inline')
    assert.match(textOf(emptyError), /不能为空/)
    await tick(60)
    assert.equal(retentionPosts().length, 1, 'an empty value is never written')

    typeField(mounted.tree, 'maxDays', '99999')
    mounted = rerenderSettings()
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-field-error', 'maxDays')), /1 到 3650/)
    await tick(60)
    assert.equal(retentionPosts().length, 1, 'an out-of-range value is never written')

    typeField(mounted.tree, 'maxDays', '60')
    blurField(mounted.tree, 'maxDays')
    await tick(10)
    assert.equal(retentionPosts().length, 2, 'leaving the field saves at once, before the debounce')
    assert.equal(JSON.parse(retentionPosts()[1].options.body).maxDays, 60)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('tightening a limit asks first, and the switch stops it without confirmation', async () => {
  factory.__test.setSettingsTiming({ debounce: 20 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const posts = () => server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    const confirmOf = (item) => byData(mounted.tree, 'data-cleanup-confirm', item)
    const cancelConfirm = (confirm) => findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    const acceptConfirm = (confirm) => findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-accept'] === 'true').props.onClick()

    typeField(mounted.tree, 'maxDays', '14')
    await tick(40)
    mounted = rerenderSettings()
    let confirm = confirmOf('maxDays')
    assert.ok(confirm, 'shortening the retention asks first')
    assert.match(textOf(confirm), /提前清除/)
    assert.match(textOf(confirm), /无法恢复/)
    assert.equal(posts().length, 0, 'nothing is written before the user confirms')
    cancelConfirm(confirm)
    mounted = rerenderSettings()
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.value, '30', 'cancel restores the saved value')
    assert.equal(posts().length, 0, 'cancel writes nothing')

    typeField(mounted.tree, 'maxDays', '14')
    await tick(40)
    mounted = rerenderSettings()
    acceptConfirm(confirmOf('maxDays'))
    await tick(20)
    assert.equal(posts().length, 1)
    assert.equal(JSON.parse(posts()[0].options.body).maxDays, 14)
    assert.equal(JSON.parse(posts()[0].options.body).maxBytes, 1073741824, 'the other limit keeps its exact saved bytes')

    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(posts().length, 2)
    assert.equal(JSON.parse(posts()[1].options.body).maxDays, 0, 'the switch writes zero')
    assert.equal(JSON.parse(posts()[1].options.body).maxBytes, 1073741824)
    assert.equal(confirmOf('maxDays'), null, 'stopping a limit is a relaxation')
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.disabled, true, 'the value cannot be edited while the limit is off')
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-notice', 'maxDays')), /保留天数：14 天 → 不限/)

    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    mounted = rerenderSettings()
    confirm = confirmOf('maxDays')
    assert.ok(confirm, 'turning a limit back on tightens and asks first')
    assert.match(textOf(confirm), /不限/)
    cancelConfirm(confirm)
    mounted = rerenderSettings()
    assert.equal(posts().length, 2)
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.value, '14', 'the input shows the value a re-enable would restore')

    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    mounted = rerenderSettings()
    acceptConfirm(confirmOf('maxDays'))
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(posts().length, 3)
    assert.equal(JSON.parse(posts()[2].options.body).maxDays, 14)
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], true)

    typeField(mounted.tree, 'maxBytesMb', '512')
    await tick(40)
    mounted = rerenderSettings()
    confirm = confirmOf('maxBytesMb')
    assert.ok(confirm, 'lowering the capacity asks first')
    assert.match(textOf(confirm), /容量上限/)
    assert.match(textOf(confirm), /最旧的一批/)
    cancelConfirm(confirm)
    mounted = rerenderSettings()
    assert.equal(posts().length, 3)
    assert.equal(fieldOf(mounted.tree, 'maxBytesMb').props.value, '1024', 'cancel restores the saved capacity')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('the day and capacity limits have separate switches that write zero when off', async () => {
  const server = makeSettingsServer({ maxDays: 45, maxBytes: 2147483648 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const posts = () => server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], true)
    assert.equal(switchOf(mounted.tree, 'maxBytesEnabled').props['aria-checked'], true)

    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(posts().length, 1)
    assert.deepEqual(JSON.parse(posts()[0].options.body), { maxDays: 0, maxBytes: 2147483648 })
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.disabled, true)
    assert.equal(switchOf(mounted.tree, 'maxBytesEnabled').props['aria-checked'], true, 'the other limit is untouched')
    assert.equal(fieldOf(mounted.tree, 'maxBytesMb').props.disabled, false)

    switchOf(mounted.tree, 'maxBytesEnabled').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(posts().length, 2)
    assert.deepEqual(JSON.parse(posts()[1].options.body), { maxDays: 0, maxBytes: 0 })
    assert.equal(fieldOf(mounted.tree, 'maxBytesMb').props.disabled, true)
    assert.deepEqual(noticeItems(mounted.tree), ['maxDays', 'maxBytesMb'], 'both switches leave their own notice')
    assert.equal(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), null)
    assert.equal(byData(mounted.tree, 'data-cleanup-confirm', 'maxBytesMb'), null)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('an old config with zero limits loads both switches off with a positive default', async () => {
  const server = makeSettingsServer({ maxDays: 0, maxBytes: 0 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const posts = () => server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts().length, 0, 'loading a zero limit never writes')
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)
    assert.equal(switchOf(mounted.tree, 'maxBytesEnabled').props['aria-checked'], false)
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.disabled, true)
    assert.equal(fieldOf(mounted.tree, 'maxBytesMb').props.disabled, true)
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.value, '30')
    assert.equal(fieldOf(mounted.tree, 'maxBytesMb').props.value, '1024')
    assert.doesNotMatch(textOf(mounted.tree), /0 = 不按/, 'the page never offers 0 as a value to type')

    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), 'turning the limit on asks first')
    findElement(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), (node) => node.props && node.props['data-cleanup-confirm-accept'] === 'true').props.onClick()
    await tick(20)
    assert.equal(posts().length, 1)
    assert.deepEqual(JSON.parse(posts()[0].options.body), { maxDays: 30, maxBytes: 0 }, 'the default 30 days is restored')

    switchOf(mounted.tree, 'maxBytesEnabled').props.onClick()
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-confirm', 'maxBytesMb'))
    findElement(byData(mounted.tree, 'data-cleanup-confirm', 'maxBytesMb'), (node) => node.props && node.props['data-cleanup-confirm-accept'] === 'true').props.onClick()
    await tick(20)
    assert.equal(posts().length, 2)
    assert.deepEqual(JSON.parse(posts()[1].options.body), { maxDays: 30, maxBytes: 1073741824 }, 'the default 1024 MB is restored')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('re-enabling a limit restores the last positive value, even after leaving the page', async () => {
  const server = makeSettingsServer({ maxDays: 45 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const posts = () => server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(JSON.parse(posts()[0].options.body).maxDays, 0)

    // Leaving and reopening the page keeps the session's last positive value.
    mounted.unmount()
    mounted = null
    mounted = await mountSettings()
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.value, '45', 'the page remembers the last positive value for this session')

    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    mounted = rerenderSettings()
    let confirm = byData(mounted.tree, 'data-cleanup-confirm', 'maxDays')
    assert.ok(confirm, 'turning the limit back on asks first')
    assert.match(textOf(confirm), /45 天/)
    findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    mounted = rerenderSettings()
    assert.equal(posts().length, 1, 'cancelling the re-enable writes nothing')
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)

    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    mounted = rerenderSettings()
    findElement(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), (node) => node.props && node.props['data-cleanup-confirm-accept'] === 'true').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(posts().length, 2)
    assert.equal(JSON.parse(posts()[1].options.body).maxDays, 45)

    // Undoing a disable is a tightening as well, so the undo asks first.
    switchOf(mounted.tree, 'maxDaysEnabled').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(JSON.parse(posts()[2].options.body).maxDays, 0)
    findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-undo'] === 'maxDays').props.onClick()
    mounted = rerenderSettings()
    confirm = byData(mounted.tree, 'data-cleanup-confirm', 'maxDays')
    assert.ok(confirm, 'undoing a disable asks first')
    findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    mounted = rerenderSettings()
    assert.equal(posts().length, 3, 'cancelling the undo writes nothing')
    assert.ok(byData(mounted.tree, 'data-cleanup-notice', 'maxDays'), 'the notice stays after a cancelled undo')
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)
    findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-undo'] === 'maxDays').props.onClick()
    mounted = rerenderSettings()
    findElement(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), (node) => node.props && node.props['data-cleanup-confirm-accept'] === 'true').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(posts().length, 4)
    assert.equal(JSON.parse(posts()[3].options.body).maxDays, 45)
    assert.equal(byData(mounted.tree, 'data-cleanup-notice', 'maxDays'), null, 'the undone notice closes')
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], true)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('a non-integer-MB byte limit keeps its exact bytes when other limits change', async () => {
  factory.__test.setSettingsTiming({ debounce: 20 })
  const server = makeSettingsServer({ maxBytes: 1500000 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const posts = () => server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(fieldOf(mounted.tree, 'maxBytesMb').props.value, String(1500000 / (1024 * 1024)))
    assert.match(textOf(mounted.tree), /1500000 B/, 'the exact byte limit is disclosed')

    typeField(mounted.tree, 'maxDays', '60')
    await tick(40)
    assert.equal(posts().length, 1)
    assert.equal(JSON.parse(posts()[0].options.body).maxDays, 60)
    assert.equal(JSON.parse(posts()[0].options.body).maxBytes, 1500000, 'the exact byte value is untouched')

    typeField(mounted.tree, 'maxBytesMb', '512')
    await tick(40)
    assert.equal(posts().length, 2)
    assert.equal(JSON.parse(posts()[1].options.body).maxBytes, 512 * 1024 * 1024)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('capacity accepts only positive integers within the backend byte cap', async () => {
  const { MB_MAX } = factory.__test
  assert.ok(MB_MAX * 1024 * 1024 <= 1e13, 'the offered maximum fits under the host limit')
  factory.__test.setSettingsTiming({ debounce: 20 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const posts = () => server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    for (const bad of ['0', '-1', '1.5', '']) {
      typeField(mounted.tree, 'maxBytesMb', bad)
      mounted = rerenderSettings()
      const error = byData(mounted.tree, 'data-cleanup-field-error', 'maxBytesMb')
      assert.ok(error, 'invalid capacity is reported: ' + JSON.stringify(bad))
      assert.match(textOf(error), /1 到/)
      assert.match(textOf(error), /关掉开关/, 'the page points at the switch instead of accepting 0')
    }
    await tick(40)
    assert.equal(posts().length, 0, 'invalid capacity is never written')

    typeField(mounted.tree, 'maxBytesMb', String(MB_MAX + 1))
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-field-error', 'maxBytesMb'), 'one MB over the backend cap is refused')
    await tick(40)
    assert.equal(posts().length, 0)

    typeField(mounted.tree, 'maxBytesMb', String(MB_MAX))
    await tick(40)
    assert.equal(posts().length, 1)
    assert.equal(JSON.parse(posts()[0].options.body).maxBytes, MB_MAX * 1024 * 1024)
    assert.ok(JSON.parse(posts()[0].options.body).maxBytes <= 1e13)

    typeField(mounted.tree, 'maxDays', '0')
    mounted = rerenderSettings()
    const daysError = byData(mounted.tree, 'data-cleanup-field-error', 'maxDays')
    assert.ok(daysError, 'typing 0 in the day field is not a way to stop the limit')
    assert.match(textOf(daysError), /1 到 3650/)
    assert.match(textOf(daysError), /关掉开关/)
    await tick(40)
    assert.equal(posts().length, 1, 'typing 0 cannot stop a limit')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('an unrelated successful save keeps another item unsaved draft', async () => {
  factory.__test.setSettingsTiming({ debounce: 60 })
  const server = makeSettingsServer({
    preferences: { autoAnalyze: false },
    models: { available: false, error: '目录不可用', providers: [] },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    radioOf(mounted.tree, 'fixed').props.onChange()
    mounted = rerenderSettings()
    typeField(mounted.tree, 'provider', 'p1')
    mounted = rerenderSettings()
    typeField(mounted.tree, 'model', 'm1')

    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(fieldOf(mounted.tree, 'provider').props.value, 'p1', 'the unrelated response did not swallow the model draft')
    assert.equal(fieldOf(mounted.tree, 'model').props.value, 'm1')
    let preferencePosts = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(preferencePosts.length, 1, 'the model draft was still waiting for its debounce')

    await tick(80)
    preferencePosts = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(preferencePosts.length, 2)
    assert.deepEqual(JSON.parse(preferencePosts[1].options.body), { modelMode: 'fixed', provider: 'p1', model: 'm1' })

    // An unconfirmed sensitive draft survives an unrelated successful save too.
    mounted = rerenderSettings()
    switchOf(mounted.tree, 'deepStrategy').props.onClick()
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'))
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'), 'the pending confirmation survives an unrelated success')
    assert.equal(switchOf(mounted.tree, 'deepStrategy').props['aria-checked'], true)
    assert.equal(server.calls.some((call) => call.method === 'POST' && call.url.endsWith('/preferences') && JSON.parse(call.options.body).strategy === 'deep'), false, 'the deep strategy is still not written')
    findElement(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'), (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    mounted = rerenderSettings()

    typeField(mounted.tree, 'maxDays', '60')
    typeField(mounted.tree, 'maxBytesMb', '2048')
    blurField(mounted.tree, 'maxBytesMb')
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.value, '60', 'the capacity response did not swallow the pending day draft')
    const retentionPosts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(retentionPosts.length, 1)
    assert.equal(JSON.parse(retentionPosts[0].options.body).maxBytes, 2048 * 1024 * 1024)

    await tick(80)
    const after = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(after.length, 2)
    assert.equal(JSON.parse(after[1].options.body).maxDays, 60)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('an unrelated success does not clear a failed draft', async () => {
  let failures = 1
  factory.__test.setSettingsTiming({ debounce: 20 })
  const server = makeSettingsServer({
    handle(call) {
      if (call.url.endsWith('/preferences') && call.method === 'POST' && failures > 0) {
        failures -= 1
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'disk full' }) })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze'))

    typeField(mounted.tree, 'maxDays', '60')
    blurField(mounted.tree, 'maxDays')
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props['aria-checked'], true, 'the failed draft keeps its value')
    assert.ok(byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze'), 'the failure is not cleared by another item success')
    const retry = findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-retry'] === 'autoAnalyze')
    assert.ok(retry, 'the retry is still offered')
    retry.props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze'), null)
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze')), /关 → 开/)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('queued retention writes use the last confirmed snapshot, not a future value', async () => {
  factory.__test.setSettingsTiming({ debounce: 20 })
  let release = null
  let gate = new Promise((resolve) => { release = resolve })
  const server = makeSettingsServer({
    handle(call) {
      if (call.url.endsWith('/retention') && call.method === 'POST' && gate) {
        const body = JSON.parse(call.options.body)
        const waiting = gate
        gate = null
        return waiting.then(() => jsonResponse({ saved: true, policy: { maxDays: body.maxDays, maxBytes: body.maxBytes }, trash: { batches: 1, files: 2, bytes: 3 }, file: 'policy.json' }))
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    typeField(mounted.tree, 'maxBytesMb', '2048')
    blurField(mounted.tree, 'maxBytesMb')
    typeField(mounted.tree, 'maxDays', '60')
    await tick(40)
    let posts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts.length, 1, 'the second write waits for the first')
    assert.equal(JSON.parse(posts[0].options.body).maxDays, 30, 'the in-flight request must not carry the queued day edit')
    assert.equal(JSON.parse(posts[0].options.body).maxBytes, 2048 * 1024 * 1024)

    release()
    await tick(40)
    posts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts.length, 2)
    assert.equal(JSON.parse(posts[1].options.body).maxDays, 60)
    assert.equal(JSON.parse(posts[1].options.body).maxBytes, 2048 * 1024 * 1024, 'the second write sees the first success')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('a failed leading write is not carried into the next retention write', async () => {
  let failFirst = true
  const server = makeSettingsServer({
    handle(call) {
      if (call.url.endsWith('/retention') && call.method === 'POST' && failFirst) {
        failFirst = false
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'boom' }) })
      }
      return undefined
    },
  })
  factory.__test.setSettingsTiming({ debounce: 20 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    typeField(mounted.tree, 'maxBytesMb', '2048')
    blurField(mounted.tree, 'maxBytesMb')
    typeField(mounted.tree, 'maxDays', '60')
    await tick(80)
    const posts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts.length, 2)
    assert.equal(JSON.parse(posts[1].options.body).maxDays, 60)
    assert.equal(JSON.parse(posts[1].options.body).maxBytes, 1073741824, 'the failed capacity value is not written by the next request')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('queued writes after leaving the page still see the previous success', async () => {
  let release = null
  let gate = new Promise((resolve) => { release = resolve })
  const server = makeSettingsServer({
    handle(call) {
      if (call.url.endsWith('/retention') && call.method === 'POST' && gate) {
        const body = JSON.parse(call.options.body)
        const waiting = gate
        gate = null
        return waiting.then(() => jsonResponse({ saved: true, policy: { maxDays: body.maxDays, maxBytes: body.maxBytes }, trash: { batches: 1, files: 2, bytes: 3 }, file: 'policy.json' }))
      }
      return undefined
    },
  })
  factory.__test.setSettingsTiming({ debounce: 20 })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    typeField(mounted.tree, 'maxDays', '60')
    blurField(mounted.tree, 'maxDays')
    typeField(mounted.tree, 'maxBytesMb', '2048')
    await tick(40)
    mounted.unmount()
    mounted = null
    release()
    await tick(40)
    const posts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts.length, 2)
    assert.equal(JSON.parse(posts[1].options.body).maxDays, 60, 'the write after unmount uses the previous success, not the old 30 days')
    assert.equal(JSON.parse(posts[1].options.body).maxBytes, 2048 * 1024 * 1024)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('a superseded save does not clear the newest saving state or leave an old undo', async () => {
  let release1 = null
  let release2 = null
  let gate1 = new Promise((resolve) => { release1 = resolve })
  let gate2 = new Promise((resolve) => { release2 = resolve })
  const server = makeSettingsServer({
    preferences: { autoAnalyze: true },
    handle(call, state) {
      if (call.url.endsWith('/preferences') && call.method === 'POST') {
        const body = JSON.parse(call.options.body)
        state.preferences = { ...state.preferences, ...body }
        if (gate1) {
          const waiting = gate1
          gate1 = null
          return waiting.then(() => jsonResponse({ saved: true, preferences: state.preferences, file: 'policy.json' }))
        }
        if (gate2) {
          const waiting = gate2
          gate2 = null
          return waiting.then(() => jsonResponse({ saved: true, preferences: state.preferences, file: 'policy.json' }))
        }
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted = rerenderSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-saving', 'autoAnalyze'))

    release1()
    await tick(20)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-saving', 'autoAnalyze'), 'the oldest result must not clear the newest saving badge')
    assert.equal(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze'), null, 'the oldest result leaves no undo')

    release2()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-saving', 'autoAnalyze'), null)
    assert.equal(findAll(mounted.tree, (node) => node.props && node.props['data-cleanup-notice'] === 'autoAnalyze').length, 1)
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze')), /关 → 开/)
    assert.equal(server.state.preferences.autoAnalyze, true)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('a stale failure does not own the newest row', async () => {
  let release1 = null
  let release2 = null
  let gate1 = new Promise((resolve) => { release1 = resolve })
  let gate2 = new Promise((resolve) => { release2 = resolve })
  const server = makeSettingsServer({
    preferences: { autoAnalyze: true },
    handle(call, state) {
      if (call.url.endsWith('/preferences') && call.method === 'POST') {
        const body = JSON.parse(call.options.body)
        state.preferences = { ...state.preferences, ...body }
        if (gate1) {
          const waiting = gate1
          gate1 = null
          return waiting.then(() => Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'disk full' }) }))
        }
        if (gate2) {
          const waiting = gate2
          gate2 = null
          return waiting.then(() => jsonResponse({ saved: true, preferences: state.preferences, file: 'policy.json' }))
        }
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted = rerenderSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted = rerenderSettings()

    release1()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze'), null, 'an old failure must not paint the newest attempt')
    assert.ok(byData(mounted.tree, 'data-cleanup-saving', 'autoAnalyze'))

    release2()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze'), null)
    assert.equal(findAll(mounted.tree, (node) => node.props && node.props['data-cleanup-notice'] === 'autoAnalyze').length, 1)
    assert.equal(server.state.preferences.autoAnalyze, true)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('another confirmation replaces the first and reverts its unconfirmed value', async () => {
  factory.__test.setSettingsTiming({ debounce: 20 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'deepStrategy').props.onClick()
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'))

    typeField(mounted.tree, 'maxDays', '14')
    await tick(40)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), 'the second confirmation is shown')
    assert.equal(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'), null, 'the first confirmation is gone')
    assert.equal(switchOf(mounted.tree, 'deepStrategy').props['aria-checked'], false, 'the unconfirmed deep strategy is reverted')
    assert.equal(server.calls.some((call) => call.method === 'POST'), false, 'neither change is written before confirmation')

    findElement(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    mounted = rerenderSettings()
    assert.equal(fieldOf(mounted.tree, 'maxDays').props.value, '30')
    assert.equal(server.calls.some((call) => call.method === 'POST'), false)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('success notices name the change, stay independent per item and keep only the latest undo', async () => {
  factory.__test.setSettingsTiming({ debounce: 20, toast: 5000 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    typeField(mounted.tree, 'maxDays', '45')
    await tick(40)
    mounted = rerenderSettings()
    assert.deepEqual(noticeItems(mounted.tree), ['autoAnalyze', 'maxDays'], 'each changed item keeps its own notice')
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze')), /打开面板时自动分析：关 → 开/)
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-notice', 'maxDays')), /保留天数：30 天 → 45 天/)

    findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-undo'] === 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(server.state.preferences.autoAnalyze, false, 'undo is persisted')
    assert.deepEqual(noticeItems(mounted.tree), ['maxDays'], 'the other item keeps its notice')
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props['aria-checked'], false)

    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted = rerenderSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(40)
    mounted = rerenderSettings()
    const autoNotices = findAll(mounted.tree, (node) => node.props && node.props['data-cleanup-notice'] === 'autoAnalyze')
    assert.equal(autoNotices.length, 1, 'a newer edit of the same item replaces its notice')
    assert.match(textOf(autoNotices[0]), /开 → 关/, 'the notice describes the latest change')
    assert.equal(server.state.preferences.autoAnalyze, false)

    findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-undo'] === 'maxDays').props.onClick()
    await tick(5)
    mounted = rerenderSettings()
    const confirm = byData(mounted.tree, 'data-cleanup-confirm', 'maxDays')
    assert.ok(confirm, 'undoing a relaxation that tightens asks first')
    assert.match(textOf(confirm), /撤销/)
    assert.equal(server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST').length, 1, 'the undo is not written before confirmation')
    findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    mounted = rerenderSettings()
    assert.deepEqual(noticeItems(mounted.tree), ['maxDays', 'autoAnalyze'], 'cancelling the undo keeps the notice')

    findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-undo'] === 'maxDays').props.onClick()
    await tick(5)
    mounted = rerenderSettings()
    findElement(byData(mounted.tree, 'data-cleanup-confirm', 'maxDays'), (node) => node.props && node.props['data-cleanup-confirm-accept'] === 'true').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(server.state.retention.policy.maxDays, 30, 'the undo is persisted')
    assert.deepEqual(noticeItems(mounted.tree), ['autoAnalyze'], 'the undone notice closes')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('a failed save shows the failure and a retry that writes the same value, without a success notice', async () => {
  let failures = 2
  const server = makeSettingsServer({
    handle(call) {
      if (call.url.endsWith('/preferences') && call.method === 'POST' && failures > 0) {
        failures -= 1
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'disk full' }) })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(noticeItems(mounted.tree).length, 0, 'a failed save leaves no success notice')
    const failure = byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze')
    assert.ok(failure, 'the row says the save failed')
    assert.match(textOf(failure), /保存失败：磁盘空间不足/)

    // Going back to the stored value cancels the change: the badge disappears
    // and the failed attempt is not retried.
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(10)
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze'), null, 'returning to the stored value clears the failure')
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props['aria-checked'], false)
    assert.equal(server.calls.filter((call) => call.method === 'POST').length, 1)

    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    const retry = findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-retry'] === 'autoAnalyze')
    assert.ok(retry, 'the row offers a retry')
    retry.props.onClick()
    await tick(20)
    const posts = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(posts.length, 3)
    assert.equal(JSON.parse(posts[2].options.body).autoAnalyze, true, 'retry sends the same value')
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-save-error', 'autoAnalyze'), null)
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze')), /关 → 开/)
    assert.equal(server.state.preferences.autoAnalyze, true)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('notices vanish after 8 seconds unless hovered, and the changed row fades after about 2 seconds', async () => {
  const timing = factory.__test.settingsTiming
  assert.equal(timing.toast, 8000, 'notices stay for 8 seconds by default')
  assert.equal(timing.highlight, 2000, 'the row highlight lasts about 2 seconds by default')
  factory.__test.setSettingsTiming({ toast: 120, highlight: 60 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze'))
    const changedRow = rowOf(mounted.tree, 'autoAnalyze')
    assert.equal(changedRow.props['data-cleanup-highlight'], 'true', 'the changed row is highlighted')
    assert.match(changedRow.props.style.background, /color-mix/)
    assert.match(changedRow.props.style.transition, /background-color/)
    await tick(80)
    mounted = rerenderSettings()
    assert.equal(rowOf(mounted.tree, 'autoAnalyze').props['data-cleanup-highlight'], undefined, 'the highlight fades on its own')
    assert.equal(rowOf(mounted.tree, 'autoAnalyze').props.style.background, 'transparent')

    assert.ok(byData(mounted.tree, 'data-cleanup-undo', 'autoAnalyze'), 'the notice offers undo')
    assert.ok(byData(mounted.tree, 'data-cleanup-notice-close', 'autoAnalyze'), 'the notice can be closed')
    byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze').props.onMouseEnter()
    await tick(200)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze'), 'a hovered notice does not disappear')
    byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze').props.onMouseLeave()
    await tick(200)
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-notice', 'autoAnalyze'), null, 'leaving resumes the countdown')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('rapid edits collapse into one write, and leaving the page flushes a pending valid edit', async () => {
  factory.__test.setSettingsTiming({ debounce: 40 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    typeField(mounted.tree, 'maxDays', '45')
    typeField(mounted.tree, 'maxDays', '60')
    typeField(mounted.tree, 'maxDays', '75')
    await tick(80)
    let posts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts.length, 1, 'three keystrokes inside the debounce produce one write')
    assert.equal(JSON.parse(posts[0].options.body).maxDays, 75)

    typeField(mounted.tree, 'maxDays', '90')
    mounted.unmount()
    mounted = null
    await tick(30)
    posts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts.length, 2, 'leaving the page keeps a valid pending edit')
    assert.equal(JSON.parse(posts[1].options.body).maxDays, 90)

    mounted = await mountSettings()
    typeField(mounted.tree, 'maxDays', '30')
    mounted.unmount()
    mounted = null
    await tick(30)
    posts = server.calls.filter((call) => call.url.endsWith('/retention') && call.method === 'POST')
    assert.equal(posts.length, 2, 'a tightening pending when the page closes is not written unconfirmed')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('an in-flight save is never overwritten by a stale response', async () => {
  let release = null
  let hold = new Promise((resolve) => { release = resolve })
  const server = makeSettingsServer({
    preferences: { autoAnalyze: true },
    handle(call, state) {
      if (call.url.endsWith('/preferences') && call.method === 'POST' && hold) {
        const body = JSON.parse(call.options.body)
        state.preferences = { ...state.preferences, ...body }
        const waiting = hold
        hold = null
        return waiting.then(() => jsonResponse({ saved: true, preferences: state.preferences, file: 'policy.json' }))
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props['aria-checked'], true)
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-saving', 'autoAnalyze'), 'the row shows the save in progress')
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted = rerenderSettings()
    await tick(10)
    let posts = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(posts.length, 1, 'the second write waits for the first')
    release()
    await tick(30)
    posts = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(posts.length, 2)
    assert.deepEqual(JSON.parse(posts[1].options.body), { autoAnalyze: true })
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props['aria-checked'], true, 'the stale response does not overwrite the newer edit')
    assert.equal(server.state.preferences.autoAnalyze, true)
    assert.equal(findAll(mounted.tree, (node) => node.props && node.props['data-cleanup-notice'] === 'autoAnalyze').length, 1)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('reopening the page while a save is in flight reads the fresh value, not the pre-save one', async () => {
  let release = null
  let hold = new Promise((resolve) => { release = resolve })
  const server = makeSettingsServer({
    preferences: { autoAnalyze: false },
    handle(call, state) {
      if (call.url.endsWith('/preferences') && call.method === 'POST' && hold) {
        const body = JSON.parse(call.options.body)
        const waiting = hold
        hold = null
        return waiting.then(() => {
          state.preferences = { ...state.preferences, ...body }
          return jsonResponse({ saved: true, preferences: state.preferences, file: 'policy.json' })
        })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    mounted.unmount()
    mounted = null
    await tick(10)
    const reads = () => server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'GET').length
    assert.equal(reads(), 1, 'only the first mount has read the value so far')

    let reopened = runtime.render(settingsPage(), undefined)
    reopened.flush()
    await tick(20)
    assert.equal(reads(), 1, 'the reopen waits for the in-flight save before reading')
    release()
    await tick(40)
    assert.equal(reads(), 2, 'the read happens after the save settles')
    mounted = runtime.render(settingsPage(), undefined, { keep: true })
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props['aria-checked'], true, 'the reopened page shows the saved value')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('the fixed model saves as one three-field unit and refuses incomplete input', async () => {
  factory.__test.setSettingsTiming({ debounce: 30 })
  const server = makeSettingsServer({ models: { available: false, error: '模型目录读取失败', providers: [] } })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    radioOf(mounted.tree, 'fixed').props.onChange()
    mounted = rerenderSettings()
    assert.equal(server.calls.some((call) => call.method === 'POST'), false, 'an incomplete fixed model is not written')
    assert.match(textOf(byData(mounted.tree, 'data-cleanup-field-error', 'model')), /固定模型要同时填 provider 与 model/)
    typeField(mounted.tree, 'provider', 'p1')
    mounted = rerenderSettings()
    assert.equal(server.calls.some((call) => call.method === 'POST'), false, 'provider alone is incomplete')
    typeField(mounted.tree, 'model', 'm1')
    await tick(50)
    mounted = rerenderSettings()
    const posts = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(posts.length, 1)
    assert.deepEqual(JSON.parse(posts[0].options.body), { modelMode: 'fixed', provider: 'p1', model: 'm1' }, 'the three model fields travel together')
    assert.ok(textOf(byData(mounted.tree, 'data-cleanup-notice', 'model')).includes('分析模型：跟随当前会话 → p1/m1'))
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('choosing a complete fixed model from the catalog saves at once', async () => {
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    radioOf(mounted.tree, 'fixed').props.onChange()
    await tick(10)
    const posts = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(posts.length, 1, 'a complete selection does not wait for the debounce')
    assert.deepEqual(JSON.parse(posts[0].options.body), { modelMode: 'fixed', provider: 'test', model: 'm1' })
    mounted = rerenderSettings()
    assert.equal(fieldOf(mounted.tree, 'provider').type, 'select', 'the live catalog renders selects')
    radioOf(mounted.tree, 'follow').props.onChange()
    await tick(10)
    const after = server.calls.filter((call) => call.url.endsWith('/preferences') && call.method === 'POST')
    assert.equal(after.length, 2)
    assert.deepEqual(JSON.parse(after[1].options.body), { modelMode: 'follow', provider: 'test', model: 'm1' })
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('a failed load keeps its error message, disables the controls and never writes', async () => {
  const server = makeSettingsServer({
    handle(call) {
      if (call.url.endsWith('/preferences') && call.method === 'GET') return jsonResponse({ error: 'invalid configuration' })
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    assert.equal(mounted.tree.props['data-cleanup-settings'], 'error')
    assert.match(textOf(mounted.tree), /读取失败：配置文件格式无效/)
    assert.equal(server.calls.some((call) => call.method === 'POST'), false, 'a failed load writes nothing')
    assert.equal(switchOf(mounted.tree, 'autoAnalyze').props.disabled, true, 'controls wait for a successful read')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('3D: settings show capacity accounting and distinguish unavailable statistics', async () => {
  let available = true
  const server = makeSettingsServer({
    handle(call) {
      if (call.method !== 'GET' || !call.url.endsWith('/retention')) return undefined
      return jsonResponse({
        policy: { maxDays: 30, maxBytes: 1024 },
        trash: available
          ? { available: true, batches: 1, files: 2, bytes: 32, abnormal: 3, pending: 2, eligibleBatches: 1, eligibleBytes: 32 }
          : { available: false, error: 'token=private-config E:\\private\\trash' },
        file: 'E:\\private\\config.json',
        sweep: { status: 'busy' },
      })
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted
  try {
    mounted = await mountSettings()
    const stats = () => textOf(byData(mounted.tree, 'data-cleanup-retention-stats', 'true'))
    assert.match(stats(), /正常 1 批.*异常 3 项（含待核实 2 项）.*计入容量上限 1 批.*32 B.*受保护的最新有效批次/)
    assert.match(stats(), /自动清退因另一进程.*未执行/)
    assert.match(textOf(mounted.tree), /打开回收站文件夹.*相对路径.*两份可能不完整的文件.*保留两份文件和批次记录/)
    available = false
    mounted.unmount()
    mounted = await mountSettings()
    assert.match(stats(), /回收站统计无法读取/)
    assert.doesNotMatch(textOf(mounted.tree), /正常 0 批|private/)
  } finally {
    mounted?.unmount()
    globalThis.fetch = originalFetch
  }
})

test('settings explain paused expiry when both reads fail and reload the repaired zero limits', async () => {
  let broken = true
  const server = makeSettingsServer({
    handle(call) {
      if (call.method !== 'GET') return
      if (broken && call.url.endsWith('/preferences')) return Promise.reject(new Error('private-preferences-marker'))
      if (!call.url.endsWith('/retention')) return
      if (broken) return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'private-config-marker' }) })
      return jsonResponse({ policy: { maxDays: 0, maxBytes: 0 } })
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted
  try {
    mounted = await mountSettings()
    assert.equal(mounted.tree.props['data-cleanup-settings'], 'error')
    assert.match(textOf(mounted.tree), /无法读取回收站保留策略.*暂停自动清退/)
    assert.doesNotMatch(textOf(mounted.tree), /private-config-marker|private-preferences-marker/)
    assert.equal(Boolean(byData(mounted.tree, 'data-cleanup-retention-grid', 'true')), false)
    broken = false
    const [reload] = findAll(mounted.tree, (node) => node.type === 'button' && textOf(node) === '重新读取')
    reload.props.onClick()
    mounted.flush()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(mounted.tree.props['data-cleanup-settings'], 'ready')
    assert.equal(switchOf(mounted.tree, 'maxDaysEnabled').props['aria-checked'], false)
    assert.equal(switchOf(mounted.tree, 'maxBytesEnabled').props['aria-checked'], false)
    assert.equal(server.calls.some((call) => call.method === 'POST'), false)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('the settings automation never depends on window.confirm', () => {
  // The panel's own purge confirmation is older code; this task's confirmations
  // (deep strategy, retention tightening) must be drawn in the settings page.
  const settingsSection = [
    fs.readFileSync(path.join(process.cwd(), 'src', 'client', 'settings', 'SettingsPage.js'), 'utf8'),
    fs.readFileSync(path.join(process.cwd(), 'src', 'client', 'settings', 'controls.js'), 'utf8'),
  ].join('\n')
  assert.equal(settingsSection.includes('window.confirm'), false, 'settings confirmation is drawn in the page')
  assert.match(settingsSection, /data-cleanup-confirm-accept/)
  assert.doesNotMatch(settingsSection, /data-cleanup-autosave-hint/)
})


test('a settings confirmation opens next to its setting and scrolls into view, clear of sticky notices', async () => {
  factory.__test.setSettingsTiming({ debounce: 20 })
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    assert.equal(findAll(mounted.tree, (node) => node.props && node.props['data-cleanup-confirm'] !== undefined).length, 0)

    switchOf(mounted.tree, 'deepStrategy').props.onClick()
    mounted = rerenderSettings()
    let confirm = byData(mounted.tree, 'data-cleanup-confirm', 'strategy')
    assert.ok(confirm, 'opening deep strategy asks first')
    const analysis = groupOf(mounted.tree, '分析')
    assert.ok(analysis, 'the analysis group is present')
    const analysisKids = childNodes(analysis)
    const strategyRow = rowOf(mounted.tree, 'strategy')
    assert.ok(analysisKids.includes(strategyRow), 'the group holds the strategy row')
    assert.ok(analysisKids.includes(confirm), 'the confirmation lives inside the group next to the strategy row')
    assert.equal(analysisKids.indexOf(confirm), analysisKids.indexOf(strategyRow) + 1, 'it directly follows the row that opened it')
    assert.equal(childNodes(mounted.tree).includes(confirm), false, 'it is no longer hidden at the page bottom')
    assert.equal(confirm.props.role, 'alertdialog')
    assert.ok(confirm.props.ref && typeof confirm.props.ref === 'object', 'the confirmation ref is wired for scrolling')
    assert.ok(confirm.props.style.scrollMarginBottom >= 80, 'a bottom scroll margin keeps sticky notices from covering it')

    const scrolled = []
    confirm.props.ref.current = { scrollIntoView: (options) => scrolled.push(options) }
    mounted.flush()
    assert.equal(scrolled.length, 1, 'showing the confirmation brings it into view')
    assert.equal(scrolled[0].block, 'center', 'centered so the sticky notice area cannot cover it')
    assert.equal(scrolled[0].inline, 'nearest')

    findElement(confirm, (node) => node.props && node.props['data-cleanup-confirm-cancel'] === 'true').props.onClick()
    mounted = rerenderSettings()
    assert.equal(byData(mounted.tree, 'data-cleanup-confirm', 'strategy'), null)

    // Leave a sticky success notice open, then ask to tighten the days limit.
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.ok(byData(mounted.tree, 'data-cleanup-notices', 'true'), 'a success notice is on screen')
    typeField(mounted.tree, 'maxDays', '14')
    await tick(40)
    mounted = rerenderSettings()
    const limitConfirm = byData(mounted.tree, 'data-cleanup-confirm', 'maxDays')
    assert.ok(limitConfirm, 'shortening the limit asks first')
    const retention = groupOf(mounted.tree, '回收站')
    const retentionKids = childNodes(retention)
    const grid = byData(mounted.tree, 'data-cleanup-retention-grid', 'true')
    const stats = byData(mounted.tree, 'data-cleanup-retention-stats', 'true')
    assert.ok(retentionKids.includes(limitConfirm), 'the limit confirmation lives in the retention group')
    assert.equal(retentionKids.includes(byData(mounted.tree, 'data-cleanup-notices', 'true')), false, 'the notice is not in the group beside it')
    assert.ok(retentionKids.indexOf(limitConfirm) > retentionKids.indexOf(grid), 'it opens right below the two limit columns')
    assert.ok(retentionKids.indexOf(limitConfirm) < retentionKids.indexOf(stats), 'it opens above the trash stats, right next to the controls')
    assert.equal(childNodes(mounted.tree).includes(limitConfirm), false, 'not after the page-bottom actions and notices')
    const limitScrolled = []
    limitConfirm.props.ref.current = { scrollIntoView: (options) => limitScrolled.push(options) }
    mounted.flush()
    assert.equal(limitScrolled.length, 1)
    assert.equal(limitScrolled[0].block, 'center')
    assert.ok(limitConfirm.props.style.scrollMarginBottom >= 80)
    assert.equal(server.calls.some((call) => call.method === 'POST' && call.url.endsWith('/retention')), false, 'opening the confirmation still writes nothing')
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('retention columns are compact, with no empty feedback placeholder and no gap for feedback that does not exist', async () => {
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    const retention = groupOf(mounted.tree, '回收站')
    assert.ok(retention)
    const kids = childNodes(retention)
    const grid = byData(mounted.tree, 'data-cleanup-retention-grid', 'true')
    const stats = byData(mounted.tree, 'data-cleanup-retention-stats', 'true')
    assert.ok(grid && stats)
    assert.equal(kids[1], grid, 'the two limit columns are the first content of the group')
    assert.equal(kids[2], stats, 'the stats line follows the columns directly when nothing is pending')
    assert.equal(grid.props.style.display, 'grid')
    assert.match(grid.props.style.gridTemplateColumns, /repeat\(auto-fit, minmax\(/)
    assert.equal(grid.props.style.alignItems, 'start', 'columns do not stretch each other')
    assert.ok(grid.props.style.columnGap >= 12)
    assert.ok(retention.props.style.gap <= 8, 'the retention group gap is tightened')
    assert.equal(kids.filter((kid) => kid && kid.props && kid.props['data-cleanup-confirm'] !== undefined).length, 0)
    const rows = [rowOf(mounted.tree, 'maxDays'), rowOf(mounted.tree, 'maxBytesMb')]
    assert.deepEqual(childNodes(grid), rows)
    for (const rowEl of rows) {
      assert.equal(rowEl.props.style.margin, 0)
      assert.equal(rowEl.props.style.padding, '4px 0 0', 'no bottom padding under the hint adds to the stats gap')
    }
    assert.equal(findAll(mounted.tree, (node) => node.props && 'data-cleanup-item-feedback' in node.props).length, 0, 'no empty feedback placeholder is rendered')
    // A notice from an unrelated save is not a feedback placeholder in either column.
    switchOf(mounted.tree, 'autoAnalyze').props.onClick()
    await tick(20)
    mounted = rerenderSettings()
    assert.equal(findAll(mounted.tree, (node) => node.props && 'data-cleanup-item-feedback' in node.props).length, 0)
    assert.equal(findAll(mounted.tree, (node) => node.props && ('data-cleanup-saving' in node.props || 'data-cleanup-save-error' in node.props || 'data-cleanup-field-error' in node.props)).length, 0)
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('both retention numeric fields take their natural height with no fixed vertical size or growth', async () => {
  const server = makeSettingsServer()
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    // Resolve the shorthand the way a browser does, so a future refactor to
    // the longhand properties still has to keep a content-sized basis.
    const flexSizing = (style) => {
      const sizing = { grow: 0, shrink: 1, basis: 'auto' }
      if (typeof style.flex === 'string') {
        const parts = style.flex.trim().split(/\s+/)
        const numbers = parts.filter((part) => /^\d*\.?\d+$/.test(part)).map(Number)
        const basis = parts.find((part) => !/^\d*\.?\d+$/.test(part))
        if (basis === 'auto' && numbers.length === 0) {
          sizing.grow = 1
          sizing.shrink = 1
        } else if (basis === 'none') {
          sizing.shrink = 0
        } else {
          if (numbers[0] !== undefined) sizing.grow = numbers[0]
          if (numbers[1] !== undefined) sizing.shrink = numbers[1]
          if (basis !== undefined) sizing.basis = basis
        }
      }
      if (style.flexGrow !== undefined) sizing.grow = Number(style.flexGrow)
      if (style.flexShrink !== undefined) sizing.shrink = Number(style.flexShrink)
      if (style.flexBasis !== undefined) sizing.basis = style.flexBasis
      return sizing
    }
    for (const name of ['maxDays', 'maxBytesMb']) {
      const rowEl = rowOf(mounted.tree, name)
      assert.ok(rowEl, name + ': row is rendered')
      const fieldRoot = findElement(rowEl, (node) => node.type === 'label')
      assert.ok(fieldRoot, name + ': field root is rendered')
      const style = fieldRoot.props.style
      assert.equal(style.flexDirection, 'column', name + ': the field stacks label, input and hint')
      // The parent row is a vertical flex container, so a px flex-basis would
      // become a minimum height: natural height means no fixed height, no
      // vertical basis and no growth filling the column.
      for (const key of ['height', 'minHeight', 'maxHeight']) {
        assert.equal(style[key], undefined, name + ': no fixed vertical ' + key)
      }
      const sizing = flexSizing(style)
      assert.equal(sizing.grow, 0, name + ': the field does not grow to fill the column')
      assert.ok(sizing.basis === 'auto' || sizing.basis === 'content', name + ': the flex basis follows the content, not 180px')
      assert.equal(style.minWidth, 0, name + ': a narrow column can shrink below the old 180px floor')
      assert.equal(style.width, undefined, name + ': width still comes from the grid column')
      const hint = childNodes(fieldRoot)[2]
      assert.equal(hint.type, 'span', name + ': the hint stays below the input')
      const hintStyle = hint.props.style || {}
      for (const key of ['height', 'minHeight', 'maxHeight', 'whiteSpace']) {
        assert.equal(hintStyle[key], undefined, name + ': the hint wraps naturally without ' + key)
      }
      assert.notEqual(hintStyle.overflow, 'hidden', name + ': the hint is not clipped')
    }
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})

test('all four retention switch combinations align both labels and inputs and put disabled notes below the inputs', async () => {
  const combos = [
    { maxDays: 30, maxBytes: 1073741824, daysOn: true, bytesOn: true },
    { maxDays: 30, maxBytes: 0, daysOn: true, bytesOn: false },
    { maxDays: 0, maxBytes: 1073741824, daysOn: false, bytesOn: true },
    { maxDays: 0, maxBytes: 0, daysOn: false, bytesOn: false },
  ]
  const originalFetch = globalThis.fetch
  let mounted = null
  try {
    for (const combo of combos) {
      const name = 'days ' + (combo.daysOn ? 'on' : 'off') + ' / bytes ' + (combo.bytesOn ? 'on' : 'off')
      const server = makeSettingsServer({ maxDays: combo.maxDays, maxBytes: combo.maxBytes })
      globalThis.fetch = server.fetch
      mounted = await mountSettings()
      const grid = byData(mounted.tree, 'data-cleanup-retention-grid', 'true')
      assert.equal(grid.props.style.alignItems, 'start', name)
      assert.match(grid.props.style.gridTemplateColumns, /auto-fit/, name + ': narrow layouts can fall back to one column')
      const daysRow = rowOf(mounted.tree, 'maxDays')
      const bytesRow = rowOf(mounted.tree, 'maxBytesMb')
      assert.deepEqual(childNodes(grid), [daysRow, bytesRow], name + ': both columns are rendered')
      const inspectColumn = (rowEl, spec) => {
        const kids = childNodes(rowEl)
        const switchControl = findElement(rowEl, (node) => node.props && node.props['data-cleanup-switch'] === spec.switchName)
        const fieldRoot = findElement(rowEl, (node) => node.type === 'label')
        assert.ok(switchControl && fieldRoot, name + ': ' + spec.fieldName + ' column is complete')
        const switchRoot = kids[0]
        assert.equal(switchRoot.type, 'div')
        assert.equal(findElement(switchRoot, (node) => node === switchControl), switchControl, name + ': the switch header contains its control')
        assert.equal(kids[0], switchRoot, name + ': the switch is the header')
        assert.equal(kids[1], fieldRoot, name + ': the field follows the header')
        assert.equal(kids.length, 2, name + ': no feedback node is rendered when there is nothing to report')
        assert.equal(switchControl.props['aria-checked'], spec.enabled, name + ': ' + spec.switchName + ' state')
        assert.equal(textOf(switchRoot).trim(), spec.switchLabel, name + ': the header only holds its label')
        assert.doesNotMatch(textOf(switchRoot), /关闭时不按/, name + ': the off note is not in the header')
        const switchKids = childNodes(switchRoot)
        assert.equal(switchKids.length, 2, 'switch = control + label block')
        const labelBlock = switchKids[1]
        assert.equal(textOf(labelBlock).trim(), spec.switchLabel)
        const fieldKids = childNodes(fieldRoot)
        assert.equal(fieldKids.length, 3, name + ': field = label + input + hint')
        assert.equal(fieldKids[0].type, 'span')
        assert.equal(textOf(fieldKids[0]), spec.fieldLabel)
        assert.equal(fieldKids[1].type, 'input')
        assert.equal(fieldKids[1].props['data-cleanup-field'], spec.fieldName)
        assert.equal(fieldKids[1].props.disabled, !spec.enabled)
        assert.equal(fieldKids[2].type, 'span', name + ': the note is below the input')
        const hint = textOf(fieldKids[2])
        assert.ok(hint.length > 0, name + ': the field keeps its hint')
        if (spec.enabled) assert.doesNotMatch(hint, /关闭时不按/)
        else {
          assert.match(hint, /已停用/, name)
          assert.match(hint, spec.offNote, name)
        }
        return {
          switchStyle: JSON.stringify(switchRoot.props.style),
          fieldStyle: JSON.stringify(fieldRoot.props.style),
          labelStyle: JSON.stringify(childNodes(labelBlock)[0].props.style),
        }
      }
      const days = inspectColumn(daysRow, { switchName: 'maxDaysEnabled', switchLabel: '启用天数限制', fieldName: 'maxDays', fieldLabel: '保留天数', enabled: combo.daysOn, offNote: /关闭时不按天数清理/ })
      const bytes = inspectColumn(bytesRow, { switchName: 'maxBytesEnabled', switchLabel: '启用容量限制', fieldName: 'maxBytesMb', fieldLabel: '容量上限（MB）', enabled: combo.bytesOn, offNote: /关闭时不按容量清理/ })
      assert.equal(days.switchStyle, bytes.switchStyle, name + ': both switch headers have the same layout recipe')
      assert.equal(days.fieldStyle, bytes.fieldStyle, name + ': both field blocks have the same layout recipe')
      assert.equal(days.labelStyle, bytes.labelStyle, name + ': both switch labels have the same style')
      mounted.unmount()
      mounted = null
    }
  } finally {
    if (mounted) mounted.unmount()
    globalThis.fetch = originalFetch
    factory.__test.setSettingsTiming()
  }
})
test('retention parsers require positive integers while 0 stays a compatible stored value', () => {
  const { tightensLimit, parseRetentionDays, parseRetentionMegabytes, MB_MAX, formatMegabytes } = factory.__test
  assert.equal(tightensLimit(30, 14), true)
  assert.equal(tightensLimit(14, 30), false)
  assert.equal(tightensLimit(0, 7), true, 'unlimited to limited is a tightening')
  assert.equal(tightensLimit(7, 0), false, 'limited to unlimited is a relaxation')
  assert.equal(tightensLimit(0, 0), false)
  for (const bad of ['', '0', '-1', '4.5', '3651', '99999']) {
    assert.equal(parseRetentionDays(bad).ok, false, 'days rejects ' + JSON.stringify(bad))
  }
  assert.equal(parseRetentionDays('1').value, 1)
  assert.equal(parseRetentionDays('3650').value, 3650)
  for (const bad of ['', '0', '-1', '1.5', String(MB_MAX + 1)]) {
    assert.equal(parseRetentionMegabytes(bad).ok, false, 'capacity rejects ' + JSON.stringify(bad))
  }
  assert.equal(parseRetentionMegabytes('1').value, 1)
  assert.equal(parseRetentionMegabytes(String(MB_MAX)).value, MB_MAX)
  assert.ok(MB_MAX * 1024 * 1024 <= 1e13, 'the maximum offered stays under the host byte cap')
  assert.equal(formatMegabytes(0), '不限')
  assert.equal(formatMegabytes(1024 * 1024), '1 MB')
  assert.equal(formatMegabytes(1024 * 1024 * 1024), '1024 MB')
  assert.equal(formatMegabytes(1500000), '1.43 MB')
})

test('the panel names its tabs clearly and badges whether the analysed session is the one the panel came from', async () => {
  const originalFetch = globalThis.fetch
  const seed = 'session-seed-aaa'
  const other = 'session-other-bbb'
  const calls = []
  globalThis.fetch = (url, options) => {
    const target = String(url)
    const method = (options && options.method) || 'GET'
    calls.push({ url: target, options: options || {} })
    if (target.endsWith('/preferences')) return jsonResponse({ preferences: { autoAnalyze: false, modelMode: 'follow', provider: null, model: null, strategy: 'basic' }, file: 'policy.json' })
    if (target.includes('/sessions?archive=')) return jsonResponse({ sessions: [{ sessionId: other, title: '另一个会话', cwd: 'E:\\somewhere', hasBaseline: true, running: false, lastActiveAt: 2, createdAt: 1, archived: false }] })
    if (target.endsWith('/analyze')) return jsonResponse({ analysisId: 'analysis-other' })
    if (target.includes('/analysis?id=')) return Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'no such analysis' }) })
    throw new Error('unexpected fetch: ' + target)
  }
  try {
    const header = slots.get('conversation.session.header.actions:session-tidy').component
    runtime.render(header, { sessionId: seed }).tree.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const overlay = slots.get('shell.overlay:session-tidy').component
    const shell = runtime.render(overlay, { sessionId: seed }).tree
    const boundary = new shell.type(shell.props)
    const child = boundary.render()
    let mounted = runtime.render(child.type, child.props)
    let scope = findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-session-scope'] !== undefined)
    assert.equal(scope.props['data-cleanup-session-scope'], 'current')
    assert.equal(textOf(scope), '当前会话', 'the session the panel was opened from is the current one')
    const tabs = () => findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-tabs'] === 'true')
    assert.deepEqual(tabs().props.children.map((node) => textOf(node)), ['分析详情', '全部会话', '回收站'])
    // Switch to 全部会话, load the list, and pick the other session.
    const allTab = findElement(mounted.tree, (node) => node.type === 'button' && node.props.role === 'tab' && textOf(node) === '全部会话')
    allTab.props.onClick()
    mounted = runtime.render(child.type, child.props, { keep: true })
    mounted.flush()
    await new Promise((resolve) => setTimeout(resolve, 20))
    mounted = runtime.render(child.type, child.props, { keep: true })
    const analyseOther = findElement(mounted.tree, (node) => node.type === 'button' && textOf(node) === '分析')
    assert.ok(analyseOther, 'the other session row offers 分析')
    analyseOther.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 20))
    mounted = runtime.render(child.type, child.props, { keep: true })
    assert.deepEqual(tabs().props.children.map((node) => textOf(node)), ['分析详情', '全部会话', '回收站'], 'the detail tab keeps its name')
    scope = findElement(mounted.tree, (node) => node.props && node.props['data-cleanup-session-scope'] !== undefined)
    assert.equal(scope.props['data-cleanup-session-scope'], 'other')
    assert.equal(textOf(scope), '其他会话', 'analysing another session is labelled as such')
    assert.match(textOf(mounted.tree), new RegExp(other.slice(0, 16)))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the send-to-session link is short and explains the context cost in its tooltip', () => {
  const header = slots.get('conversation.session.header.actions:session-tidy').component
  runtime.render(header, { sessionId: 'session-link' }).tree.props.onClick()
  const tree = renderPanel('session-link')
  const link = findElement(tree, (node) => node.props && node.props['data-cleanup-send-to-session'] === 'true')
  assert.ok(link, 'the fallback link is rendered in the footer')
  assert.equal(textOf(link), '交由被分析会话自行处理...')
  assert.match(link.props.title, /把清理流程发进被分析的会话/)
  assert.match(link.props.title, /会作为用户消息发进该会话的上下文/)
  assert.match(link.props.title, /清理仍需你确认，不会自动执行/)
  assert.doesNotMatch(textOf(link), /token/)
})


// ── interactive panel regressions (R-54) ────────────────────────────────────
// The smoke runtime above renders once. The analysis panel depends on real
// effect scheduling after tab switches, async responses and state updates, so
// these tests use a tiny React that keeps hook state, runs effects when their
// deps change (with cleanup), and renders again after a setter was called.

function createPanelReact() {
  let hooks = []
  let hookIndex = 0
  let dirty = false
  let pendingEffects = []
  let cleanups = new Map()
  let tree = null
  let Component = null
  let props = null

  const depsChanged = (left, right) => !left || !right || left.length !== right.length || left.some((value, i) => !Object.is(value, right[i]))

  const React = {
    Component: class {
      constructor(initialProps) { this.props = initialProps; this.state = {} }
      setState(patch) { this.state = { ...this.state, ...(typeof patch === 'function' ? patch(this.state) : patch) } }
    },
    createElement(type, elementProps, ...children) {
      const merged = { ...(elementProps || {}) }
      if (children.length > 0) merged.children = children.length === 1 ? children[0] : children
      return { type, props: merged }
    },
    useState(initial) {
      const slot = hookIndex++
      if (!(slot in hooks)) hooks[slot] = { value: typeof initial === 'function' ? initial() : initial }
      const entry = hooks[slot]
      return [entry.value, (next) => {
        const value = typeof next === 'function' ? next(entry.value) : next
        if (Object.is(value, entry.value)) return
        entry.value = value
        dirty = true
      }]
    },
    useRef(initial) {
      const slot = hookIndex++
      if (!(slot in hooks)) hooks[slot] = { current: initial }
      return hooks[slot]
    },
    useCallback(fn, deps) {
      const slot = hookIndex++
      const previous = hooks[slot]
      if (!previous || depsChanged(previous.deps, deps)) hooks[slot] = { fn, deps }
      return hooks[slot].fn
    },
    useMemo(fn, deps) {
      const slot = hookIndex++
      const previous = hooks[slot]
      if (!previous || depsChanged(previous.deps, deps)) hooks[slot] = { value: fn(), deps }
      return hooks[slot].value
    },
    useEffect(fn, deps) {
      const slot = hookIndex++
      const previous = hooks[slot]
      if (!previous || !deps || depsChanged(previous.deps, deps)) {
        hooks[slot] = { deps }
        pendingEffects.push({ slot, fn })
      }
    },
    useLayoutEffect(fn, deps) {
      const slot = hookIndex++
      const previous = hooks[slot]
      if (!previous || !deps || depsChanged(previous.deps, deps)) {
        hooks[slot] = { deps }
        pendingEffects.push({ slot, fn })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const slot = hookIndex++
      if (!(slot in hooks)) {
        const unsubscribe = subscribe(() => { dirty = true })
        hooks[slot] = { unsubscribe }
      }
      return getSnapshot()
    },
  }

  function renderAndFlush() {
    let rounds = 0
    do {
      dirty = false
      hookIndex = 0
      pendingEffects = []
      tree = Component(props)
      const effects = pendingEffects
      pendingEffects = []
      for (const item of effects) {
        const previous = cleanups.get(item.slot)
        if (typeof previous === 'function') { cleanups.delete(item.slot); previous() }
        const cleanup = item.fn()
        if (typeof cleanup === 'function') cleanups.set(item.slot, cleanup)
      }
      if (++rounds > 100) throw new Error('interactive runtime did not settle')
    } while (dirty)
    return tree
  }

  return {
    React,
    mount(component, initialProps) {
      Component = component
      props = initialProps
      hooks = []
      cleanups = new Map()
      renderAndFlush()
      return {
        get tree() { return tree },
        flush() { return renderAndFlush() },
        async settle(ms = 5) {
          await new Promise((resolve) => setTimeout(resolve, ms))
          return renderAndFlush()
        },
        async waitFor(predicate, label = 'condition', timeout = 4000) {
          const start = Date.now()
          while (Date.now() - start < timeout) {
            renderAndFlush()
            if (predicate(tree)) return tree
            await new Promise((resolve) => setTimeout(resolve, 12))
          }
          renderAndFlush()
          if (predicate(tree)) return tree
          throw new Error('timed out waiting for ' + label + ': ' + textOf(tree).replace(/\s+/g, ' ').slice(0, 400))
        },
        unmount() {
          for (const cleanup of [...cleanups.values()].reverse()) if (typeof cleanup === 'function') cleanup()
          cleanups.clear()
          hooks = []
        },
      }
    },
  }
}

function makeInteractivePanel(options = {}) {
  const reactRuntime = createPanelReact()
  let moduleFactory = null
  const windowListeners = new Map()
  const localWindow = {
    __ModuleLoader__: { load(definition) { moduleFactory = definition.factory } },
    location: { href: 'http://panel.test/current' },
    addEventListener(type, listener) {
      if (!windowListeners.has(type)) windowListeners.set(type, [])
      windowListeners.get(type).push(listener)
    },
    removeEventListener(type, listener) {
      const list = windowListeners.get(type)
      if (!list) return
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    },
    confirm: options.confirm || (() => true),
  }
  const evaluateBundle = new Function('window', 'globalThis', source + '\n//# sourceURL=client-panel-interaction.js')
  evaluateBundle(localWindow, globalThis)
  const interactiveFactory = moduleFactory((name) => {
    if (name === 'react') return reactRuntime.React
    throw new Error('unexpected require: ' + name)
  })
  const interactiveSlots = new Map()
  const promptCalls = []
  const appendCalls = []
  const promptImpl = options.prompt || (async () => ({ ok: true }))
  const interactiveCtx = {
    inject(_names, callback) {
      if (options.noChannel) return
      callback({ remote: { session: {
        prompt: async (args) => { promptCalls.push(args); return await promptImpl(args) },
        append: (...args) => { appendCalls.push(args) },
      } } })
    },
    slots: {
      inject(name, callback) { callback() },
      register(definition, component) { interactiveSlots.set(definition.name + ':' + definition.id, { definition, component }); return () => {} },
    },
  }
  interactiveFactory.apply(interactiveCtx)
  const header = interactiveSlots.get('conversation.session.header.actions:session-tidy').component
  const overlay = interactiveSlots.get('shell.overlay:session-tidy').component
  const shell = overlay()
  const boundary = new shell.type(shell.props)
  const child = boundary.render()
  const mounted = reactRuntime.mount(child.type, child.props)
  return {
    factory: interactiveFactory,
    mounted,
    promptCalls,
    appendCalls,
    window: localWindow,
    menuItem() {
      const entry = interactiveSlots.get('sidebar.workspaces.session.menu.item:session-tidy')
      assert.ok(entry, 'the sidebar session menu entry is registered')
      return entry.component
    },
    open(sessionId) {
      const button = header({ sessionId })
      assert.ok(button && typeof button.props.onClick === 'function', 'the header button opens the panel')
      button.props.onClick()
      mounted.flush()
    },
    openWithoutSession() {
      interactiveFactory.__test.openPanel()
      mounted.flush()
    },
    tree() { return mounted.tree },
    tab(label) {
      const tab = findElement(mounted.tree, (node) => node.type === 'button' && node.props.role === 'tab' && textOf(node) === label)
      assert.ok(tab, 'the ' + label + ' tab exists')
      tab.props.onClick()
      mounted.flush()
    },
    emitWindow(type, event = {}) {
      for (const listener of [...(windowListeners.get(type) || [])]) listener(event)
      mounted.flush()
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function panelJob(sessionId, analysisId, state = 'done') {
  const job = { analysisId, state }
  if (state === 'failed') job.error = 'boom'
  if (state === 'cancelled') job.error = 'cancelled by user'
  if (state === 'done') {
    job.result = {
      root: 'E:\\work\\' + sessionId,
      rules: { source: 'cleanup.json' },
      strategy: 'basic',
      digest: 'digest-' + sessionId,
      entries: [{ id: 'i1', path: sessionId + '.log', size: 12, mtimeMs: 1, approx: false, verdict: 'purge', reason: 'r-' + sessionId, by: 'rule' }],
      note: 'note-' + sessionId,
      model: { provider: 'test', model: 'm1', source: 'default' },
    }
  }
  return job
}

function makePanelServer(options = {}) {
  const calls = []
  let sequence = 0
  const state = {
    preferences: { autoAnalyze: options.autoAnalyze !== false, modelMode: 'follow', provider: null, model: null, strategy: 'basic', ...(options.preferences || {}) },
    retention: {
      policy: { maxDays: 30, maxBytes: 1024 * 1024 * 1024, ...(options.retention && options.retention.policy ? options.retention.policy : {}) },
      trash: { batches: 0, files: 0, bytes: 0, ...(options.retention && options.retention.trash ? options.retention.trash : {}) },
      file: (options.retention && options.retention.file) || 'policy.json',
    },
    sessions: options.sessions || [],
    trashBatches: options.trashBatches || { batches: [], summary: { batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0 } },
    titles: {
      ...Object.fromEntries((options.sessions || []).map((row) => [row.sessionId, row.title])),
      ...(options.titles || {}),
    },
    jobs: new Map(),
    cancelled: [],
    purges: [],
  }
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    const method = init.method || 'GET'
    const call = { url: target, method, options: init }
    if (init.body) call.body = JSON.parse(init.body)
    calls.push(call)
    if (options.handle) {
      const handled = options.handle(call, state)
      if (handled !== undefined) return await handled
    }
    if (target.endsWith('/preferences')) return jsonResponse({ preferences: state.preferences, file: 'policy.json' })
    if (target.endsWith('/retention?policyOnly=1')) return jsonResponse(state.retention)
    if (target.endsWith('/trash-batches')) return jsonResponse(state.trashBatches)
    if (target.includes('/sessions?archive=') || target.endsWith('/sessions')) {
      const params = new URL(target, 'http://panel.test').searchParams
      const archive = params.get('archive') || 'unarchived'
      const q = String(params.get('q') || '').trim().toLowerCase()
      const scoped = state.sessions.filter((row) => archive === 'all' || (archive === 'archived' ? row.archived === true : row.archived !== true))
      const rows = q === '' ? scoped : scoped.filter((row) => [row.title, row.cwd, row.sessionId]
        .some((value) => typeof value === 'string' && value.toLowerCase().includes(q)))
      return jsonResponse({ sessions: rows.slice(0, 100), hasMore: rows.length > 100, total: rows.length })
    }
    if (target.includes('/session-title?id=')) {
      const sessionId = decodeURIComponent(target.split('id=')[1].split('&')[0])
      const raw = state.titles[sessionId]
      const title = typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null
      return jsonResponse({ sessionId, title, source: title ? 'cache' : null })
    }
    if (target.endsWith('/analyze')) {
      const analysisId = 'analysis-' + (++sequence)
      const sessionId = call.body.sessionId
      const jobState = typeof options.jobState === 'function' ? options.jobState(sessionId, analysisId, state) : 'done'
      const job = typeof options.job === 'function' ? options.job(sessionId, analysisId, jobState) : panelJob(sessionId, analysisId, jobState)
      state.jobs.set(analysisId, { sessionId, job })
      return jsonResponse({ analysisId })
    }
    if (target.includes('/analysis?id=')) {
      const analysisId = decodeURIComponent(target.split('id=')[1].split('&')[0])
      const entry = state.jobs.get(analysisId)
      if (!entry) return Promise.resolve({ ok: false, status: 404, json: async () => ({ error: 'no such analysis' }) })
      return jsonResponse(entry.job)
    }
    if (target.endsWith('/analysis/cancel')) {
      const analysisId = call.body.analysisId
      state.cancelled.push(analysisId)
      const entry = state.jobs.get(analysisId)
      if (entry) entry.job = { ...entry.job, state: 'cancelled', error: 'cancelled by user' }
      return jsonResponse({ ok: true })
    }
    if (target.endsWith('/purge')) {
      state.purges.push(call.body)
      const moved = call.body.paths.map((relative) => ({ path: relative, size: 12 }))
      const digest = 'digest-after-' + state.purges.length
      const entry = state.jobs.get(call.body.analysisId)
      if (entry && entry.job && entry.job.result) {
        const movedSet = new Set(moved.map((file) => file.path))
        const entries = entry.job.result.entries.filter((item) => !movedSet.has(item.path))
        const counts = { purge: 0, keep: 0, unsure: 0 }
        for (const item of entries) counts[item.verdict] = (counts[item.verdict] || 0) + 1
        entry.job = {
          ...entry.job,
          result: {
            ...entry.job.result,
            entries,
            counts,
            approximate: entries.some((item) => item.approx === true),
            digest,
          },
        }
      }
      return jsonResponse({
        manifest: { id: 'batch-' + state.purges.length, bytes: moved.length * 12, files: moved.length },
        moved,
        refused: [],
        failed: [],
        digest,
      })
    }
    throw new Error('unexpected fetch: ' + target)
  }
  return { calls, state, fetch: fetchImpl }
}

const analyzeSessions = (server) => server.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/analyze')).map((call) => call.body.sessionId)
const analysisReads = (server, analysisId) => server.calls.filter((call) => call.method === 'GET' && call.url.includes('/analysis?id=') && (!analysisId || decodeURIComponent(call.url.split('id=')[1]) === analysisId))

function findAnalyzeRow(tree, title) {
  const rows = findAll(tree, (node) => node.type === 'div' && node.props && node.props.style && typeof node.props.style.gridTemplateColumns === 'string' && node.props.style.gridTemplateColumns.startsWith('minmax(0,1fr)'))
  const row = rows.find((node) => textOf(node).includes(title))
  return row ? findElement(row, (node) => node.type === 'button' && textOf(node) === '分析') : null
}

function findCheckboxFor(tree, fileName) {
  const row = findElement(tree, (node) => node.type === 'label' && textOf(node).includes(fileName))
  return row ? findElement(row, (node) => node.type === 'input' && node.props.type === 'checkbox') : null
}

function purgeDialog(tree) {
  return byData(tree, 'data-cleanup-purge-dialog', 'true')
}

function purgeControl(tree, part) {
  return byData(tree, 'data-cleanup-purge-' + part, 'true')
}

function purgeEntryButton(tree) {
  return findElement(tree, (node) => node.type === 'button' && node.props && node.props['data-cleanup-purge-entry'] === 'true')
    || findElement(tree, (node) => node.type === 'button' && (textOf(node) === '清理所选' || textOf(node) === '处理中…'))
}

function clickPurgeAndConfirm(app) {
  const purgeButton = purgeEntryButton(app.tree())
  assert.ok(purgeButton, 'the purge button is rendered')
  purgeButton.props.onClick()
  app.mounted.flush()
  const confirm = purgeControl(app.tree(), 'confirm')
  assert.ok(confirm, 'the in-panel purge confirmation opens')
  confirm.props.onClick()
  app.mounted.flush()
}

function scopeOf(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-scope'] !== undefined)
}

function panelReady(tree, sessionId) {
  return textOf(tree).includes(sessionId + '.log') && Boolean(byData(tree, 'data-cleanup-panel', 'done'))
}

const panelSessions = [
  { sessionId: 'session-a', title: 'A session', cwd: 'E:\\work\\session-a', hasBaseline: true, running: false, lastActiveAt: 2, createdAt: 1 },
  { sessionId: 'session-b', title: 'B session', cwd: 'E:\\work\\session-b', hasBaseline: true, running: false, lastActiveAt: 3, createdAt: 1 },
  { sessionId: 'session-c', title: 'C session', cwd: 'E:\\work\\session-c', hasBaseline: true, running: false, lastActiveAt: 4, createdAt: 1 },
]

test('auto analysis stays with the explicitly chosen other session and tab round trips never restart it', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'automatic analysis of the seed session')
    assert.deepEqual(analyzeSessions(server), [seed], 'opening starts one analysis for the current session')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')

    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    const analyseOther = findAnalyzeRow(app.tree(), 'B session')
    assert.ok(analyseOther, 'the other session row offers an analysis button')
    analyseOther.props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'the chosen other session analysis')
    assert.deepEqual(analyzeSessions(server), [seed, other], 'only A (automatic) and B (explicit) were posted')

    const scope = scopeOf(app.tree())
    assert.equal(scope.props['data-cleanup-session-scope'], 'other')
    assert.equal(textOf(scope), '其他会话')
    let text = textOf(app.tree())
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.match(text, /session-b\.log/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.doesNotMatch(text, /工作区：E:\\work\\session-a/)

    for (let round = 0; round < 2; round += 1) {
      app.tab('全部会话')
      await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list on round trip ' + round)
      app.tab('分析详情')
      await app.mounted.settle(20)
    }
    await app.mounted.settle(450)
    assert.deepEqual(analyzeSessions(server), [seed, other], 'tab round trips never post /analyze again')
    text = textOf(app.tree())
    assert.match(text, /session-b\.log/)
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('retry and handoff keep targeting the chosen session, and choosing A again works', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  let bRuns = 0
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call) {
      if (call.method === 'POST' && call.url.endsWith('/analyze') && call.body.sessionId === other) bRuns += 1
      return undefined
    },
    jobState(sessionId) {
      if (sessionId === other && bRuns === 1) return 'failed'
      return 'done'
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'A done')
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'failed') && textOf(tree).includes('分析失败'), 'B failed')
    assert.deepEqual(analyzeSessions(server), [seed, other])

    const retry = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '重新分析')
    assert.ok(retry, 'the failed analysis offers a retry')
    retry.props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B retry done')
    assert.deepEqual(analyzeSessions(server), [seed, other, other], 'retry targets the chosen session, not the seed')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')

    const send = findElement(app.tree(), (node) => node.props && node.props['data-cleanup-send-to-session'] === 'true')
    assert.ok(send, 'the handoff link is present')
    send.props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 0, 'the first click only opens the confirmation (R-64)')
    const confirmSend = findElement(app.tree(), (node) => node.props && node.props['data-cleanup-handoff-confirm'] === 'true')
    assert.ok(confirmSend, 'the handoff confirmation is showing')
    confirmSend.props.onClick()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'the confirmed handoff sends one message')
    assert.equal(app.promptCalls[0].sessionId, other, 'the handoff goes to the analysed session B')

    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('A session'), 'the session list with A')
    findAnalyzeRow(app.tree(), 'A session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'explicit choice back to A')
    assert.deepEqual(analyzeSessions(server), [seed, other, other, seed])
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    const text = textOf(app.tree())
    assert.match(text, /session-a\.log/)
    assert.match(text, /工作区：E:\\work\\session-a/)
    assert.doesNotMatch(text, /session-b\.log/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a late /analyze response from the automatic session cannot override an explicit pick', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const lateResponse = deferred()
  let lateStarted = false
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call, state) {
      if (!lateStarted && call.method === 'POST' && call.url.endsWith('/analyze') && call.body.sessionId === seed) {
        lateStarted = true
        return lateResponse.promise.then(() => {
          state.jobs.set('analysis-late-a', { sessionId: seed, job: panelJob(seed, 'analysis-late-a', 'done') })
          return jsonResponse({ analysisId: 'analysis-late-a' })
        })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor(() => analyzeSessions(server).length === 1, 'the automatic request to be sent')
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done while A is still pending')
    assert.deepEqual(analyzeSessions(server), [seed, other])

    lateResponse.resolve()
    await app.mounted.settle(450)
    assert.deepEqual(analyzeSessions(server), [seed, other], 'the late response did not start another analysis')
    assert.equal(analysisReads(server, 'analysis-late-a').length, 0, 'the late response never began polling')
    const text = textOf(app.tree())
    assert.match(text, /session-b\.log/)
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a late poll response from the previous session cannot overwrite the new result or selection', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  let pollGate = null
  let pollRequested = false
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call, state) {
      if (!pollRequested && call.method === 'GET' && call.url.includes('/analysis?id=analysis-1')) {
        pollRequested = true
        pollGate = deferred()
        return pollGate.promise.then(() => jsonResponse(state.jobs.get('analysis-1').job))
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor(() => pollRequested, 'the first poll for A to be in flight', 2500)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done')
    assert.deepEqual(analyzeSessions(server), [seed, other])

    const box = findCheckboxFor(app.tree(), other + '.log')
    assert.ok(box, 'B entry has a checkbox')
    assert.equal(box.props.checked, false)
    box.props.onChange()
    app.mounted.flush()
    assert.equal(findCheckboxFor(app.tree(), other + '.log').props.checked, true, 'B selection is checked')

    pollGate.resolve()
    await app.mounted.settle(450)
    const text = textOf(app.tree())
    assert.match(text, /session-b\.log/)
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    assert.equal(findCheckboxFor(app.tree(), other + '.log').props.checked, true, 'stale A completion did not clear B selection')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a late cancel refresh from the previous session cannot overwrite the new session', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const cancelGate = deferred()
  let cancelRefreshStarted = false
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    jobState(sessionId) { return sessionId === seed ? 'running' : 'done' },
    handle(call, state) {
      if (call.method === 'GET' && call.url.includes('/analysis?id=analysis-1') && state.cancelled.includes('analysis-1') && !cancelRefreshStarted) {
        cancelRefreshStarted = true
        return cancelGate.promise.then(() => jsonResponse(state.jobs.get('analysis-1').job))
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor(() => analysisReads(server, 'analysis-1').length > 0, 'the first poll for A to return')
    await app.mounted.settle(30)
    assert.ok(byData(app.tree(), 'data-cleanup-panel', 'running'))
    const cancelButton = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '取消')
    assert.ok(cancelButton, 'A running job offers cancel')
    cancelButton.props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor(() => cancelRefreshStarted, 'the cancel refresh to be in flight')
    assert.ok(server.calls.some((call) => call.method === 'POST' && call.url.endsWith('/analysis/cancel') && call.body.analysisId === 'analysis-1'))

    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done')
    assert.deepEqual(analyzeSessions(server), [seed, other])

    cancelGate.resolve()
    await app.mounted.settle(450)
    const text = textOf(app.tree())
    assert.match(text, /session-b\.log/)
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a late purge refresh cannot overwrite the new session or clear its selection, and purge keeps its analysis binding', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const purgeGate = deferred()
  let purgeRequested = false
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call) {
      if (call.method === 'POST' && call.url.endsWith('/purge')) {
        purgeRequested = true
        return purgeGate.promise.then(() => jsonResponse({
          manifest: { id: 'batch-late', bytes: 12, files: call.body.paths.length },
          moved: call.body.paths.map((relative) => ({ path: relative, size: 12 })),
          refused: [],
          failed: [],
          digest: 'digest-after-1',
        }))
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel({ confirm: () => true })
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'A done')
    const aBox = findCheckboxFor(app.tree(), seed + '.log')
    aBox.props.onChange()
    app.mounted.flush()
    clickPurgeAndConfirm(app)
    await app.mounted.waitFor(() => purgeRequested, 'the purge request to be in flight')
    const purgeCall = server.calls.find((call) => call.method === 'POST' && call.url.endsWith('/purge'))
    assert.equal(purgeCall.body.analysisId, 'analysis-1', 'purge is bound to the analysed job')
    assert.deepEqual(purgeCall.body.paths, [seed + '.log'])
    assert.equal(purgeCall.body.digest, 'digest-' + seed, 'purge is bound to the analysed result digest')

    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done while A purge is pending')
    const bBox = findCheckboxFor(app.tree(), other + '.log')
    bBox.props.onChange()
    app.mounted.flush()
    assert.equal(findCheckboxFor(app.tree(), other + '.log').props.checked, true)

    purgeGate.resolve()
    await app.mounted.settle(450)
    const text = textOf(app.tree())
    assert.match(text, /session-b\.log/)
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    assert.equal(findCheckboxFor(app.tree(), other + '.log').props.checked, true, 'stale purge completion did not clear B selection')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('preferences arriving after an explicit analysis do not replace its target', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const prefsGate = deferred()
  let prefsRequested = false
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call, state) {
      if (call.method === 'GET' && call.url.endsWith('/preferences')) {
        prefsRequested = true
        return prefsGate.promise.then(() => jsonResponse({ preferences: state.preferences, file: 'policy.json' }))
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor(() => prefsRequested, 'the preferences read to be in flight')
    assert.deepEqual(analyzeSessions(server), [], 'no automatic analysis starts before preferences are known')
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done before preferences arrive')
    assert.deepEqual(analyzeSessions(server), [other])

    prefsGate.resolve()
    await app.mounted.settle(450)
    assert.deepEqual(analyzeSessions(server), [other], 'late autoAnalyze=true did not start A over the explicit B analysis')
    const text = textOf(app.tree())
    assert.match(text, /session-b\.log/)
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('closing and reopening resets the old target and selection and follows the fresh preference', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'A done')
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done')
    findCheckboxFor(app.tree(), other + '.log').props.onChange()
    app.mounted.flush()
    const close = () => {
      const button = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
      button.props.onClick()
      app.mounted.flush()
      assert.equal(app.tree(), null, 'the panel is closed')
    }
    close()

    server.state.preferences.autoAnalyze = false
    app.open(seed)
    await app.mounted.settle(60)
    const offText = textOf(app.tree())
    assert.match(offText, /自动分析已关闭/)
    assert.doesNotMatch(offText, /session-a\.log|session-b\.log/, 'old results are not shown after reopening')
    assert.ok(findElement(app.tree(), (node) => node.props && node.props['data-cleanup-panel'] === 'idle'), 'no old job survives the reopen')
    assert.deepEqual(analyzeSessions(server), [seed, other], 'reopening with auto off starts nothing')

    close()
    server.state.preferences.autoAnalyze = true
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'the reopened automatic analysis')
    assert.deepEqual(analyzeSessions(server), [seed, other, seed], 'reopening with auto on starts the seed once again')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    const text = textOf(app.tree())
    assert.match(text, /session-a\.log/)
    assert.doesNotMatch(text, /session-b\.log/)
    assert.equal(findCheckboxFor(app.tree(), seed + '.log').props.checked, false, 'the old selection does not carry over')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a changed seed resets the old target and selection and starts the new session per preference', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const third = 'session-c'
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'A done')
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done')
    findCheckboxFor(app.tree(), other + '.log').props.onChange()
    app.mounted.flush()

    app.open(third)
    await app.mounted.waitFor((tree) => panelReady(tree, third), 'C auto analysis')
    assert.deepEqual(analyzeSessions(server), [seed, other, third])
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    const text = textOf(app.tree())
    assert.match(text, /session-c\.log/)
    assert.match(text, /工作区：E:\\work\\session-c/)
    assert.doesNotMatch(text, /session-b\.log/)
    assert.equal(findCheckboxFor(app.tree(), third + '.log').props.checked, false)
    await app.mounted.settle(450)
    assert.deepEqual(analyzeSessions(server), [seed, other, third], 'the old target never restarts')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

// ── interactive panel regressions (R-55) ────────────────────────────────────
function titleNode(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-title'] === 'true')
}

function titleRequests(server) {
  return server.calls
    .filter((call) => call.method === 'GET' && call.url.includes('/session-title?id='))
    .map((call) => decodeURIComponent(call.url.split('id=')[1].split('&')[0]))
}

test('the detail shows the sidebar title on first open with auto analysis off, without opening the session list', async () => {
  const seed = 'session-a'
  const server = makePanelServer({ autoAnalyze: false, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => titleNode(tree) && textOf(titleNode(tree)) === 'A session', 'the seed title')
    const node = titleNode(app.tree())
    assert.equal(textOf(node), 'A session', 'the detail defaults to the sidebar title, not the id')
    assert.equal(node.props['data-cleanup-session-id'], seed)
    assert.equal(node.props.title, 'A session\nSession ID: ' + seed, 'the tooltip carries the full title and full Session ID')
    assert.equal(node.props.style.whiteSpace, 'nowrap', 'a long title stays on one line')
    assert.equal(node.props.style.overflow, 'hidden')
    assert.equal(node.props.style.textOverflow, 'ellipsis', 'the long title is ellipsized in CSS')
    assert.equal(node.props.style.minWidth, 0, 'the title can shrink inside the flex row')
    assert.equal(node.props.style.flex, '0 1 auto')
    const identity = findElement(app.tree(), (n) => n.props && n.props['data-cleanup-session-identity'] === 'true')
    assert.ok(identity, 'the title and badge share one identity row')
    assert.equal(identity.props.style.display, 'inline-flex')
    assert.equal(identity.props.style.minWidth, 0)
    const scope = scopeOf(app.tree())
    assert.equal(scope.props['data-cleanup-session-scope'], 'current')
    assert.equal(textOf(scope), '当前会话')
    assert.equal(scope.props.style.flex, '0 0 auto', 'the badge never shrinks away beside a long title')
    assert.equal(scope.props.style.whiteSpace, 'nowrap')
    assert.deepEqual(titleRequests(server), [seed], 'the title is looked up by the actual target id')
    assert.deepEqual(analyzeSessions(server), [], 'the title lookup does not start an analysis')
    assert.equal(server.calls.some((call) => call.url.includes('/sessions?archive=')), false, 'the capped session list is not needed for the first-open title')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a late title reply for the previous target cannot label the chosen other session', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const lateTitle = deferred()
  let seedTitleRequested = false
  const server = makePanelServer({
    autoAnalyze: false,
    sessions: panelSessions,
    handle(call) {
      if (call.method === 'GET' && call.url.includes('/session-title?id=') && decodeURIComponent(call.url.split('id=')[1].split('&')[0]) === seed && !seedTitleRequested) {
        seedTitleRequested = true
        return lateTitle.promise.then(() => jsonResponse({ sessionId: seed, title: '迟到的 A 标题', source: 'cache' }))
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor(() => seedTitleRequested, 'the seed title request in flight')
    assert.equal(textOf(titleNode(app.tree())), seed, 'until the title arrives the full id is shown')
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other) && textOf(titleNode(tree)) === 'B session', 'B result and title')
    assert.equal(titleNode(app.tree()).props.title, 'B session\nSession ID: ' + other)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    lateTitle.resolve()
    await app.mounted.settle(80)
    assert.equal(textOf(titleNode(app.tree())), 'B session', 'the late A title did not replace B title')
    assert.equal(titleNode(app.tree()).props.title, 'B session\nSession ID: ' + other)
    assert.equal(titleNode(app.tree()).props['data-cleanup-session-id'], other)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('retrying and reopening keep each target title and reset to the panel seed title', async () => {
  const seed = 'session-a'
  const other = 'session-b'
  const third = 'session-c'
  let bRuns = 0
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    jobState(sessionId) {
      if (sessionId === other) { bRuns += 1; if (bRuns === 1) return 'failed' }
      return 'done'
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed) && textOf(titleNode(tree)) === 'A session', 'A done with its title')
    assert.equal(titleNode(app.tree()).props.title, 'A session\nSession ID: ' + seed)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')

    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'failed') && textOf(titleNode(tree)) === 'B session', 'B failed with its own title')
    assert.equal(titleNode(app.tree()).props.title, 'B session\nSession ID: ' + other)
    assert.equal(titleNode(app.tree()).props['data-cleanup-session-id'], other)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    assert.equal(textOf(scopeOf(app.tree())), '其他会话')

    const retry = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '重新分析')
    assert.ok(retry, 'the failed analysis offers a retry')
    retry.props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, other) && textOf(titleNode(tree)) === 'B session', 'B retry keeps its own title')
    assert.equal(titleNode(app.tree()).props.title, 'B session\nSession ID: ' + other)
    assert.equal(titleNode(app.tree()).props['data-cleanup-session-id'], other)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    assert.deepEqual(analyzeSessions(server), [seed, other, other])

    const close = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
    close.props.onClick()
    app.mounted.flush()
    assert.equal(app.tree(), null, 'the panel is closed')

    server.state.preferences.autoAnalyze = false
    app.open(seed)
    await app.mounted.waitFor((tree) => textOf(titleNode(tree)) === 'A session' && textOf(tree).includes('自动分析已关闭'), 'the reopened seed title with auto off')
    assert.equal(titleNode(app.tree()).props.title, 'A session\nSession ID: ' + seed)
    assert.equal(titleNode(app.tree()).props['data-cleanup-session-id'], seed)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    assert.doesNotMatch(textOf(app.tree()), /B session/, 'the previous target title does not survive a reopen')
    assert.deepEqual(analyzeSessions(server), [seed, other, other], 'reopening with auto off starts no analysis')

    server.state.preferences.autoAnalyze = true
    app.open(third)
    await app.mounted.waitFor((tree) => panelReady(tree, third) && textOf(titleNode(tree)) === 'C session', 'the new seed title')
    assert.equal(titleNode(app.tree()).props.title, 'C session\nSession ID: ' + third)
    assert.equal(titleNode(app.tree()).props['data-cleanup-session-id'], third)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    assert.doesNotMatch(textOf(app.tree()), /A session|B session/, 'the old seed title does not label the new seed')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a blank, missing, failed or mismatched title falls back to the full id while the badge stays visible', async () => {
  const blankId = 'session-title-blank-0123456789abcdef'
  const missingId = 'session-title-missing-0123456789abcdef'
  const failedId = 'session-title-failed-0123456789abcdef'
  const mismatchId = 'session-title-mismatch-0123456789abcdef'
  const row = (sessionId, title) => ({ sessionId, title, cwd: 'E:/work/' + sessionId, hasBaseline: true, running: false, lastActiveAt: 2, createdAt: 1 })
  const server = makePanelServer({
    autoAnalyze: false,
    sessions: [row(missingId, '缺失行'), row(failedId, '失败行'), row(mismatchId, '错配行')],
    titles: { [blankId]: '   ', [missingId]: '', [failedId]: '', [mismatchId]: '' },
    handle(call) {
      if (call.method !== 'GET' || !call.url.includes('/session-title?id=')) return undefined
      const id = decodeURIComponent(call.url.split('id=')[1].split('&')[0])
      if (id === failedId) return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: '标题服务不可用' }) })
      if (id === mismatchId) return jsonResponse({ sessionId: 'someone-else', title: '串台的标题', source: 'cache' })
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const expectFallback = (id, scope, label) => {
    const node = titleNode(app.tree())
    assert.equal(textOf(node), id, label + ': the full id is the fallback (not a sliced id)')
    assert.equal(node.props['data-cleanup-session-id'], id)
    assert.equal(node.props.title, 'Session ID: ' + id, label + ': the tooltip still carries the full Session ID')
    assert.equal(node.props.style.whiteSpace, 'nowrap')
    assert.equal(node.props.style.overflow, 'hidden')
    assert.equal(node.props.style.textOverflow, 'ellipsis')
    const badge = scopeOf(app.tree())
    assert.equal(badge.props['data-cleanup-session-scope'], scope)
    assert.equal(textOf(badge), scope === 'current' ? '当前会话' : '其他会话')
    assert.equal(badge.props.style.flex, '0 0 auto', label + ': the badge is not squeezed out')
    assert.equal(badge.props.style.whiteSpace, 'nowrap')
  }
  try {
    app.open(blankId)
    await app.mounted.waitFor((tree) => titleRequests(server).includes(blankId) && titleNode(tree) && titleNode(tree).props['data-cleanup-session-id'] === blankId, 'the blank-title lookup')
    await app.mounted.settle(30)
    expectFallback(blankId, 'current', 'blank title')

    for (const [id, rowTitle, label] of [[missingId, '缺失行', 'missing title'], [failedId, '失败行', 'failed lookup'], [mismatchId, '错配行', 'mismatched reply']]) {
      app.tab('全部会话')
      await app.mounted.waitFor((tree) => textOf(tree).includes(rowTitle), 'the session row for ' + label)
      findAnalyzeRow(app.tree(), rowTitle).props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => panelReady(tree, id) && scopeOf(tree).props['data-cleanup-session-scope'] === 'other' && titleRequests(server).includes(id), 'the ' + label + ' lookup')
      await app.mounted.settle(30)
      expectFallback(id, 'other', label)
      assert.doesNotMatch(textOf(titleNode(app.tree())), /串台|缺失行|失败行|错配行/)
    }
    assert.equal(server.calls.some((call) => call.url.includes('/sessions?archive=')), true, 'the other rows came from the list, but the detail title was still resolved by target id')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})


// ── all-sessions archive filter regressions (R-56 / R-57 / R-58 / R-59) ──────
function optionCheckSlot(option) {
  return findElement(option, (node) => node.props && node.props['data-cleanup-session-check-slot'] === 'true')
}
function optionCheckIcon(option) {
  return findElement(option, (node) => node.props && node.props['data-cleanup-session-check-icon'] === 'true')
}
function assertNativeCheckIcon(icon, message = 'the selected option renders the inline check icon') {
  assert.ok(icon, message)
  assert.equal(icon.type, 'svg')
  assert.equal(icon.props.viewBox, '0 0 16 16')
  assert.equal(icon.props.fill, 'none')
  assert.equal(icon.props['aria-hidden'], true)
  const paths = findAll(icon, (node) => node.type === 'path')
  assert.equal(paths.length, 1, 'the check artwork is a single path')
  assert.equal(paths[0].props.d, 'M2.25 8.5L5.49732 11.7473C5.90519 12.1552 6.57263 12.1344 6.95426 11.7018L13.75 4', 'the check-outline path is inlined')
  assert.equal(paths[0].props.fill, 'none')
  assert.equal(paths[0].props.stroke, 'currentColor')
  assert.equal(paths[0].props.strokeWidth, 1)
  assert.equal(paths[0].props.vectorEffect, 'non-scaling-stroke')
}
function archiveButton(tree) {
  return findElement(tree, (node) => node.type === 'button' && node.props && node.props['data-cleanup-session-archive'] === 'true')
}
function archiveMenu(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-archive-menu'] === 'true')
}
function archiveOptions(tree) {
  return findAll(tree, (node) => node.props && node.props['data-cleanup-session-archive-option'] !== undefined)
}
function archiveButtonValue(tree) {
  const button = archiveButton(tree)
  assert.ok(button, 'the archive filter button renders')
  return button.props['data-cleanup-session-archive-value']
}
function openArchiveMenu(app) {
  const button = archiveButton(app.tree())
  assert.ok(button, 'the archive filter button renders')
  button.props.onClick()
  app.mounted.flush()
  return archiveMenu(app.tree())
}
function chooseArchive(app, value) {
  if (!archiveMenu(app.tree())) {
    const button = archiveButton(app.tree())
    assert.ok(button, 'the archive filter button renders')
    button.props.onClick()
    app.mounted.flush()
  }
  const option = archiveOptions(app.tree()).find((node) => node.props['data-cleanup-session-archive-option'] === value)
  assert.ok(option, 'the archive option ' + value + ' renders')
  option.props.onClick()
  app.mounted.flush()
}
function sessionSearch(tree) {
  return findElement(tree, (node) => node.type === 'input' && node.props && node.props['data-cleanup-session-search'] === 'true')
}
function sessionSort(tree) {
  return findElement(tree, (node) => node.type === 'button' && node.props && node.props['data-cleanup-session-sort'] === 'true')
}
function sessionSortValue(tree) {
  const button = sessionSort(tree)
  assert.ok(button, 'the sort field button renders')
  return button.props['data-cleanup-session-sort-value']
}
function sessionSortRoot(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-sort-root'] === 'true')
}
function sessionSortFrame(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-sort-control'] === 'true')
}
function sessionSortMenu(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-sort-menu'] === 'true')
}
function sessionSortOptions(tree) {
  return findAll(tree, (node) => node.props && node.props['data-cleanup-session-sort-option'] !== undefined)
}
function openSortMenu(app) {
  const button = sessionSort(app.tree())
  assert.ok(button, 'the sort field button renders')
  button.props.onClick()
  app.mounted.flush()
  return sessionSortMenu(app.tree())
}
function chooseSessionSortOption(app, value) {
  if (!sessionSortMenu(app.tree())) openSortMenu(app)
  const option = sessionSortOptions(app.tree()).find((node) => node.props['data-cleanup-session-sort-option'] === value)
  assert.ok(option, 'the sort option ' + value + ' renders')
  option.props.onClick()
  app.mounted.flush()
}
function sessionDirectionButton(tree) {
  return findElement(tree, (node) => node.type === 'button' && node.props && node.props['data-cleanup-session-direction-toggle'] === 'true')
}
function sessionDirectionValue(tree) {
  const button = sessionDirectionButton(tree)
  assert.ok(button, 'the direction toggle renders')
  return button.props['data-cleanup-session-direction']
}
function sortArrow(tree, which) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-sort-arrow'] === which)
}
function sessionCount(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-count'] === 'true')
}
function archivedBadges(tree) {
  return findAll(tree, (node) => node.props && node.props['data-cleanup-archived-badge'] === 'true')
}
function sessionRequests(server) {
  return server.calls
    .filter((call) => call.method === 'GET' && call.url.includes('/sessions?archive='))
    .map((call) => {
      const params = new URL(call.url, 'http://panel.test').searchParams
      return { archive: params.get('archive') || '', q: params.get('q') || '' }
    })
}
// Archive-mode loads without a search query; search requests are listed by q.
function archiveRequests(server) {
  return sessionRequests(server).filter((request) => request.q === '').map((request) => request.archive)
}
function searchRequests(server) {
  return sessionRequests(server).filter((request) => request.q !== '')
}

const archiveSessions = [
  { sessionId: 'arch-a', title: 'Alpha', cwd: 'E:/work/arch-a', hasBaseline: true, running: false, lastActiveAt: 40, createdAt: 10, archived: false },
  { sessionId: 'arch-b', title: 'Zulu archived', cwd: 'E:/work/arch-b', hasBaseline: true, running: false, lastActiveAt: 30, createdAt: 10, archived: true },
  { sessionId: 'arch-c', title: 'Gamma', cwd: 'E:/work/arch-c', hasBaseline: true, running: false, lastActiveAt: 20, createdAt: 10, archived: false },
  { sessionId: 'arch-d', title: 'Bravo archived', cwd: 'E:/work/arch-d', hasBaseline: true, running: false, lastActiveAt: 10, createdAt: 10, archived: true },
]

test('the session list defaults to unarchived and puts the sliders filter button between search and sort', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: archiveSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('arch-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the default unarchived list')
    assert.deepEqual(archiveRequests(server), ['unarchived'], 'opening the tab asks the host for the default mode')

    const button = archiveButton(app.tree())
    const sort = sessionSort(app.tree())
    const sortRoot = sessionSortRoot(app.tree())
    const sortFrame = sessionSortFrame(app.tree())
    const search = sessionSearch(app.tree())
    const directionButton = sessionDirectionButton(app.tree())
    assert.ok(button, 'the archive filter button renders')
    assert.equal(button.type, 'button', 'the archive filter is a button, not a select')
    assert.equal(archiveButtonValue(app.tree()), 'unarchived', 'the default value is unarchived')
    assert.equal(textOf(button).trim(), '未归档', 'the button shows the current scope without 默认')
    assert.equal(button.props['aria-haspopup'], 'menu')
    assert.equal(button.props['aria-expanded'], false)
    assert.equal(archiveMenu(app.tree()), null, 'the menu stays closed until the button is clicked')
    const icon = findElement(button, (node) => node.props && node.props['data-cleanup-session-filter-icon'] === 'true')
    assert.ok(icon, 'the filter button carries an inline SVG icon')
    assert.equal(icon.type, 'svg', 'the filter icon is native inline SVG')
    assert.equal(icon.props.viewBox, '0 0 16 16', 'the sliders artwork keeps the native 16x16 viewBox')
    assert.equal(icon.props.fill, 'none')
    assert.equal(icon.props['aria-hidden'], true)
    const sliderRails = findAll(icon, (node) => node.type === 'path')
    assert.equal(sliderRails.length, 1, 'the sliders icon draws its rails as a single path')
    assert.equal(sliderRails[0].props.d, 'M1.5 5H8.5M11.5 5H14.5M1.5 11H4.5M7.5 11H14.5', 'the sliders-two-outline rails are inlined')
    assert.equal(sliderRails[0].props.stroke, 'currentColor')
    assert.equal(sliderRails[0].props.strokeWidth, 1)
    assert.equal(sliderRails[0].props.fill, 'none')
    assert.equal(sliderRails[0].props.vectorEffect, 'non-scaling-stroke')
    const sliderKnobs = findAll(icon, (node) => node.type === 'circle')
    assert.deepEqual(sliderKnobs.map((node) => [node.props.cx, node.props.cy, node.props.r]), [[10, 5, 1.5], [6, 11, 1.5]], 'both slider knobs keep their native positions and radius')
    for (const knob of sliderKnobs) {
      assert.equal(knob.props.fill, 'none')
      assert.equal(knob.props.stroke, 'currentColor')
      assert.equal(knob.props.strokeWidth, 1)
      assert.equal(knob.props.vectorEffect, 'non-scaling-stroke')
    }
    assert.equal(findAll(icon, (node) => node.props && (node.props['data-cleanup-filter-funnel'] === 'true' || node.props['data-cleanup-filter-bar'] === 'true')).length, 0, 'the old funnel artwork is gone')
    assert.doesNotMatch(textOf(button), /[⏷▾▼✓]/)
    assert.match(button.props.style.borderRadius, /var\(--dsw-radius-sm/)
    assert.ok(sort, 'the sort field is a button now, not a native select')
    assert.equal(sort.type, 'button')
    assert.equal(findAll(app.tree(), (node) => node.type === 'select').length, 0, 'no native select remains')
    assert.ok(sortFrame, 'the sort control renders its one shared frame')
    for (const key of ['height', 'borderRadius', 'background', 'boxShadow', 'color']) {
      assert.equal(button.props.style[key], sortFrame.props.style[key], 'the filter button and the sort frame share the ' + key)
    }
    assert.equal(sessionDirectionValue(app.tree()), 'desc', 'last active defaults to descending')

    const toolbar = findElement(app.tree(), (node) => node.props && node.props['data-cleanup-session-toolbar'] === 'true')
    assert.ok(toolbar, 'the toolbar carries the search, filter and unified sort controls')
    assert.equal(toolbar.props.style.flexWrap, 'wrap', 'the toolbar stays on one line normally and wraps when narrow')
    assert.equal(sortRoot.props.style.flex, '0 0 auto', 'the unified sort control stays together as one toolbar item')
    assert.ok(findElement(sortFrame, (node) => node === directionButton), 'the direction zone lives inside the shared sort frame')
    assert.ok(findElement(sortFrame, (node) => node === sort), 'the field zone lives inside the shared sort frame')
    const order = toolbar.props.children
      .map((child) => (child === search ? 'search' : child && child.props && child.props['data-cleanup-session-filter-root'] === 'true' ? 'archive' : child === sortRoot ? 'sort' : child && child.props && child.props['data-cleanup-session-count'] === 'true' ? 'count' : null))
      .filter(Boolean)
    assert.deepEqual(order, ['search', 'archive', 'sort', 'count'], 'the filter button sits between search and the unified sort control')

    const text = textOf(app.tree())
    assert.match(text, /2 个会话/)
    assert.doesNotMatch(text, /Zulu archived|Bravo archived/, 'archived rows are not in the default view')
    assert.equal(archivedBadges(app.tree()).length, 0, 'unarchived rows carry no archived badge')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('switching archive filter refreshes the list and badge while keeping search, sort and the analysis target', async () => {
  const seed = 'arch-a'
  const server = makePanelServer({ autoAnalyze: true, sessions: archiveSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'the seed analysis')
    assert.deepEqual(analyzeSessions(server), [seed])
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the unarchived list')
    assert.match(textOf(app.tree()), /2 个会话/)

    // Searching now asks the host after a short debounce; sorting stays local.
    chooseSessionSortOption(app, 'title')
    sessionSearch(app.tree()).props.onChange({ target: { value: 'archived' } })
    app.mounted.flush()
    assert.deepEqual(archiveRequests(server), ['unarchived'], 'sorting does not fetch; typing waits for the debounce')
    assert.deepEqual(searchRequests(server), [], 'no search request before the short debounce elapses')
    assert.equal(archiveButtonValue(app.tree()), 'unarchived')
    assert.equal(sessionSortValue(app.tree()), 'title')
    assert.equal(sessionSearch(app.tree()).props.value, 'archived')
    assert.match(textOf(app.tree()), /未归档 · 搜索中…/)
    assert.match(textOf(app.tree()), /正在搜索会话…/)
    assert.doesNotMatch(textOf(app.tree()), /没有匹配/, 'a pending search is never reported as no matches')
    await app.mounted.waitFor((tree) => textOf(tree).includes('没有匹配「archived」的未归档会话。'), 'the empty server search')
    assert.deepEqual(searchRequests(server), [{ archive: 'unarchived', q: 'archived' }])
    assert.match(textOf(app.tree()), /未归档 · 匹配 0 个会话/)
    assert.equal(sessionSortValue(app.tree()), 'title', 'the chosen sort survives the search')

    // Clearing the box goes straight back to the default unfiltered list.
    sessionSearch(app.tree()).props.onChange({ target: { value: '' } })
    app.mounted.flush()
    assert.match(textOf(app.tree()), /读取会话列表…/)
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the unarchived list after clearing')
    assert.match(textOf(app.tree()), /2 个会话/)
    assert.equal(sessionSortValue(app.tree()), 'title')
    assert.deepEqual(searchRequests(server), [{ archive: 'unarchived', q: 'archived' }], 'clearing never sends a search query')

    // Switch to archived: the new request is for the archived mode only.
    chooseArchive(app, 'archived')
    assert.match(textOf(app.tree()), /读取会话列表…/, 'the previous mode is cleared while the chosen mode loads')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Zulu archived') && textOf(tree).includes('Bravo archived'), 'the archived list')
    assert.deepEqual(archiveRequests(server), ['unarchived', 'unarchived', 'archived'])
    let text = textOf(app.tree())
    assert.doesNotMatch(text, /Alpha|Gamma/)
    assert.match(text, /2 个会话/)
    assert.equal(archivedBadges(app.tree()).length, 2)
    assert.equal(archivedBadges(app.tree()).every((badge) => textOf(badge) === '已归档'), true)
    assert.equal(sessionSortValue(app.tree()), 'title', 'sort survives the mode switch')
    assert.equal(sessionSearch(app.tree()).props.value, '', 'search text survives the mode switch')
    assert.equal(text.indexOf('Bravo archived') < text.indexOf('Zulu archived'), true, 'the kept title sort orders the archived rows')
    const archivedAnalyse = findAnalyzeRow(app.tree(), 'Zulu archived')
    assert.ok(archivedAnalyse, 'an archived row still offers the analysis action')
    assert.equal(archivedAnalyse.props.disabled, false, 'an archived row can still be analysed')
    const badgeStyle = archivedBadges(app.tree())[0].props.style
    assert.equal(badgeStyle.color, 'var(--dsw-alias-label-secondary, #5c6672)', 'the archived badge is grey')
    assert.match(badgeStyle.background, /color-mix/)

    // All shows both kinds and keeps the badge only on archived rows.
    chooseArchive(app, 'all')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma') && textOf(tree).includes('Zulu archived'), 'the complete list')
    assert.deepEqual(archiveRequests(server), ['unarchived', 'unarchived', 'archived', 'all'])
    assert.match(textOf(app.tree()), /4 个会话/)
    assert.equal(archivedBadges(app.tree()).length, 2)
    assert.equal(findElement(archivedBadges(app.tree())[0], (node) => node.props && node.props.children === '已归档') !== null, true)

    // The analysis target and its job were never touched by list filtering.
    app.tab('分析详情')
    await app.mounted.settle(30)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    assert.match(textOf(app.tree()), /arch-a\.log/)
    assert.doesNotMatch(textOf(app.tree()), /arch-b\.log/)
    assert.deepEqual(analyzeSessions(server), [seed], 'filtering never restarts or retargets the analysis')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('archive modes show their own empty state and count when nothing matches', async () => {
  const solo = [{ sessionId: 'solo-a', title: 'Solo', cwd: 'E:/work/solo', hasBaseline: true, running: false, lastActiveAt: 1, createdAt: 1, archived: false }]
  const server = makePanelServer({ autoAnalyze: false, sessions: solo })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('solo-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Solo'), 'the default unarchived row')

    chooseArchive(app, 'archived')
    await app.mounted.waitFor((tree) => textOf(tree).includes('没有已归档的会话。'), 'the archived empty state')
    assert.match(textOf(app.tree()), /0 个会话/)
    assert.equal(archivedBadges(app.tree()).length, 0)

    chooseArchive(app, 'all')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Solo'), 'the complete list')
    assert.match(textOf(app.tree()), /1 个会话/)
    assert.equal(archivedBadges(app.tree()).length, 0, 'an unarchived row gets no badge in the complete view')

    chooseArchive(app, 'unarchived')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Solo'), 'the unarchived row again')
    sessionSearch(app.tree()).props.onChange({ target: { value: 'zzz' } })
    app.mounted.flush()
    assert.match(textOf(app.tree()), /正在搜索会话…/)
    assert.doesNotMatch(textOf(app.tree()), /没有匹配/, 'the old rows are not declared empty while the search is pending')
    await app.mounted.waitFor((tree) => textOf(tree).includes('没有匹配「zzz」的未归档会话。'), 'the empty search state')
    assert.match(textOf(app.tree()), /未归档 · 匹配 0 个会话/)
    assert.deepEqual(archiveRequests(server), ['unarchived', 'archived', 'all', 'unarchived'], 'search requests are separate from archive-mode loads')
    assert.deepEqual(searchRequests(server), [{ archive: 'unarchived', q: 'zzz' }])
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('a late sessions reply for a previous archive mode cannot replace the list now selected', async () => {
  const seed = 'arch-a'
  const held = []
  const rowsFor = (mode) => archiveSessions.filter((row) => mode === 'archived' ? row.archived === true : row.archived !== true)
  const server = makePanelServer({
    autoAnalyze: false,
    sessions: archiveSessions,
    handle(call) {
      if (call.method === 'GET' && call.url.includes('/sessions?archive=')) {
        const mode = decodeURIComponent(call.url.split('archive=')[1])
        if (mode !== 'all') {
          const gate = deferred()
          held.push({ mode, gate })
          return gate.promise
        }
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor(() => held.length === 1, 'the first unarchived request')
    assert.equal(held[0].mode, 'unarchived')
    assert.match(textOf(app.tree()), /读取会话列表…/)

    chooseArchive(app, 'archived')
    await app.mounted.waitFor(() => held.length === 2, 'the archived request')
    assert.equal(held[1].mode, 'archived')

    // The newly chosen mode answers first...
    held[1].gate.resolve(jsonResponse({ sessions: rowsFor('archived') }))
    await app.mounted.waitFor((tree) => textOf(tree).includes('Zulu archived') && textOf(tree).includes('Bravo archived'), 'the archived list')
    assert.match(textOf(app.tree()), /2 个会话/)
    assert.equal(archivedBadges(app.tree()).length, 2)

    // ...then the superseded unarchived reply arrives late and is dropped.
    held[0].gate.resolve(jsonResponse({ sessions: rowsFor('unarchived'), hasMore: true }))
    await app.mounted.settle(40)
    let text = textOf(app.tree())
    assert.match(text, /Zulu archived/)
    assert.match(text, /Bravo archived/)
    assert.doesNotMatch(text, /Alpha|Gamma/)
    assert.match(text, /2 个会话/)
    assert.doesNotMatch(text, /前 100 个会话/, 'a stale hasMore flag cannot change the current count')
    assert.equal(archiveButtonValue(app.tree()), 'archived')
    assert.equal(archivedBadges(app.tree()).length, 2)

    // And the reverse direction: an old archived reply arriving over a newer unarchived view.
    chooseArchive(app, 'all')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma') && textOf(tree).includes('Zulu archived'), 'the complete list')
    assert.match(textOf(app.tree()), /4 个会话/)
    chooseArchive(app, 'archived')
    await app.mounted.waitFor(() => held.length === 3, 'the second archived request')
    chooseArchive(app, 'unarchived')
    await app.mounted.waitFor(() => held.length === 4, 'the second unarchived request')
    assert.deepEqual([held[2].mode, held[3].mode], ['archived', 'unarchived'])
    held[3].gate.resolve(jsonResponse({ sessions: rowsFor('unarchived') }))
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma') && !textOf(tree).includes('Zulu archived'), 'the unarchived list')
    held[2].gate.resolve(jsonResponse({ sessions: rowsFor('archived'), hasMore: true }))
    await app.mounted.settle(40)
    text = textOf(app.tree())
    assert.match(text, /Alpha/)
    assert.match(text, /Gamma/)
    assert.doesNotMatch(text, /Zulu archived|Bravo archived/)
    assert.match(text, /2 个会话/)
    assert.doesNotMatch(text, /前 100 个会话/)
    assert.equal(archivedBadges(app.tree()).length, 0)
    assert.equal(archiveButtonValue(app.tree()), 'unarchived')
    assert.deepEqual(archiveRequests(server), ['unarchived', 'archived', 'all', 'archived', 'unarchived'])
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('reopening the panel returns the archive filter to the default unarchived view', async () => {
  const seed = 'arch-a'
  const server = makePanelServer({ autoAnalyze: false, sessions: archiveSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the default unarchived list')
    chooseArchive(app, 'archived')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Zulu archived') && textOf(tree).includes('Bravo archived'), 'the archived list')

    const close = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
    assert.ok(close, 'the close button is present')
    close.props.onClick()
    app.mounted.flush()
    assert.equal(app.tree(), null, 'the panel is closed')

    app.open(seed)
    await app.mounted.settle(40)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma') && !textOf(tree).includes('Zulu archived'), 'the default unarchived list after reopening')
    assert.equal(archiveButtonValue(app.tree()), 'unarchived', 'a reopened panel starts on the default mode')
    assert.match(textOf(app.tree()), /2 个会话/)
    assert.equal(archivedBadges(app.tree()).length, 0)
    assert.equal(archiveRequests(server).at(-1), 'unarchived')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

function sessionRowTitles(tree) {
  const rows = findAll(tree, (node) => node.type === 'div' && node.props && node.props.style && typeof node.props.style.gridTemplateColumns === 'string' && node.props.style.gridTemplateColumns.startsWith('minmax(0,1fr)'))
  return rows.map((row) => {
    const titleLine = row.props.children[0].props.children[0]
    const titleSpan = titleLine.props.children[0]
    return textOf(titleSpan).replace(/ · 进行中$/, '')
  })
}
function menuKey(key) {
  const calls = { prevented: 0, stopped: 0 }
  return {
    key,
    calls,
    preventDefault() { calls.prevented += 1 },
    stopPropagation() { calls.stopped += 1 },
  }
}
function currentDialog(tree) {
  return findElement(tree, (node) => node.props && node.props.role === 'dialog')
}

test('the filter button opens a three-option radio menu with a check, closes on pick/outside/Escape and leaves panel Escape intact', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: archiveSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('arch-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the default unarchived list')

    // Open with a click: the menu is a radio group whose current item is checked.
    archiveButton(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(archiveButton(app.tree()).props['aria-expanded'], true)
    const menu = archiveMenu(app.tree())
    assert.ok(menu, 'clicking the sliders button opens the menu')
    assert.equal(menu.props.role, 'menu')
    let options = archiveOptions(app.tree())
    assert.deepEqual(options.map((node) => node.props['data-cleanup-session-archive-option']), ['unarchived', 'archived', 'all'])
    assert.deepEqual(options.map((node) => node.props.role), ['menuitemradio', 'menuitemradio', 'menuitemradio'])
    assert.deepEqual(options.map((node) => node.props['aria-checked']), [true, false, false])
    assert.equal(textOf(options[0]).replace(/\s+/g, ''), '未归档', 'the leading check is artwork, not a text glyph')
    assert.doesNotMatch(textOf(menu), /✓/, 'no text check glyph is rendered')
    const checkSlots = options.map(optionCheckSlot)
    assert.equal(checkSlots.every(Boolean), true, 'every option carries a check slot')
    assert.deepEqual(checkSlots.map((slot) => [slot.props.style.width, slot.props.style.height, slot.props.style.flex]), [[12, 12, '0 0 auto'], [12, 12, '0 0 auto'], [12, 12, '0 0 auto']], 'unchecked options reserve the same width')
    assertNativeCheckIcon(optionCheckIcon(options[0]))
    assert.equal(optionCheckIcon(options[1]), null, 'an unchecked option renders no check')
    assert.equal(optionCheckIcon(options[2]), null, 'an unchecked option renders no check')
    assert.equal(options[0].props.tabIndex, 0)
    assert.equal(options[1].props.tabIndex, -1)
    assert.equal(archiveButton(app.tree()).props['aria-controls'], menu.props.id)

    // Click a different option: it is applied immediately and the menu closes.
    options[1].props.onClick()
    app.mounted.flush()
    assert.equal(archiveMenu(app.tree()), null, 'picking an option closes the menu')
    assert.equal(archiveButtonValue(app.tree()), 'archived')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Zulu archived') && textOf(tree).includes('Bravo archived'), 'the archived list')
    assert.deepEqual(archiveRequests(server), ['unarchived', 'archived'])

    // Reopening shows the check on the new scope. Picking the current item only closes.
    archiveButton(app.tree()).props.onClick()
    app.mounted.flush()
    options = archiveOptions(app.tree())
    assert.deepEqual(options.map((node) => node.props['aria-checked']), [false, true, false])
    assert.equal(textOf(options[1]).replace(/\s+/g, ''), '已归档')
    assert.equal(optionCheckIcon(options[0]), null, 'the old selection no longer renders the check')
    assertNativeCheckIcon(optionCheckIcon(options[1]), 'the check moves to the newly selected option')
    assert.equal(optionCheckIcon(options[2]), null, 'an unchecked option renders no check')
    assert.deepEqual(options.map((node) => optionCheckSlot(node).props.style.width), [12, 12, 12], 'the check width stays reserved after switching')
    options[1].props.onClick()
    app.mounted.flush()
    assert.equal(archiveMenu(app.tree()), null)
    assert.deepEqual(archiveRequests(server), ['unarchived', 'archived'], 'picking the current scope does not refetch')

    // Keyboard: ArrowDown on the button opens and focuses the current item.
    const openKey = menuKey('ArrowDown')
    archiveButton(app.tree()).props.onKeyDown(openKey)
    app.mounted.flush()
    assert.equal(openKey.calls.prevented, 1)
    const activeOption = () => archiveOptions(app.tree()).find((node) => node.props.tabIndex === 0)
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'archived')
    activeOption().props.onKeyDown(menuKey('ArrowDown')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'all')
    activeOption().props.onKeyDown(menuKey('ArrowDown')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'unarchived', 'ArrowDown wraps')
    activeOption().props.onKeyDown(menuKey('ArrowUp')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'all', 'ArrowUp wraps')
    activeOption().props.onKeyDown(menuKey('Home')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'unarchived')
    activeOption().props.onKeyDown(menuKey('End')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'all')
    activeOption().props.onKeyDown(menuKey('ArrowUp')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'archived')
    const enterKey = menuKey('Enter')
    activeOption().props.onKeyDown(enterKey)
    app.mounted.flush()
    assert.equal(enterKey.calls.prevented, 1)
    assert.equal(archiveMenu(app.tree()), null, 'Enter chooses and closes')
    assert.equal(archiveButtonValue(app.tree()), 'archived')
    assert.deepEqual(archiveRequests(server), ['unarchived', 'archived'], 'choosing the already active option is a no-op')

    // Keyboard choose a different scope with ArrowDown + Home + Space.
    archiveButton(app.tree()).props.onKeyDown(menuKey('ArrowDown')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'archived')
    activeOption().props.onKeyDown(menuKey('ArrowDown')); app.mounted.flush()
    activeOption().props.onKeyDown(menuKey('Home')); app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-archive-option'], 'unarchived')
    activeOption().props.onKeyDown(menuKey(' ')); app.mounted.flush()
    assert.equal(archiveMenu(app.tree()), null)
    assert.equal(archiveButtonValue(app.tree()), 'unarchived')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma') && !textOf(tree).includes('Zulu archived'), 'the unarchived list again')
    assert.deepEqual(archiveRequests(server), ['unarchived', 'archived', 'unarchived'])

    // Escape inside the menu closes only the menu, not the panel.
    archiveButton(app.tree()).props.onClick(); app.mounted.flush()
    options = archiveOptions(app.tree())
    assert.equal(options[0].props['aria-checked'], true)
    assertNativeCheckIcon(optionCheckIcon(options[0]), 'the check follows the keyboard selection back to unarchived')
    assert.equal(optionCheckIcon(options[1]), null, 'the previous keyboard selection no longer renders the check')
    const itemEsc = menuKey('Escape')
    activeOption().props.onKeyDown(itemEsc)
    app.mounted.flush()
    assert.equal(itemEsc.calls.stopped, 1)
    assert.equal(archiveMenu(app.tree()), null)
    assert.ok(currentDialog(app.tree()), 'the panel stays open')

    // A click elsewhere in the panel closes only the menu.
    archiveButton(app.tree()).props.onClick(); app.mounted.flush()
    const overlay = findElement(app.tree(), (node) => node.props && node.props['data-cleanup-panel-overlay'] === 'true')
    assert.ok(overlay, 'the panel overlay is present')
    overlay.props.onMouseDown({ target: {}, currentTarget: {} })
    app.mounted.flush()
    assert.equal(archiveMenu(app.tree()), null, 'outside mousedown closes the menu')
    assert.ok(currentDialog(app.tree()), 'outside mousedown inside the panel keeps the panel open')
    assert.equal(archiveButtonValue(app.tree()), 'unarchived')

    // The panel-level Escape handler is not disturbed: first closes the menu, next closes the panel.
    archiveButton(app.tree()).props.onClick(); app.mounted.flush()
    assert.ok(archiveMenu(app.tree()))
    app.emitWindow('keydown', menuKey('Escape'))
    assert.equal(archiveMenu(app.tree()), null)
    assert.ok(currentDialog(app.tree()), 'Escape closes the menu before the panel')
    assert.equal(archiveButtonValue(app.tree()), 'unarchived')
    app.emitWindow('keydown', menuKey('Escape'))
    assert.equal(app.tree(), null, 'Escape closes the panel once the menu is closed')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('sorting defaults, direction toggling, field resets, missing values last and all five fields', async () => {
  const rows = [
    { sessionId: 'sort-a', title: 'Bravo', workspaceName: 'mike', cwd: 'E:/work/a', hasBaseline: true, running: false, lastActiveAt: 100, createdAt: 20, archived: false },
    { sessionId: 'sort-b', title: 'alpha', workspaceName: 'alpha', cwd: 'E:/work/z', hasBaseline: true, running: false, lastActiveAt: 300, createdAt: 40, archived: false },
    { sessionId: 'sort-c', title: 'Charlie', workspaceName: 'zulu', cwd: 'E:/work/m', hasBaseline: true, running: false, lastActiveAt: 200, createdAt: 10, archived: false },
    { sessionId: 'sort-d', title: null, workspaceName: null, cwd: null, hasBaseline: false, running: false, lastActiveAt: 0, createdAt: 0, archived: false },
    { sessionId: 'sort-e', title: 'Delta', workspaceName: null, cwd: '', hasBaseline: true, running: false, lastActiveAt: 150, createdAt: null, archived: false },
  ]
  const server = makePanelServer({ autoAnalyze: false, sessions: rows })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const titles = () => sessionRowTitles(app.tree())
  const direction = () => sessionDirectionValue(app.tree())
  const chooseSort = (value) => {
    chooseSessionSortOption(app, value)
  }
  const toggle = () => {
    sessionDirectionButton(app.tree()).props.onClick()
    app.mounted.flush()
  }
  const bright = (which) => sortArrow(app.tree(), which)
  try {
    app.open('sort-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('alpha') && textOf(tree).includes('Bravo'), 'the session list')

    // The field zone is a button now; its popover still offers five fields.
    const sortButton = sessionSort(app.tree())
    assert.equal(sortButton.type, 'button')
    assert.equal(sessionSortValue(app.tree()), 'active', 'last active is the default sort field')
    assert.equal(textOf(sortButton).replace(/\s+/g, ''), '最后活跃', 'the field zone shows the current field name')
    assert.equal(sessionSortMenu(app.tree()), null, 'the sort popover starts closed')
    const directionButton = sessionDirectionButton(app.tree())
    assert.equal(directionButton.type, 'button')
    assert.equal(directionButton.props['data-cleanup-session-direction'], 'desc')
    assert.ok(directionButton.props.title.includes('当前：降序（最新在前）'))
    assert.ok(directionButton.props.title.includes('点击切换为升序（最早在前）'))
    assert.match(directionButton.props['aria-label'], /降序/)
    assert.deepEqual(titles(), ['alpha', 'Charlie', 'Delta', 'Bravo', 'sort-d'], 'last active defaults to descending')
    const directionIcon = findElement(directionButton, (node) => node.props && node.props['data-cleanup-session-direction-icon'] === 'true')
    assert.ok(directionIcon, 'the direction button carries the inline chevrons icon')
    assert.equal(directionIcon.type, 'svg')
    assert.equal(directionIcon.props.viewBox, '0 0 16 16')
    assert.equal(directionIcon.props.fill, 'none')
    assert.equal(directionIcon.props['aria-hidden'], true)
    assert.equal(findAll(directionIcon, (node) => node.type === 'path').length, 2, 'the icon is the two-chevron artwork')
    assert.equal(bright('up').type, 'path')
    assert.equal(bright('up').props.d, 'm5.1 6 2.9-2.9L10.9 6', 'the upper chevron is the native up artwork')
    assert.equal(bright('down').type, 'path')
    assert.equal(bright('down').props.d, 'm5.1 10 2.9 2.9 2.9-2.9', 'the lower chevron is the native down artwork')
    for (const chevron of [bright('up'), bright('down')]) {
      assert.equal(chevron.props.fill, 'none')
      assert.equal(chevron.props.stroke, 'currentColor')
      assert.equal(chevron.props.strokeWidth, 1)
      assert.equal(chevron.props.strokeLinecap, 'round')
      assert.equal(chevron.props.strokeLinejoin, 'round')
    }
    assert.equal(bright('up').props.opacity, 1, 'descending lights the up chevron')
    assert.equal(bright('down').props.opacity < 1, true, 'descending dims the down chevron')
    assert.equal(bright('up').props.color, 'var(--dsw-alias-label-primary, #1f2328)')
    assert.notEqual(bright('down').props.color, bright('up').props.color)

    // Clicking the direction repeatedly toggles; the bright chevron follows.
    toggle()
    assert.equal(direction(), 'asc')
    assert.deepEqual(titles(), ['Bravo', 'Delta', 'Charlie', 'alpha', 'sort-d'], 'active ascending puts missing last')
    assert.ok(sessionDirectionButton(app.tree()).props.title.includes('当前：升序（最早在前）'))
    assert.ok(sessionDirectionButton(app.tree()).props.title.includes('点击切换为降序（最新在前）'))
    assert.equal(sortArrow(app.tree(), 'down').props.opacity, 1, 'ascending lights the down chevron')
    assert.equal(sortArrow(app.tree(), 'up').props.opacity < 1, true, 'ascending dims the up chevron')
    assert.equal(sortArrow(app.tree(), 'down').props.color, 'var(--dsw-alias-label-primary, #1f2328)')
    assert.notEqual(sortArrow(app.tree(), 'up').props.color, sortArrow(app.tree(), 'down').props.color, 'the down chevron is the bright one while ascending')
    toggle()
    assert.equal(direction(), 'desc')
    assert.deepEqual(titles(), ['alpha', 'Charlie', 'Delta', 'Bravo', 'sort-d'])
    toggle(); toggle()
    assert.equal(direction(), 'desc', 'repeated clicks keep toggling back to descending')
    assert.equal(bright('up').props.opacity, 1)

    // Title defaults to ascending; names use A → Z in the tooltip.
    chooseSort('title')
    assert.equal(direction(), 'asc')
    assert.deepEqual(titles(), ['alpha', 'Bravo', 'Charlie', 'Delta', 'sort-d'])
    assert.ok(sessionDirectionButton(app.tree()).props.title.includes('当前：升序（A → Z）'))
    assert.ok(sessionDirectionButton(app.tree()).props.title.includes('点击切换为降序（Z → A）'))
    toggle()
    assert.equal(direction(), 'desc')
    assert.deepEqual(titles(), ['Delta', 'Charlie', 'Bravo', 'alpha', 'sort-d'], 'title descending keeps the missing title last')
    chooseSort('title')
    assert.equal(direction(), 'desc', 'choosing the same field does not reset the direction')
    assert.deepEqual(titles(), ['Delta', 'Charlie', 'Bravo', 'alpha', 'sort-d'])

    chooseSort('workspace-name')
    assert.equal(direction(), 'asc', 'workspace name defaults to ascending')
    assert.deepEqual(titles(), ['alpha', 'Bravo', 'Charlie', 'Delta', 'sort-d'], 'missing workspace names stay last')
    toggle()
    assert.equal(direction(), 'desc')
    assert.deepEqual(titles(), ['Charlie', 'Bravo', 'alpha', 'Delta', 'sort-d'])

    chooseSort('workspace-path')
    assert.equal(direction(), 'asc', 'workspace path defaults to ascending')
    assert.deepEqual(titles(), ['Bravo', 'Charlie', 'alpha', 'Delta', 'sort-d'], 'missing paths stay last')
    toggle()
    assert.deepEqual(titles(), ['alpha', 'Charlie', 'Bravo', 'Delta', 'sort-d'])

    chooseSort('created')
    assert.equal(direction(), 'desc', 'creation time defaults to descending')
    assert.deepEqual(titles(), ['alpha', 'Bravo', 'Charlie', 'Delta', 'sort-d'], 'missing creation times stay last')
    assert.ok(sessionDirectionButton(app.tree()).props.title.includes('当前：降序（最新在前）'))
    toggle()
    assert.equal(direction(), 'asc')
    assert.deepEqual(titles(), ['Charlie', 'Bravo', 'alpha', 'Delta', 'sort-d'])

    chooseSort('active')
    assert.equal(direction(), 'desc', 'returning to last active restores its default direction')
    assert.deepEqual(titles(), ['alpha', 'Charlie', 'Delta', 'Bravo', 'sort-d'])
    assert.equal(archiveRequests(server).length, 1, 'sort changes are local and never refetch the list')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('counts show 前 100 个会话 only above 100, actual counts at 99/100, and search names the scope and full match count', async () => {
  const makeRows = (count, prefix) => Array.from({ length: count }, (_, index) => ({
    sessionId: prefix + '-' + String(index).padStart(3, '0'),
    title: (index < 2 ? 'Match ' : 'Other ') + prefix + ' ' + index,
    cwd: 'E:/work/' + prefix + '-' + index,
    workspaceName: prefix,
    hasBaseline: true, running: false, lastActiveAt: 5000 - index, createdAt: 5000 - index, archived: false,
  }))
  const pages = {
    unarchived: makeRows(101, 'u'),
    archived: makeRows(99, 'a'),
    all: makeRows(100, 't'),
  }
  const server = makePanelServer({
    autoAnalyze: false,
    sessions: [],
    handle(call) {
      if (call.method === 'GET' && call.url.includes('/sessions?archive=')) {
        const params = new URL(call.url, 'http://panel.test').searchParams
        const rows = pages[params.get('archive') || 'unarchived']
        if (rows) {
          const q = String(params.get('q') || '').trim().toLowerCase()
          const matched = q === '' ? rows : rows.filter((row) => [row.title, row.cwd, row.sessionId]
            .some((value) => typeof value === 'string' && value.toLowerCase().includes(q)))
          return jsonResponse({ sessions: matched.slice(0, 100), hasMore: matched.length > 100, total: matched.length })
        }
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const countText = () => textOf(sessionCount(app.tree()))
  const searchFor = async (value, expectedCount) => {
    sessionSearch(app.tree()).props.onChange({ target: { value } })
    app.mounted.flush()
    assert.match(textOf(app.tree()), value.trim() === '' ? /读取会话列表…/ : /搜索中…/, 'a new query is pending, never 0 matches')
    assert.doesNotMatch(textOf(app.tree()), /没有匹配/, 'a pending query is not declared empty')
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === expectedCount, 'count ' + expectedCount)
  }
  try {
    app.open('u-000')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Match u 0'), 'the unarchived list')

    // 101 rows in scope -> the host returns the newest 100 and hasMore: true.
    assert.equal(sessionRowTitles(app.tree()).length, 100)
    assert.equal(countText(), '前 100 个会话')
    await searchFor('Match', '未归档 · 匹配 2 个会话')
    assert.equal(sessionRowTitles(app.tree()).length, 2)
    assert.ok(countText().includes('未归档'), 'search names the current scope')
    assert.ok(countText().includes('匹配 2 个会话'), 'search names the full match count')
    await searchFor('u-', '未归档 · 匹配 101 个会话 · 仅显示前 100 个')
    assert.equal(sessionRowTitles(app.tree()).length, 100, 'more than 100 matches are still capped at 100 rows')
    assert.match(textOf(app.tree()), /仅显示前 100 个/, 'over 100 matches say only the first 100 are shown')
    await searchFor('', '前 100 个会话')
    assert.equal(sessionRowTitles(app.tree()).length, 100)

    // 99 filtered rows -> actual count, never the capped wording.
    chooseArchive(app, 'archived')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Match a 0'), 'the archived list')
    assert.equal(sessionRowTitles(app.tree()).length, 99)
    assert.equal(countText(), '99 个会话')
    assert.equal(countText().includes('前 100'), false)
    await searchFor('Match', '已归档 · 匹配 2 个会话')
    await searchFor('a-', '已归档 · 匹配 99 个会话')
    assert.equal(sessionRowTitles(app.tree()).length, 99)
    assert.doesNotMatch(countText(), /仅显示前 100 个/, 'exactly 99 matches are all shown')
    await searchFor('', '99 个会话')

    // Exactly 100 rows with hasMore: false -> actual count, not 前 100.
    chooseArchive(app, 'all')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Match t 0'), 'the all list')
    assert.equal(sessionRowTitles(app.tree()).length, 100)
    assert.equal(countText(), '100 个会话')
    assert.equal(countText().includes('前 100'), false)
    await searchFor('Match', '全部 · 匹配 2 个会话')
    await searchFor('t-', '全部 · 匹配 100 个会话')
    assert.equal(sessionRowTitles(app.tree()).length, 100)
    assert.doesNotMatch(countText(), /仅显示前 100 个/, 'exactly 100 matches fit the page without a truncation note')
    assert.deepEqual(archiveRequests(server), ['unarchived', 'unarchived', 'archived', 'archived', 'all'])
    assert.deepEqual(searchRequests(server).map((request) => request.q), ['Match', 'u-', 'Match', 'a-', 'Match', 't-'])
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

// ── R-61: metadata search across the whole archive scope ──────────────────
const r61Sessions = (() => {
  const rows = []
  for (let index = 0; index < 120; index += 1) {
    rows.push({
      sessionId: 'r61-new-' + String(index).padStart(3, '0'),
      title: '较新不匹配 ' + index,
      cwd: 'E:/r61/new/' + index,
      workspaceName: '较新工作区',
      hasBaseline: true, running: false,
      lastActiveAt: 200000 - index, createdAt: 200000 - index, archived: false,
    })
  }
  rows.push(
    { sessionId: 'session-r61-old-title', title: '电脑黑屏提示设置', cwd: 'E:/r61/other/logs', workspaceName: '旧标题', hasBaseline: true, running: false, lastActiveAt: 100, createdAt: 1, archived: false },
    { sessionId: 'session-r61-old-cwd', title: '旧路径命中', cwd: 'E:/旧项目/电脑黑屏提示设置/logs', workspaceName: '旧路径', hasBaseline: true, running: false, lastActiveAt: 200, createdAt: 2, archived: false },
    { sessionId: 'session-r61-电脑黑屏-id', title: '旧编号命中', cwd: 'E:/r61/id', workspaceName: '旧编号', hasBaseline: true, running: false, lastActiveAt: 300, createdAt: 3, archived: false },
    { sessionId: 'session-r61-archived', title: '已归档的电脑黑屏', cwd: 'E:/r61/arch', workspaceName: '归档工作区', hasBaseline: true, running: false, lastActiveAt: 50, createdAt: 0.5, archived: true },
    { sessionId: 'session-r61-archived-other', title: '已归档其他', cwd: 'E:/r61/arch-other', workspaceName: '归档其他', hasBaseline: true, running: false, lastActiveAt: 45, createdAt: 6, archived: true },
    { sessionId: 'session-r61-special', title: '进度 100% & a+b (test) [x]', cwd: 'E:/r61/special', workspaceName: '特殊字符', hasBaseline: true, running: false, lastActiveAt: 40, createdAt: 4, archived: false },
    { sessionId: 'session-r61-special-decoy', title: '进度 100x & aab (test) [x]', cwd: 'E:/r61/special-decoy', workspaceName: '特殊字符对照', hasBaseline: true, running: false, lastActiveAt: 39, createdAt: 5, archived: false },
  )
  return rows
})()

test('R-61: search finds an old 电脑黑屏 session beyond the newest 100 and keeps sort, archive scope and the analysis target', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: r61Sessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const countText = () => textOf(sessionCount(app.tree()))
  try {
    app.open('r61-new-000')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('较新不匹配 0'), 'the newest unarchived rows')
    assert.equal(sessionRowTitles(app.tree()).length, 100)
    assert.equal(countText(), '前 100 个会话')
    let text = textOf(app.tree())
    assert.doesNotMatch(text, /电脑黑屏提示设置|旧路径命中|旧编号命中|进度 100%/, 'the old target is outside the default 100 rows')
    assert.deepEqual(sessionRequests(server), [{ archive: 'unarchived', q: '' }])
    assert.deepEqual(searchRequests(server), [])

    // The chosen sort must apply to search results too (created ascending).
    chooseSessionSortOption(app, 'created')
    sessionDirectionButton(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(sessionSortValue(app.tree()), 'created')
    assert.equal(sessionDirectionValue(app.tree()), 'asc')

    // Typing waits for the short debounce; the pending view never claims 0 matches.
    sessionSearch(app.tree()).props.onChange({ target: { value: '电脑黑屏' } })
    app.mounted.flush()
    text = textOf(app.tree())
    assert.match(text, /未归档 · 搜索中…/)
    assert.match(text, /正在搜索会话…/)
    assert.doesNotMatch(text, /没有匹配|匹配 0 个会话/)
    assert.deepEqual(searchRequests(server), [], 'no search request before the short debounce elapses')
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '未归档 · 匹配 3 个会话', 'the old metadata search results')
    let searched = searchRequests(server)
    assert.equal(searched.length, 1, 'one debounced request for the query')
    assert.deepEqual(searched[0], { archive: 'unarchived', q: '电脑黑屏' })
    const rawSearchUrl = server.calls.filter((call) => call.method === 'GET' && call.url.includes('/sessions?archive=')).at(-1).url
    assert.ok(rawSearchUrl.includes('q=' + encodeURIComponent('电脑黑屏')), 'the query is URL-encoded')
    assert.equal(rawSearchUrl.includes('电脑黑屏'), false, 'raw Chinese characters never go into the URL')
    assert.deepEqual(sessionRowTitles(app.tree()), ['电脑黑屏提示设置', '旧路径命中', '旧编号命中'], 'title, cwd and id matches come back in the kept created-ascending sort')
    text = textOf(app.tree())
    assert.ok(text.includes('E:/旧项目/电脑黑屏提示设置/logs'), 'the cwd match shows its path')
    assert.ok(text.includes('E:/r61/other/logs'), 'same-named directories show their distinct parents')
    assert.equal(sessionSortValue(app.tree()), 'created')
    assert.equal(sessionDirectionValue(app.tree()), 'asc')
    assert.ok(openSortMenu(app), 'the sort menu still opens over search results')
    chooseSessionSortOption(app, 'created')
    assert.equal(sessionSortMenu(app.tree()), null)
    assert.equal(sessionSortValue(app.tree()), 'created')

    // The row found beyond the newest 100 analyses its own old session id.
    const analyseOld = findAnalyzeRow(app.tree(), '电脑黑屏提示设置')
    assert.ok(analyseOld, 'the old matching row offers 分析')
    analyseOld.props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-r61-old-title'), 'the analysis of the old matching session')
    assert.deepEqual(analyzeSessions(server), ['session-r61-old-title'], '分析 sends the exact old session id, not the list default or seed')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    assert.match(textOf(app.tree()), /电脑黑屏提示设置/)

    // Back to the list: the query survives; archived and all run the same query
    // in their own scope, replacing the pending/old-scope rows with their own.
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '未归档 · 匹配 3 个会话', 'the kept search after the tab round trip')
    chooseArchive(app, 'archived')
    text = textOf(app.tree())
    assert.match(text, /已归档 · 搜索中…/)
    assert.match(text, /正在搜索会话…/)
    assert.doesNotMatch(text, /没有匹配|旧编号命中|旧路径命中|已归档的电脑黑屏/)
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '已归档 · 匹配 1 个会话', 'the archived-scope search')
    assert.deepEqual(searchRequests(server).at(-1), { archive: 'archived', q: '电脑黑屏' })
    assert.deepEqual(sessionRowTitles(app.tree()), ['已归档的电脑黑屏'])
    assert.equal(archivedBadges(app.tree()).length, 1, 'archived rows keep their badge in search results')

    chooseArchive(app, 'all')
    text = textOf(app.tree())
    assert.match(text, /全部 · 搜索中…/)
    assert.doesNotMatch(text, /没有匹配/)
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '全部 · 匹配 4 个会话', 'the all-scope search')
    assert.deepEqual(searchRequests(server).at(-1), { archive: 'all', q: '电脑黑屏' })
    assert.deepEqual(sessionRowTitles(app.tree()), ['已归档的电脑黑屏', '电脑黑屏提示设置', '旧路径命中', '旧编号命中'])
    assert.equal(archivedBadges(app.tree()).length, 1)

    // Clearing (whitespace-only counts as empty) restores the unfiltered scope
    // at once, without a query, and without old search rows lingering.
    sessionSearch(app.tree()).props.onChange({ target: { value: '   ' } })
    app.mounted.flush()
    assert.match(textOf(app.tree()), /读取会话列表…/)
    assert.doesNotMatch(textOf(app.tree()), /没有匹配/)
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '前 100 个会话', 'the default all-scope list after clearing')
    assert.equal(sessionRowTitles(app.tree()).length, 100)
    text = textOf(app.tree())
    assert.match(text, /较新不匹配 0/)
    assert.doesNotMatch(text, /旧编号命中|旧路径命中|电脑黑屏提示设置/)
    assert.deepEqual(sessionRequests(server).at(-1), { archive: 'all', q: '' })
    const requestCountAfterClear = sessionRequests(server).length
    sessionSearch(app.tree()).props.onChange({ target: { value: '' } })
    app.mounted.flush()
    await app.mounted.settle(30)
    assert.equal(sessionRequests(server).length, requestCountAfterClear, 'removing only whitespace does not refetch the same default query')

    // Special characters stay one literal substring, not URL syntax or regex.
    sessionSearch(app.tree()).props.onChange({ target: { value: ' 100% & a+b ' } })
    app.mounted.flush()
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '全部 · 匹配 1 个会话', 'the literal special-character search')
    assert.deepEqual(sessionRowTitles(app.tree()), ['进度 100% & a+b (test) [x]'])
    const specialUrl = server.calls.filter((call) => call.method === 'GET' && call.url.includes('/sessions?archive=')).at(-1).url
    assert.ok(specialUrl.includes('q=' + encodeURIComponent('100% & a+b')), 'the trimmed query is percent-encoded')
    assert.ok(specialUrl.includes('%25'), '% is encoded')
    assert.ok(specialUrl.includes('%26'), '& is encoded so it cannot start another parameter')
    assert.ok(specialUrl.includes('%2B'), '+ is encoded so it stays a literal plus')

    // Rapid keystrokes inside the debounce collapse into one request for the last text.
    sessionSearch(app.tree()).props.onChange({ target: { value: '' } })
    app.mounted.flush()
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '前 100 个会话', 'the default list after the special search')
    const searchesBeforeTyping = searchRequests(server).length
    for (const value of ['电', '电脑', '电脑黑屏']) {
      sessionSearch(app.tree()).props.onChange({ target: { value } })
      app.mounted.flush()
    }
    await app.mounted.waitFor((tree) => textOf(sessionCount(tree)) === '全部 · 匹配 4 个会话', 'the debounced final query results')
    const addedSearches = searchRequests(server).slice(searchesBeforeTyping)
    assert.equal(addedSearches.length, 1, 'rapid keystrokes inside the debounce send one request')
    assert.deepEqual(addedSearches[0], { archive: 'all', q: '电脑黑屏' })
    assert.equal(sessionSearch(app.tree()).props.value, '电脑黑屏')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})
test('R-61: late search replies and errors cannot overwrite a newer query, cleared list or switched archive', async () => {
  const sessionRow = (id, title, archived, active) => ({
    sessionId: id, title, cwd: 'E:/race/' + id, workspaceName: 'race' ,
    hasBaseline: true, running: false, lastActiveAt: active, createdAt: active, archived,
  })
  const raceRows = [
    sessionRow('race-default', '默认列表旧会话', false, 100),
    sessionRow('race-old', '电脑黑屏提示设置', false, 90),
    sessionRow('race-arch', '已归档命中', true, 80),
    sessionRow('race-all', '全部命中', false, 70),
    sessionRow('race-late', '迟到未归档', false, 60),
  ]
  const holdKeys = new Set([
    'unarchived|first', 'unarchived|second', 'unarchived|third-error', 'unarchived|电脑黑屏',
    'unarchived|old-error', 'unarchived|迟到', 'archived|迟到', 'archived|换归档', 'all|换归档', 'all|坏查询',
  ])
  const held = []
  const holdHandler = (call) => {
    if (call.method !== 'GET' || !call.url.includes('/sessions?archive=')) return undefined
    const params = new URL(call.url, 'http://panel.test').searchParams
    const archive = params.get('archive') || 'unarchived'
    const q = params.get('q') || ''
    const key = archive + '|' + q
    if (!holdKeys.has(key)) return undefined
    holdKeys.delete(key)
    const gate = deferred()
    held.push({ archive, q, gate })
    return gate.promise
  }
  const server = makePanelServer({ autoAnalyze: false, sessions: raceRows, handle: holdHandler })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const countText = () => textOf(sessionCount(app.tree()))
  const typeQuery = (value) => {
    sessionSearch(app.tree()).props.onChange({ target: { value } })
    app.mounted.flush()
  }
  const waitHeld = async (archive, q) => {
    await app.mounted.waitFor(() => held.some((entry) => entry.archive === archive && entry.q === q), 'the held ' + archive + '/' + q + ' request')
    return held.find((entry) => entry.archive === archive && entry.q === q)
  }
  const resultPage = (id, title, extra = {}) => jsonResponse({
    sessions: [{ sessionId: id, title, cwd: 'E:/race/' + id, workspaceName: 'race', hasBaseline: true, running: false, lastActiveAt: 1, createdAt: 1, archived: false }],
    hasMore: false, total: 1, ...extra,
  })
  try {
    app.open('race-default')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('默认列表旧会话') && countText() === '4 个会话', 'the default unarchived list')

    // Two overlapping searches: the newest reply lands first, the older one is dropped.
    typeQuery('first')
    const first = await waitHeld('unarchived', 'first')
    typeQuery('second')
    const second = await waitHeld('unarchived', 'second')
    assert.match(textOf(app.tree()), /未归档 · 搜索中…/, 'the newer query is pending while the old request is still held')
    second.gate.resolve(resultPage('race-second', '第二个命中'))
    await app.mounted.waitFor((tree) => countText() === '未归档 · 匹配 1 个会话' && textOf(tree).includes('第二个命中'), 'the newer search result')
    first.gate.resolve(jsonResponse({
      sessions: [{ sessionId: 'race-first', title: '第一个命中', cwd: 'E:/race/first', workspaceName: 'race', hasBaseline: true, running: false, lastActiveAt: 1, createdAt: 1, archived: false }],
      hasMore: true, total: 150,
    }))
    await app.mounted.settle(40)
    let text = textOf(app.tree())
    assert.match(text, /第二个命中/)
    assert.doesNotMatch(text, /第一个命中/, 'the late success for the old query is ignored')
    assert.equal(countText(), '未归档 · 匹配 1 个会话', 'a stale hasMore/total cannot rewrite the count')
    assert.doesNotMatch(text, /仅显示前 100 个/)

    // An old failure arriving while a newer search is pending must not turn it into an error or an empty list.
    typeQuery('third-error')
    const thirdError = await waitHeld('unarchived', 'third-error')
    typeQuery('电脑黑屏')
    const oldSearch = await waitHeld('unarchived', '电脑黑屏')
    thirdError.gate.reject(new Error('旧搜索失败'))
    await app.mounted.settle(30)
    text = textOf(app.tree())
    assert.doesNotMatch(text, /读取会话列表失败|没有匹配/, 'a stale error neither shows nor clears the pending new query')
    assert.match(text, /未归档 · 搜索中…/)
    oldSearch.gate.resolve(resultPage('race-old-hit', '电脑黑屏提示设置'))
    await app.mounted.waitFor((tree) => countText() === '未归档 · 匹配 1 个会话' && textOf(tree).includes('电脑黑屏提示设置'), 'the new search result after the stale error')
    assert.doesNotMatch(textOf(app.tree()), /读取会话列表失败/)

    // Clearing the box answers immediately with the unfiltered list; an older search that later fails leaves it intact.
    typeQuery('old-error')
    const oldError = await waitHeld('unarchived', 'old-error')
    typeQuery('')
    await app.mounted.waitFor((tree) => countText() === '4 个会话' && textOf(tree).includes('默认列表旧会话'), 'the default list after clearing the search')
    oldError.gate.reject(new Error('清空后的旧错误'))
    await app.mounted.settle(30)
    text = textOf(app.tree())
    assert.match(text, /默认列表旧会话/)
    assert.equal(countText(), '4 个会话', 'the cleared list is not emptied by an old error')
    assert.doesNotMatch(text, /读取会话列表失败|正在搜索会话/)

    // A late success for the previous archive scope cannot replace the switched archive's results.
    typeQuery('迟到')
    const lateUnarchived = await waitHeld('unarchived', '迟到')
    chooseArchive(app, 'archived')
    const lateArchived = await waitHeld('archived', '迟到')
    lateArchived.gate.resolve(jsonResponse({
      sessions: [{ sessionId: 'race-迟到-arch', title: '已归档命中', cwd: 'E:/race/arch', workspaceName: 'race', hasBaseline: true, running: false, lastActiveAt: 1, createdAt: 1, archived: true }],
      hasMore: false, total: 1,
    }))
    await app.mounted.waitFor((tree) => countText() === '已归档 · 匹配 1 个会话' && textOf(tree).includes('已归档命中'), 'the archived-scope search result')
    lateUnarchived.gate.resolve(jsonResponse({
      sessions: [{ sessionId: 'race-late-held', title: '迟到未归档返回', cwd: 'E:/race/late-held', workspaceName: 'race', hasBaseline: true, running: false, lastActiveAt: 1, createdAt: 1, archived: false }],
      hasMore: true, total: 120,
    }))
    await app.mounted.settle(40)
    text = textOf(app.tree())
    assert.match(text, /已归档命中/)
    assert.doesNotMatch(text, /迟到未归档返回/)
    assert.equal(countText(), '已归档 · 匹配 1 个会话')
    assert.doesNotMatch(text, /仅显示前 100 个/)

    // The same holds for an old error arriving over a newer archive + query request.
    typeQuery('换归档')
    const archiveError = await waitHeld('archived', '换归档')
    chooseArchive(app, 'all')
    const allHeld = await waitHeld('all', '换归档')
    archiveError.gate.reject(new Error('旧归档搜索失败'))
    await app.mounted.settle(30)
    text = textOf(app.tree())
    assert.doesNotMatch(text, /读取会话列表失败/)
    assert.match(text, /全部 · 搜索中…/)
    allHeld.gate.resolve(resultPage('race-换归档-held', '全部命中返回'))
    await app.mounted.waitFor((tree) => countText() === '全部 · 匹配 1 个会话' && textOf(tree).includes('全部命中返回'), 'the all-scope search result after the stale archive error')
    assert.doesNotMatch(textOf(app.tree()), /读取会话列表失败/)

    // A current search error is an explicit error state, never 'no matches', and the next query recovers.
    typeQuery('坏查询')
    const badSearch = await waitHeld('all', '坏查询')
    badSearch.gate.reject(new Error('服务暂时不可用'))
    await app.mounted.waitFor((tree) => textOf(tree).includes('读取会话列表失败：未知原因'), 'the current search error state')
    assert.ok(byData(app.tree(), 'data-cleanup-session-error', 'true'), 'the error state is explicit')
    assert.equal(countText(), '全部 · 读取失败')
    assert.doesNotMatch(textOf(app.tree()), /没有匹配/, 'a failed search is not reported as no matches')
    typeQuery('电脑黑屏')
    await app.mounted.waitFor((tree) => countText() === '全部 · 匹配 1 个会话' && textOf(tree).includes('电脑黑屏提示设置'), 'the recovered search after the error')
    assert.equal(byData(app.tree(), 'data-cleanup-session-error', 'true'), null, 'the error disappears once a later query succeeds')
    assert.doesNotMatch(textOf(app.tree()), /读取会话列表失败/, 'no stale error text remains after the recovery')
    assert.deepEqual(analyzeSessions(server), [], 'none of the list traffic started an analysis')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})
// ── unified sort control and shared popover (R-60) ─────────────────────────
test('the sort control is one non-wrapping 32px frame with two borderless zones and no native select (R-60)', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: archiveSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('arch-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the session list')

    const toolbar = findElement(app.tree(), (node) => node.props && node.props['data-cleanup-session-toolbar'] === 'true')
    assert.ok(toolbar, 'the session toolbar renders')
    assert.equal(findAll(app.tree(), (node) => node.type === 'select').length, 0, 'the native select is gone from the panel')
    const root = sessionSortRoot(app.tree())
    const frame = sessionSortFrame(app.tree())
    const direction = sessionDirectionButton(app.tree())
    const field = sessionSort(app.tree())
    const filter = archiveButton(app.tree())
    assert.ok(root && frame && direction && field, 'the unified sort control renders')
    assert.equal(root.props.style.position, 'relative')
    assert.equal(root.props.style.flex, '0 0 auto', 'the whole control is one non-shrinking toolbar item')
    assert.ok(findElement(root, (node) => node === frame), 'the frame is inside the sort root')
    assert.equal(frame.props.style.display, 'inline-flex')
    assert.equal(frame.props.style.flexWrap, undefined, 'the two zones cannot break onto separate lines')
    assert.equal(frame.props.style.whiteSpace, 'nowrap')
    assert.equal(frame.props.style.overflow, 'hidden', 'the frame clips its zones to one rounded outline')
    assert.equal(frame.props.style.height, 32)
    assert.equal(frame.props.style.boxSizing, 'border-box')
    assert.equal(frame.props.style.gap, undefined, 'no gap separates the zones')
    assert.equal(frame.props.style.border, 'none')
    assert.equal(frame.props.style.boxShadow, 'inset 0 0 0 0.5px var(--dsw-alias-border-l2, rgba(128,128,128,.22))')
    assert.equal(frame.props.style.background, 'var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06))')
    assert.equal(frame.props.style.borderRadius, 'var(--dsw-radius-sm, 8px)')
    assert.equal(frame.props.style.color, 'var(--dsw-alias-label-primary, #1f2328)')
    assert.equal(frame.props.style.flex, '0 0 auto')
    assert.equal(Array.isArray(frame.props.children), true)
    assert.equal(frame.props.children.length, 2, 'the frame holds exactly the direction zone and the field zone')
    assert.equal(frame.props.children[0], direction)
    assert.equal(frame.props.children[1], field)
    for (const zone of [direction, field]) {
      assert.equal(zone.type, 'button')
      assert.equal(zone.props.style.border, 'none', 'each zone has no border of its own')
      assert.equal(zone.props.style.background, 'transparent', 'only the shared frame carries the background')
      assert.equal(zone.props.style.boxShadow, undefined, 'each zone has no outer frame of its own')
      assert.equal(zone.props.style.height, '100%')
      assert.equal(zone.props.style.margin, 0)
      assert.equal(zone.props.style.boxSizing, 'border-box')
    }
    assert.equal(direction.props.style.width, 28)
    assert.equal(direction.props.style.padding, 0)
    assert.equal(direction.props.style.flex, '0 0 auto')
    assert.equal(field.props.style.flex, '0 0 auto')

    // The standalone filter button and the sort frame share one host-token surface.
    assert.equal(filter.props.style.height, 32)
    assert.equal(filter.props.style.borderRadius, frame.props.style.borderRadius)
    assert.equal(filter.props.style.background, frame.props.style.background, 'the filter button uses the shared host-token surface')
    assert.equal(filter.props.style.boxShadow, frame.props.style.boxShadow, 'the filter button and the sort frame share one hairline border')
    assert.equal(filter.props.style.color, frame.props.style.color)
    assert.equal(filter.type, 'button')
    assert.equal(filter.props.style.border, 'none', 'the filter uses the host hairline inset, like the sort frame')

    // Right zone: the current field name and the small down line chevron.
    assert.equal(sessionSortValue(app.tree()), 'active')
    assert.equal(textOf(field).replace(/\s+/g, ''), '最后活跃')
    const chevron = findElement(field, (node) => node.props && node.props['data-cleanup-session-sort-chevron'] === 'true')
    assert.ok(chevron, 'the field zone carries its own down chevron')
    assert.equal(chevron.type, 'svg')
    assert.equal(chevron.props.width, 12)
    assert.equal(chevron.props.height, 12)
    assert.equal(chevron.props.viewBox, '0 0 16 16')
    assert.equal(chevron.props.fill, 'none')
    assert.equal(chevron.props['aria-hidden'], true)
    const chevronPaths = findAll(chevron, (node) => node.type === 'path')
    assert.equal(chevronPaths.length, 1, 'the down chevron is one line path')
    assert.equal(chevronPaths[0].props.d, 'm5.1 10 2.9 2.9 2.9-2.9')
    assert.equal(chevronPaths[0].props.fill, 'none')
    assert.equal(chevronPaths[0].props.stroke, 'currentColor')
    assert.equal(chevronPaths[0].props.strokeWidth, 1)
    assert.equal(chevronPaths[0].props.strokeLinecap, 'round')
    assert.equal(chevronPaths[0].props.strokeLinejoin, 'round')
    assert.equal(field.props['aria-haspopup'], 'menu')
    assert.equal(field.props['aria-expanded'], false)
    assert.equal(field.props['aria-controls'], undefined)
    assert.equal(field.props['aria-label'], '会话排序：最后活跃')
    assert.ok(direction.props['aria-label'].includes('排序方向') && direction.props['aria-label'].includes('降序'))
    // The direction icon is still the DSH two-chevron artwork with its highlight.
    const directionIcon = findElement(direction, (node) => node.props && node.props['data-cleanup-session-direction-icon'] === 'true')
    assert.ok(directionIcon, 'the direction zone keeps the inline chevrons icon')
    assert.equal(findAll(directionIcon, (node) => node.type === 'path').length, 2)
    assert.equal(sortArrow(app.tree(), 'up').props.opacity, 1, 'descending still lights the up chevron')
    assert.equal(sortArrow(app.tree(), 'down').props.opacity < 1, true)

    // The two zones are independent click targets.
    const search = sessionSearch(app.tree())
    const order = toolbar.props.children
      .map((child) => (child === search ? 'search' : child && child.props && child.props['data-cleanup-session-filter-root'] === 'true' ? 'archive' : child === root ? 'sort' : child && child.props && child.props['data-cleanup-session-count'] === 'true' ? 'count' : null))
      .filter(Boolean)
    assert.deepEqual(order, ['search', 'archive', 'sort', 'count'], 'the unified sort control sits between the filter and the count')
    direction.props.onClick()
    app.mounted.flush()
    assert.equal(sessionDirectionValue(app.tree()), 'asc', 'clicking the left chevrons flips the direction')
    assert.equal(sessionSortMenu(app.tree()), null, 'the direction click does not open the field menu')
    assert.equal(sessionSortValue(app.tree()), 'active', 'the direction click leaves the field unchanged')
    assert.equal(sortArrow(app.tree(), 'down').props.opacity, 1, 'ascending lights the down chevron')
    openSortMenu(app)
    assert.ok(sessionSortMenu(app.tree()), 'clicking the field name opens its menu')
    assert.equal(sessionDirectionValue(app.tree()), 'asc', 'opening the field menu never flips the direction')
    assert.equal(sessionSortValue(app.tree()), 'active', 'opening the field menu never changes the field')
    assert.equal(sessionSort(app.tree()).props['aria-expanded'], true)
    assert.equal(sessionSort(app.tree()).props['aria-controls'], sessionSortMenu(app.tree()).props.id)
    assert.equal(archiveMenu(app.tree()), null, 'the archive menu stays closed')
    assert.ok(findElement(sessionSortRoot(app.tree()), (node) => node === sessionSortMenu(app.tree())), 'the popover is a sibling of the frame inside the root, so overflow:hidden cannot clip it')

    // Hover and keyboard focus are visible with theme tokens, not a hard-coded blue.
    const styleNode = findElement(app.tree(), (node) => node.props && node.props['data-cleanup-session-style'] === 'true')
    assert.ok(styleNode && styleNode.type === 'style', 'the panel renders the scoped state stylesheet')
    const css = textOf(styleNode)
    assert.match(css, /\[data-cleanup-session-sort-control\] > button:hover/)
    assert.match(css, /\[data-cleanup-session-sort-control\] > button:focus-visible/)
    assert.match(css, /\[data-cleanup-session-sort-menu\] \[role="menuitemradio"\]:hover/)
    assert.match(css, /\[data-cleanup-session-sort-menu\] \[role="menuitemradio"\]:focus-visible/)
    assert.match(css, /\[data-cleanup-session-archive\]:focus-visible/)
    assert.match(css, /\[data-cleanup-session-archive-menu\] \[role="menuitemradio"\]:focus-visible/)
    assert.match(css, /--dsw-alias-interactive-bg-hover/)
    assert.match(css, /--dsw-alias-border-l4/)
    assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, 'the hover/focus states use host tokens only')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('the sort popover reuses the filter menu surface and keyboard model, checks the current field, closes on pick/outside/Escape/tab switch and is mutually exclusive (R-60)', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: archiveSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const focusLog = []
  const focusSpy = (name) => ({ focus() { focusLog.push(name) } })
  const field = () => sessionSort(app.tree())
  const menu = () => sessionSortMenu(app.tree())
  const options = () => sessionSortOptions(app.tree())
  const activeOption = () => options().find((node) => node.props.tabIndex === 0)
  const openField = () => { field().props.onClick(); app.mounted.flush() }
  try {
    app.open('arch-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the session list')
    field().props.ref.current = focusSpy('field')
    assert.equal(field().props['aria-controls'], undefined)
    assert.equal(menu(), null)

    openField()
    const sortMenu = menu()
    assert.ok(sortMenu, 'clicking the field name opens the five-option popover')
    assert.equal(sortMenu.props.role, 'menu')
    assert.equal(sortMenu.props['aria-label'], '会话排序')
    assert.equal(field().props['aria-expanded'], true)
    assert.equal(field().props['aria-controls'], sortMenu.props.id)
    assert.equal(sortMenu.props.style.position, 'absolute')
    assert.equal(sortMenu.props.style.right, 0, 'the popover opens leftwards from the field edge')
    assert.equal(sortMenu.props.style.left, 'auto')
    assert.equal(sessionSortRoot(app.tree()).props.style.overflow, undefined, 'the sort root does not clip the popover')
    assert.equal(findElement(sessionSortFrame(app.tree()), (node) => node === sortMenu), null, 'the popover is not inside the overflow-hidden frame')
    assert.ok(findElement(sessionSortRoot(app.tree()), (node) => node === sortMenu), 'the popover lives in the sort root beside the frame')
    let list = options()
    assert.deepEqual(list.map((node) => node.props['data-cleanup-session-sort-option']), ['active', 'created', 'title', 'workspace-name', 'workspace-path'], 'all five sort fields are offered in order')
    assert.deepEqual(list.map((node) => textOf(node).replace(/\s+/g, '')), ['最后活跃', '创建时间', '标题', '工作区名', '工作区路径'], 'the option labels match R-57/R-58')
    assert.deepEqual(list.map((node) => node.props.role), ['menuitemradio', 'menuitemradio', 'menuitemradio', 'menuitemradio', 'menuitemradio'])
    assert.deepEqual(list.map((node) => node.props['aria-checked']), [true, false, false, false, false], 'the current field is the checked radio option')
    assert.deepEqual(list.map((node) => node.props.tabIndex), [0, -1, -1, -1, -1], 'only the active option takes Tab')
    assert.deepEqual(list.map((node) => node.props['data-cleanup-session-sort-checked']), [true, false, false, false, false])
    for (const option of list) {
      const slot = optionCheckSlot(option)
      assert.ok(slot)
      assert.deepEqual([slot.props.style.width, slot.props.style.height, slot.props.style.flex], [12, 12, '0 0 auto'], 'every option reserves the same 12px check slot')
    }
    assertNativeCheckIcon(optionCheckIcon(list[0]), 'the selected sort field renders the native check')
    for (const index of [1, 2, 3, 4]) assert.equal(optionCheckIcon(list[index]), null, 'no unselected sort option renders a check')
    assert.equal(textOf(sortMenu).includes('✓'), false, 'the check is SVG, not a text glyph')

    // The archive filter popover is the same surface and option recipe.
    archiveButton(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(menu(), null, 'opening the archive filter menu closes the sort menu')
    const archiveMenuElement = archiveMenu(app.tree())
    assert.ok(archiveMenuElement, 'the archive filter menu opens')
    const archiveList = archiveOptions(app.tree())
    const archiveSelected = archiveList.find((node) => node.props['aria-checked'] === true)
    const archiveUnselected = archiveList.find((node) => node.props['aria-checked'] === false)
    const archiveMenuStyle = archiveMenuElement.props.style
    assert.equal(field().props['aria-expanded'], false, 'the sort field reports its popover closed while the filter menu is open')

    openField()
    assert.equal(archiveMenu(app.tree()), null, 'opening the sort menu closes the archive filter menu')
    assert.equal(field().props['aria-expanded'], true)
    const reopened = menu()
    for (const key of ['position', 'top', 'zIndex', 'minWidth', 'padding', 'boxSizing', 'display', 'flexDirection', 'gap', 'background', 'color', 'borderRadius', 'boxShadow']) {
      assert.deepEqual(reopened.props.style[key], archiveMenuStyle[key], 'the sort popover reuses the filter menu ' + key)
    }
    list = options()
    assert.deepEqual(list.find((node) => node.props['aria-checked'] === true).props.style, archiveSelected.props.style, 'the selected background and option geometry match the filter menu')
    assert.deepEqual(list.find((node) => node.props['aria-checked'] === false).props.style, archiveUnselected.props.style, 'unselected option geometry matches the filter menu')
    assert.equal(list.find((node) => node.props['aria-checked'] === true).props.style.background, 'var(--dsw-alias-button-ghost-active-fill, rgba(128,128,128,.16))', 'selection uses the host ghost-active fill, not a system blue rectangle')

    // Roving focus: the same keyboard model as the filter menu.
    list.forEach((node, index) => node.props.ref(focusSpy('option-' + index)))
    activeOption().props.onKeyDown(menuKey('ArrowDown'))
    app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'created')
    assert.ok(focusLog.includes('option-1'), 'ArrowDown moves focus with the active option')
    activeOption().props.onKeyDown(menuKey('ArrowDown'))
    app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'title')
    activeOption().props.onKeyDown(menuKey('ArrowUp'))
    app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'created')
    activeOption().props.onKeyDown(menuKey('End'))
    app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'workspace-path')
    activeOption().props.onKeyDown(menuKey('Home'))
    app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'active')
    activeOption().props.onKeyDown(menuKey('ArrowUp'))
    app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'workspace-path', 'ArrowUp wraps around')

    // Enter chooses the focused option, closes the menu and restores focus.
    const enter = menuKey('Enter')
    activeOption().props.onKeyDown(enter)
    app.mounted.flush()
    assert.equal(enter.calls.prevented, 1)
    assert.equal(enter.calls.stopped, 1)
    assert.equal(menu(), null, 'Enter selects and closes the popover')
    assert.equal(sessionSortValue(app.tree()), 'workspace-path')
    assert.equal(textOf(field()).replace(/\s+/g, ''), '工作区路径')
    assert.equal(sessionDirectionValue(app.tree()), 'asc', 'the new field takes its own default ascending direction')
    assert.equal(focusLog.at(-1), 'field', 'choosing restores focus to the field zone')

    // ArrowDown on the button opens on the current field; Space chooses.
    const down = menuKey('ArrowDown')
    field().props.onKeyDown(down)
    app.mounted.flush()
    assert.equal(down.calls.prevented, 1)
    assert.ok(menu(), 'ArrowDown on the field button opens the sort menu')
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'workspace-path', 'ArrowDown opens with the current field active')
    activeOption().props.onKeyDown(menuKey('Home'))
    app.mounted.flush()
    activeOption().props.onKeyDown(menuKey('ArrowDown'))
    app.mounted.flush()
    assert.equal(activeOption().props['data-cleanup-session-sort-option'], 'created')
    const space = menuKey(' ')
    activeOption().props.onKeyDown(space)
    app.mounted.flush()
    assert.equal(space.calls.prevented, 1)
    assert.equal(space.calls.stopped, 1)
    assert.equal(menu(), null, 'Space selects and closes the popover')
    assert.equal(sessionSortValue(app.tree()), 'created')
    assert.equal(sessionDirectionValue(app.tree()), 'desc', 'creation time defaults to newest first again')
    assert.equal(focusLog.at(-1), 'field', 'Space restores focus to the field zone')

    // Escape closes only the menu first, restores focus, and lets the next Escape close the panel.
    openField()
    assert.ok(menu())
    const itemEsc = menuKey('Escape')
    activeOption().props.onKeyDown(itemEsc)
    app.mounted.flush()
    assert.equal(itemEsc.calls.prevented, 1)
    assert.equal(itemEsc.calls.stopped, 1)
    assert.equal(menu(), null, 'Escape inside the sort menu closes only the menu')
    assert.ok(currentDialog(app.tree()), 'the panel stays open')
    assert.equal(focusLog.at(-1), 'field', 'Escape restores focus to the field zone')
    assert.equal(sessionSortValue(app.tree()), 'created', 'Escape does not change the chosen field')
    openField()
    app.emitWindow('keydown', menuKey('Escape'))
    assert.equal(menu(), null, 'the window Escape handler closes the open sort menu')
    assert.ok(currentDialog(app.tree()), 'the first window Escape keeps the panel open')
    assert.equal(focusLog.at(-1), 'field', 'the window Escape also restores focus to the field zone')
    app.emitWindow('keydown', menuKey('Escape'))
    assert.equal(app.tree(), null, 'the next Escape closes the panel')

    // Reopen and check outside-click, Tab, a direction click and tab switches close it.
    app.open('arch-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the session list again')
    assert.equal(sessionSortValue(app.tree()), 'created', 'the chosen field survives reopening the panel')
    assert.equal(menu(), null, 'the sort popover starts closed after reopening')
    openField()
    assert.ok(menu())
    const overlay = findElement(app.tree(), (node) => node.props && node.props['data-cleanup-panel-overlay'] === 'true')
    overlay.props.onMouseDown({ target: {}, currentTarget: {} })
    app.mounted.flush()
    assert.equal(menu(), null, 'a mousedown outside the sort root closes only the menu')
    assert.ok(currentDialog(app.tree()), 'the panel stays open after an outside click')
    openField()
    const tabKey = menuKey('Tab')
    activeOption().props.onKeyDown(tabKey)
    app.mounted.flush()
    assert.equal(tabKey.calls.prevented, 0, 'Tab is left to the browser')
    assert.equal(menu(), null, 'Tab closes the sort menu so focus can move on')
    openField()
    sessionDirectionButton(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(menu(), null, 'clicking the direction zone closes the open field menu')
    assert.equal(sessionSortValue(app.tree()), 'created', 'the direction click keeps the chosen field')
    assert.equal(sessionDirectionValue(app.tree()), 'asc')
    openField()
    app.tab('分析详情')
    app.mounted.flush()
    assert.equal(menu(), null, 'leaving the sessions tab closes the sort menu')
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the session list after returning')
    assert.equal(menu(), null, 'the sort menu does not come back when the sessions tab returns')
    assert.equal(archiveMenu(app.tree()), null)
    openField()
    const close = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
    close.props.onClick()
    app.mounted.flush()
    app.open('arch-a')
    await app.mounted.settle(30)
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('Alpha') && textOf(tree).includes('Gamma'), 'the session list after a close/reopen')
    assert.equal(menu(), null, 'closing and reopening the panel also starts with the sort menu closed')
    assert.equal(archiveMenu(app.tree()), null, 'and the archive menu closed too')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

// ── sidebar session menu & real current-session badge (R-62 / R-63) ─────────
function hostSessionList(currentSessionId) {
  const byId = {}
  for (const row of panelSessions) {
    byId[row.sessionId] = {
      id: row.sessionId,
      title: row.title,
      retainedBy: row.sessionId === currentSessionId ? { mainView: 1 } : {},
    }
  }
  return { ids: panelSessions.map((row) => row.sessionId), byId, phase: 'ready', projectionsBySession: {} }
}

// The Host's menu item slot props: the clicked row's sessionId/displayTitle,
// its useMenuOpenState hook, and the global useSessions selector seat.
function menuItemProps(options = {}) {
  const closeCalls = []
  const list = options.list || hostSessionList(options.currentSessionId)
  return {
    props: {
      sessionId: options.sessionId,
      displayTitle: options.displayTitle || '',
      useMenuOpenState: () => [true, (value) => { closeCalls.push(value) }],
      useSessions: (selector) => (typeof selector === 'function' ? selector(list) : list),
    },
    closeCalls,
    list,
  }
}

function menuButtonOf(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-session-menu-item'] === 'true')
}

function sidebarClick(app, options = {}) {
  const entry = app.menuItem()
  const { props, closeCalls, list } = menuItemProps(options)
  const before = JSON.stringify(list)
  const tree = entry(props)
  const button = menuButtonOf(tree)
  assert.ok(button, 'the sidebar menu entry renders its button')
  button.props.onClick()
  app.mounted.flush()
  return { button, closeCalls, tree, list, before }
}

test('R-63: the sidebar menu entry is a native menuitem that reuses the 16px SparkleIcon and dismisses the shared menu', async () => {
  const registered = slots.get('sidebar.workspaces.session.menu.item:session-tidy')
  assert.ok(registered, 'the sidebar session menu slot entry is registered')
  assert.equal(registered.definition.name, 'sidebar.workspaces.session.menu.item')
  assert.equal(registered.definition.id, 'session-tidy')
  assert.equal(registered.definition.order, 500)

  const header = slots.get('conversation.session.header.actions:session-tidy').component
  const headerTree = runtime.render(header, { sessionId: 'session-a' }).tree
  // The minimal runtime keeps function components as elements; expand the
  // header's SparkleIcon the way React would to inspect its actual SVG.
  const headerSparkle = findElement(headerTree, (node) => typeof node.type === 'function' && node.type.name === 'SparkleIcon')
  assert.ok(headerSparkle, 'the header button renders the SparkleIcon component, not a literal character')
  const headerIcon = headerSparkle.type(headerSparkle.props)
  assert.equal(headerIcon.type, 'svg')
  assert.equal(headerIcon.props.width, 16)
  assert.equal(headerIcon.props.height, 16)
  assert.equal(headerIcon.props.viewBox, '0 0 24 24')
  assert.equal(headerIcon.props.fill, 'none')
  assert.equal(headerIcon.props['aria-hidden'], true)
  assert.equal(headerIcon.props.children.length, 2, 'two hollow four-point stars')
  assert.match(headerIcon.props.children[0].props.d, /^M11 3\.5l1\.9 5\.1/)
  assert.match(headerIcon.props.children[1].props.d, /^M18\.5 14\.5l\.8 2\.2/)
  assert.equal(textOf(headerTree), '', 'the header entry is artwork only, not the text ✦')

  const { props, closeCalls } = menuItemProps({ sessionId: 'session-b', currentSessionId: 'session-a' })
  const rendered = runtime.render(registered.component, props).tree
  const button = menuButtonOf(rendered)
  assert.ok(button, 'the menu entry renders one button')
  assert.equal(button.type, 'button')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props.role, 'menuitem', 'the Host menu keyboard walk requires the native menuitem role')
  assert.equal(textOf(button).trim(), '分析会话文件')
  assert.doesNotMatch(textOf(button), /✦/)
  assert.match(button.props.title, /不会切换当前会话/)
  assert.match(button.props.title, /不会发消息/)
  assert.equal(button.props.style.display, 'flex')
  assert.equal(button.props.style.alignItems, 'center')
  assert.equal(button.props.style.gap, 6)
  assert.equal(button.props.style.minHeight, 34)
  assert.equal(button.props.style.padding, '6px 8px')
  assert.equal(button.props.style.borderRadius, 'var(--dsw-radius-md, 12px)')
  assert.equal(button.props.style.fontSize, 13)
  assert.match(button.props.style.color, /var\(--dsw-alias-label-primary/)
  assert.equal(Object.prototype.hasOwnProperty.call(button.props.style, 'background'), false, 'no inline background may override the hover/focus fill')
  assert.equal(Object.prototype.hasOwnProperty.call(button.props.style, 'backgroundColor'), false, 'no inline background-color override either')

  const menuSparkle = findElement(button, (node) => typeof node.type === 'function' && node.type.name === 'SparkleIcon')
  assert.ok(menuSparkle, 'the menu row renders the same SparkleIcon component')
  assert.equal(menuSparkle.type, headerSparkle.type, 'the header and sidebar menu use the very same SparkleIcon function')
  assert.equal(menuSparkle.props.size, 16, 'the menu passes the same 16px size')
  const menuIcon = menuSparkle.type(menuSparkle.props)
  assert.equal(menuIcon.type, 'svg')
  assert.deepEqual(menuIcon.props, headerIcon.props, 'the menu icon reuses the exact same 16px SparkleIcon element and geometry')
  const iconSlot = findElement(button, (node) => node.props && node.props['data-cleanup-session-menu-icon'] === 'true')
  assert.equal(iconSlot.props.style.width, 16)
  assert.equal(iconSlot.props.style.height, 16)
  const menuStyle = findElement(rendered, (node) => node.props && node.props['data-cleanup-session-menu-style'] === 'true')
  assert.ok(menuStyle, 'the component-local hover/focus style is present while the row is mounted')
  const menuCss = textOf(menuStyle)
  assert.match(menuCss, /\[data-cleanup-session-menu-item\] \{ background: transparent; \}/, 'the base background lives in the stylesheet, not inline')
  assert.match(menuCss, /:hover,/)
  assert.match(menuCss, /:focus-visible/)
  assert.match(menuCss, /background: var\(--dsw-alias-interactive-bg-hover/, 'hover and focus-visible fill use the host interactive background token')
  assert.match(menuCss, /outline: 2px solid var\(--dsw-alias-border-l4/, 'keyboard focus-visible keeps a visible theme-token outline')
  assert.match(menuCss, /outline-offset: -2px/)
  assert.doesNotMatch(menuCss, /outline:\s*none/, 'the focus ring is not suppressed')

  const originalFetch = globalThis.fetch
  const fetches = []
  globalThis.fetch = (url) => {
    fetches.push(String(url))
    return jsonResponse({ preferences: { autoAnalyze: true, modelMode: 'follow', strategy: 'basic' }, file: 'policy.json' })
  }
  try {
    button.props.onClick()
    await tick(10)
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.deepEqual(closeCalls, [false], 'the hook setter is called once with false to close the shared menu')
  assert.ok(fetches.some((url) => url.endsWith('/preferences')), 'the click opens the panel store and reads its fresh preference')

  // No session id: render nothing, so there is no click, no menu close and no request.
  const emptyFetches = []
  globalThis.fetch = (url) => { emptyFetches.push(String(url)); return jsonResponse({}) }
  try {
    const emptyProps = menuItemProps({ sessionId: '', currentSessionId: 'session-a' })
    const empty = runtime.render(registered.component, emptyProps.props).tree
    assert.equal(empty, null)
    assert.deepEqual(emptyProps.closeCalls, [])
    assert.equal(emptyFetches.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('R-63: current-session resolution follows the Host mainView retention and side/subagent ancestry without mutating metadata', () => {
  const { currentMainSessionId } = factory.__test
  assert.equal(typeof currentMainSessionId, 'function')
  assert.equal(currentMainSessionId(hostSessionList('session-a')), 'session-a')
  assert.equal(currentMainSessionId(hostSessionList(undefined)), undefined, 'no mainView-retained row means no current session')
  assert.equal(currentMainSessionId(null), undefined)
  const list = { byId: {
    parent: { id: 'parent', retainedBy: {} },
    side: { id: 'side', origin: 'side', parentId: 'parent', retainedBy: { mainView: 1 } },
    other: { id: 'other', retainedBy: { mainView: 0, conversation: 3 } },
  } }
  const before = JSON.stringify(list)
  assert.equal(currentMainSessionId(list), 'parent', 'the sidebar row highlights the nearest non-side ancestor, like the Host tree')
  assert.equal(JSON.stringify(list), before, 'reading the list never mutates or retains a session')
})

test('R-63: with A current, a sidebar click on B analyses only B once and never switches, messages or navigates', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    const clicked = sidebarClick(app, { sessionId: 'session-b', displayTitle: 'B session', currentSessionId: 'session-a' })
    assert.deepEqual(clicked.closeCalls, [false])
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'the explicit analysis of the clicked B session')
    assert.deepEqual(analyzeSessions(server), ['session-b'], 'only the clicked B starts, once; current A is never analysed')
    const scope = scopeOf(app.tree())
    assert.equal(scope.props['data-cleanup-session-scope'], 'other', 'B is not relabelled as current just because it was clicked')
    assert.equal(textOf(scope), '其他会话')
    const title = titleNode(app.tree())
    assert.equal(title.props['data-cleanup-session-id'], 'session-b')
    assert.equal(textOf(title), 'B session')
    const text = textOf(app.tree())
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.match(text, /session-b\.log/)
    assert.doesNotMatch(text, /session-a\.log/)
    const titleCalls = server.calls.filter((call) => call.url.includes('/session-title?id='))
    assert.ok(titleCalls.length > 0)
    assert.ok(titleCalls.every((call) => call.url.includes('id=session-b')), 'title is looked up for the clicked target')
    assert.equal(app.promptCalls.length, 0, 'no message is sent to any session')
    assert.equal(app.appendCalls.length, 0, 'nothing is appended to a session')
    assert.equal(app.window.location.href, 'http://panel.test/current', 'the page does not navigate')
    assert.equal(clicked.list.byId['session-a'].retainedBy.mainView, 1, 'A stays the Host current session')
    assert.ok(!clicked.list.byId['session-b'].retainedBy.mainView, 'B is not made current')
    assert.equal(JSON.stringify(clicked.list), clicked.before, 'the session list metadata is only read')
    await app.mounted.settle(450)
    assert.deepEqual(analyzeSessions(server), ['session-b'], 'B is still the only analysis started')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-63: a sidebar click on the current session badges it current and analyses it once', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    sidebarClick(app, { sessionId: 'session-a', displayTitle: 'A session', currentSessionId: 'session-a' })
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'the explicit analysis of current A')
    assert.deepEqual(analyzeSessions(server), ['session-a'])
    const scope = scopeOf(app.tree())
    assert.equal(scope.props['data-cleanup-session-scope'], 'current')
    assert.equal(textOf(scope), '当前会话')
    assert.equal(textOf(titleNode(app.tree())), 'A session')
    assert.match(textOf(app.tree()), /工作区：E:\\work\\session-a/)
    assert.equal(app.promptCalls.length, 0)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-63: without a current session the menu still analyses the clicked session and badges it other', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    sidebarClick(app, { sessionId: 'session-b', displayTitle: 'B session' })
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B analysis with no current session')
    assert.deepEqual(analyzeSessions(server), ['session-b'], 'explicit analysis starts once even with no current session')
    const scope = scopeOf(app.tree())
    assert.equal(scope.props['data-cleanup-session-scope'], 'other')
    assert.equal(textOf(scope), '其他会话')
    assert.match(textOf(app.tree()), /工作区：E:\\work\\session-b/)
    assert.equal(app.promptCalls.length, 0)
    assert.equal(app.window.location.href, 'http://panel.test/current')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-63: a sidebar click starts B even with autoAnalyze off, and a late preference cannot restart the current session', async () => {
  const originalFetch = globalThis.fetch
  const offServer = makePanelServer({ autoAnalyze: false, sessions: panelSessions })
  globalThis.fetch = offServer.fetch
  const offApp = makeInteractivePanel()
  try {
    sidebarClick(offApp, { sessionId: 'session-b', displayTitle: 'B session', currentSessionId: 'session-a' })
    await offApp.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B completes with autoAnalyze=false')
    assert.deepEqual(analyzeSessions(offServer), ['session-b'], 'the explicit click is not suppressed by autoAnalyze=false')
    assert.match(textOf(offApp.tree()), /工作区：E:\\work\\session-b/)
    assert.equal(scopeOf(offApp.tree()).props['data-cleanup-session-scope'], 'other')
    await offApp.mounted.settle(450)
    assert.deepEqual(analyzeSessions(offServer), ['session-b'])
  } finally {
    offApp.mounted.unmount()
  }

  const prefsGate = deferred()
  let prefsRequested = false
  const lateServer = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call, state) {
      if (call.method === 'GET' && call.url.endsWith('/preferences')) {
        prefsRequested = true
        return prefsGate.promise.then(() => jsonResponse({ preferences: state.preferences, file: 'policy.json' }))
      }
      return undefined
    },
  })
  globalThis.fetch = lateServer.fetch
  const lateApp = makeInteractivePanel()
  try {
    sidebarClick(lateApp, { sessionId: 'session-b', displayTitle: 'B session', currentSessionId: 'session-a' })
    await lateApp.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B completes before the preference read resolves')
    assert.equal(prefsRequested, true, 'the preference read was started')
    assert.deepEqual(analyzeSessions(lateServer), ['session-b'], 'the explicit click did not wait for the preference')
    prefsGate.resolve()
    await lateApp.mounted.settle(450)
    assert.deepEqual(analyzeSessions(lateServer), ['session-b'], 'the late autoAnalyze=true neither analyses A nor starts B twice')
    assert.match(textOf(lateApp.tree()), /session-b\.log/)
    assert.doesNotMatch(textOf(lateApp.tree()), /session-a\.log/)
    assert.equal(scopeOf(lateApp.tree()).props['data-cleanup-session-scope'], 'other')
    assert.equal(lateApp.promptCalls.length, 0)
  } finally {
    lateApp.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-63: a late response for the header-opened session cannot overwrite the sidebar click target', async () => {
  const lateResponse = deferred()
  let lateStarted = false
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call, state) {
      if (!lateStarted && call.method === 'POST' && call.url.endsWith('/analyze') && call.body.sessionId === 'session-a') {
        lateStarted = true
        return lateResponse.promise.then(() => {
          state.jobs.set('analysis-late-a', { sessionId: 'session-a', job: panelJob('session-a', 'analysis-late-a', 'done') })
          return jsonResponse({ analysisId: 'analysis-late-a' })
        })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('session-a')
    await app.mounted.waitFor(() => analyzeSessions(server).length === 1, 'the header A analysis request to be in flight')
    assert.deepEqual(analyzeSessions(server), ['session-a'])
    sidebarClick(app, { sessionId: 'session-b', displayTitle: 'B session', currentSessionId: 'session-a' })
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B completes while A is still pending')
    assert.deepEqual(analyzeSessions(server), ['session-a', 'session-b'])
    lateResponse.resolve()
    await app.mounted.settle(450)
    assert.deepEqual(analyzeSessions(server), ['session-a', 'session-b'], 'the late A response starts nothing new')
    assert.equal(analysisReads(server, 'analysis-late-a').length, 0, 'the late A response never begins polling')
    const text = textOf(app.tree())
    assert.match(text, /session-b\.log/)
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /session-a\.log/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    assert.equal(textOf(titleNode(app.tree())), 'B session')
    assert.equal(app.promptCalls.length, 0)
    assert.equal(app.window.location.href, 'http://panel.test/current')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-63: closing a sidebar analysis and reopening from the header restores the automatic-analysis preference', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const close = () => {
    const button = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
    assert.ok(button, 'the panel offers its close button')
    button.props.onClick()
    app.mounted.flush()
    assert.equal(app.tree(), null, 'the panel is closed')
  }
  try {
    sidebarClick(app, { sessionId: 'session-b', displayTitle: 'B session', currentSessionId: 'session-a' })
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B explicit analysis done')
    assert.deepEqual(analyzeSessions(server), ['session-b'])
    close()

    app.open('session-a')
    await app.mounted.settle(80)
    assert.match(textOf(app.tree()), /自动分析已关闭/, 'the header entry returns to its preference-driven empty state')
    assert.ok(byData(app.tree(), 'data-cleanup-panel', 'idle'))
    assert.doesNotMatch(textOf(app.tree()), /session-b\.log/, 'the old sidebar result does not survive the new opening')
    assert.deepEqual(analyzeSessions(server), ['session-b'], 'autoAnalyze=false suppresses the header auto analysis')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current', 'the header A is the real current session again')
    close()

    server.state.preferences.autoAnalyze = true
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'the header auto analysis with the fresh preference')
    assert.deepEqual(analyzeSessions(server), ['session-b', 'session-a'], 'only the header seed A is analysed after reopening')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
    const text = textOf(app.tree())
    assert.match(text, /session-a\.log/)
    assert.doesNotMatch(text, /session-b\.log/)
    assert.equal(app.promptCalls.length, 0)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-63: a sidebar-opened analysis keeps title, retry and cleanup bound to the clicked session', async () => {
  let bRuns = 0
  const server = makePanelServer({
    autoAnalyze: false,
    sessions: panelSessions,
    handle(call) {
      if (call.method === 'POST' && call.url.endsWith('/analyze') && call.body.sessionId === 'session-b') bRuns += 1
      return undefined
    },
    jobState(sessionId) {
      if (sessionId === 'session-b' && bRuns === 1) return 'failed'
      return 'done'
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel({ confirm: () => true })
  try {
    sidebarClick(app, { sessionId: 'session-b', displayTitle: 'B session', currentSessionId: 'session-a' })
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'failed') && textOf(tree).includes('分析失败'), 'the first B run to fail')
    assert.deepEqual(analyzeSessions(server), ['session-b'])
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    let title = titleNode(app.tree())
    assert.equal(textOf(title), 'B session', 'the clicked session title is shown even when the analysis fails')
    assert.equal(title.props['data-cleanup-session-id'], 'session-b')
    assert.match(title.props.title, /Session ID: session-b/)
    const titleCalls = server.calls.filter((call) => call.url.includes('/session-title?id='))
    assert.ok(titleCalls.length > 0 && titleCalls.every((call) => call.url.includes('id=session-b')))

    const retry = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '重新分析')
    assert.ok(retry, 'the failed B analysis offers a retry')
    retry.props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'the retried B analysis')
    assert.deepEqual(analyzeSessions(server), ['session-b', 'session-b'], 'retry targets B, not the current A')
    title = titleNode(app.tree())
    assert.equal(textOf(title), 'B session')
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other')
    let text = textOf(app.tree())
    assert.match(text, /工作区：E:\\work\\session-b/)
    assert.doesNotMatch(text, /工作区：E:\\work\\session-a/)

    const box = findCheckboxFor(app.tree(), 'session-b.log')
    assert.ok(box, 'B result has its own checkbox')
    box.props.onChange()
    app.mounted.flush()
    clickPurgeAndConfirm(app)
    await app.mounted.waitFor(() => server.state.purges.length === 1, 'the cleanup request')
    const purgeCall = server.state.purges[0]
    assert.equal(purgeCall.analysisId, 'analysis-2', 'cleanup is bound to the retried B analysis')
    assert.equal(purgeCall.digest, 'digest-session-b', 'cleanup is bound to B file list digest')
    assert.deepEqual(purgeCall.paths, ['session-b.log'])
    assert.equal(app.promptCalls.length, 0, 'the sidebar action never sends a message')
    assert.equal(app.appendCalls.length, 0)
    assert.equal(app.window.location.href, 'http://panel.test/current')
    text = textOf(app.tree())
    assert.doesNotMatch(text, /session-a\.log/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-63: missing optional slots leave the other entries available', () => {
  const sidebarSlot = 'sidebar.workspaces.session.menu.item'
  const bundleConfigSlot = 'plugins.bundle.config'
  const cases = [
    { missing: sidebarSlot, rejects: true, available: bundleConfigSlot },
    { missing: bundleConfigSlot, rejects: false, available: sidebarSlot },
    { missing: bundleConfigSlot, rejects: true, available: sidebarSlot },
  ]
  for (const { missing, rejects, available } of cases) {
    const registered = new Set()
    const localCtx = {
      ...ctx,
      slots: {
        inject(name, callback) {
          if (name === missing) {
            if (rejects) throw new Error('slot not declared')
            return
          }
          callback()
        },
        register({ name }) {
          registered.add(name)
          return () => {}
        },
      },
    }
    assert.doesNotThrow(() => factory.apply(localCtx))
    assert.deepEqual(registered, new Set([
      'conversation.session.header.actions',
      'shell.overlay',
      'settings.section',
      'settings.section.icon',
      available,
    ]), `${missing} missing (synchronous refusal: ${rejects})`)
  }
})

// ── R-64: explicit confirmation before handing off to the analysed session ───
function handoffDialog(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-handoff-dialog'] === 'true')
}
function handoffControl(tree, which) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-handoff-' + which] === 'true')
}
function handoffScopeOf(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-handoff-scope'] !== undefined)
}
function sendEntry(tree) {
  return findElement(tree, (node) => node.props && node.props['data-cleanup-send-to-session'] === 'true')
}
function feedbackNode(tree) {
  return findElement(tree, (node) => node.props && typeof node.props['data-cleanup-message'] === 'string')
}

test('R-64: the handoff entry only opens a themed in-plugin confirmation that names the target and the context risk', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done')
    assert.equal(handoffDialog(app.tree()), null, 'no confirmation before the entry is clicked')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 0, 'the first click only opens the confirmation')
    assert.equal(app.appendCalls.length, 0)
    const dialog = handoffDialog(app.tree())
    assert.ok(dialog, 'the plugin confirmation is shown')
    assert.equal(dialog.props.role, 'alertdialog')
    assert.equal(dialog.props['aria-modal'], 'true')
    assert.equal(dialog.props['aria-labelledby'], 'cleanup-handoff-title')
    assert.equal(dialog.props['aria-describedby'], 'cleanup-handoff-description')
    const heading = findElement(dialog, (node) => node.props && node.props.id === 'cleanup-handoff-title')
    assert.equal(textOf(heading), '发送到被分析会话？')
    const text = textOf(dialog)
    assert.match(text, /A session/, 'the target title is shown when known')
    const idNode = handoffControl(app.tree(), 'session-id')
    assert.equal(textOf(idNode), 'session-a', 'the full Session ID is shown verbatim')
    assert.equal(idNode.props.style.overflowWrap, 'anywhere', 'a long id wraps instead of being truncated')
    assert.equal(handoffScopeOf(app.tree()).props['data-cleanup-handoff-scope'], 'current')
    assert.match(text, /当前会话/, 'the confirmation tells whether this is the current or another session')
    assert.match(text, /作为一条用户消息发送到这个会话/, 'it says the cleanup flow is sent as one user message')
    assert.match(text, /写入它的会话历史与上下文/, 'it says the session history and context are written')
    assert.match(text, /可能影响后续回复/, 'it warns that later replies may be affected')
    assert.match(text, /清理文件仍需在该会话里另行确认/, 'cleaning still needs a separate confirmation')
    assert.match(text, /不会删除、移动或清理任何文件/)
    assert.equal(findAll(dialog, (node) => node.type === 'form').length, 0, 'there is no form that would submit on Enter')
    const cancel = handoffControl(app.tree(), 'cancel')
    const confirmSend = handoffControl(app.tree(), 'confirm')
    assert.equal(textOf(cancel), '取消')
    assert.equal(textOf(confirmSend), '确认发送')
    assert.equal(cancel.props.autoFocus, true, 'the default focus lands on Cancel')
    assert.equal(confirmSend.props.autoFocus, undefined, 'the confirm action is not the default focus')
    assert.equal(cancel.props.type, 'button')
    assert.equal(confirmSend.props.type, 'button')
    assert.equal(cancel.props.disabled, false)
    assert.equal(confirmSend.props.disabled, false)
    assert.match(dialog.props.style.background, /var\(--dsw-alias-bg-layer-2/, 'the card uses the host secondary layer token')
    assert.match(dialog.props.style.borderRadius, /var\(--dsw-radius/)
    assert.match(dialog.props.style.boxShadow, /var\(--dsw-elevation/)
    assert.match(dialog.props.style.color, /var\(--dsw-alias-label-primary/)
    const mask = handoffControl(app.tree(), 'mask')
    assert.match(mask.props.style.background, /var\(--dsw-alias-bg-mask-1/)
    assert.ok(Number(mask.props.style.zIndex) > 1000, 'the confirmation sits above the panel mask')
    // Enter on the dialog surface (not on 确认发送) is not handled as a send.
    dialog.props.onKeyDown({ ...menuKey('Enter'), target: cancel })
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 0, 'Enter on the dialog itself does not send')
    assert.ok(handoffDialog(app.tree()), 'the dialog stays open after an unhandled Enter')
    assert.equal(app.appendCalls.length, 0)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current', 'the panel behind is intact')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: Cancel, Escape, the mask and default-focused Enter never send; the original panel and focus survive', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const focusLog = []
  const focusNode = (name) => ({ focus() { focusLog.push(name) } })
  const openDialog = () => {
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()), 'the confirmation opens')
  }
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done')

    // Cancel: closes only the confirmation, returns focus to the footer entry.
    openDialog()
    const entryRef = sendEntry(app.tree()).props.ref
    assert.ok(entryRef && typeof entryRef === 'object', 'the footer entry exposes its focus ref')
    entryRef.current = focusNode('entry')
    const cancelledConfirm = handoffControl(app.tree(), 'confirm').props.onClick
    handoffControl(app.tree(), 'cancel').props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 0, 'Cancel never sends')
    assert.equal(handoffDialog(app.tree()), null, 'Cancel closes the confirmation')
    assert.ok(currentDialog(app.tree()), 'Cancel keeps the original panel open')
    assert.equal(focusLog.at(-1), 'entry', 'Cancel returns focus to the footer entry')
    cancelledConfirm()
    await app.mounted.settle(10)
    assert.equal(app.promptCalls.length, 0, 'a confirm handler from a cancelled dialog is inert')
    assert.equal(handoffDialog(app.tree()), null)

    // Escape inside the dialog: closes only the dialog.
    openDialog()
    const itemEsc = menuKey('Escape')
    itemEsc.target = handoffControl(app.tree(), 'cancel')
    handoffDialog(app.tree()).props.onKeyDown(itemEsc)
    app.mounted.flush()
    assert.equal(itemEsc.calls.prevented, 1)
    assert.equal(itemEsc.calls.stopped, 1)
    assert.equal(app.promptCalls.length, 0, 'Escape inside the confirmation never sends')
    assert.equal(handoffDialog(app.tree()), null, 'Escape closes only the confirmation')
    assert.ok(currentDialog(app.tree()), 'Escape inside the confirmation keeps the panel open')
    assert.equal(focusLog.at(-1), 'entry', 'Escape returns focus to the footer entry')

    // Window-level Escape also closes the dialog first, not the panel.
    openDialog()
    const windowEsc = menuKey('Escape')
    app.emitWindow('keydown', windowEsc)
    assert.equal(windowEsc.calls.prevented, 1)
    assert.equal(windowEsc.calls.stopped, 1)
    assert.equal(app.promptCalls.length, 0)
    assert.equal(handoffDialog(app.tree()), null, 'the window Escape closes the confirmation first')
    assert.ok(currentDialog(app.tree()), 'the panel stays after the first window Escape')
    // A second Escape then closes the panel as before (R-54+ behavior kept).
    app.emitWindow('keydown', menuKey('Escape'))
    assert.equal(app.tree(), null, 'Escape with no confirmation closes the panel')

    // Mask: swallows the press so it cannot reach the panel overlay behind it.
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done after reopening')
    openDialog()
    const mask = handoffControl(app.tree(), 'mask')
    let stopped = 0
    let prevented = 0
    mask.props.onMouseDown({ target: mask, currentTarget: mask, preventDefault() { prevented += 1 }, stopPropagation() { stopped += 1 } })
    app.mounted.flush()
    assert.equal(prevented, 1)
    assert.equal(stopped, 1, 'the mask press does not propagate to the panel overlay behind it')
    assert.equal(app.promptCalls.length, 0, 'clicking the mask never sends')
    assert.equal(handoffDialog(app.tree()), null, 'clicking the mask closes the confirmation')
    assert.ok(currentDialog(app.tree()), 'clicking the mask keeps the original panel open')
    // A press inside the card never reaches the outer overlay either.
    openDialog()
    let cardStopped = 0
    handoffDialog(app.tree()).props.onMouseDown({ stopPropagation() { cardStopped += 1 } })
    assert.equal(cardStopped, 1)
    assert.equal(app.promptCalls.length, 0)

    // Tab and Shift+Tab cycle inside the dialog and never move behind it.
    const cancelNode = focusNode('cancel')
    const confirmNode = focusNode('confirm')
    handoffControl(app.tree(), 'cancel').props.ref.current = cancelNode
    handoffControl(app.tree(), 'confirm').props.ref.current = confirmNode
    const dialog = handoffDialog(app.tree())
    const tabFromCancel = { ...menuKey('Tab'), target: cancelNode }
    dialog.props.onKeyDown(tabFromCancel)
    assert.equal(tabFromCancel.calls.prevented, 1)
    assert.equal(tabFromCancel.calls.stopped, 1)
    assert.equal(focusLog.at(-1), 'confirm', 'Tab moves from Cancel to 确认发送')
    const backFromConfirm = { ...menuKey('Tab'), target: confirmNode, shiftKey: true }
    dialog.props.onKeyDown(backFromConfirm)
    assert.equal(focusLog.at(-1), 'cancel', 'Shift+Tab moves back to Cancel')
    const wrapFromConfirm = { ...menuKey('Tab'), target: confirmNode }
    dialog.props.onKeyDown(wrapFromConfirm)
    assert.equal(focusLog.at(-1), 'cancel', 'Tab from 确认发送 wraps to Cancel, never behind the dialog')
    const wrapFromCancel = { ...menuKey('Tab'), target: cancelNode, shiftKey: true }
    dialog.props.onKeyDown(wrapFromCancel)
    assert.equal(focusLog.at(-1), 'confirm', 'Shift+Tab from Cancel wraps to 确认发送')
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()))
    assert.equal(app.promptCalls.length, 0, 'keyboard focus movement never sends')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: with A current, a sidebar-opened B shows B in the confirmation and only 确认发送 sends to B once', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    sidebarClick(app, { sessionId: 'session-b', displayTitle: 'B session', currentSessionId: 'session-a' })
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B done')
    assert.deepEqual(analyzeSessions(server), ['session-b'])
    assert.equal(app.promptCalls.length, 0)
    const entry = sendEntry(app.tree())
    entry.props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 0, 'clicking the entry does not send to B yet')
    const dialog = handoffDialog(app.tree())
    assert.ok(dialog)
    const text = textOf(dialog)
    assert.match(text, /发送到被分析会话？/)
    assert.match(text, /B session/, 'the confirmation names the clicked B title')
    assert.equal(textOf(handoffControl(app.tree(), 'session-id')), 'session-b')
    assert.equal(handoffScopeOf(app.tree()).props['data-cleanup-handoff-scope'], 'other')
    assert.match(text, /其他会话/)
    assert.doesNotMatch(text, /A session/, 'current A is not named as the target')
    // Clicking the entry again behind the dialog neither stacks dialogs nor sends.
    entry.props.onClick()
    app.mounted.flush()
    assert.equal(findAll(app.tree(), (node) => node.props && node.props['data-cleanup-handoff-dialog'] === 'true').length, 1)
    assert.equal(app.promptCalls.length, 0)
    handoffControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'confirm sends exactly once')
    const call = app.promptCalls[0]
    assert.equal(call.sessionId, 'session-b', 'only B receives the message; A is untouched')
    assert.equal(call.mode, 'queue', 'the original queue mode is preserved')
    assert.equal(typeof call.requestId, 'string')
    assert.ok(call.requestId.length > 0)
    assert.equal(call.content.length, 1)
    assert.equal(call.content[0].type, 'text')
    assert.match(call.content[0].text, /一键流程：清理本会话产生的文件/, 'the original SOP is sent unchanged')
    assert.match(call.content[0].text, /cleanup_files（mode: "list"）/)
    assert.match(call.content[0].text, /不要用 rm \/ Remove-Item \/ git clean/, 'the trash-only instruction stays in the SOP')
    assert.equal(app.appendCalls.length, 0, 'nothing is appended through another channel')
    assert.equal(handoffDialog(app.tree()), null, 'the confirmation closes after its one send')
    assert.ok(currentDialog(app.tree()), 'the panel stays open after the send')
    const feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'success')
    assert.match(textOf(feedback), /已把清理流程发进被分析的会话/)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'other', 'B analysis is still displayed')
    assert.match(textOf(app.tree()), /session-b\.log/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: duplicate confirm clicks and replays of a used confirmation never send twice; the dialog waits for its one send', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const gate = deferred()
  let attempts = 0
  const app = makeInteractivePanel({ prompt: () => { attempts += 1; return gate.promise } })
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    const firstConfirm = handoffControl(app.tree(), 'confirm').props.onClick
    firstConfirm()
    firstConfirm()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 1, 'double-clicking 确认发送 starts only one prompt')
    const confirmNow = handoffControl(app.tree(), 'confirm')
    assert.equal(textOf(confirmNow), '发送中…')
    assert.equal(confirmNow.props.disabled, true)
    assert.equal(handoffControl(app.tree(), 'cancel').props.disabled, true)
    firstConfirm()
    confirmNow.props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 1, 'repeated clicks during the in-flight send do nothing')
    const dialog = handoffDialog(app.tree())
    assert.ok(dialog, 'the dialog stays while its send is in flight')
    const esc = menuKey('Escape')
    esc.target = handoffControl(app.tree(), 'cancel')
    dialog.props.onKeyDown(esc)
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()), 'Escape does not make the in-flight dialog disappear')
    const mask = handoffControl(app.tree(), 'mask')
    mask.props.onMouseDown({ target: mask, currentTarget: mask, preventDefault() {}, stopPropagation() {} })
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()), 'a mask click does not dismiss the in-flight dialog')
    assert.equal(app.promptCalls.length, 1)
    gate.resolve({ ok: true })
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1)
    assert.equal(attempts, 1)
    assert.equal(handoffDialog(app.tree()), null, 'the dialog closes when its one send settles')
    assert.match(textOf(feedbackNode(app.tree())), /已把清理流程发进被分析的会话/)
    firstConfirm()
    confirmNow.props.onClick()
    app.mounted.flush()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'replaying an old confirmation handler after it was used cannot send again')
    assert.equal(attempts, 1)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: changing the displayed target, reopening or closing the panel invalidates an earlier confirmation without sending', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    const staleConfirm = handoffControl(app.tree(), 'confirm').props.onClick
    assert.ok(handoffDialog(app.tree()))

    // Programmatic target change behind the confirmation: choose B from the list.
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B done')
    assert.equal(handoffDialog(app.tree()), null, 'the old A confirmation is gone after the target changes')
    staleConfirm()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 0, 'the old confirmation handler cannot send after the target changed')
    assert.equal(app.appendCalls.length, 0)
    // A fresh click + confirmation is required, and that one goes to B once.
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()))
    assert.equal(textOf(handoffControl(app.tree(), 'session-id')), 'session-b')
    handoffControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'only the fresh confirmation sends, once')
    assert.equal(app.promptCalls[0].sessionId, 'session-b')

    // Reopening the panel (a new opening for the same session) drops a showing confirmation.
    const bReady = () => { app.open('session-b'); return app.mounted.waitFor((tree) => panelReady(tree, 'session-b'), 'B re-analysed after reopening') }
    await bReady()
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    const preReopen = handoffControl(app.tree(), 'confirm').props.onClick
    assert.ok(handoffDialog(app.tree()))
    await bReady()
    assert.equal(handoffDialog(app.tree()), null, 'reopening the panel drops the old confirmation')
    preReopen()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'the pre-reopen confirmation cannot send after reopening')

    // Closing the panel with a confirmation open, then reopening: both handlers stay inert.
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    const afterClose = handoffControl(app.tree(), 'confirm').props.onClick
    const closeButton = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
    assert.ok(closeButton)
    closeButton.props.onClick()
    app.mounted.flush()
    assert.equal(app.tree(), null, 'closing the panel still works')
    afterClose()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'a handler captured before closing never sends')
    await bReady()
    afterClose()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'the old handler is still inert after reopening')
    assert.equal(handoffDialog(app.tree()), null)
    assert.equal(scopeOf(app.tree()).props['data-cleanup-session-scope'], 'current')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: an analysis changing under the open confirmation invalidates it before the stale handler can send', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions, jobState: () => 'running' })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => Boolean(byData(tree, 'data-cleanup-panel', 'running')), 'A running')
    const runningId = server.state.jobs.keys().next().value
    assert.ok(runningId, 'the running analysis was registered')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    const dialog = handoffDialog(app.tree())
    assert.ok(dialog, 'the confirmation can be opened while the analysis is still running')
    assert.equal(textOf(handoffControl(app.tree(), 'session-id')), 'session-a')
    const staleConfirm = handoffControl(app.tree(), 'confirm').props.onClick
    // The same run settles under the open dialog: the analysis result changes.
    server.state.jobs.get(runningId).job = panelJob('session-a', runningId, 'done')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'the analysis result to arrive')
    assert.equal(handoffDialog(app.tree()), null, 'the confirmation opened for the running analysis is gone')
    assert.equal(app.promptCalls.length, 0, 'nothing was sent when the analysis changed')
    const feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'danger')
    assert.match(textOf(feedback), /已经变化/, 'the invalidation is explained')
    assert.match(textOf(feedback), /没有发送任何消息/)
    staleConfirm()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 0, 'the stale confirm handler cannot send for the new analysis')
    // The new analysis needs a fresh confirmation, which then sends once.
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()))
    handoffControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1)
    assert.equal(app.promptCalls[0].sessionId, 'session-a')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: with no host message channel the entry explains why and never opens a confirmation or sends', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel({ noChannel: true })
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done without a channel')
    assert.equal(sendEntry(app.tree()).props['aria-haspopup'], 'dialog')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 0, 'nothing is sent without a channel')
    assert.equal(handoffDialog(app.tree()), null, 'no confirmation is shown when there is no channel to send through')
    const feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'danger')
    assert.match(textOf(feedback), /消息通道还没就绪/)
    assert.match(textOf(feedback), /没有发出任何消息/)
    assert.ok(currentDialog(app.tree()), 'the panel stays open with the feedback')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: with no target session the entry gives clear feedback and never opens a confirmation or sends', async () => {
  const server = makePanelServer({ autoAnalyze: false, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await app.mounted.settle(30)
    assert.ok(currentDialog(app.tree()), 'the panel is open without a target')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 0)
    assert.equal(handoffDialog(app.tree()), null)
    const feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'danger')
    assert.match(textOf(feedback), /没有可发送的目标会话/)
    assert.match(textOf(feedback), /没有发送任何消息/)
    assert.ok(currentDialog(app.tree()), 'the panel stays open with the feedback')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('R-64: a failed handoff keeps the panel, never retries itself, and a retry needs a fresh confirmation', async () => {
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let attempt = 0
  const app = makeInteractivePanel({
    prompt: async () => {
      attempt += 1
      if (attempt === 1) throw new Error('network down')
      if (attempt === 2) return { ok: false, error: { code: 'denied' } }
      return { ok: true }
    },
  })
  try {
    app.open('session-a')
    await app.mounted.waitFor((tree) => panelReady(tree, 'session-a'), 'A done')
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    handoffControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 1, 'the failed attempt was tried once, never auto-retried')
    assert.equal(handoffDialog(app.tree()), null, 'a failure closes the confirmation')
    assert.ok(currentDialog(app.tree()), 'the panel stays open after the failure')
    let feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'danger')
    assert.match(textOf(feedback), /投递失败：网络连接失败/)
    assert.match(textOf(feedback), /重新点击入口并再次确认/)
    // A retry is a new click and a new confirmation; the click alone still sends nothing.
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.equal(app.promptCalls.length, 1, 'clicking the entry again only opens a fresh confirmation')
    assert.ok(handoffDialog(app.tree()), 'the retry shows a new confirmation')
    handoffControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 2, 'only the fresh confirmation retries, once')
    assert.equal(app.promptCalls[0].sessionId, 'session-a')
    assert.equal(app.promptCalls[1].sessionId, 'session-a')
    assert.notEqual(app.promptCalls[0].requestId, app.promptCalls[1].requestId, 'each confirmation gets its own request id')
    feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'danger')
    assert.match(textOf(feedback), /投递失败：未知原因/, 'an ok:false result is surfaced as a failure')
    // A third attempt succeeds only after another fresh confirmation.
    sendEntry(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(handoffDialog(app.tree()))
    handoffControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.settle(20)
    assert.equal(app.promptCalls.length, 3)
    feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'success')
    assert.match(textOf(feedback), /已把清理流程发进被分析的会话/)
    assert.equal(handoffDialog(app.tree()), null)
    await app.mounted.settle(50)
    assert.equal(app.promptCalls.length, 3, 'no automatic retry happens in the background')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

// ── P0-02 (A02-3): purge receipts versus list refresh errors ─────────────────
for (const pending of [false, true]) {
  test('A02-3: a ' + (pending ? 'pending' : 'confirmed') + ' partial purge reports actual moves, retains the unmoved selection and retries with the receipt digest', async () => {
    const seed = 'session-a'
    const entries = [
      { id: 'i1', path: 'a.log', size: 10, mtimeMs: 1, approx: true, verdict: 'purge', reason: '临时产物', by: 'rule' },
      { id: 'i2', path: 'b.log', size: 20, mtimeMs: 1, approx: false, verdict: 'purge', reason: '日志', by: 'rule' },
      { id: 'i3', path: 'c.log', size: 30, mtimeMs: 1, approx: false, verdict: 'purge', reason: '日志', by: 'rule' },
    ]
    const makeJob = (sessionId, analysisId, state = 'done') => ({
      analysisId,
      state,
      result: {
        root: 'E:\\work\\' + sessionId,
        rules: { source: 'cleanup.json' },
        strategy: 'basic',
        digest: 'digest-session-a',
        approximate: true,
        counts: { purge: 3, keep: 0, unsure: 0 },
        entries: entries.map((entry) => ({ ...entry })),
        note: 'note',
        model: null,
      },
    })
    const refreshGate = deferred()
    let refreshStarted = false
    const server = makePanelServer({
      autoAnalyze: true,
      sessions: panelSessions,
      job: makeJob,
      handle(call, state) {
        if (call.method === 'POST' && call.url.endsWith('/purge')) {
          state.purges.push(call.body)
          const entry = state.jobs.get(call.body.analysisId)
          const remaining = entry.job.result.entries.filter((item) => item.path !== 'a.log')
          entry.job = {
            ...entry.job,
            result: { ...entry.job.result, entries: remaining, counts: { purge: 2, keep: 0, unsure: 0 }, approximate: false, digest: 'digest-after-1' },
          }
          return jsonResponse({
            manifest: pending ? null : { id: 'batch-1', bytes: 10, files: 1 },
            ...(pending && { pending }),
            moved: [{ path: 'a.log', size: 10 }],
            refused: [{ path: 'b.log', error: 'symbolic link (reported, never moved)' }],
            failed: [{ path: 'c.log', error: 'permission denied' }],
            digest: 'digest-after-1',
          })
        }
        if (call.method === 'GET' && call.url.includes('/analysis?id=') && state.purges.length > 0) {
          refreshStarted = true
          return refreshGate.promise.then(() => jsonResponse(state.jobs.get('analysis-1').job))
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel({ confirm: () => true })
    try {
      app.open(seed)
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('a.log'), 'A done')
      assert.match(textOf(app.tree()), /时间近似/, 'the initial result shows the approximate banner')
      const selectAll = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '选中建议清理（3）')
      selectAll.props.onClick()
      app.mounted.flush()
      clickPurgeAndConfirm(app)
      await app.mounted.waitFor(() => refreshStarted, 'the post-purge refresh is in flight')

      const tree = app.tree()
      const feedback = feedbackNode(tree)
      assert.equal(feedback.props['data-cleanup-message'], 'warn')
      assert.match(textOf(feedback), /已移入回收站：1 个文件（10 B）/)
      assert.match(textOf(feedback), pending ? /回收站清单待核实/ : /需要时可恢复/)
      if (pending) assert.doesNotMatch(textOf(feedback), /可恢复/)
      const report = byData(tree, 'data-cleanup-purge-report', 'true')
      assert.ok(report, 'a partial purge shows a separate warning for unmoved items')
      const reportText = textOf(report)
      assert.match(reportText, /本次未移动 2 项/)
      assert.match(reportText, /拒绝 1 项/)
      assert.match(reportText, /失败 1 项/)
      assert.match(reportText, /b\.log/)
      assert.match(reportText, /符号链接，不会移动/, 'known policy reasons are shown in Chinese')
      assert.doesNotMatch(reportText, /symbolic link \(reported, never moved\)/, 'raw English diagnostics are not shown as the user-facing reason')
      assert.match(reportText, /c\.log/)
      assert.match(reportText, /没有权限执行此操作/, 'known IO reasons are shown in Chinese')
      assert.doesNotMatch(reportText, /permission denied/)
      const text = textOf(tree)
      assert.doesNotMatch(text, /a\.log/, 'the receipt removes the moved entry from the local list before the refresh lands')
      assert.doesNotMatch(text, /时间近似/, 'the approximate notice is recalculated from the remaining entries')
      assert.equal(findCheckboxFor(tree, 'b.log').props.checked, true, 'a refused item stays selected')
      assert.equal(findCheckboxFor(tree, 'c.log').props.checked, true, 'a failed item stays selected')

      refreshGate.resolve()
      await app.mounted.settle(30)
      const refreshed = app.tree()
      assert.equal(findCheckboxFor(refreshed, 'b.log').props.checked, true, 'the refreshed listing keeps the unmoved selection')
      assert.equal(findCheckboxFor(refreshed, 'c.log').props.checked, true)
      clickPurgeAndConfirm(app)
      await app.mounted.waitFor(() => server.state.purges.length === 2, 'the retry after the receipt')
      assert.equal(server.state.purges[1].digest, 'digest-after-1', 'the retry uses the digest returned by the purge receipt')
      assert.deepEqual([...server.state.purges[1].paths].sort(), ['b.log', 'c.log'], 'the retry sends only the unmoved selected items')
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })
}

for (const mode of ['network', 'http', 'running']) {
  test('A02-3: a purge success stays successful and gets a separate refresh warning when the follow-up refresh fails (' + mode + ')', async () => {
    const seed = 'session-a'
    const server = makePanelServer({
      autoAnalyze: true,
      sessions: panelSessions,
      handle(call, state) {
        if (call.method === 'POST' && call.url.endsWith('/purge')) {
          state.purges.push(call.body)
          const entry = state.jobs.get(call.body.analysisId)
          entry.job = {
            ...entry.job,
            result: { ...entry.job.result, entries: [], counts: { purge: 0, keep: 0, unsure: 0 }, approximate: false, digest: 'digest-after-1' },
          }
          return jsonResponse({
            manifest: { id: 'batch-1', bytes: 12, files: 1 },
            moved: [{ path: seed + '.log', size: 12 }],
            refused: [],
            failed: [],
            digest: 'digest-after-1',
          })
        }
        if (call.method === 'GET' && call.url.includes('/analysis?id=analysis-1') && state.purges.length > 0) {
          if (mode === 'network') return Promise.reject(new Error('network down'))
          if (mode === 'http') return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: '刷新服务不可用' }) })
          return jsonResponse({ ...state.jobs.get('analysis-1').job, state: 'running' })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel({ confirm: () => true })
    try {
      app.open(seed)
      await app.mounted.waitFor((tree) => panelReady(tree, seed), 'A done')
      const box = findCheckboxFor(app.tree(), seed + '.log')
      box.props.onChange()
      app.mounted.flush()
      clickPurgeAndConfirm(app)
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-refresh-warning', 'true'), 'the separate refresh warning')

      const tree = app.tree()
      const feedback = feedbackNode(tree)
      assert.equal(feedback.props['data-cleanup-message'], 'success', 'the purge receipt stays a success')
      assert.match(textOf(feedback), /已移入回收站：1 个文件（12 B）/)
      const warning = byData(tree, 'data-cleanup-refresh-warning', 'true')
      const warningText = textOf(warning)
      assert.match(warningText, /刷新清单失败/)
      assert.match(warningText, /重新分析/)
      if (mode === 'network') assert.match(warningText, /网络连接失败/)
      if (mode === 'http') assert.match(warningText, /未知原因/)
      if (mode === 'running') assert.match(warningText, /未获得已完成的分析结果/)
      assert.doesNotMatch(textOf(tree), /清理失败/, 'a failed refresh never rewrites the purge as a failure')
      assert.ok(findElement(warning, (node) => node.type === 'button' && textOf(node) === '重新分析'), 'the refresh warning offers a fresh analysis')
      assert.doesNotMatch(textOf(tree), /session-a\.log/, 'the moved entry is gone from the local list')
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })
}

for (const outcome of ['resolve', 'reject']) {
  test('A02-3: a late refresh reply for an old analysis cannot touch the next session (' + outcome + ')', async () => {
    const seed = 'session-a'
    const other = 'session-b'
    const refreshGate = deferred()
    let refreshStarted = false
    const server = makePanelServer({
      autoAnalyze: true,
      sessions: panelSessions,
      handle(call, state) {
        if (call.method === 'POST' && call.url.endsWith('/purge')) {
          state.purges.push(call.body)
          return jsonResponse({
            manifest: { id: 'batch-1', bytes: 12, files: 1 },
            moved: [{ path: seed + '.log', size: 12 }],
            refused: [],
            failed: [],
            digest: 'digest-after-1',
          })
        }
        if (call.method === 'GET' && call.url.includes('/analysis?id=analysis-1') && state.purges.length > 0) {
          refreshStarted = true
          return refreshGate.promise.then(() => {
            if (outcome === 'reject') throw new Error('late refresh failed')
            return jsonResponse(state.jobs.get('analysis-1').job)
          })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel({ confirm: () => true })
    try {
      app.open(seed)
      await app.mounted.waitFor((tree) => panelReady(tree, seed), 'A done')
      const box = findCheckboxFor(app.tree(), seed + '.log')
      box.props.onChange()
      app.mounted.flush()
      clickPurgeAndConfirm(app)
      await app.mounted.waitFor(() => refreshStarted, 'the A refresh in flight')

      app.tab('全部会话')
      await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'the session list')
      findAnalyzeRow(app.tree(), 'B session').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => panelReady(tree, other), 'B done while the A refresh is pending')
      const bBox = findCheckboxFor(app.tree(), other + '.log')
      bBox.props.onChange()
      app.mounted.flush()

      refreshGate.resolve()
      await app.mounted.settle(60)
      const tree = app.tree()
      assert.match(textOf(tree), /session-b\.log/)
      assert.doesNotMatch(textOf(tree), /session-a\.log/)
      assert.equal(scopeOf(tree).props['data-cleanup-session-scope'], 'other')
      assert.equal(findCheckboxFor(tree, other + '.log').props.checked, true, 'the late A refresh did not clear B selection')
      assert.equal(byData(tree, 'data-cleanup-refresh-warning', 'true'), null, 'an old refresh failure never appears in the new session')
      assert.equal(feedbackNode(tree), null, 'an old refresh reply writes no message into the new session')
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })
}

test('A02-3: the receipt digest and the remaining selection survive a failed refresh and drive the retry', async () => {
  const seed = 'session-a'
  const makeJob = (sessionId, analysisId, state = 'done') => ({
    analysisId,
    state,
    result: {
      root: 'E:\\work\\' + sessionId,
      rules: { source: 'cleanup.json' },
      strategy: 'basic',
      digest: 'digest-session-a',
      approximate: false,
      counts: { purge: 2, keep: 0, unsure: 0 },
      entries: [
        { id: 'i1', path: 'a.log', size: 10, mtimeMs: 1, approx: false, verdict: 'purge', reason: '临时产物', by: 'rule' },
        { id: 'i2', path: 'b.log', size: 20, mtimeMs: 1, approx: false, verdict: 'purge', reason: '日志', by: 'rule' },
      ],
      note: 'note',
      model: null,
    },
  })
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    job: makeJob,
    handle(call, state) {
      if (call.method === 'POST' && call.url.endsWith('/purge')) {
        state.purges.push(call.body)
        const entry = state.jobs.get(call.body.analysisId)
        const remaining = entry.job.result.entries.filter((item) => item.path === 'b.log')
        entry.job = {
          ...entry.job,
          result: { ...entry.job.result, entries: remaining, counts: { purge: 1, keep: 0, unsure: 0 }, digest: 'digest-after-1' },
        }
        return jsonResponse({
          manifest: { id: 'batch-1', bytes: 10, files: 1 },
          moved: [{ path: 'a.log', size: 10 }],
          refused: [],
          failed: [{ path: 'b.log', error: 'permission denied' }],
          digest: 'digest-after-1',
        })
      }
      if (call.method === 'GET' && call.url.includes('/analysis?id=analysis-1') && state.purges.length > 0) {
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'refresh failed' }) })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel({ confirm: () => true })
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('a.log'), 'A done')
    const selectAll = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '选中建议清理（2）')
    selectAll.props.onClick()
    app.mounted.flush()
    clickPurgeAndConfirm(app)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-refresh-warning', 'true'), 'the refresh warning')

    const tree = app.tree()
    assert.equal(feedbackNode(tree).props['data-cleanup-message'], 'warn')
    assert.match(textOf(feedbackNode(tree)), /已移入回收站：1 个文件（10 B）/)
    assert.doesNotMatch(textOf(tree), /a\.log/)
    assert.equal(findCheckboxFor(tree, 'b.log').props.checked, true, 'the failed item keeps its selection after the failed refresh')
    const second = findElement(tree, (node) => node.type === 'button' && textOf(node) === '清理所选')
    assert.equal(second.props.disabled, false, 'the retry is available after the failed refresh')
    clickPurgeAndConfirm(app)
    await app.mounted.waitFor(() => server.state.purges.length === 2, 'the retry after the failed refresh')
    assert.deepEqual(server.state.purges[1].paths, ['b.log'])
    assert.equal(server.state.purges[1].digest, 'digest-after-1', 'the local digest came from the purge receipt, not from the failed refresh')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('3D: malformed purge receipts keep every selection and report an unknown outcome', async () => {
  const seed = 'session-a'
  const moved = { path: seed + '.log', size: 12 }
  const receipt = { manifest: { id: 'batch-1', files: 1, bytes: 12 }, moved: [moved], failed: [], refused: [], digest: 'digest-after' }
  const invalid = [
    { moved: [null] },
    { moved: [{ ...moved, path: 'private-unrequested.log' }] },
    { moved: [{ ...moved, size: '12' }] },
    { moved: [{ ...moved, size: -1 }] },
    { moved: [] },
    { moved: [moved, moved] },
    { failed: [{ path: moved.path, error: 'file busy' }] },
    { moved: [], refused: [{ path: moved.path, error: null }] },
    { digest: undefined },
    { digest: ' ' },
    { pending: 'true' },
    { manifest: { ...receipt.manifest, bytes: 11 } },
  ]
  let refreshes = 0
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call, state) {
      if (call.method === 'POST' && call.url.endsWith('/purge')) {
        state.purges.push(call.body)
        return jsonResponse({ ...receipt, ...invalid[state.purges.length - 1] })
      }
      if (state.purges.length && call.method === 'GET' && call.url.includes('/analysis?id=')) refreshes += 1
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'analysis ready')
    findCheckboxFor(app.tree(), moved.path).props.onChange()
    app.mounted.flush()
    for (const _ of invalid) {
      clickPurgeAndConfirm(app)
      await app.mounted.waitFor((tree) => textOf(feedbackNode(tree)).includes('清理结果未知'), 'receipt rejected')
      assert.match(textOf(feedbackNode(app.tree())), /先核对工作区和回收站/)
      assert.equal(findCheckboxFor(app.tree(), moved.path).props.checked, true)
      assert.doesNotMatch(textOf(app.tree()), /已移入回收站|private-unrequested/)
    }
    assert.equal(refreshes, 0)
    assert.equal(server.state.purges.length, invalid.length)
    assert.ok(server.state.purges.every(({ digest }) => digest === 'digest-' + seed))
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('P0-02 review: purge item reasons are Chinese for known policy/IO cases and suppress unknown diagnostics', () => {
  const { purgeItemReason } = factory.__test
  const cases = [
    ['symbolic link (reported, never moved)', /符号链接，不会移动/],
    ['a parent folder is a symbolic link', /上级目录是符号链接/],
    ['not a regular file', /不是普通文件/],
    ['path leaves the workspace or enters plugin storage', /路径越出工作区/],
    ['not a directory', /上级路径不是目录/],
    ['path must be a canonical workspace-relative path', /规范的工作区相对路径/],
    ['no longer exists', /文件已不存在/],
    ['the trash copy is gone', /回收站副本已缺失/],
    ['permission denied', /没有权限执行/],
    ['destination already exists', /目标已被占用/],
    ['no trash batch holds this path', /回收站没有登记/],
    ['file busy', /文件正被其他程序占用/],
    ['cross-device copy failed', /跨磁盘复制失败/],
    ['', /未知原因/],
  ]
  for (const [raw, expected] of cases) {
    const reason = purgeItemReason(raw)
    assert.match(reason, expected, raw || '(empty)')
    assert.match(reason, /[\u4e00-\u9fff]/, 'every reason starts from a Chinese explanation: ' + raw)
    assert.doesNotMatch(reason, /symbolic link|not a regular file|permission denied|no longer exists|path leaves|must be relative/i,
      'known English diagnostics are translated rather than shown raw: ' + raw)
  }
  const unknown = purgeItemReason('EIO: sector 7 unreadable')
  assert.match(unknown, /未知原因/)
  assert.doesNotMatch(unknown, /EIO|sector 7/)
  assert.equal(purgeItemReason(null), '未知原因（没有可显示的诊断信息）')
})

test('P0-02 review: dozens of unmoved items scroll inside a bounded list with wrapped paths, and the refresh retry stays outside it', async () => {
  const seed = 'session-a'
  const movedEntry = { id: 'i0', path: 'a.log', size: 10, mtimeMs: 1, approx: false, verdict: 'purge', reason: '临时产物', by: 'rule' }
  const refusedItems = Array.from({ length: 26 }, (_, index) => ({
    path: 'refused-' + index + '-' + 'very-long-directory-name-'.repeat(8) + '/deep/' + 'nested-'.repeat(6) + index + '.log',
    error: ['symbolic link (reported, never moved)', 'not a regular file', 'path leaves the workspace or enters plugin storage'][index % 3],
  }))
  const failedItems = Array.from({ length: 26 }, (_, index) => ({
    path: 'failed-' + index + '-' + 'very-long-directory-name-'.repeat(8) + '/deep/' + 'nested-'.repeat(6) + index + '.log',
    error: ['no longer exists', 'permission denied', 'EIO: sector 7 unreadable'][index % 3],
  }))
  const entries = [
    movedEntry,
    ...refusedItems.map((item, index) => ({ id: 'r' + index, path: item.path, size: index + 1, mtimeMs: 1, approx: false, verdict: 'purge', reason: '链接或目录', by: 'rule' })),
    ...failedItems.map((item, index) => ({ id: 'f' + index, path: item.path, size: index + 1, mtimeMs: 1, approx: false, verdict: 'purge', reason: '日志', by: 'rule' })),
  ]
  const makeJob = (sessionId, analysisId, state = 'done') => ({
    analysisId,
    state,
    result: {
      root: 'E:\\work\\' + sessionId,
      rules: { source: 'cleanup.json' },
      strategy: 'basic',
      digest: 'digest-session-a',
      approximate: false,
      counts: { purge: entries.length, keep: 0, unsure: 0 },
      entries: entries.map((entry) => ({ ...entry })),
      note: 'note',
      model: null,
    },
  })
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    job: makeJob,
    handle(call, state) {
      if (call.method === 'POST' && call.url.endsWith('/purge')) {
        state.purges.push(call.body)
        const entry = state.jobs.get(call.body.analysisId)
        entry.job = {
          ...entry.job,
          result: { ...entry.job.result, entries: entry.job.result.entries.filter((item) => item.path !== 'a.log'), counts: { purge: 52, keep: 0, unsure: 0 }, digest: 'digest-after-1' },
        }
        return jsonResponse({
          manifest: { id: 'batch-1', bytes: 10, files: 1 },
          moved: [{ path: 'a.log', size: 10 }],
          refused: refusedItems,
          failed: failedItems,
          digest: 'digest-after-1',
        })
      }
      if (call.method === 'GET' && call.url.includes('/analysis?id=analysis-1') && state.purges.length > 0) {
        return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'refresh failed' }) })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel({ confirm: () => true })
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('a.log'), 'A done')
    const selectAll = findElement(app.tree(), (node) => node.type === 'button' && textOf(node).startsWith('选中建议清理（'))
    assert.ok(selectAll, 'the select-all button exists for the big listing')
    selectAll.props.onClick()
    app.mounted.flush()
    clickPurgeAndConfirm(app)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-refresh-warning', 'true'), 'the refresh warning after many items')

    const tree = app.tree()
    const report = byData(tree, 'data-cleanup-purge-report', 'true')
    assert.ok(report, 'the partial purge report is shown')
    const listBox = byData(report, 'data-cleanup-purge-items', 'true')
    assert.ok(listBox, 'the unmoved item details live in their own scroll container')
    assert.equal(typeof listBox.props.style.maxHeight, 'number', 'the details container has an explicit capped height')
    assert.ok(listBox.props.style.maxHeight > 0 && listBox.props.style.maxHeight <= 240, 'the cap leaves room for the retry button and reasons')
    assert.equal(listBox.props.style.overflowY, 'auto', 'a long list scrolls instead of growing the clipped panel')
    assert.equal(listBox.props.style.minHeight, 0, 'the flex child may shrink so the panel layout can keep the retry visible')
    assert.equal(listBox.props.style.overscrollBehavior, 'contain')
    const rows = findAll(listBox, (node) => node.props && typeof node.props['data-cleanup-purge-item'] === 'string')
    assert.equal(rows.length, 52, 'every refused and failed item is rendered, not truncated by the cap')
    for (const row of rows) {
      assert.equal(row.props.style.wordBreak, 'break-all', 'long paths break inside the row')
      assert.equal(row.props.style.overflowWrap, 'anywhere')
      assert.equal(row.props.style.whiteSpace, 'normal')
    }
    const reportText = textOf(report)
    assert.match(reportText, /本次未移动 52 项：拒绝 26 项，失败 26 项/)
    assert.match(reportText, /符号链接，不会移动/)
    assert.match(reportText, /不是普通文件/)
    assert.match(reportText, /路径越出工作区/)
    assert.match(reportText, /文件已不存在/)
    assert.match(reportText, /没有权限执行此操作/)
    assert.match(reportText, /未知原因（没有可显示的诊断信息）/)
    assert.doesNotMatch(reportText, /symbolic link \(reported, never moved\)|permission denied|no longer exists/, 'raw English diagnostics are not the user-facing reasons')
    assert.match(reportText, /very-long-directory-name-/, 'the full long path stays in the text and wraps')
    assert.equal(findCheckboxFor(tree, refusedItems[0].path).props.checked, true, 'unmoved items stay selected')
    assert.equal(findCheckboxFor(tree, failedItems[0].path).props.checked, true)

    const retry = byData(tree, 'data-cleanup-refresh-retry', 'true')
    assert.ok(retry, 'the refresh retry button is still rendered with dozens of unmoved items')
    assert.equal(findElement(listBox, (node) => node.props && node.props['data-cleanup-refresh-retry'] === 'true'), null,
      'the retry button is outside the scrollable details, so scrolling cannot hide it')
    const warning = byData(tree, 'data-cleanup-refresh-warning', 'true')
    assert.ok(findElement(warning, (node) => node.props && node.props['data-cleanup-refresh-retry'] === 'true'), 'the retry lives in the separately non-shrinking warning row')
    assert.equal(warning.props.style.flex, '0 0 auto', 'the refresh warning row does not shrink away')
    assert.equal(report.props.style.minHeight, 0)
    assert.equal(report.props.style.flex, '0 1 auto')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

// ── P1-06 (A06-1~4): in-panel purge confirm, dynamic retention, truncated notice ─
test('A06-1: 清理所选 opens a themed alertdialog without window.confirm, shows counts/bytes/approx, defaults focus to Cancel, handles Cancel/Esc/mask/Enter/Tab', async () => {
  assert.equal(source.includes('window.confirm'), false, 'client bundle no longer calls window.confirm')
  const seed = 'session-a'
  const makeJob = (sessionId, analysisId, state = 'done') => ({
    analysisId,
    state,
    result: {
      root: 'E:\\work\\' + sessionId,
      rules: { source: 'cleanup.json' },
      strategy: 'basic',
      digest: 'digest-a06-1',
      approximate: true,
      truncated: false,
      counts: { purge: 2, keep: 0, unsure: 0 },
      entries: [
        { id: 'i1', path: 'temp.log', size: 2048, mtimeMs: 1, approx: true, verdict: 'purge', reason: '临时日志', by: 'rule' },
        { id: 'i2', path: 'cache.tmp', size: 1024, mtimeMs: 1, approx: false, verdict: 'purge', reason: '缓存', by: 'rule' },
      ],
      note: 'note',
      model: null,
    },
  })
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions, job: makeJob })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let nativeConfirmCalls = 0
  const app = makeInteractivePanel({ confirm: () => { nativeConfirmCalls += 1; return true } })
  const focusLog = []
  const focusNode = (name) => ({ focus() { focusLog.push(name) } })
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('temp.log'), 'A done')
    const selectAll = findElement(app.tree(), (node) => node.type === 'button' && textOf(node) === '选中建议清理（2）')
    selectAll.props.onClick()
    app.mounted.flush()

    const entry = purgeEntryButton(app.tree())
    assert.ok(entry, 'the purge entry button is rendered')
    entry.props.onClick()
    app.mounted.flush()
    await app.mounted.settle(20)

    assert.equal(nativeConfirmCalls, 0, 'window.confirm is never called')
    assert.equal(server.state.purges.length, 0, 'opening the confirmation sends no /purge request')
    const dialog = purgeDialog(app.tree())
    assert.ok(dialog, 'the in-panel purge alertdialog opens')
    assert.equal(dialog.props.role, 'alertdialog')
    assert.equal(dialog.props['aria-modal'], 'true')
    assert.match(dialog.props.style.background, /var\(--dsw-alias-bg-layer-2/)
    assert.match(dialog.props.style.boxShadow, /var\(--dsw-elevation/)
    const mask = purgeControl(app.tree(), 'mask')
    assert.ok(mask, 'a blocking mask sits behind the dialog')
    assert.match(mask.props.style.background, /var\(--dsw-alias-bg-mask-1/)
    assert.ok(Number(mask.props.style.zIndex) > 1000)

    const text = textOf(dialog)
    assert.match(text, /确认移入回收站/)
    assert.match(text, /2 个文件/)
    assert.match(text, /3\.0 KB/)
    assert.match(text, /其中 1 条是时间近似/)

    const cancel = purgeControl(app.tree(), 'cancel')
    const confirm = purgeControl(app.tree(), 'confirm')
    assert.ok(cancel && confirm)
    assert.equal(cancel.props.autoFocus, true, 'default focus is on Cancel')
    assert.notEqual(confirm.props.autoFocus, true, 'confirm button is not autoFocused')

    // Unhandled Enter on dialog surface never submits.
    dialog.props.onKeyDown({ ...menuKey('Enter'), target: cancel })
    app.mounted.flush()
    assert.equal(server.state.purges.length, 0, 'blank Enter does not trigger /purge')
    assert.ok(purgeDialog(app.tree()), 'dialog remains open on unhandled Enter')

    // Tab and Shift+Tab trap focus between Cancel and Confirm.
    const cancelNode = focusNode('cancel')
    const confirmNode = focusNode('confirm')
    cancel.props.ref.current = cancelNode
    confirm.props.ref.current = confirmNode
    const tabForward = { ...menuKey('Tab'), target: cancelNode }
    dialog.props.onKeyDown(tabForward)
    assert.equal(tabForward.calls.prevented, 1)
    assert.equal(tabForward.calls.stopped, 1)
    assert.equal(focusLog.at(-1), 'confirm')
    const tabWrap = { ...menuKey('Tab'), target: confirmNode }
    dialog.props.onKeyDown(tabWrap)
    assert.equal(focusLog.at(-1), 'cancel')
    const shiftWrap = { ...menuKey('Tab'), target: cancelNode, shiftKey: true }
    dialog.props.onKeyDown(shiftWrap)
    assert.equal(focusLog.at(-1), 'confirm')
    const shiftBack = { ...menuKey('Tab'), target: confirmNode, shiftKey: true }
    dialog.props.onKeyDown(shiftBack)
    assert.equal(focusLog.at(-1), 'cancel')
    assert.equal(server.state.purges.length, 0)

    // Cancel closes only the dialog, preserves panel & selection, returns focus.
    const entryRef = purgeEntryButton(app.tree()).props.ref
    assert.ok(entryRef && typeof entryRef === 'object')
    entryRef.current = focusNode('purge-entry')
    cancel.props.onClick()
    app.mounted.flush()
    assert.equal(purgeDialog(app.tree()), null)
    assert.ok(currentDialog(app.tree()), 'panel stays open after Cancel')
    assert.equal(findCheckboxFor(app.tree(), 'temp.log').props.checked, true)
    assert.equal(findCheckboxFor(app.tree(), 'cache.tmp').props.checked, true)
    assert.equal(focusLog.at(-1), 'purge-entry')
    assert.equal(server.state.purges.length, 0)

    // Dialog-level Escape also closes only the confirmation and keeps selection.
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    const dialogEsc = menuKey('Escape')
    dialogEsc.target = purgeControl(app.tree(), 'cancel')
    purgeDialog(app.tree()).props.onKeyDown(dialogEsc)
    app.mounted.flush()
    assert.equal(dialogEsc.calls.prevented, 1)
    assert.equal(dialogEsc.calls.stopped, 1)
    assert.equal(purgeDialog(app.tree()), null)
    assert.ok(currentDialog(app.tree()))
    assert.equal(findCheckboxFor(app.tree(), 'temp.log').props.checked, true)
    assert.equal(server.state.purges.length, 0)

    // Window-level Escape closes only the purge dialog first; second Escape closes panel.
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(purgeDialog(app.tree()))
    const winEsc = menuKey('Escape')
    app.emitWindow('keydown', winEsc)
    assert.equal(winEsc.calls.prevented, 1)
    assert.equal(winEsc.calls.stopped, 1)
    assert.equal(purgeDialog(app.tree()), null)
    assert.ok(currentDialog(app.tree()), 'first Escape closes only the purge confirmation')
    assert.equal(findCheckboxFor(app.tree(), 'temp.log').props.checked, true)
    assert.equal(server.state.purges.length, 0)

    // Clicking the mask blocks click-through, closes only the dialog, keeps selection.
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    let cardStopped = 0
    purgeDialog(app.tree()).props.onMouseDown({ stopPropagation() { cardStopped += 1 } })
    assert.equal(cardStopped, 1, 'card mousedown stops propagation to outer overlay')
    assert.ok(purgeDialog(app.tree()))
    const maskNow = purgeControl(app.tree(), 'mask')
    let maskPrevented = 0
    let maskStopped = 0
    maskNow.props.onMouseDown({ target: maskNow, currentTarget: maskNow, preventDefault() { maskPrevented += 1 }, stopPropagation() { maskStopped += 1 } })
    app.mounted.flush()
    assert.equal(maskPrevented, 1)
    assert.equal(maskStopped, 1)
    assert.equal(purgeDialog(app.tree()), null)
    assert.ok(currentDialog(app.tree()))
    assert.equal(findCheckboxFor(app.tree(), 'temp.log').props.checked, true)
    assert.equal(server.state.purges.length, 0)

    // Without approximate entries selected, the dialog omits the approximate warning.
    findCheckboxFor(app.tree(), 'temp.log').props.onChange()
    app.mounted.flush()
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    await app.mounted.settle(20)
    const plainDialog = purgeDialog(app.tree())
    assert.ok(plainDialog)
    const plainText = textOf(plainDialog)
    assert.match(plainText, /1 个文件/)
    assert.match(plainText, /1\.0 KB/)
    assert.doesNotMatch(plainText, /时间近似/, 'non-approximate selection omits the approximate warning')
    assert.equal(nativeConfirmCalls, 0)
    assert.equal(server.state.purges.length, 0)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A06-2: single-flight lock prevents duplicate /purge; pre-confirm target/reopen/re-analyze/selection changes invalidate; lock releases after success and failure', async () => {
  const seed = 'session-a'
  let purgeGate = deferred()
  let failNextPurge = false
  const makeJob = (sessionId, analysisId, state = 'done') => ({
    analysisId,
    state,
    result: {
      root: 'E:\\work\\' + sessionId,
      rules: { source: 'cleanup.json' },
      strategy: 'basic',
      digest: 'digest-' + sessionId + '-' + analysisId,
      approximate: false,
      truncated: false,
      counts: { purge: 2, keep: 0, unsure: 0 },
      entries: [
        { id: 'i1', path: sessionId + '-1.log', size: 100, mtimeMs: 1, approx: false, verdict: 'purge', reason: '日志', by: 'rule' },
        { id: 'i2', path: sessionId + '-2.log', size: 200, mtimeMs: 1, approx: false, verdict: 'purge', reason: '日志', by: 'rule' },
      ],
      note: 'note',
      model: null,
    },
  })
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    job: makeJob,
    handle(call, state) {
      if (call.method === 'POST' && call.url.endsWith('/purge')) {
        state.purges.push(call.body)
        if (failNextPurge) {
          failNextPurge = false
          return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'file busy' }) })
        }
        const gate = purgeGate
        return gate.promise.then(() => {
          const entry = state.jobs.get(call.body.analysisId)
          const movedSet = new Set(call.body.paths)
          const remaining = entry.job.result.entries.filter((item) => !movedSet.has(item.path))
          const digest = 'digest-after-' + state.purges.length
          entry.job = {
            ...entry.job,
            result: { ...entry.job.result, entries: remaining, counts: { purge: remaining.length, keep: 0, unsure: 0 }, digest },
          }
          return jsonResponse({
            manifest: { id: 'batch-' + state.purges.length, bytes: 100 * call.body.paths.length, files: call.body.paths.length },
            moved: call.body.paths.map((relative) => ({ path: relative, size: 100 })),
            refused: [],
            failed: [],
            digest,
          })
        })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel({ confirm: () => { throw new Error('window.confirm must not be called') } })
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('session-a-1.log'), 'A done')

    // 1) Selection change before confirm invalidates confirmation and makes stale handler inert.
    findCheckboxFor(app.tree(), 'session-a-1.log').props.onChange()
    app.mounted.flush()
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(purgeDialog(app.tree()))
    const staleAfterSelection = purgeControl(app.tree(), 'confirm').props.onClick
    findCheckboxFor(app.tree(), 'session-a-2.log').props.onChange()
    app.mounted.flush()
    assert.equal(purgeDialog(app.tree()), null, 'changing selection invalidates the open purge confirmation')
    staleAfterSelection()
    await app.mounted.settle(20)
    assert.equal(server.state.purges.length, 0, 'stale confirm handler after selection change sends nothing')

    // 2) Switching target session invalidates confirmation.
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    const staleAfterTarget = purgeControl(app.tree(), 'confirm').props.onClick
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('B session'), 'sessions list')
    findAnalyzeRow(app.tree(), 'B session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('session-b-1.log'), 'B done')
    assert.equal(purgeDialog(app.tree()), null, 'switching target invalidates the confirmation')
    staleAfterTarget()
    await app.mounted.settle(20)
    assert.equal(server.state.purges.length, 0)

    // 3) Reopening panel invalidates confirmation.
    findCheckboxFor(app.tree(), 'session-b-1.log').props.onChange()
    app.mounted.flush()
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    const staleAfterReopen = purgeControl(app.tree(), 'confirm').props.onClick
    app.open('session-a')
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('session-a-1.log'), 'A reopened')
    assert.equal(purgeDialog(app.tree()), null, 'reopening panel drops old confirmation')
    staleAfterReopen()
    await app.mounted.settle(20)
    assert.equal(server.state.purges.length, 0)

    // 3b) Re-analyzing the same session invalidates confirmation.
    findCheckboxFor(app.tree(), 'session-a-1.log').props.onChange()
    app.mounted.flush()
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    const staleAfterReanalyze = purgeControl(app.tree(), 'confirm').props.onClick
    app.tab('全部会话')
    await app.mounted.waitFor((tree) => textOf(tree).includes('A session'), 'sessions list for re-analyze')
    findAnalyzeRow(app.tree(), 'A session').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('session-a-1.log'), 'A re-analyzed')
    assert.equal(purgeDialog(app.tree()), null, 're-analyzing invalidates the old confirmation')
    staleAfterReanalyze()
    await app.mounted.settle(20)
    assert.equal(server.state.purges.length, 0)

    // 3c) Closing panel invalidates confirmation and leaves its handler inert.
    findCheckboxFor(app.tree(), 'session-a-1.log').props.onChange()
    app.mounted.flush()
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    const staleAfterClose = purgeControl(app.tree(), 'confirm').props.onClick
    const closeBtn = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
    closeBtn.props.onClick()
    app.mounted.flush()
    assert.equal(app.tree(), null)
    staleAfterClose()
    await app.mounted.settle(20)
    assert.equal(server.state.purges.length, 0)
    app.open('session-a')
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('session-a-1.log'), 'A reopened after close')

    // 4) Single-flight lock: double click + Enter + replay sends /purge once; disabled while in-flight; released after completion.
    findCheckboxFor(app.tree(), 'session-a-1.log').props.onChange()
    app.mounted.flush()
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    const confirmFn = purgeControl(app.tree(), 'confirm').props.onClick
    confirmFn()
    confirmFn()
    purgeDialog(app.tree()).props.onKeyDown({ ...menuKey('Enter'), target: purgeControl(app.tree(), 'confirm') })
    app.mounted.flush()
    assert.equal(server.state.purges.length, 1, 'double click and Enter trigger only one /purge')
    const confirmInFlight = purgeControl(app.tree(), 'confirm')
    assert.ok(confirmInFlight, 'dialog stays visible while /purge is in flight')
    assert.equal(confirmInFlight.props.disabled, true, 'confirm button is disabled in flight')
    assert.equal(purgeControl(app.tree(), 'cancel').props.disabled, true, 'cancel button is disabled in flight')
    assert.equal(textOf(confirmInFlight), '处理中…')
    // Escape and mask click do not dismiss an in-flight purge confirmation.
    const inflightEsc = menuKey('Escape')
    purgeDialog(app.tree()).props.onKeyDown(inflightEsc)
    const inflightMask = purgeControl(app.tree(), 'mask')
    inflightMask.props.onMouseDown({ target: inflightMask, currentTarget: inflightMask, preventDefault() {}, stopPropagation() {} })
    app.mounted.flush()
    assert.ok(purgeDialog(app.tree()), 'in-flight purge dialog stays open until /purge settles')
    confirmFn()
    confirmInFlight.props.onClick()
    app.mounted.flush()
    assert.equal(server.state.purges.length, 1, 'in-flight replays send no duplicate /purge')
    purgeGate.resolve()
    await app.mounted.waitFor((tree) => purgeDialog(tree) === null && !textOf(tree).includes('session-a-1.log'), 'first purge settles')
    assert.equal(server.state.purges.length, 1)
    confirmFn()
    await app.mounted.settle(20)
    assert.equal(server.state.purges.length, 1, 'replaying used handler after completion sends nothing')

    // 5) Failed purge releases lock, does not pretend success, and allows a fresh retry.
    findCheckboxFor(app.tree(), 'session-a-2.log').props.onChange()
    app.mounted.flush()
    failNextPurge = true
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    purgeControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.waitFor((tree) => feedbackNode(tree) && feedbackNode(tree).props['data-cleanup-message'] === 'danger', 'failed purge error')
    assert.equal(purgeDialog(app.tree()), null)
    assert.match(textOf(feedbackNode(app.tree())), /未收到有效清理回执：文件正被其他程序占用/)
    assert.equal(purgeEntryButton(app.tree()).props.disabled, false, 'lock is released after failure')
    assert.equal(findCheckboxFor(app.tree(), 'session-a-2.log').props.checked, true, 'selection stays intact after failure')

    // Retry succeeds via fresh confirmation.
    purgeGate = deferred()
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    assert.ok(purgeDialog(app.tree()), 'a fresh confirmation opens after failure')
    purgeControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    purgeGate.resolve()
    await app.mounted.waitFor((tree) => feedbackNode(tree) && feedbackNode(tree).props['data-cleanup-message'] === 'success', 'retry purge succeeds')
    assert.equal(server.state.purges.length, 3)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A06-3: purge confirmation reflects live /retention policies (30d/1GiB, 14d/5MB, unlimited, one-sided, and fetch error) without hardcoded 30-day promise', async () => {
  const seed = 'session-a'
  let retentionMode = 'default'
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    handle(call) {
      if (call.method === 'GET' && call.url.endsWith('/retention?policyOnly=1')) {
        if (retentionMode === 'default') return jsonResponse({ policy: { maxDays: 30, maxBytes: 1024 * 1024 * 1024 }, trash: { batches: 0, files: 0, bytes: 0 }, file: 'policy.json' })
        if (retentionMode === '14d-5m') return jsonResponse({ policy: { maxDays: 14, maxBytes: 5 * 1024 * 1024 }, trash: { batches: 0, files: 0, bytes: 0 }, file: 'policy.json' })
        if (retentionMode === 'unlimited') return jsonResponse({ policy: { maxDays: 0, maxBytes: 0 }, trash: { batches: 0, files: 0, bytes: 0 }, file: 'policy.json' })
        if (retentionMode === 'days-only') return jsonResponse({ policy: { maxDays: 14, maxBytes: 0 }, trash: { batches: 0, files: 0, bytes: 0 }, file: 'policy.json' })
        if (retentionMode === 'bytes-only') return jsonResponse({ policy: { maxDays: 0, maxBytes: 5 * 1024 * 1024 }, trash: { batches: 0, files: 0, bytes: 0 }, file: 'policy.json' })
        if (retentionMode === 'error') return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'private-config-marker' }) })
        if (retentionMode === 'invalid') return jsonResponse({ policy: { maxDays: 0, maxBytes: '0' } })
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const openAndWaitRetention = async (expectedStatus) => {
    purgeEntryButton(app.tree()).props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => {
      const node = byData(tree, 'data-cleanup-purge-retention', expectedStatus)
      return Boolean(node)
    }, 'retention status ' + expectedStatus)
    return textOf(purgeDialog(app.tree()))
  }
  const closeDialog = () => {
    purgeControl(app.tree(), 'cancel').props.onClick()
    app.mounted.flush()
  }
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'A done')
    findCheckboxFor(app.tree(), seed + '.log').props.onChange()
    app.mounted.flush()

    // 30 days / 1 GiB
    let text = await openAndWaitRetention('ready')
    assert.match(text, /30 天/)
    assert.match(text, /1 GiB/)
    assert.match(text, /最旧的一批/)
    assert.match(text, /最新一批始终保留/)
    assert.doesNotMatch(text, /30 天内可恢复/, 'no longer uses the old hardcoded 30-day promise')
    closeDialog()

    // Changed to 14 days / 5 MB without reloading the panel
    retentionMode = '14d-5m'
    text = await openAndWaitRetention('ready')
    assert.match(text, /14 天/)
    assert.match(text, /5 MB/)
    assert.match(text, /最旧的一批/)
    assert.match(text, /最新一批始终保留/)
    assert.doesNotMatch(text, /30 天/)
    closeDialog()

    // Unlimited (0 / 0)
    retentionMode = 'unlimited'
    text = await openAndWaitRetention('ready')
    assert.doesNotMatch(text, /\d+\s*天/)
    assert.doesNotMatch(text, /MB|GiB/)
    assert.match(text, /最新一批始终保留/)
    closeDialog()

    // Days only (14 / 0)
    retentionMode = 'days-only'
    text = await openAndWaitRetention('ready')
    assert.match(text, /14 天/)
    assert.doesNotMatch(text, /容量|MB|GiB/)
    assert.match(text, /最新一批始终保留/)
    closeDialog()

    // Bytes only (0 / 5 MB)
    retentionMode = 'bytes-only'
    text = await openAndWaitRetention('ready')
    assert.doesNotMatch(text, /\d+\s*天/)
    assert.match(text, /5 MB/)
    assert.match(text, /最旧的一批/)
    assert.match(text, /最新一批始终保留/)
    closeDialog()

    // Retention read failure: no 30-day or capacity promise, directs to Settings, still allows confirming
    retentionMode = 'invalid'
    assert.match(await openAndWaitRetention('error'), /暂停自动清退/)
    closeDialog()
    retentionMode = 'error'
    text = await openAndWaitRetention('error')
    assert.doesNotMatch(text, /30 天/)
    assert.doesNotMatch(text, /1 GiB|5 MB/)
    assert.match(text, /设置/)
    assert.match(text, /暂停自动清退/)
    assert.match(text, /移入及恢复情况以实际回执为准/)
    assert.doesNotMatch(text, /仍可恢复/)
    assert.doesNotMatch(text, /private-config-marker/)
    purgeControl(app.tree(), 'confirm').props.onClick()
    await app.mounted.waitFor(() => server.state.purges.length === 1, 'purge still succeeds when retention read fails')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A06-4: truncated:true renders a prominent non-scrollable non-collapsed warning with reasons; truncated:false omits it', async () => {
  const seed = 'session-a'
  let isTruncated = true
  const makeJob = (sessionId, analysisId, state = 'done') => ({
    analysisId,
    state,
    result: {
      root: 'E:\\work\\' + sessionId,
      rules: { source: 'cleanup.json' },
      strategy: 'basic',
      digest: 'digest-trunc-' + (isTruncated ? '1' : '0'),
      approximate: false,
      truncated: isTruncated,
      counts: { purge: 1, keep: 0, unsure: 0 },
      entries: [{ id: 'i1', path: sessionId + '.log', size: 12, mtimeMs: 1, approx: false, verdict: 'purge', reason: '临时文件', by: 'rule' }],
      note: 'note',
      model: null,
    },
  })
  const server = makePanelServer({ autoAnalyze: true, sessions: panelSessions, job: makeJob })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed), 'truncated result')
    const tree = app.tree()
    const warning = byData(tree, 'data-cleanup-truncated-warning', 'true')
    assert.ok(warning, 'truncated:true renders a visible warning banner')
    const warningText = textOf(warning)
    assert.match(warningText, /清单可能不全/)
    assert.match(warningText, /4000|扫描预算|预算/)
    assert.equal(warning.props.style.flex, '0 0 auto', 'the banner does not shrink away')
    // Must not sit inside a scrollable list or collapsed <details>.
    const scrollableList = findElement(tree, (node) => node.type === 'div' && node.props && node.props.style && node.props.style.overflowY === 'auto')
    assert.ok(scrollableList)
    assert.equal(byData(scrollableList, 'data-cleanup-truncated-warning', 'true'), null, 'warning sits outside the scrollable file list')
    const detailsNodes = findAll(tree, (node) => node.type === 'details')
    for (const details of detailsNodes) {
      assert.equal(byData(details, 'data-cleanup-truncated-warning', 'true'), null, 'warning is never hidden inside <details>')
    }

    // Re-analyze with truncated:false -> warning disappears.
    isTruncated = false
    app.open(seed)
    await app.mounted.waitFor((tree) => panelReady(tree, seed) && byData(tree, 'data-cleanup-truncated-warning', 'true') === null, 'non-truncated result')
    assert.doesNotMatch(textOf(app.tree()), /清单可能不全/, 'truncated:false shows no truncation warning')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('3C: purgeItemReason translates new cross-device, read-only, verification and integrity reasons', () => {
  const { purgeItemReason } = factory.__test
  const cases = [
    ['no space left on device', /目标磁盘空间不足/],
    ['read-only file system', /文件系统为只读/],
    ['read-only file cannot be moved across devices on Windows without modifying permissions', /只读文件/],
    ['trash operation is busy', /另一进程/],
    ['symbolic link or redirected path', /符号链接或重定向路径/],
    ['source or destination changed', /源文件或目标.*发生变化/],
    ['copy verification failed', /复制校验未通过/],
    ['could not persist trash operation', /无法写入回收站操作记录/],
  ]
  for (const [raw, expected] of cases) {
    assert.match(purgeItemReason(raw), expected, raw)
  }
  assert.doesNotMatch(purgeItemReason('EROFS: read-only file system'), /只读文件无法在不修改权限的情况下跨磁盘移动/)
  assert.match(purgeItemReason('trash manifest update is awaiting verification'), /先核对工作区和回收站两份可能不完整的文件/)
})

test('3C: pending purge with zero moved items shows awaiting-verification warning and keeps selection', async () => {
  const seed = 'session-a'
  const makeJob = (sessionId, analysisId, state = 'done') => ({
    analysisId,
    state,
    result: {
      root: 'E:\\work\\' + sessionId,
      rules: { source: 'cleanup.json' },
      strategy: 'basic',
      digest: 'digest-3c-pending',
      approximate: false,
      truncated: false,
      counts: { purge: 1, keep: 0, unsure: 0 },
      entries: [{ id: 'i1', path: 'stuck.log', size: 12, mtimeMs: 1, approx: false, verdict: 'purge', reason: '临时文件', by: 'rule' }],
      note: 'note',
      model: null,
    },
  })
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    job: makeJob,
    handle(call, state) {
      if (call.method === 'POST' && call.url.endsWith('/purge')) {
        state.purges.push(call.body)
        return jsonResponse({
          manifest: null,
          pending: true,
          moved: [],
          refused: [],
          failed: [{ path: 'stuck.log', error: 'permission denied' }],
          digest: 'digest-3c-pending',
        })
      }
      if (state.purges.length && call.method === 'GET' && call.url.includes('/analysis?id=')) {
        throw new Error('token=private-3d E:\\private\\trash')
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel({ confirm: () => true })
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'done') && textOf(tree).includes('stuck.log'), 'A done')
    findCheckboxFor(app.tree(), 'stuck.log').props.onChange()
    app.mounted.flush()
    clickPurgeAndConfirm(app)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-refresh-warning', 'true'), 'pending feedback and refresh warning')
    const feedback = feedbackNode(app.tree())
    assert.equal(feedback.props['data-cleanup-message'], 'warn')
    assert.match(textOf(feedback), /没有确认移入的文件，回收站存在待核实记录/)
    assert.doesNotMatch(textOf(feedback), /已移入回收站：0/)
    assert.match(textOf(feedback), /先核对工作区和回收站两份可能不完整的文件/)
    assert.doesNotMatch(textOf(app.tree()), /清理已完成|可恢复|private-3d/)
    assert.match(textOf(app.tree()), /刷新清单失败.*待核实状态已保留/)
    assert.equal(findCheckboxFor(app.tree(), 'stuck.log').props.checked, true)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('P2-1: failed analysis panel translates internal error keys and hides secrets', async () => {
  const seed = 'session-p2-1'
  const panelSessions = [{ sessionId: seed, title: 'P2-1', cwd: 'E:\\work\\' + seed, archived: false, updatedAt: Date.now() }]
  const server = makePanelServer({
    autoAnalyze: true,
    sessions: panelSessions,
    job: () => ({ state: 'failed', error: 'token=secret-value-xyz' }),
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.open(seed)
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-panel', 'failed'), 'failed panel')
    const text = textOf(app.tree())
    assert.match(text, /分析失败：无法完成分析/)
    assert.doesNotMatch(text, /secret-value-xyz|operation failed/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('P2-2: settings handle non-JSON errors, HTTP 500 preferences, stale sweep notices, and dual load failures', async () => {
  let step = 'sweep'
  const server = makeSettingsServer({
    handle(call) {
      if (call.method !== 'GET') return undefined
      if (step === 'sweep') {
        if (call.url.endsWith('/retention')) {
          return jsonResponse({
            policy: { maxDays: 30, maxBytes: 1024 },
            trash: { available: true, batches: 1, files: 1, bytes: 10, abnormal: 0, pending: 0, eligibleBatches: 1, eligibleBytes: 10 },
            sweep: { status: 'busy' },
          })
        }
        return undefined
      }
      if (step === 'dual-fail') {
        if (call.url.endsWith('/retention')) return Promise.resolve({ ok: false, status: 500, json: async () => { throw new Error('not json') } })
        if (call.url.endsWith('/preferences')) return Promise.resolve({ ok: false, status: 403, json: async () => { throw new Error('not json') } })
        return undefined
      }
      if (step === 'prefs-500') {
        if (call.url.endsWith('/preferences')) return Promise.resolve({ ok: false, status: 500, json: async () => ({}) })
        return undefined
      }
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  let mounted = null
  try {
    mounted = await mountSettings()
    assert.match(textOf(mounted.tree), /自动清退因另一进程.*未执行/)

    step = 'dual-fail'
    const [reload] = findAll(mounted.tree, (node) => node.type === 'button' && textOf(node) === '重新读取')
    reload.props.onClick()
    mounted.flush()
    await tick(30)
    mounted = rerenderSettings()
    assert.equal(mounted.tree.props['data-cleanup-settings'], 'error')
    assert.match(textOf(mounted.tree), /无法读取回收站保留策略/)
    assert.match(textOf(mounted.tree), /读取失败：请求失败（HTTP 403）/)
    assert.doesNotMatch(textOf(mounted.tree), /自动清退因另一进程.*未执行/)

    step = 'prefs-500'
    const [reload2] = findAll(mounted.tree, (node) => node.type === 'button' && textOf(node) === '重新读取')
    reload2.props.onClick()
    mounted.flush()
    await tick(30)
    mounted = rerenderSettings()
    assert.equal(mounted.tree.props['data-cleanup-settings'], 'error')
    assert.match(textOf(mounted.tree), /读取失败：请求失败（HTTP 500）/)
  } finally {
    mounted?.unmount()
    globalThis.fetch = originalFetch
  }
})

function makeTrashBatch(batchId, createdAt, root, files, sessionId = 'session-trash') {
  const bytes = files.reduce((sum, file) => sum + file.size, 0)
  return { batchId, createdAt, root, sessionId, bytes, files }
}

function makeTrashPayload(batches, extra = {}) {
  const files = batches.reduce((sum, batch) => sum + batch.files.length, 0)
  const bytes = batches.reduce((sum, batch) => sum + batch.bytes, 0)
  return {
    batches,
    summary: {
      batches: batches.length,
      files,
      bytes,
      abnormal: extra.abnormal || 0,
      pending: extra.pending || 0,
    },
  }
}

function collectStyleViolations(node, violations = []) {
  if (node === null || node === undefined || typeof node !== 'object') return violations
  if (Array.isArray(node)) {
    for (const child of node) collectStyleViolations(child, violations)
    return violations
  }
  const style = node.props && node.props.style
  if (style && typeof style === 'object') {
    for (const key of ['background', 'backgroundColor', 'color']) {
      const value = style[key]
      if (typeof value !== 'string' || value === '' || value === 'transparent' || value === 'inherit' || value === 'currentColor') continue
      if (!value.includes('var(--dsw-') && !value.includes('color-mix(')) {
        violations.push(key + ': ' + value)
      }
    }
  }
  return collectStyleViolations(node.props && node.props.children, violations)
}

function checkboxIn(node) {
  return findElement(node, (child) => child.type === 'input' && child.props && child.props.type === 'checkbox')
}

function restoreDialog(tree) {
  return byData(tree, 'data-cleanup-restore-dialog', 'true')
}

function restoreControl(tree, part) {
  return byData(tree, 'data-cleanup-restore-' + part, 'true')
}

test.describe('D4 trash browse and selection', () => {

  test('D4-T01 three tabs and browsing trash without a current session', async () => {
    const batchA = makeTrashBatch('batch-a', '2026-12-27T08:00:00.000Z', 'E:\\work\\demo', [
      { path: 'out/report.txt', size: 1024 },
      { path: 'out/trace.log', size: 512 },
    ])
    const server = makePanelServer({ trashBatches: makeTrashPayload([batchA]) })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      const tabs = byData(app.tree(), 'data-cleanup-tabs', 'true')
      assert.ok(tabs)
      assert.deepEqual(tabs.props.children.map((node) => textOf(node)), ['分析详情', '全部会话', '回收站'])

      app.tab('回收站')
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-a'), 'trash batch rendered')
      const listCalls = server.calls.filter((call) => call.url.endsWith('/trash-batches'))
      assert.equal(listCalls.length, 1)
      assert.equal(listCalls[0].method, 'GET')
      assert.equal(listCalls[0].options.credentials, 'same-origin')
      assert.equal(listCalls[0].options.cache, 'no-store')
      assert.equal(server.calls.some((call) => call.url.endsWith('/analyze')), false)
      assert.equal(server.calls.some((call) => call.url.endsWith('/restore')), false)

      const viewText = textOf(byData(app.tree(), 'data-cleanup-trash-view', 'true'))
      assert.match(viewText, /E:\\work\\demo/)
      assert.match(viewText, /2/)
      assert.match(viewText, /1\.5 KB/)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D4-T02 distinguishes loading, empty list, and read failure with retry', async () => {
    const first = deferred()
    let step = 0
    const batch = makeTrashBatch('batch-retry', '2026-12-28T01:00:00.000Z', 'E:\\work\\retry', [{ path: 'a.log', size: 12 }])
    const server = makePanelServer({
      handle(call) {
        if (!call.url.endsWith('/trash-batches')) return undefined
        step += 1
        if (step === 1) return first.promise
        if (step === 2) return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'permission denied' }) })
        return jsonResponse(makeTrashPayload([batch]))
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      app.tab('回收站')
      assert.ok(byData(app.tree(), 'data-cleanup-trash-loading', 'true'))
      assert.equal(byData(app.tree(), 'data-cleanup-trash-empty', 'true'), null)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-error', 'true'), null)

      first.resolve(await jsonResponse(makeTrashPayload([])))
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-empty', 'true'), 'empty trash state')
      assert.equal(byData(app.tree(), 'data-cleanup-trash-loading', 'true'), null)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-error', 'true'), null)

      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-error', 'true'), 'trash error state')
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-error', 'true')), /没有权限/)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-empty', 'true'), null)

      const retry = findElement(byData(app.tree(), 'data-cleanup-trash-error', 'true'), (node) => node.type === 'button' && textOf(node) === '重试')
      assert.ok(retry, 'retry button exists on error state')
      retry.props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-retry'), 'trash recovered after retry')
      assert.equal(byData(app.tree(), 'data-cleanup-trash-error', 'true'), null)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D4-T03 sorts batches newest-first, collapses by default, shows abnormal/pending counts, and uses host theme tokens only', async () => {
    const older = makeTrashBatch('batch-old', '2025-01-01T00:00:00.000Z', 'E:\\work\\old', [{ path: 'old.log', size: 512 }])
    const newer = makeTrashBatch('batch-new', '2026-12-28T02:00:00.000Z', 'E:\\work\\new', [
      { path: 'out/report.txt', size: 512 },
      { path: 'out/trace.log', size: 512 },
    ])
    let emptyAbnormal = false
    const server = makePanelServer({
      handle(call) {
        if (!call.url.endsWith('/trash-batches')) return undefined
        if (emptyAbnormal) return jsonResponse(makeTrashPayload([], { abnormal: 2, pending: 1 }))
        return jsonResponse(makeTrashPayload([older, newer], { abnormal: 3, pending: 1 }))
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      app.tab('回收站')
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-new'), 'batches loaded')

      const batchNodes = findAll(app.tree(), (node) => node.props && typeof node.props['data-cleanup-trash-batch'] === 'string')
      assert.deepEqual(batchNodes.map((node) => node.props['data-cleanup-trash-batch']), ['batch-new', 'batch-old'])
      assert.equal(byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-new').props['aria-expanded'], false)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-old').props['aria-expanded'], false)
      assert.equal(findAll(app.tree(), (node) => node.props && typeof node.props['data-cleanup-trash-file'] === 'string').length, 0)

      const abnormal = textOf(byData(app.tree(), 'data-cleanup-trash-abnormal', 'true'))
      assert.match(abnormal, /3/)
      assert.match(abnormal, /1/)

      byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-new').props.onClick()
      app.mounted.flush()
      assert.equal(byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-new').props['aria-expanded'], true)
      const fileNodes = findAll(app.tree(), (node) => node.props && typeof node.props['data-cleanup-trash-file'] === 'string')
      assert.deepEqual(fileNodes.map((node) => node.props['data-cleanup-trash-file']), ['out/report.txt', 'out/trace.log'])
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-file', 'out/report.txt')), /512 B/)
      assert.deepEqual(collectStyleViolations(byData(app.tree(), 'data-cleanup-trash-view', 'true')), [])

      emptyAbnormal = true
      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-empty', 'true'), 'empty with abnormal counts')
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-abnormal', 'true')), /2/)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-abnormal', 'true')), /1/)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D4-T04 defaults unchecked, supports single-batch file and select-all checkboxes, and disables other batches while one has selections', async () => {
    const batchA = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [
      { path: 'a1.log', size: 100 },
      { path: 'a2.log', size: 200 },
    ])
    const batchB = makeTrashBatch('batch-b', '2026-12-27T02:00:00.000Z', 'E:\\work\\b', [
      { path: 'b1.log', size: 300 },
    ])
    const server = makePanelServer({ trashBatches: makeTrashPayload([batchA, batchB]) })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      app.tab('回收站')
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-a'), 'batches ready')

      byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-a').props.onClick()
      byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-b').props.onClick()
      app.mounted.flush()

      const selectA = () => byData(app.tree(), 'data-cleanup-trash-select-batch', 'batch-a')
      const selectB = () => byData(app.tree(), 'data-cleanup-trash-select-batch', 'batch-b')
      const fileA1 = () => checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a1.log'))
      const fileA2 = () => checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a2.log'))
      const fileB1 = () => checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'b1.log'))

      for (const box of [selectA(), selectB(), fileA1(), fileA2(), fileB1()]) {
        assert.equal(box.props.checked, false)
        assert.equal(box.props.disabled, false)
      }

      fileA1().props.onChange()
      app.mounted.flush()
      assert.equal(fileA1().props.checked, true)
      assert.equal(fileA2().props.checked, false)
      assert.equal(fileA2().props.disabled, false)
      assert.equal(selectB().props.disabled, true)
      assert.equal(fileB1().props.disabled, true)

      selectB().props.onChange()
      fileB1().props.onChange()
      app.mounted.flush()
      assert.equal(selectB().props.checked, false)
      assert.equal(fileB1().props.checked, false)
      assert.equal(fileA1().props.checked, true)

      selectA().props.onChange()
      app.mounted.flush()
      assert.equal(selectA().props.checked, true)
      assert.equal(fileA1().props.checked, true)
      assert.equal(fileA2().props.checked, true)
      assert.equal(selectB().props.disabled, true)

      selectA().props.onChange()
      app.mounted.flush()
      assert.equal(selectA().props.checked, false)
      assert.equal(fileA1().props.checked, false)
      assert.equal(fileA2().props.checked, false)
      assert.equal(selectB().props.disabled, false)
      assert.equal(fileB1().props.disabled, false)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D4-T05 updates live selection count/bytes, clears via 取消选择, and toggles 恢复所选 disabled state without posting /restore', async () => {
    const batchA = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [
      { path: 'a1.log', size: 1024 },
      { path: 'a2.log', size: 512 },
    ])
    const batchB = makeTrashBatch('batch-b', '2026-12-27T02:00:00.000Z', 'E:\\work\\b', [
      { path: 'b1.log', size: 64 },
    ])
    const server = makePanelServer({ trashBatches: makeTrashPayload([batchA, batchB]) })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      app.tab('回收站')
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-a'), 'batches ready')
      byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-a').props.onClick()
      byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-b').props.onClick()
      app.mounted.flush()

      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-clear', 'true').props.disabled, true)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.disabled, true)

      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a1.log')).props.onChange()
      app.mounted.flush()
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 1 个 · 1\.0 KB/)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-clear', 'true').props.disabled, false)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.disabled, false)

      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a2.log')).props.onChange()
      app.mounted.flush()
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 2 个 · 1\.5 KB/)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.disabled, false)
      assert.equal(server.calls.some((call) => call.url.endsWith('/restore')), false)

      byData(app.tree(), 'data-cleanup-trash-clear', 'true').props.onClick()
      app.mounted.flush()
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-clear', 'true').props.disabled, true)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.disabled, true)
      assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a1.log')).props.checked, false)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-select-batch', 'batch-b').props.disabled, false)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D4-T06 manual refresh clears selection, re-enables other batches, and displays updated batches', async () => {
    const batchA = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [{ path: 'a1.log', size: 12 }])
    const batchB = makeTrashBatch('batch-b', '2026-12-27T02:00:00.000Z', 'E:\\work\\b', [{ path: 'b1.log', size: 24 }])
    const batchC = makeTrashBatch('batch-c', '2026-12-28T03:00:00.000Z', 'E:\\work\\c', [{ path: 'c1.log', size: 36 }])
    let refreshed = false
    const server = makePanelServer({
      handle(call) {
        if (!call.url.endsWith('/trash-batches')) return undefined
        return jsonResponse(makeTrashPayload(refreshed ? [batchC, batchB] : [batchA, batchB]))
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      app.tab('回收站')
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-a'), 'initial batches')
      byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-a').props.onClick()
      app.mounted.flush()
      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a1.log')).props.onChange()
      app.mounted.flush()
      assert.equal(byData(app.tree(), 'data-cleanup-trash-select-batch', 'batch-b').props.disabled, true)

      refreshed = true
      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-c'), 'refreshed batches')
      assert.equal(byData(app.tree(), 'data-cleanup-trash-batch', 'batch-a'), null)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-select-batch', 'batch-b').props.disabled, false)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D4-T07 closing and reopening the panel clears selection, resets expansion, and fetches fresh batches on next trash visit', async () => {
    const batchA = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [{ path: 'a1.log', size: 12 }])
    const server = makePanelServer({ trashBatches: makeTrashPayload([batchA]) })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      app.tab('回收站')
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-a'), 'batch loaded')
      byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-a').props.onClick()
      app.mounted.flush()
      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a1.log')).props.onChange()
      app.mounted.flush()
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 1 个/)

      app.emitWindow('keydown', { key: 'Escape' })
      assert.equal(app.tree(), null)

      app.openWithoutSession()
      const currentTab = findElement(app.tree(), (node) => node.type === 'button' && node.props.role === 'tab' && node.props['aria-selected'] === true)
      assert.equal(textOf(currentTab), '分析详情')

      app.tab('回收站')
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-a'), 'batch reloaded')
      const listCalls = server.calls.filter((call) => call.url.endsWith('/trash-batches'))
      assert.equal(listCalls.length, 2)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-toggle', 'batch-a').props['aria-expanded'], false)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D4-T08 generation guard ignores stale refresh responses/errors and responses arriving after panel close', async () => {
    const d = [deferred(), deferred(), deferred(), deferred(), deferred(), deferred()]
    let callIndex = 0
    const server = makePanelServer({
      handle(call) {
        if (!call.url.endsWith('/trash-batches')) return undefined
        const current = d[callIndex++]
        return current ? current.promise : jsonResponse(makeTrashPayload([makeTrashBatch('batch-final', '2026-12-28T09:00:00.000Z', 'E:\\work\\final', [{ path: 'f.log', size: 1 }])]))
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      app.tab('回收站')
      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()

      d[1].resolve(await jsonResponse(makeTrashPayload([makeTrashBatch('batch-new', '2026-12-28T04:00:00.000Z', 'E:\\work\\new', [{ path: 'n.log', size: 2 }])])))
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-new'), 'newer response rendered')

      d[0].resolve(await jsonResponse(makeTrashPayload([makeTrashBatch('batch-stale', '2026-12-28T01:00:00.000Z', 'E:\\work\\stale', [{ path: 's.log', size: 2 }])])))
      await tick(20)
      assert.ok(byData(app.tree(), 'data-cleanup-trash-batch', 'batch-new'))
      assert.equal(byData(app.tree(), 'data-cleanup-trash-batch', 'batch-stale'), null)

      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()
      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()
      d[3].resolve(await jsonResponse(makeTrashPayload([makeTrashBatch('batch-ok', '2026-12-28T05:00:00.000Z', 'E:\\work\\ok', [{ path: 'o.log', size: 3 }])])))
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-ok'), 'latest ok rendered')
      d[2].reject(new Error('late network error'))
      await tick(20)
      assert.ok(byData(app.tree(), 'data-cleanup-trash-batch', 'batch-ok'))
      assert.equal(byData(app.tree(), 'data-cleanup-trash-error', 'true'), null)

      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()
      app.emitWindow('keydown', { key: 'Escape' })
      assert.equal(app.tree(), null)
      d[4].resolve(await jsonResponse(makeTrashPayload([makeTrashBatch('batch-closed', '2026-12-28T06:00:00.000Z', 'E:\\work\\closed', [{ path: 'c.log', size: 4 }])])))
      await tick(20)
      assert.equal(app.tree(), null)

      app.openWithoutSession()
      app.tab('回收站')
      d[5].resolve(await jsonResponse(makeTrashPayload([makeTrashBatch('batch-fresh', '2026-12-28T07:00:00.000Z', 'E:\\work\\fresh', [{ path: 'r.log', size: 5 }])])))
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', 'batch-fresh'), 'reopened fresh batch')
      assert.equal(byData(app.tree(), 'data-cleanup-trash-batch', 'batch-closed'), null)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })
})

test.describe('D5 trash restore confirm, receipt and refresh', () => {
  const restoreCalls = (server) => server.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/restore'))
  const listCalls = (server) => server.calls.filter((call) => call.method === 'GET' && call.url.endsWith('/trash-batches'))

  async function openTrashAndSelect(app, batchId, paths) {
    app.tab('回收站')
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', batchId), 'batch ' + batchId + ' loaded')
    if (byData(app.tree(), 'data-cleanup-trash-toggle', batchId).props['aria-expanded'] !== true) {
      byData(app.tree(), 'data-cleanup-trash-toggle', batchId).props.onClick()
      app.mounted.flush()
    }
    for (const filePath of paths) {
      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', filePath)).props.onChange()
      app.mounted.flush()
    }
  }

  test.describe('#6 permanent deletion', () => {
    const batchId = 'delete-batch'
    const root = 'E:\\work\\清理'
    const revision = 'a'.repeat(64)
    const success = { batchId, deleted: [{ path: 'a.log', size: 1024 }], failed: [], pending: [], freedBytes: 1024 }
    const receipt = (tree, state) => byData(tree, 'data-cleanup-trash-receipt', state)
    const dialog = tree => findElement(tree, node => node.props?.role === 'alertdialog' && textOf(node).includes('永久删除'))
    const button = (tree, label) => findElement(tree, node => node.type === 'button' && textOf(node).trim() === label)

    async function panel(t, { paths = ['a.log'], files = ['a.log', 'b.log'], handle } = {}) {
      const batch = makeTrashBatch(batchId, '2026-12-28T02:00:00.000Z', root, files.map(path => ({ path, size: 1024 })))
      batch.revision = revision
      const server = makePanelServer({ trashBatches: makeTrashPayload([batch]), handle })
      const original = globalThis.fetch
      globalThis.fetch = server.fetch
      const app = makeInteractivePanel()
      t.after(() => { app.mounted.unmount(); globalThis.fetch = original })
      app.openWithoutSession()
      await openTrashAndSelect(app, batchId, paths)
      const entry = () => button(app.tree(), '永久删除所选')
      const restore = () => byData(app.tree(), 'data-cleanup-trash-restore', 'true')
      const calls = () => server.calls.filter(c => c.method === 'POST' && c.url.endsWith('/trash-delete'))
      const click = node => {
        assert.ok(node && !node.props.disabled, 'expected enabled control')
        node.props.onClick()
        app.mounted.flush()
      }
      const open = () => {
        click(entry())
        const alert = dialog(app.tree())
        assert.ok(alert, 'independent permanent deletion confirmation')
        return alert
      }
      const submit = () => click(button(open(), '确认永久删除'))
      assert.ok(entry(), 'missing 永久删除所选')
      return { app, server, entry, restore, calls, click, open, submit }
    }

    test('D3-01 disable empty selection, enable batch selection and clear safely', async t => {
      const { app, entry, click, calls } = await panel(t, { paths: [] })
      assert.equal(entry().props.disabled, true)
      byData(app.tree(), 'data-cleanup-trash-select-batch', batchId).props.onChange()
      app.mounted.flush()
      assert.deepEqual(checkedTrashPaths(app.tree()), ['a.log', 'b.log'])
      assert.equal(entry().props.disabled, false)
      click(byData(app.tree(), 'data-cleanup-trash-clear', 'true'))
      assert.equal(entry().props.disabled, true)
      assert.equal(calls().length, 0)
    })

    test('D3-02 independent irreversible warning identifies workspace, batch time, count and bytes', async t => {
      const { open, calls } = await panel(t, { paths: ['a.log', 'b.log'] })
      const alert = open()
      assert.equal(alert.props['aria-modal'], 'true')
      assert.deepEqual(collectStyleViolations(alert), [])
      const text = textOf(alert)
      assert.ok(text.includes(root))
      for (const expected of [/2026/, /2 个文件/, /2\.0 KB/, /不可恢复|无法恢复|无法通过回收站恢复/]) assert.match(text, expected)
      assert.ok(button(alert, '确认永久删除'))
      assert.equal(calls().length, 0)
    })

    test('D3-03 focus cancel, Escape and cancel preserve selection without submission', async t => {
      const { app, open, click, calls, server } = await panel(t)
      const alert = open()
      assert.equal(button(alert, '取消').props.autoFocus, true)
      assert.notEqual(button(alert, '确认永久删除').props.autoFocus, true)
      click(button(alert, '取消'))
      assert.ok(!dialog(app.tree()))
      open().props.onKeyDown(menuKey('Escape'))
      app.mounted.flush()
      assert.ok(!dialog(app.tree()))
      assert.deepEqual(checkedTrashPaths(app.tree()), ['a.log'])
      assert.equal(calls().length + restoreCalls(server).length, 0)
      assert.equal(listCalls(server).length, 1)
    })

    for (const bytes of [65535, 65536, 65537]) {
      test('D3-04 exact UTF-8 deletion body including revision: ' + bytes, async t => {
        const overhead = Buffer.byteLength(JSON.stringify({ revision })) - 1
        const paths = makeUtf8PathsForBodyBytes({ batchId, root, targetBytes: bytes - overhead, count: 32 })
        const body = { batchId, root, paths, revision }
        assert.equal(Buffer.byteLength(JSON.stringify(body)), bytes)
        const { entry, restore, submit, calls } = await panel(t, {
          files: paths, paths,
          handle: call => call.url.endsWith('/trash-delete') ? jsonResponse({
            ...success, deleted: paths.map(path => ({ path, size: 1024 })), freedBytes: paths.length * 1024,
          }) : undefined,
        })
        assert.equal(restore().props.disabled, false)
        assert.equal(entry().props.disabled, bytes > 65536)
        if (bytes <= 65536) {
          submit()
          assert.deepEqual(calls()[0].body, body)
          assert.equal(calls()[0].options.credentials, 'same-origin')
        } else assert.equal(calls().length, 0)
      })
    }

    for (const deleting of [true, false]) {
      test('D3-05 shared single-flight lock, deleting=' + deleting, async t => {
        const gate = deferred()
        const { app, entry, restore, click, open, calls, server } = await panel(t, {
          handle: call => /\/(trash-delete|restore)$/.test(call.url) ? gate.promise : undefined,
        })
        const stale = (deleting ? restore() : entry()).props.onClick
        if (!deleting) click(restore())
        const confirm = deleting ? button(open(), '确认永久删除') : restoreControl(app.tree(), 'confirm')
        click(confirm)
        confirm.props.onClick()
        stale()
        app.mounted.flush()
        assert.equal(entry().props.disabled, true)
        assert.equal(restore().props.disabled, true)
        assert.equal(calls().length, Number(deleting))
        assert.equal(restoreCalls(server).length, Number(!deleting))
        assert.ok(deleting ? !restoreDialog(app.tree()) : !dialog(app.tree()))
        gate.resolve(await jsonResponse(deleting ? success : {
          batchId, restored: [{ path: 'a.log', to: 'a.log' }], failed: [], pending: false,
        }))
        await app.mounted.waitFor(tree => receipt(tree, 'success'), 'operation finished')
      })
    }

    test('D3-06 success reports released bytes, clears selection and refreshes the batch', async t => {
      const { app, submit, calls, server } = await panel(t, {
        handle(call, state) {
          if (!call.url.endsWith('/trash-delete')) return
          const remaining = { ...state.trashBatches.batches[0], revision: 'b'.repeat(64), bytes: 1024, files: [{ path: 'b.log', size: 1024 }] }
          state.trashBatches = makeTrashPayload([remaining])
          return jsonResponse(success)
        },
      })
      submit()
      await app.mounted.waitFor(tree => receipt(tree, 'success') && byData(tree, 'data-cleanup-trash-file', 'b.log')
        && !byData(tree, 'data-cleanup-trash-file', 'a.log'), 'remaining copy after refresh')
      const text = textOf(receipt(app.tree(), 'success'))
      assert.match(text, /删除.*1/)
      assert.match(text, /1\.0 KB/)
      assert.deepEqual(checkedTrashPaths(app.tree()), [])
      assert.equal(calls().length, 1)
      assert.equal(listCalls(server).length, 2)
    })

    for (const state of ['partial', 'failed', 'pending']) {
      test('D3-07 per-file outcome: ' + state, async t => {
        const result = { ...success, deleted: [], freedBytes: 0, failed: [{ path: 'b.log', error: 'permission denied' }] }
        if (state === 'partial') Object.assign(result, { deleted: success.deleted, freedBytes: 1024 })
        if (state === 'pending') result.pending = [{ path: 'a.log', error: 'trash manifest update is awaiting verification' }]
        const { app, submit } = await panel(t, {
          paths: state === 'failed' ? ['b.log'] : ['a.log', 'b.log'],
          handle: call => call.url.endsWith('/trash-delete') ? jsonResponse(result) : undefined,
        })
        submit()
        await app.mounted.waitFor(tree => receipt(tree, state), state)
        const text = textOf(receipt(app.tree(), state))
        assert.match(text, /b\.log/)
        assert.match(text, /失败/)
        if (state !== 'failed') assert.match(text, /a\.log/)
        if (state === 'pending') assert.match(text, /待核实/)
        assert.ok(!receipt(app.tree(), 'success'))
      })
    }

    for (const fault of ['conflict', 'network', 'wrong batch', 'wrong bytes', 'duplicate']) {
      test('D3-08 no automatic retry after ' + fault, async t => {
        const { app, submit, calls, server } = await panel(t, {
          handle(call) {
            if (!call.url.endsWith('/trash-delete')) return
            if (fault === 'conflict') return { ok: false, status: 409, json: async () => ({ error: 'trash batch changed' }) }
            if (fault === 'network') throw new Error('private-marker')
            if (fault === 'wrong batch') return jsonResponse({ ...success, batchId: 'other' })
            if (fault === 'wrong bytes') return jsonResponse({ ...success, freedBytes: 9999 })
            return jsonResponse({ ...success, deleted: [...success.deleted, ...success.deleted], freedBytes: 2048 })
          },
        })
        submit()
        const state = fault === 'conflict' ? 'rejected' : 'unknown'
        await app.mounted.waitFor(tree => receipt(tree, state) && listCalls(server).length === 2, state)
        assert.doesNotMatch(textOf(app.tree()), /private-marker/)
        assert.equal(calls().length, 1)
        assert.deepEqual(checkedTrashPaths(app.tree()), [])
      })
    }

    test('D3-09 refresh failure keeps receipt and retries only the list', async t => {
      let lists = 0
      const { app, submit, click, calls } = await panel(t, {
        files: ['a.log'],
        handle(call) {
          if (call.url.endsWith('/trash-delete')) return jsonResponse(success)
          if (!call.url.endsWith('/trash-batches')) return
          if (++lists === 2) throw new Error('offline')
          if (lists === 3) return jsonResponse(makeTrashPayload([]))
        },
      })
      submit()
      await app.mounted.waitFor(tree => byData(tree, 'data-cleanup-trash-refresh-retry', 'true'), 'refresh retry')
      assert.ok(receipt(app.tree(), 'success'))
      click(byData(app.tree(), 'data-cleanup-trash-refresh-retry', 'true'))
      await app.mounted.waitFor(tree => byData(tree, 'data-cleanup-trash-empty', 'true'), 'empty after retry')
      assert.ok(receipt(app.tree(), 'success'))
      assert.equal(calls().length, 1)
    })

    test('D3-09 stale confirmation and late success cannot affect a reopened panel', async t => {
      const gate = deferred()
      const { app, open, click, calls } = await panel(t, {
        handle: call => call.url.endsWith('/trash-delete') ? gate.promise : undefined,
      })
      const stale = button(open(), '确认永久删除').props.onClick
      click(button(dialog(app.tree()), '取消'))
      stale()
      app.mounted.flush()
      assert.equal(calls().length, 0)
      click(button(open(), '确认永久删除'))
      click(findElement(app.tree(), node => node.type === 'button' && node.props['aria-label'] === '关闭'))
      app.openWithoutSession()
      await openTrashAndSelect(app, batchId, [])
      gate.resolve(await jsonResponse(success))
      await app.mounted.settle(30)
      assert.ok(!receipt(app.tree(), 'success'))
      assert.equal(calls().length, 1)
    })
  })


  test('D5-T01 opens a themed alertdialog without window.confirm, shows root/time/summary/auto-rename copy, traps focus and handles Cancel/Esc/mask', async () => {
    assert.equal(source.includes('window.confirm'), false, 'client bundle must never call window.confirm')
    const batch = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\demo', [
      { path: 'out/report.txt', size: 2048 },
      { path: 'out/trace.log', size: 1024 },
    ])
    const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    let nativeConfirmCalls = 0
    const app = makeInteractivePanel({ confirm: () => { nativeConfirmCalls += 1; return true } })
    const focusLog = []
    const focusNode = (name) => ({ focus() { focusLog.push(name) } })
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['out/report.txt', 'out/trace.log'])

      const entry = byData(app.tree(), 'data-cleanup-trash-restore', 'true')
      assert.ok(entry && entry.props.disabled === false)
      entry.props.onClick()
      app.mounted.flush()

      assert.equal(nativeConfirmCalls, 0)
      assert.equal(restoreCalls(server).length, 0)
      const dialog = restoreDialog(app.tree())
      assert.ok(dialog, 'restore alertdialog opens')
      assert.equal(dialog.props.role, 'alertdialog')
      assert.equal(dialog.props['aria-modal'], 'true')
      assert.deepEqual(collectStyleViolations(dialog), [])
      assert.match(dialog.props.style.background, /var\(--dsw-/)
      const mask = restoreControl(app.tree(), 'mask')
      assert.ok(mask, 'blocking mask sits behind restore dialog')
      assert.match(mask.props.style.background, /var\(--dsw-/)
      assert.ok(Number(mask.props.style.zIndex) > 1000)

      assert.match(textOf(restoreControl(app.tree(), 'root')), /E:\\work\\demo/)
      assert.match(textOf(restoreControl(app.tree(), 'time')), /2026/)
      const summaryText = textOf(restoreControl(app.tree(), 'summary'))
      assert.match(summaryText, /2 个文件/)
      assert.match(summaryText, /3\.0 KB/)
      const dialogText = textOf(dialog)
      assert.match(dialogText, /自动改名/)
      assert.match(dialogText, /不会覆盖|禁止覆盖/)

      const cancel = restoreControl(app.tree(), 'cancel')
      const confirm = restoreControl(app.tree(), 'confirm')
      assert.ok(cancel && confirm)
      assert.equal(cancel.props.autoFocus, true)
      assert.notEqual(confirm.props.autoFocus, true)

      dialog.props.onKeyDown({ ...menuKey('Enter'), target: cancel })
      app.mounted.flush()
      assert.equal(restoreCalls(server).length, 0)
      assert.ok(restoreDialog(app.tree()))

      const cancelNode = focusNode('cancel')
      const confirmNode = focusNode('confirm')
      cancel.props.ref.current = cancelNode
      confirm.props.ref.current = confirmNode

      const tab1 = { ...menuKey('Tab'), target: cancelNode }
      dialog.props.onKeyDown(tab1)
      assert.equal(tab1.calls.prevented, 1)
      assert.equal(tab1.calls.stopped, 1)
      assert.equal(focusLog.at(-1), 'confirm')

      const tab2 = { ...menuKey('Tab'), target: confirmNode }
      dialog.props.onKeyDown(tab2)
      assert.equal(focusLog.at(-1), 'cancel')

      const shift1 = { ...menuKey('Tab'), target: cancelNode, shiftKey: true }
      dialog.props.onKeyDown(shift1)
      assert.equal(shift1.calls.prevented, 1)
      assert.equal(shift1.calls.stopped, 1)
      assert.equal(focusLog.at(-1), 'confirm')

      const shift2 = { ...menuKey('Tab'), target: confirmNode, shiftKey: true }
      dialog.props.onKeyDown(shift2)
      assert.equal(focusLog.at(-1), 'cancel')

      const entryRef = byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.ref
      assert.ok(entryRef && typeof entryRef === 'object')
      entryRef.current = focusNode('restore-entry')
      cancel.props.onClick()
      app.mounted.flush()
      assert.equal(restoreDialog(app.tree()), null)
      assert.ok(currentDialog(app.tree()))
      assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'out/report.txt')).props.checked, true)
      assert.equal(focusLog.at(-1), 'restore-entry')

      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      const winEsc = menuKey('Escape')
      app.emitWindow('keydown', winEsc)
      assert.equal(winEsc.calls.prevented, 1)
      assert.equal(winEsc.calls.stopped, 1)
      assert.equal(restoreDialog(app.tree()), null)
      assert.ok(currentDialog(app.tree()))
      assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'out/report.txt')).props.checked, true)
      assert.equal(focusLog.at(-1), 'restore-entry')

      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      let cardStopped = 0
      restoreDialog(app.tree()).props.onMouseDown({ stopPropagation() { cardStopped += 1 } })
      assert.equal(cardStopped, 1)
      assert.ok(restoreDialog(app.tree()))
      const maskNow = restoreControl(app.tree(), 'mask')
      let maskPrevented = 0
      let maskStopped = 0
      maskNow.props.onMouseDown({ target: maskNow, currentTarget: maskNow, preventDefault() { maskPrevented += 1 }, stopPropagation() { maskStopped += 1 } })
      app.mounted.flush()
      assert.equal(maskPrevented, 1)
      assert.equal(maskStopped, 1)
      assert.equal(restoreDialog(app.tree()), null)
      assert.ok(currentDialog(app.tree()))
      assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'out/report.txt')).props.checked, true)
      assert.equal(restoreCalls(server).length, 0)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T02 invalidates unsubmitted confirmation on selection, refresh generation or tab changes and ignores stale callbacks', async () => {
    const batchInitial = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [
      { path: 'a1.log', size: 100 },
      { path: 'a2.log', size: 200 },
    ])
    const batchUpdated = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a-updated', [
      { path: 'a1.log', size: 100 },
      { path: 'a2.log', size: 200 },
    ])
    let listStep = 0
    const server = makePanelServer({
      handle(call) {
        if (!call.url.endsWith('/trash-batches')) return undefined
        listStep += 1
        return jsonResponse(makeTrashPayload([listStep === 1 ? batchInitial : batchUpdated]))
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['a1.log'])

      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      const staleAfterSelection = restoreControl(app.tree(), 'confirm').props.onClick
      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a2.log')).props.onChange()
      app.mounted.flush()
      assert.equal(restoreDialog(app.tree()), null)
      const notice = byData(app.tree(), 'data-cleanup-trash-notice', 'true')
      assert.ok(notice)
      assert.match(textOf(notice), /已变化|已失效/)
      assert.match(textOf(notice), /未恢复|未移动/)
      staleAfterSelection()
      await app.mounted.settle(20)
      assert.equal(restoreCalls(server).length, 0)

      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      const staleAfterRefresh = restoreControl(app.tree(), 'confirm').props.onClick
      byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => textOf(byData(tree, 'data-cleanup-trash-batch', 'batch-a')).includes('a-updated'), 'refreshed batch')
      assert.equal(restoreDialog(app.tree()), null)
      staleAfterRefresh()
      await app.mounted.settle(20)
      assert.equal(restoreCalls(server).length, 0)

      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a1.log')).props.onChange()
      app.mounted.flush()
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      const staleAfterTab = restoreControl(app.tree(), 'confirm').props.onClick
      app.tab('分析详情')
      assert.equal(restoreDialog(app.tree()), null)
      staleAfterTab()
      await app.mounted.settle(20)
      assert.equal(restoreCalls(server).length, 0)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T03 single-flight lock prevents duplicate /restore submits and blocks cancel/Esc/mask while in flight', async () => {
    const batch = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [
      { path: 'a1.log', size: 128 },
    ])
    const gate = deferred()
    const server = makePanelServer({
      trashBatches: makeTrashPayload([batch]),
      handle(call) {
        if (call.method === 'POST' && call.url.endsWith('/restore')) return gate.promise
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['a1.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()

      const confirmClick = restoreControl(app.tree(), 'confirm').props.onClick
      confirmClick()
      app.mounted.flush()

      const calls = restoreCalls(server)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].options.credentials, 'same-origin')
      assert.deepEqual(calls[0].body, { batchId: 'batch-a', root: 'E:\\work\\a', paths: ['a1.log'] })

      const confirmBusy = restoreControl(app.tree(), 'confirm')
      const cancelBusy = restoreControl(app.tree(), 'cancel')
      assert.equal(confirmBusy.props.disabled, true)
      assert.equal(cancelBusy.props.disabled, true)
      assert.match(textOf(confirmBusy), /恢复中/)

      confirmBusy.props.onClick()
      confirmClick()
      cancelBusy.props.onClick()
      app.emitWindow('keydown', menuKey('Escape'))
      restoreDialog(app.tree()).props.onKeyDown(menuKey('Escape'))
      const maskNow = restoreControl(app.tree(), 'mask')
      maskNow.props.onMouseDown({ target: maskNow, currentTarget: maskNow, preventDefault() {}, stopPropagation() {} })
      app.mounted.flush()

      assert.ok(restoreDialog(app.tree()))
      assert.equal(restoreCalls(server).length, 1)

      gate.resolve(await jsonResponse({
        batchId: 'batch-a',
        restored: [{ path: 'a1.log', to: 'a1.log' }],
        failed: [],
        pending: false,
      }))
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success'), 'success receipt rendered')
      assert.equal(restoreDialog(app.tree()), null)
      assert.equal(restoreCalls(server).length, 1)
      assert.equal(listCalls(server).length, 2)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T04 renders success, partial and failed receipts with auto-renamed targets, clears selection and refreshes list', async () => {
    const batch1 = makeTrashBatch('batch-1', '2026-12-28T03:00:00.000Z', 'E:\\work\\one', [
      { path: 'out/report.txt', size: 100 },
      { path: 'out/plain.log', size: 200 },
    ])
    const batch2 = makeTrashBatch('batch-2', '2026-12-28T02:00:00.000Z', 'E:\\work\\two', [
      { path: 'p1.log', size: 100 },
      { path: 'p2.log', size: 100 },
    ])
    const batch3 = makeTrashBatch('batch-3', '2026-12-28T01:00:00.000Z', 'E:\\work\\three', [
      { path: 'f1.log', size: 100 },
    ])
    const lists = [batch1, batch2, batch3]
    let listIndex = 0
    const server = makePanelServer({
      handle(call) {
        if (call.method === 'GET' && call.url.endsWith('/trash-batches')) {
          const item = lists[Math.min(listIndex, lists.length - 1)]
          listIndex += 1
          return jsonResponse(makeTrashPayload([item]))
        }
        if (call.method === 'POST' && call.url.endsWith('/restore')) {
          if (call.body.batchId === 'batch-1') {
            return jsonResponse({
              batchId: 'batch-1',
              restored: [
                { path: 'out/report.txt', to: 'out/report (restored 1).txt' },
                { path: 'out/plain.log', to: 'out/plain.log' },
              ],
              failed: [],
              pending: false,
            })
          }
          if (call.body.batchId === 'batch-2') {
            return jsonResponse({
              batchId: 'batch-2',
              restored: [{ path: 'p1.log', to: 'p1 (restored 1).log' }],
              failed: [{ path: 'p2.log', error: 'permission denied' }],
              pending: false,
            })
          }
          return jsonResponse({
            batchId: 'batch-3',
            restored: [],
            failed: [{ path: 'f1.log', error: 'no free restore name' }],
            pending: false,
          })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()

      await openTrashAndSelect(app, 'batch-1', ['out/report.txt', 'out/plain.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success') && byData(tree, 'data-cleanup-trash-batch', 'batch-2'), 'success receipt and refresh')
      const successReceipt = byData(app.tree(), 'data-cleanup-trash-receipt', 'success')
      assert.deepEqual(collectStyleViolations(successReceipt), [])
      assert.match(textOf(successReceipt), /out\/report \(restored 1\)\.txt/)
      assert.match(textOf(successReceipt), /out\/plain\.log/)
      assert.deepEqual(findAll(successReceipt, (node) => node.props && typeof node.props['data-cleanup-trash-receipt-item'] === 'string').map((node) => node.props['data-cleanup-trash-receipt-item']), ['restored', 'restored'])
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)

      await openTrashAndSelect(app, 'batch-2', ['p1.log', 'p2.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'partial') && byData(tree, 'data-cleanup-trash-batch', 'batch-3'), 'partial receipt and refresh')
      const partialReceipt = byData(app.tree(), 'data-cleanup-trash-receipt', 'partial')
      assert.match(textOf(partialReceipt), /p1 \(restored 1\)\.log/)
      assert.match(textOf(partialReceipt), /p2\.log/)
      assert.match(textOf(partialReceipt), /没有权限/)
      assert.deepEqual(findAll(partialReceipt, (node) => node.props && typeof node.props['data-cleanup-trash-receipt-item'] === 'string').map((node) => node.props['data-cleanup-trash-receipt-item']), ['restored', 'failed'])

      await openTrashAndSelect(app, 'batch-3', ['f1.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'failed'), 'failed receipt')
      const failedReceipt = byData(app.tree(), 'data-cleanup-trash-receipt', 'failed')
      assert.match(textOf(failedReceipt), /f1\.log/)
      assert.match(textOf(failedReceipt), /未找到可用的副本名称/)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T05 prioritizes pending state over success/partial/failed and preserves every per-item result', async () => {
    const batch = makeTrashBatch('batch-p', '2026-12-28T02:00:00.000Z', 'E:\\work\\p', [
      { path: 'a.log', size: 10 },
      { path: 'b.log', size: 10 },
      { path: 'c.log', size: 10 },
      { path: 'd.log', size: 10 },
    ])
    const responses = [
      {
        batchId: 'batch-p',
        restored: [{ path: 'a.log', to: 'a (restored 1).log' }],
        failed: [{ path: 'b.log', error: 'file busy' }],
        pending: true,
      },
      {
        batchId: 'batch-p',
        restored: [{ path: 'c.log', to: 'c.log' }],
        failed: [],
        pending: true,
      },
      {
        batchId: 'batch-p',
        restored: [],
        failed: [{ path: 'd.log', error: 'trash manifest update is awaiting verification' }],
        pending: true,
      },
    ]
    let index = 0
    const server = makePanelServer({
      trashBatches: makeTrashPayload([batch]),
      handle(call) {
        if (call.method === 'POST' && call.url.endsWith('/restore')) {
          return jsonResponse(responses[index++])
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()

      await openTrashAndSelect(app, 'batch-p', ['a.log', 'b.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'pending'), 'pending partial')
      const r1 = textOf(byData(app.tree(), 'data-cleanup-trash-receipt', 'pending'))
      assert.match(r1, /待核实/)
      assert.match(r1, /a \(restored 1\)\.log/)
      assert.match(r1, /b\.log/)
      assert.match(r1, /核对工作区和回收站/)

      await openTrashAndSelect(app, 'batch-p', ['c.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => textOf(byData(tree, 'data-cleanup-trash-receipt', 'pending')).includes('c.log'), 'pending restored-only')
      assert.equal(byData(app.tree(), 'data-cleanup-trash-receipt', 'success'), null)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-receipt', 'pending')), /待核实/)

      await openTrashAndSelect(app, 'batch-p', ['d.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => textOf(byData(tree, 'data-cleanup-trash-receipt', 'pending')).includes('d.log'), 'pending failed-only')
      assert.equal(byData(app.tree(), 'data-cleanup-trash-receipt', 'failed'), null)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-receipt', 'pending')), /待核实/)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T06 keeps restore receipt when post-submit refresh fails and offers a separate refresh retry', async () => {
    const batch = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [{ path: 'a.log', size: 10 }])
    let listStep = 0
    const server = makePanelServer({
      handle(call) {
        if (call.method === 'GET' && call.url.endsWith('/trash-batches')) {
          listStep += 1
          if (listStep === 1) return jsonResponse(makeTrashPayload([batch]))
          if (listStep === 2) return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'permission denied' }) })
          return jsonResponse(makeTrashPayload([]))
        }
        if (call.method === 'POST' && call.url.endsWith('/restore')) {
          return jsonResponse({
            batchId: 'batch-a',
            restored: [{ path: 'a.log', to: 'a (restored 1).log' }],
            failed: [],
            pending: false,
          })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['a.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()

      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-refresh-warning', 'true'), 'refresh warning rendered')
      const receipt = byData(app.tree(), 'data-cleanup-trash-receipt', 'success')
      assert.ok(receipt, 'success receipt must remain visible despite refresh failure')
      assert.match(textOf(receipt), /a \(restored 1\)\.log/)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-refresh-warning', 'true')), /没有权限/)

      byData(app.tree(), 'data-cleanup-trash-refresh-retry', 'true').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-empty', 'true'), 'empty after retry')
      assert.equal(byData(app.tree(), 'data-cleanup-trash-refresh-warning', 'true'), null)
      assert.equal(restoreCalls(server).length, 1)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D6-A2 clears an old row reselected during post-restore refresh and allows another batch', async () => {
    const batch = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [{ path: 'a.log', size: 10 }])
    const other = makeTrashBatch('batch-b', '2026-12-28T01:00:00.000Z', 'E:\\work\\b', [{ path: 'b.log', size: 20 }])
    const refresh = deferred()
    const server = makePanelServer({
      trashBatches: makeTrashPayload([batch, other]),
      handle(call) {
        if (call.url.endsWith('/trash-batches') && listCalls(server).length === 2) return refresh.promise
        if (call.url.endsWith('/restore')) {
          return jsonResponse({ batchId: 'batch-a', restored: [{ path: 'a.log', to: 'a.log' }], failed: [], pending: false })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    const selectionText = () => textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true'))
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['a.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success') && listCalls(server).length === 2, 'refresh pending')

      checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'a.log')).props.onChange()
      app.mounted.flush()
      assert.match(selectionText(), /已选 1 个 · 10 B/)

      refresh.resolve(await jsonResponse(makeTrashPayload([other])))
      await app.mounted.waitFor((tree) => !byData(tree, 'data-cleanup-trash-batch', 'batch-a'), 'old batch removed')
      assert.match(selectionText(), /已选 0 个 · 0 B/)
      await openTrashAndSelect(app, 'batch-b', ['b.log'])
      assert.match(selectionText(), /已选 1 个 · 20 B/)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D6-A5 returns focus to restore on cancel and to the trash refresh button after success', async () => {
    const batch = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [{ path: 'a.log', size: 10 }])
    const refresh = deferred()
    const server = makePanelServer({
      trashBatches: makeTrashPayload([batch]),
      handle(call) {
        if (call.method === 'GET' && call.url.endsWith('/trash-batches') && listCalls(server).length === 2) return refresh.promise
        if (call.method === 'POST' && call.url.endsWith('/restore')) {
          return jsonResponse({ batchId: 'batch-a', restored: [{ path: 'a.log', to: 'a.log' }], failed: [], pending: false })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    const restoreKey = 'data-cleanup-trash-restore'
    const refreshKey = 'data-cleanup-trash-refresh'
    const button = (key) => byData(app.tree(), key, 'true')
    let focused = null
    const attachFocus = (key) => {
      const ref = button(key).props.ref
      if (!ref) return
      const node = {
        get disabled() { return button(key)?.props.disabled === true },
        focus() { if (button(key) && !this.disabled) focused = key },
      }
      if (typeof ref === 'function') ref(node)
      else ref.current = node
    }
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['a.log'])
      attachFocus(restoreKey)
      attachFocus(refreshKey)
      button(restoreKey).props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'cancel').props.onClick()
      app.mounted.flush()
      assert.equal(restoreDialog(app.tree()), null)
      assert.equal(restoreCalls(server).length, 0)
      assert.equal(button(restoreKey).props.disabled, false)
      assert.equal(focused, restoreKey)

      focused = null
      button(restoreKey).props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success') && listCalls(server).length === 2, 'success receipt and list refresh request')
      assert.equal(restoreCalls(server).length, 1)
      refresh.resolve(await jsonResponse(makeTrashPayload([])))
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-empty', 'true'), 'empty trash after refresh')
      assert.equal(restoreDialog(app.tree()), null)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)
      assert.equal(button(restoreKey).props.disabled, true)
      assert.equal(textOf(button(refreshKey)), '刷新')
      assert.equal(focused, refreshKey)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T07 handles 409 and 400 preflight rejections with sanitized Chinese diagnostics and refreshes list', async () => {
    const batch = makeTrashBatch('batch-r', '2026-12-28T02:00:00.000Z', 'E:\\work\\r', [{ path: 'r.log', size: 10 }])
    let step = 0
    const server = makePanelServer({
      trashBatches: makeTrashPayload([batch]),
      handle(call) {
        if (call.method === 'POST' && call.url.endsWith('/restore')) {
          step += 1
          if (step === 1) return Promise.resolve({ ok: false, status: 409, json: async () => ({ error: 'trash batch changed' }) })
          return Promise.resolve({ ok: false, status: 400, json: async () => ({ error: 'selected path is not in this trash batch' }) })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-r', ['r.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'rejected'), '409 rejected')
      const text409 = textOf(byData(app.tree(), 'data-cleanup-trash-receipt', 'rejected'))
      assert.match(text409, /回收站批次内容已发生变化/)
      assert.match(text409, /未移动|未恢复/)
      assert.equal(listCalls(server).length, 2)
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)

      await openTrashAndSelect(app, 'batch-r', ['r.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => textOf(byData(tree, 'data-cleanup-trash-receipt', 'rejected')).includes('不在该回收站批次中'), '400 rejected')
      assert.equal(restoreCalls(server).length, 2)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T08 treats 500, network failure and invalid 200 receipts as unknown outcome, refreshes once and never auto-retries', async () => {
    const batch = makeTrashBatch('batch-u', '2026-12-28T02:00:00.000Z', 'E:\\work\\u', [{ path: 'u.log', size: 10 }])
    const replies = [
      () => Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'operation failed' }) }),
      () => Promise.reject(new Error('network down')),
      () => jsonResponse({ batchId: 'batch-u', restored: [], failed: [], pending: false }),
      () => jsonResponse({ batchId: 'batch-u', restored: [{ path: 'u.log', to: 'E:\\escape\\u.log' }], failed: [], pending: false }),
    ]
    let step = 0
    const server = makePanelServer({
      trashBatches: makeTrashPayload([batch]),
      handle(call) {
        if (call.method === 'POST' && call.url.endsWith('/restore')) {
          return replies[step++]()
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      assert.equal(listCalls(server).length, 0)
      for (let i = 0; i < replies.length; i += 1) {
        await openTrashAndSelect(app, 'batch-u', ['u.log'])
        const beforeLists = listCalls(server).length
        byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
        app.mounted.flush()
        restoreControl(app.tree(), 'confirm').props.onClick()
        app.mounted.flush()
        await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'unknown') && listCalls(server).length === beforeLists + 1, 'unknown outcome case ' + i)
        const text = textOf(byData(app.tree(), 'data-cleanup-trash-receipt', 'unknown'))
        assert.match(text, /结果未知|未收到有效恢复回执/)
        assert.match(text, /不会自动重试|未自动重试/)
        assert.equal(restoreCalls(server).length, i + 1)
      }
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })

  test('D5-T09 closing and reopening while in flight never resends, keeps lock until settled, ignores late receipt and unlocks afterward', async () => {
    const batch = makeTrashBatch('batch-a', '2026-12-28T02:00:00.000Z', 'E:\\work\\a', [{ path: 'a.log', size: 10 }])
    const gate1 = deferred()
    let restoreCount = 0
    const server = makePanelServer({
      trashBatches: makeTrashPayload([batch]),
      handle(call) {
        if (call.method === 'POST' && call.url.endsWith('/restore')) {
          restoreCount += 1
          if (restoreCount === 1) return gate1.promise
          return jsonResponse({
            batchId: 'batch-a',
            restored: [{ path: 'a.log', to: 'a.log' }],
            failed: [],
            pending: false,
          })
        }
        return undefined
      },
    })
    const originalFetch = globalThis.fetch
    globalThis.fetch = server.fetch
    const app = makeInteractivePanel()
    try {
      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['a.log'])
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      assert.equal(restoreCalls(server).length, 1)

      const closeButton = findElement(app.tree(), (node) => node.type === 'button' && node.props['aria-label'] === '关闭')
      assert.ok(closeButton)
      closeButton.props.onClick()
      app.mounted.flush()
      assert.equal(app.tree(), null)

      app.openWithoutSession()
      await openTrashAndSelect(app, 'batch-a', ['a.log'])
      assert.equal(listCalls(server).length, 2)
      assert.equal(restoreCalls(server).length, 1)
      assert.equal(restoreDialog(app.tree()), null)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-receipt', 'success'), null)

      const restoreBtnWhileInFlight = byData(app.tree(), 'data-cleanup-trash-restore', 'true')
      if (!restoreBtnWhileInFlight.props.disabled) {
        restoreBtnWhileInFlight.props.onClick()
        app.mounted.flush()
        const maybeConfirm = restoreControl(app.tree(), 'confirm')
        if (maybeConfirm && !maybeConfirm.props.disabled) maybeConfirm.props.onClick()
        app.mounted.flush()
      }
      assert.equal(restoreCalls(server).length, 1, 'in-flight lock prevents duplicate restore across close/reopen')

      gate1.resolve(await jsonResponse({
        batchId: 'batch-a',
        restored: [{ path: 'a.log', to: 'a.log' }],
        failed: [],
        pending: false,
      }))
      await app.mounted.settle(30)
      assert.equal(byData(app.tree(), 'data-cleanup-trash-receipt', 'success'), null, 'late receipt from closed opening must not pollute reopened panel')
      assert.equal(restoreCalls(server).length, 1)

      const restoreBtnUnlocked = byData(app.tree(), 'data-cleanup-trash-restore', 'true')
      assert.equal(restoreBtnUnlocked.props.disabled, false)
      restoreBtnUnlocked.props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success'), 'second restore after unlock')
      assert.equal(restoreCalls(server).length, 2)
    } finally {
      app.mounted.unmount()
      globalThis.fetch = originalFetch
    }
  })
})

// ---------------------------------------------------------------------------
// v0.8.2 restore selection protection (A01-E04)

const RESTORE_LIMIT_BYTES = 65536
const PATH_UNAVAILABLE_HINT = '文件路径包含无法安全显示的特殊字符，暂不支持面板恢复。\n请前往「设置 → 会话清扫 → 回收站」，\n点击「打开回收站文件夹」，\n找到对应批次，核对后手动复制文件进行恢复。'
const ITEM_LIMIT_HINT = '加入此文件将超过单次恢复请求的大小限制（64 KiB）。\n请分次选择恢复。'
const SELECT_ALL_LIMIT_HINT = '本批次文件的路径信息总量超过单次恢复请求的大小限制\n（64 KiB），请分次选择恢复。'
const SUMMARY_LIMIT_HINT = '部分文件已达到单次恢复请求限制，请分次恢复。'
const TOO_LARGE_HINT = '恢复请求内容过大，未移动或恢复任何文件。\n请减少勾选数量，分次恢复。'

function restoreBody(batchId, root, paths) {
  return { batchId, root, paths }
}

function restoreBodyBytes(batchId, root, paths) {
  return Buffer.byteLength(JSON.stringify({ batchId, root, paths }), 'utf8')
}

function asciiPathOfLength(index, length) {
  const name = 'f' + index + '.log'
  const dirLen = length - name.length - 1
  assert.ok(dirLen >= 1, 'path length leaves room for directories: ' + length)
  const segments = Math.ceil((dirLen + 1) / 41)
  const totalChars = dirLen - (segments - 1)
  const base = Math.floor(totalChars / segments)
  const extra = totalChars % segments
  const dirs = Array.from({ length: segments }, (_, i) => 'd'.repeat(base + (i < extra ? 1 : 0)))
  const result = dirs.join('/') + '/' + name
  assert.equal(result.length, length, 'constructed ASCII path has the requested length')
  assert.equal(result.split('/').every((part) => part && part !== '.' && part !== '..'), true)
  return result
}

function makePathsForBodyBytes({ batchId, root, targetBytes, count = 16 }) {
  const emptyBytes = restoreBodyBytes(batchId, root, [])
  let n = count
  let sumLengths = 0
  for (;;) {
    sumLengths = targetBytes - emptyBytes - 2 * n - (n - 1)
    if (sumLengths >= n * 24) break
    n -= 1
    assert.ok(n > 0, 'enough room to construct boundary paths')
  }
  const baseLength = Math.floor(sumLengths / n)
  const extra = sumLengths % n
  const paths = Array.from({ length: n }, (_, i) => asciiPathOfLength(i + 1, baseLength + (i < extra ? 1 : 0)))
  assert.equal(restoreBodyBytes(batchId, root, paths), targetBytes, 'boundary fixture reaches the exact request byte count')
  return paths
}

function addAsciiFillerBytes(prefix, filename, extraBytes) {
  if (extraBytes === 0) return prefix + filename
  if (extraBytes === 1) return prefix + 'a' + filename
  const k = Math.ceil(extraBytes / 41)
  const n = extraBytes - k
  assert.ok(k >= 1 && n >= k && n <= 40 * k, 'ASCII filler composition for ' + extraBytes)
  const base = Math.floor(n / k)
  const rem = n % k
  const segments = Array.from({ length: k }, (_, i) => 'a'.repeat(base + (i < rem ? 1 : 0)))
  return prefix + segments.join('/') + '/' + filename
}

function makeUtf8PathsForBodyBytes({ batchId, root, targetBytes, count = 10 }) {
  const prefixFor = (index) => '数据/😀/p' + index + '/'
  const basePaths = Array.from({ length: count }, (_, i) => prefixFor(i + 1) + 'f.log')
  const baseBytes = restoreBodyBytes(batchId, root, basePaths)
  const remaining = targetBytes - baseBytes
  assert.ok(remaining >= count * 2, 'UTF-8 boundary filler room')
  const per = Math.floor(remaining / count)
  const rem = remaining % count
  const paths = basePaths.map((_, i) => addAsciiFillerBytes(prefixFor(i + 1), 'f.log', per + (i < rem ? 1 : 0)))
  assert.equal(restoreBodyBytes(batchId, root, paths), targetBytes, 'UTF-8 boundary fixture reaches the requested bytes')
  return paths
}

function makeEscapedPathsForBodyBytes({ batchId, root, targetBytes, count = 10 }) {
  const prefixFor = (index) => 'q"' + index + '/'
  const basePaths = Array.from({ length: count }, (_, i) => prefixFor(i + 1) + 'f.log')
  const baseBytes = restoreBodyBytes(batchId, root, basePaths)
  const remaining = targetBytes - baseBytes
  assert.ok(remaining >= count * 2, 'escaped boundary filler room')
  const per = Math.floor(remaining / count)
  const rem = remaining % count
  const paths = basePaths.map((_, i) => addAsciiFillerBytes(prefixFor(i + 1), 'f.log', per + (i < rem ? 1 : 0)))
  assert.equal(restoreBodyBytes(batchId, root, paths), targetBytes, 'escaped boundary fixture reaches the requested bytes')
  return paths
}

function makeBoundaryBatch(batchId, root, paths) {
  return makeTrashBatch(batchId, '2026-12-29T03:00:00.000Z', root, paths.map((path, index) => ({ path, size: 1 + (index % 7) })))
}

function restoreEcho(call) {
  return jsonResponse({
    batchId: call.body.batchId,
    restored: call.body.paths.map((path) => ({ path, to: path })),
    failed: [],
    pending: false,
  })
}

const getRestoreCalls = (server) => server.calls.filter((call) => call.method === 'POST' && call.url.endsWith('/restore'))
const getTrashListCalls = (server) => server.calls.filter((call) => call.method === 'GET' && call.url.endsWith('/trash-batches'))

function findRestoreReceipt(tree) {
  return findElement(tree, (node) => node.props && typeof node.props['data-cleanup-trash-receipt'] === 'string')
}

function findHint(tree) {
  return findElement(tree, (node) => node.props && node.props.role === 'tooltip')
}

function hintEvent() {
  return {
    currentTarget: {
      getBoundingClientRect: () => ({ left: 12, top: 24, right: 132, bottom: 48, width: 120, height: 24 }),
    },
  }
}

function triggerHint(node, prop, extra = {}) {
  assert.ok(node, 'hint trigger node exists')
  assert.equal(typeof node.props[prop], 'function', 'hint handler ' + prop + ' exists')
  const event = { ...hintEvent(), ...extra }
  node.props[prop](event)
  return event
}

function keyEvent(key) {
  const event = {
    key,
    prevented: 0,
    stopped: 0,
    preventDefault() { event.prevented += 1 },
    stopPropagation() { event.stopped += 1 },
  }
  return event
}

async function openBatch(app, batchId) {
  const current = findElement(app.tree(), (node) => node.type === 'button' && node.props && node.props.role === 'tab' && node.props['aria-selected'] === true)
  if (!current || textOf(current) !== '回收站') app.tab('回收站')
  await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', batchId), 'batch ' + batchId + ' loaded')
  const toggle = byData(app.tree(), 'data-cleanup-trash-toggle', batchId)
  if (toggle && toggle.props['aria-expanded'] !== true) {
    toggle.props.onClick()
    app.mounted.flush()
  }
}

function toggleFileBox(app, filePath) {
  const row = byData(app.tree(), 'data-cleanup-trash-file', filePath)
  assert.ok(row, 'file row rendered')
  const box = checkboxIn(row)
  assert.ok(box, 'file checkbox rendered')
  assert.equal(box.props.disabled, false, 'file checkbox is selectable')
  box.props.onChange()
  app.mounted.flush()
}

function checkedTrashPaths(tree) {
  return findAll(tree, (node) => node.props && typeof node.props['data-cleanup-trash-file'] === 'string')
    .filter((row) => {
      const box = checkboxIn(row)
      return box && box.props.checked === true
    })
    .map((row) => row.props['data-cleanup-trash-file'])
}

function attachFocusLog(app, key, focusLog) {
  const button = byData(app.tree(), key, 'true')
  assert.ok(button, 'focus target rendered: ' + key)
  const ref = button.props.ref
  assert.ok(ref, 'focus target has a ref: ' + key)
  const node = {
    get disabled() { return byData(app.tree(), key, 'true')?.props.disabled === true },
    focus() { if (!this.disabled) focusLog.push(key) },
  }
  if (typeof ref === 'function') ref(node)
  else ref.current = node
}

test('A01 normal English and Chinese paths can be selected', async () => {
  const paths = ['out/report.txt', '中文/说明.md', 'emoji😀/图.png']
  const batch = makeTrashBatch('batch-a01', '2026-12-29T02:00:00.000Z', 'E:\\work\\a01', paths.map((path) => ({ path, size: 16 })))
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    for (const filePath of paths) {
      const row = byData(app.tree(), 'data-cleanup-trash-file', filePath)
      assert.ok(row, 'row rendered for ' + filePath)
      assert.equal(checkboxIn(row).props.disabled, false)
      toggleFileBox(app, filePath)
    }
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 3 个/)
    const entry = byData(app.tree(), 'data-cleanup-trash-restore', 'true')
    assert.equal(entry.props.disabled, false)
    entry.props.onClick()
    app.mounted.flush()
    assert.ok(restoreDialog(app.tree()), 'confirmation opens for normal paths')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A02 paths with control characters cannot be selected', async () => {
  const unsafe = 'bad\u0001/evil.txt'
  const batch = makeTrashBatch('batch-a02', '2026-12-29T02:00:00.000Z', 'E:\\work\\a02', [{ path: unsafe, size: 10 }, { path: 'ok.txt', size: 10 }])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    const row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    assert.ok(row, 'unsafe row is kept in the list')
    assert.match(textOf(row), /路径无法安全显示/)
    assert.equal(textOf(row).includes('evil.txt'), false)
    const box = checkboxIn(row)
    assert.equal(box.props.disabled, true)
    assert.equal(box.props.checked, false)
    box.props.onChange()
    app.mounted.flush()
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafe)).props.checked, false)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.disabled, true)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A03 paths with bidirectional control characters cannot be selected', async () => {
  const unsafe = 'dir\u202E/txt.exe'
  const batch = makeTrashBatch('batch-a03', '2026-12-29T02:00:00.000Z', 'E:\\work\\a03', [{ path: unsafe, size: 10 }])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    const row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    assert.ok(row)
    assert.match(textOf(row), /路径无法安全显示/)
    const box = checkboxIn(row)
    assert.equal(box.props.disabled, true)
    assert.equal(box.props.checked, false)
    box.props.onChange()
    app.mounted.flush()
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafe)).props.checked, false)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A04 hovering an unavailable file explains why and shows the manual copy guidance', async () => {
  const unsafe = 'bad\u0007/evil.txt'
  const batch = makeTrashBatch('batch-a04', '2026-12-29T02:00:00.000Z', 'E:\\work\\a04', [{ path: unsafe, size: 10 }, { path: 'ok.txt', size: 10 }])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    let row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    assert.equal(row.props.style.cursor, 'not-allowed')
    triggerHint(row, 'onMouseEnter')
    app.mounted.flush()
    const tip = findHint(app.tree())
    assert.ok(tip, 'tooltip appears on hover')
    assert.equal(textOf(tip), PATH_UNAVAILABLE_HINT)
    assert.match(textOf(tip), /设置 → 会话清扫 → 回收站/)
    assert.match(textOf(tip), /打开回收站文件夹/)
    assert.match(textOf(tip), /手动复制文件进行恢复/)
    assert.equal(textOf(tip).includes('bad'), false)
    assert.equal(textOf(tip).includes('\u0007'), false)
    assert.equal(tip.props.title, undefined)
    assert.equal(tip.props['aria-label'], undefined)
    assert.equal(row.props.title, undefined)
    assert.equal(row.props['aria-label'], undefined)
    assert.equal(tip.props.style.position, 'fixed')
    assert.ok(Number(tip.props.style.zIndex) >= 1000)
    assert.match(tip.props.style.background, /var\(--dsw-/)
    assert.deepEqual(collectStyleViolations(tip), [])
    triggerHint(row, 'onMouseLeave')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A05 keyboard focus opens the same hint and blur or Escape closes it without stealing the restore dialog', async () => {
  const unsafe = 'bad\u0002/evil.txt'
  const batch = makeTrashBatch('batch-a05', '2026-12-29T02:00:00.000Z', 'E:\\work\\a05', [{ path: unsafe, size: 10 }, { path: 'safe.txt', size: 10 }])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    const row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(row, 'onFocus')
    app.mounted.flush()
    let tip = findHint(app.tree())
    assert.ok(tip, 'tooltip appears on keyboard focus')
    assert.equal(textOf(tip), PATH_UNAVAILABLE_HINT)
    triggerHint(row, 'onBlur')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    triggerHint(row, 'onFocus')
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    const esc = keyEvent('Escape')
    row.props.onKeyDown(esc)
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    assert.equal(esc.prevented, 1)
    assert.equal(esc.stopped, 1)

    triggerHint(row, 'onFocus')
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    toggleFileBox(app, 'safe.txt')
    byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
    app.mounted.flush()
    assert.ok(restoreDialog(app.tree()))
    assert.equal(findHint(app.tree()), null, 'opening the confirmation dismisses the hint')
    const dialogEsc = keyEvent('Escape')
    restoreDialog(app.tree()).props.onKeyDown(dialogEsc)
    app.mounted.flush()
    assert.equal(restoreDialog(app.tree()), null)
    assert.ok(byData(app.tree(), 'data-cleanup-trash-view', 'true'), 'panel remains open after closing the confirmation')
    assert.equal(getRestoreCalls(server).length, 0)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A06 select-all in a mixed batch only selects displayable files and reports the excluded count', async () => {
  const files = [
    { path: 'out/a.txt', size: 10 },
    { path: 'bad\u0003/b.txt', size: 20 },
    { path: 'out/c.txt', size: 30 },
    { path: 'bad\u202D/d.txt', size: 40 },
  ]
  const batch = makeTrashBatch('batch-a06', '2026-12-29T02:00:00.000Z', 'E:\\work\\a06', files)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    byData(app.tree(), 'data-cleanup-trash-select-batch', batch.batchId).props.onChange()
    app.mounted.flush()
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'out/a.txt')).props.checked, true)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'out/c.txt')).props.checked, true)
    for (const unsafePath of ['bad\u0003/b.txt', 'bad\u202D/d.txt']) {
      const box = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafePath))
      assert.equal(box.props.checked, false)
      assert.equal(box.props.disabled, true)
    }
    const selectAll = byData(app.tree(), 'data-cleanup-trash-select-batch', batch.batchId)
    assert.equal(selectAll.props.checked, true)
    assert.equal(selectAll.props.disabled, false)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 2 个/)
    const excluded = byData(app.tree(), 'data-cleanup-trash-excluded', batch.batchId)
    assert.ok(excluded)
    assert.equal(textOf(excluded), '已排除 2 个路径无法安全显示的文件。')

    selectAll.props.onChange()
    app.mounted.flush()
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'out/a.txt')).props.checked, false)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', 'out/c.txt')).props.checked, false)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-select-batch', batch.batchId).props.checked, false)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-excluded', batch.batchId), null)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A07 a batch with no displayable files disables select-all and cannot open a restore', async () => {
  const files = [{ path: 'bad\u0004/a.txt', size: 10 }, { path: 'bad\u202E/b.txt', size: 20 }]
  const batch = makeTrashBatch('batch-a07', '2026-12-29T02:00:00.000Z', 'E:\\work\\a07', files)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    const selectAll = byData(app.tree(), 'data-cleanup-trash-select-batch', batch.batchId)
    assert.equal(selectAll.props.disabled, true)
    assert.equal(selectAll.props.checked, false)
    for (const file of files) {
      const box = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', file.path))
      assert.equal(box.props.disabled, true)
      assert.equal(box.props.checked, false)
      box.props.onChange()
    }
    selectAll.props.onChange()
    app.mounted.flush()
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
    const restore = byData(app.tree(), 'data-cleanup-trash-restore', 'true')
    assert.equal(restore.props.disabled, true)
    if (typeof restore.props.onClick === 'function') restore.props.onClick()
    app.mounted.flush()
    assert.equal(restoreDialog(app.tree()), null)
    assert.equal(getRestoreCalls(server).length, 0)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('A08 calling disabled item callbacks directly never selects or submits an unsafe path', async () => {
  const unsafe = 'bad\u0005/evil.txt'
  const batch = makeTrashBatch('batch-a08', '2026-12-29T02:00:00.000Z', 'E:\\work\\a08', [{ path: unsafe, size: 10 }, { path: 'safe.txt', size: 10 }])
  const server = makePanelServer({
    trashBatches: makeTrashPayload([batch]),
    handle(call) {
      if (call.method === 'POST' && call.url.endsWith('/restore')) return restoreEcho(call)
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    const unsafeBox = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafe))
    assert.equal(unsafeBox.props.disabled, true)
    unsafeBox.props.onChange()
    app.mounted.flush()
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafe)).props.checked, false)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.disabled, true)

    toggleFileBox(app, 'safe.txt')
    byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
    app.mounted.flush()
    assert.match(textOf(restoreControl(app.tree(), 'summary')), /1 个文件/)
    restoreControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success'), 'safe restore receipt')
    const calls = getRestoreCalls(server)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].body.paths, ['safe.txt'])
    assert.equal(calls[0].body.paths.includes(unsafe), false)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

async function exerciseAllowedBoundary({ batchId, root, targetBytes, count }) {
  const paths = makePathsForBodyBytes({ batchId, root, targetBytes, count })
  const expectedBody = restoreBody(batchId, root, paths)
  assert.equal(Buffer.byteLength(JSON.stringify(expectedBody), 'utf8'), targetBytes)
  const batch = makeBoundaryBatch(batchId, root, paths)
  const server = makePanelServer({
    trashBatches: makeTrashPayload([batch]),
    handle(call) {
      if (call.method === 'POST' && call.url.endsWith('/restore')) return restoreEcho(call)
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    byData(app.tree(), 'data-cleanup-trash-select-batch', batchId).props.onChange()
    app.mounted.flush()
    const selectAll = byData(app.tree(), 'data-cleanup-trash-select-batch', batchId)
    assert.equal(selectAll.props.checked, true)
    for (const filePath of paths) {
      const box = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', filePath))
      assert.equal(box.props.checked, true)
      assert.equal(box.props.disabled, false)
    }
    const entry = byData(app.tree(), 'data-cleanup-trash-restore', 'true')
    assert.equal(entry.props.disabled, false)
    entry.props.onClick()
    app.mounted.flush()
    assert.ok(restoreDialog(app.tree()))
    restoreControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success'), 'boundary restore success')
    const calls = getRestoreCalls(server)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].body, expectedBody)
    assert.equal(Buffer.byteLength(calls[0].options.body, 'utf8'), targetBytes)
    assert.equal(calls[0].options.body, JSON.stringify(expectedBody))
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
}

async function exerciseOverLimitBatch({ batchId, root, paths, label }) {
  const batch = makeBoundaryBatch(batchId, root, paths)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const selectAll = byData(app.tree(), 'data-cleanup-trash-select-batch', batchId)
    assert.equal(selectAll.props.disabled, true, label + ': select-all is disabled over the limit')
    assert.equal(selectAll.props.checked, false)
    for (let i = 0; i < paths.length - 1; i += 1) toggleFileBox(app, paths[i])
    const lastPath = paths[paths.length - 1]
    const row = byData(app.tree(), 'data-cleanup-trash-file', lastPath)
    const lastBox = checkboxIn(row)
    assert.equal(lastBox.props.disabled, true, label + ': the remaining file is disabled')
    assert.equal(lastBox.props.checked, false)
    lastBox.props.onChange()
    app.mounted.flush()
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', lastPath)).props.checked, false)
    assert.equal(checkedTrashPaths(app.tree()).length, paths.length - 1)
    const selected = checkedTrashPaths(app.tree())
    assert.ok(restoreBodyBytes(batchId, root, selected) <= RESTORE_LIMIT_BYTES)
    byData(app.tree(), 'data-cleanup-trash-select-batch', batchId).props.onChange()
    app.mounted.flush()
    assert.equal(checkedTrashPaths(app.tree()).length, paths.length - 1, label + ': direct select-all keeps the valid selection')
    assert.equal(getRestoreCalls(server).length, 0)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
}

test('B01 a 65535-byte request body is allowed', async () => {
  await exerciseAllowedBoundary({ batchId: 'batch-b01', root: 'E:\\work\\b01', targetBytes: 65535, count: 16 })
})

test('B02 a 65536-byte request body is allowed to be selected and submitted', async () => {
  await exerciseAllowedBoundary({ batchId: 'batch-b02', root: 'E:\\work\\b02', targetBytes: 65536, count: 16 })
})

test('B03 a 65537-byte request body is rejected when adding the last file', async () => {
  const batchId = 'batch-b03'
  const root = 'E:\\work\\b03'
  const paths = makePathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 16 })
  assert.equal(restoreBodyBytes(batchId, root, paths), 65537)
  await exerciseOverLimitBatch({ batchId, root, paths, label: 'B03' })
})

test('B04 Chinese and Emoji are counted by actual UTF-8 bytes', async () => {
  const batchId = 'batch-b04'
  const root = 'E:\\work\\b04'
  const paths = makeUtf8PathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 10 })
  const bodyText = JSON.stringify(restoreBody(batchId, root, paths))
  assert.equal(Buffer.byteLength(bodyText, 'utf8'), 65537)
  assert.ok(bodyText.length < RESTORE_LIMIT_BYTES, 'JS string length alone would wrongly allow this selection')
  await exerciseOverLimitBatch({ batchId, root, paths, label: 'B04' })
})

test('B05 legal JSON escapes count their extra overhead', async () => {
  const batchId = 'batch-b05'
  const root = 'E:\\work\\b05'
  const paths = makeEscapedPathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 10 })
  assert.equal(restoreBodyBytes(batchId, root, paths), 65537)
  assert.ok(paths.every((filePath) => filePath.includes('"')))
  assert.ok(65537 - paths.length < RESTORE_LIMIT_BYTES, 'ignoring escape overhead would wrongly look under the limit')
  await exerciseOverLimitBatch({ batchId, root, paths, label: 'B05' })
})

test('B06 workspace path and batch id length changes are counted in the request bytes', async () => {
  const batchId = 'batch-b06-' + 'b'.repeat(260)
  const root = 'E:\\work\\' + 'r'.repeat(520)
  const paths = makePathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 20 })
  assert.equal(restoreBodyBytes(batchId, root, paths), 65537)
  assert.ok(restoreBodyBytes('b06', 'E:\\w', paths) < RESTORE_LIMIT_BYTES, 'short metadata would fit the same paths')
  await exerciseOverLimitBatch({ batchId, root, paths, label: 'B06' })
})

test('B07 comma separators between paths are counted accurately', async () => {
  const batchId = 'batch-b07'
  const root = 'E:\\work\\b07'
  const paths = makePathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 16 })
  assert.equal(restoreBodyBytes(batchId, root, paths), 65537)
  assert.ok(65537 - (paths.length - 1) < RESTORE_LIMIT_BYTES, 'omitting comma overhead would wrongly look under the limit')
  await exerciseOverLimitBatch({ batchId, root, paths, label: 'B07' })
})

test('C01 a long path is disabled once it would exceed the limit while a short path still fits', async () => {
  const batchId = 'batch-c01'
  const root = 'E:\\work\\c01'
  const fillers = makePathsForBodyBytes({ batchId, root, targetBytes: 65000, count: 12 })
  const longPath = asciiPathOfLength(13, 600)
  const shortPath = asciiPathOfLength(14, 20)
  assert.ok(restoreBodyBytes(batchId, root, [...fillers, longPath]) > RESTORE_LIMIT_BYTES)
  assert.ok(restoreBodyBytes(batchId, root, [...fillers, shortPath]) <= RESTORE_LIMIT_BYTES)
  const batch = makeBoundaryBatch(batchId, root, [...fillers, longPath, shortPath])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    for (const filler of fillers) toggleFileBox(app, filler)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), new RegExp('已选 ' + fillers.length + ' 个'))
    const longBox = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', longPath))
    const shortBox = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', shortPath))
    assert.equal(longBox.props.disabled, true)
    assert.equal(shortBox.props.disabled, false)
    toggleFileBox(app, shortPath)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', shortPath)).props.checked, true)
    const selected = checkedTrashPaths(app.tree())
    assert.ok(restoreBodyBytes(batchId, root, selected) <= RESTORE_LIMIT_BYTES)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C02 when no capacity remains every remaining unselected file is disabled', async () => {
  const batchId = 'batch-c02'
  const root = 'E:\\work\\c02'
  const fillers = makePathsForBodyBytes({ batchId, root, targetBytes: RESTORE_LIMIT_BYTES, count: 12 })
  const extra1 = asciiPathOfLength(13, 20)
  const extra2 = asciiPathOfLength(14, 24)
  const batch = makeBoundaryBatch(batchId, root, [...fillers, extra1, extra2])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    for (const filler of fillers) toggleFileBox(app, filler)
    assert.equal(restoreBodyBytes(batchId, root, checkedTrashPaths(app.tree())), RESTORE_LIMIT_BYTES)
    for (const extra of [extra1, extra2]) {
      const box = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', extra))
      assert.equal(box.props.disabled, true)
      assert.equal(box.props.checked, false)
      box.props.onChange()
      app.mounted.flush()
      assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', extra)).props.checked, false)
    }
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), new RegExp('已选 ' + fillers.length + ' 个'))
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C03 selected files always remain removable even at the size limit', async () => {
  const batchId = 'batch-c03'
  const root = 'E:\\work\\c03'
  const fillers = makePathsForBodyBytes({ batchId, root, targetBytes: RESTORE_LIMIT_BYTES, count: 12 })
  const extra = asciiPathOfLength(13, 20)
  const batch = makeBoundaryBatch(batchId, root, [...fillers, extra])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    for (const filler of fillers) toggleFileBox(app, filler)
    const selectedBefore = checkedTrashPaths(app.tree())
    assert.equal(selectedBefore.length, fillers.length)
    for (const filler of fillers) {
      const box = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', filler))
      assert.equal(box.props.checked, true)
      assert.equal(box.props.disabled, false)
    }
    toggleFileBox(app, fillers[0])
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', fillers[0])).props.checked, false)
    assert.equal(checkedTrashPaths(app.tree()).length, fillers.length - 1)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C04 deselecting a file immediately recalculates and re-enables files that fit again', async () => {
  const batchId = 'batch-c04'
  const root = 'E:\\work\\c04'
  const a = asciiPathOfLength(1, 15000)
  const b = asciiPathOfLength(2, 40000)
  const c = asciiPathOfLength(3, 15000)
  assert.ok(restoreBodyBytes(batchId, root, [a, b]) <= RESTORE_LIMIT_BYTES)
  assert.ok(restoreBodyBytes(batchId, root, [a, b, c]) > RESTORE_LIMIT_BYTES)
  assert.ok(restoreBodyBytes(batchId, root, [a, c]) <= RESTORE_LIMIT_BYTES)
  const batch = makeBoundaryBatch(batchId, root, [a, b, c])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    toggleFileBox(app, a)
    toggleFileBox(app, b)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', c)).props.disabled, true)
    toggleFileBox(app, b)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', c)).props.disabled, false)
    toggleFileBox(app, c)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', c)).props.checked, true)
    assert.ok(restoreBodyBytes(batchId, root, checkedTrashPaths(app.tree())) <= RESTORE_LIMIT_BYTES)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C05 over-limit select-all is disabled while individual files remain selectable', async () => {
  const batchId = 'batch-c05'
  const root = 'E:\\work\\c05'
  const paths = makePathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 12 })
  const batch = makeBoundaryBatch(batchId, root, paths)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const selectAll = byData(app.tree(), 'data-cleanup-trash-select-batch', batchId)
    assert.equal(selectAll.props.disabled, true)
    toggleFileBox(app, paths[0])
    toggleFileBox(app, paths[1])
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', paths[0])).props.checked, true)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', paths[1])).props.checked, true)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 2 个/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C06 select-all excludes unsafe paths before checking the size limit', async () => {
  const batchId = 'batch-c06'
  const root = 'E:\\work\\c06'
  const safePaths = makePathsForBodyBytes({ batchId, root, targetBytes: RESTORE_LIMIT_BYTES, count: 12 })
  const unsafePath = 'bad/\u0001/' + 'x'.repeat(200)
  assert.ok(restoreBodyBytes(batchId, root, [...safePaths, unsafePath]) > RESTORE_LIMIT_BYTES)
  const batch = makeBoundaryBatch(batchId, root, [...safePaths, unsafePath])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const selectAll = byData(app.tree(), 'data-cleanup-trash-select-batch', batchId)
    assert.equal(selectAll.props.disabled, false)
    selectAll.props.onChange()
    app.mounted.flush()
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafePath)).props.checked, false)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafePath)).props.disabled, true)
    for (const filePath of safePaths) {
      assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', filePath)).props.checked, true)
    }
    assert.equal(byData(app.tree(), 'data-cleanup-trash-select-batch', batchId).props.checked, true)
    assert.equal(textOf(byData(app.tree(), 'data-cleanup-trash-excluded', batchId)), '已排除 1 个路径无法安全显示的文件。')
    assert.equal(restoreBodyBytes(batchId, root, checkedTrashPaths(app.tree())), RESTORE_LIMIT_BYTES)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C07 rapid consecutive actions and stale callbacks can never push the selection over the limit', async () => {
  const batchId = 'batch-c07'
  const root = 'E:\\work\\c07'
  const a = asciiPathOfLength(1, 22000)
  const b = asciiPathOfLength(2, 22000)
  const c = asciiPathOfLength(3, 22000)
  assert.ok(restoreBodyBytes(batchId, root, [a, b]) <= RESTORE_LIMIT_BYTES)
  assert.ok(restoreBodyBytes(batchId, root, [a, b, c]) > RESTORE_LIMIT_BYTES)
  const batch = makeBoundaryBatch(batchId, root, [a, b, c])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const handlerA = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', a)).props.onChange
    const handlerB = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', b)).props.onChange
    const handlerC = checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', c)).props.onChange
    handlerA()
    handlerB()
    handlerC()
    handlerC()
    app.mounted.flush()
    const selected = checkedTrashPaths(app.tree())
    assert.deepEqual(selected, [a, b])
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', c)).props.checked, false)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', c)).props.disabled, true)
    assert.ok(restoreBodyBytes(batchId, root, selected) <= RESTORE_LIMIT_BYTES)
    handlerC()
    app.mounted.flush()
    assert.deepEqual(checkedTrashPaths(app.tree()), [a, b])
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C08 cross-batch disabling is reported as cross-batch rather than a capacity limit', async () => {
  const batchA = makeTrashBatch('batch-c08-a', '2026-12-29T03:00:00.000Z', 'E:\\work\\c08a', [{ path: 'a.txt', size: 10 }])
  const long1 = asciiPathOfLength(1, 40000)
  const long2 = asciiPathOfLength(2, 40000)
  const batchB = makeTrashBatch('batch-c08-b', '2026-12-29T02:00:00.000Z', 'E:\\work\\c08b', [{ path: long1, size: 10 }, { path: long2, size: 10 }])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batchA, batchB]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchA.batchId)
    byData(app.tree(), 'data-cleanup-trash-toggle', batchB.batchId).props.onClick()
    app.mounted.flush()
    toggleFileBox(app, 'a.txt')
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null)
    const rowB = byData(app.tree(), 'data-cleanup-trash-file', long1)
    assert.ok(rowB)
    const boxB = checkboxIn(rowB)
    assert.equal(boxB.props.disabled, true)
    triggerHint(rowB, 'onMouseEnter')
    app.mounted.flush()
    let tip = findHint(app.tree())
    assert.ok(tip, 'cross-batch disabled row has a distinct hint')
    assert.match(textOf(tip), /其他批次|先取消/)
    assert.doesNotMatch(textOf(tip), /64 KiB|大小限制|分次选择恢复|分次恢复/)
    triggerHint(rowB, 'onMouseLeave')
    app.mounted.flush()
    const wrapB = byData(app.tree(), 'data-cleanup-trash-select-wrap', batchB.batchId)
    assert.ok(wrapB, 'select-all wrapper exists for other batches')
    assert.equal(byData(app.tree(), 'data-cleanup-trash-select-batch', batchB.batchId).props.disabled, true)
    triggerHint(wrapB, 'onMouseEnter')
    app.mounted.flush()
    tip = findHint(app.tree())
    assert.ok(tip)
    assert.match(textOf(tip), /其他批次|先取消/)
    assert.doesNotMatch(textOf(tip), /64 KiB|大小限制|分次选择恢复|分次恢复/)
    assert.equal(findAll(app.tree(), (node) => node.props && node.props['data-cleanup-trash-limit-hint'] === 'true').length, 0)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('C09 clearing, refreshing and reopening the panel leave no residual limits or hints', async () => {
  const batchId = 'batch-c09'
  const root = 'E:\\work\\c09'
  const empty = restoreBodyBytes(batchId, root, [])
  const longPath = asciiPathOfLength(1, 65530 - empty - 2)
  const shortPath = asciiPathOfLength(2, 20)
  assert.equal(restoreBodyBytes(batchId, root, [longPath]), 65530)
  assert.ok(restoreBodyBytes(batchId, root, [longPath, shortPath]) > RESTORE_LIMIT_BYTES)
  const batch = makeBoundaryBatch(batchId, root, [longPath, shortPath])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    toggleFileBox(app, longPath)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', shortPath)).props.disabled, true)
    assert.equal(textOf(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true')), SUMMARY_LIMIT_HINT)
    triggerHint(byData(app.tree(), 'data-cleanup-trash-file', shortPath), 'onMouseEnter')
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    byData(app.tree(), 'data-cleanup-trash-clear', 'true').props.onClick()
    app.mounted.flush()
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', shortPath)).props.disabled, false)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null)
    assert.equal(findHint(app.tree()), null)

    toggleFileBox(app, longPath)
    assert.ok(findHint(app.tree()) === null)
    triggerHint(byData(app.tree(), 'data-cleanup-trash-file', shortPath), 'onMouseEnter')
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    byData(app.tree(), 'data-cleanup-trash-refresh', 'true').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-batch', batchId) && getTrashListCalls(server).length === 2, 'refreshed batch')
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', shortPath)).props.disabled, false)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null)
    assert.equal(findHint(app.tree()), null)

    toggleFileBox(app, longPath)
    assert.ok(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'))
    app.emitWindow('keydown', { key: 'Escape' })
    assert.equal(app.tree(), null)
    app.openWithoutSession()
    await openBatch(app, batchId)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', shortPath)).props.disabled, false)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null)
    assert.equal(findHint(app.tree()), null)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

function nearLimitFixture(batchId) {
  const root = 'E:\\work\\' + batchId
  const empty = restoreBodyBytes(batchId, root, [])
  const longPath = asciiPathOfLength(1, 65530 - empty - 2)
  const shortPath = asciiPathOfLength(2, 20)
  assert.equal(restoreBodyBytes(batchId, root, [longPath]), 65530)
  assert.ok(restoreBodyBytes(batchId, root, [longPath, shortPath]) > RESTORE_LIMIT_BYTES)
  return { root, longPath, shortPath }
}

test('D01 hovering or focusing a capacity-blocked file shows the single-item limit hint', async () => {
  const batchId = 'batch-d01'
  const { root, longPath, shortPath } = nearLimitFixture(batchId)
  const batch = makeBoundaryBatch(batchId, root, [longPath, shortPath])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    toggleFileBox(app, longPath)
    let row = byData(app.tree(), 'data-cleanup-trash-file', shortPath)
    assert.equal(checkboxIn(row).props.disabled, true)
    assert.equal(row.props.style.cursor, 'not-allowed')
    triggerHint(row, 'onMouseEnter')
    app.mounted.flush()
    let tip = findHint(app.tree())
    assert.ok(tip)
    assert.equal(textOf(tip), ITEM_LIMIT_HINT)
    assert.equal(tip.props.style.position, 'fixed')
    assert.deepEqual(collectStyleViolations(tip), [])
    triggerHint(row, 'onMouseLeave')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    triggerHint(row, 'onFocus')
    app.mounted.flush()
    tip = findHint(app.tree())
    assert.ok(tip)
    assert.equal(textOf(tip), ITEM_LIMIT_HINT)
    triggerHint(row, 'onBlur')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    triggerHint(row, 'onFocus')
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    const esc = keyEvent('Escape')
    row.props.onKeyDown(esc)
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    assert.equal(esc.prevented, 1)
    assert.equal(esc.stopped, 1)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('D02 hovering or focusing an over-limit select-all shows the full-batch limit hint', async () => {
  const batchId = 'batch-d02'
  const root = 'E:\\work\\d02'
  const paths = makePathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 12 })
  const batch = makeBoundaryBatch(batchId, root, paths)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const box = byData(app.tree(), 'data-cleanup-trash-select-batch', batchId)
    assert.equal(box.props.disabled, true)
    assert.equal(box.props.checked, false)
    const wrap = byData(app.tree(), 'data-cleanup-trash-select-wrap', batchId)
    assert.ok(wrap, 'disabled select-all is wrapped by an interactive hint container')
    assert.equal(wrap.props.style.cursor, 'not-allowed')
    triggerHint(wrap, 'onMouseEnter')
    app.mounted.flush()
    let tip = findHint(app.tree())
    assert.ok(tip)
    assert.equal(textOf(tip), SELECT_ALL_LIMIT_HINT)
    assert.equal(tip.props.style.position, 'fixed')
    assert.deepEqual(collectStyleViolations(tip), [])
    triggerHint(wrap, 'onMouseLeave')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    triggerHint(wrap, 'onFocus')
    app.mounted.flush()
    tip = findHint(app.tree())
    assert.ok(tip)
    assert.equal(textOf(tip), SELECT_ALL_LIMIT_HINT)
    triggerHint(wrap, 'onBlur')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    triggerHint(wrap, 'onFocus')
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    const esc = keyEvent('Escape')
    wrap.props.onKeyDown(esc)
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    assert.equal(esc.prevented, 1)
    assert.equal(esc.stopped, 1)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('D03 the summary shows a limit hint only when the current selection blocks a displayable file', async () => {
  const batchId = 'batch-d03'
  const root = 'E:\\work\\d03'
  const a = asciiPathOfLength(1, 38000)
  const b = asciiPathOfLength(2, 38000)
  const c = asciiPathOfLength(3, 10)
  const unsafe = 'bad/\u0006/u.txt'
  assert.ok(restoreBodyBytes(batchId, root, [a, c]) <= RESTORE_LIMIT_BYTES)
  assert.ok(restoreBodyBytes(batchId, root, [b, c]) <= RESTORE_LIMIT_BYTES)
  assert.ok(restoreBodyBytes(batchId, root, [a, b, c]) > RESTORE_LIMIT_BYTES)
  const batch = makeBoundaryBatch(batchId, root, [a, b, c, unsafe])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null, 'no hint before selection')
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', unsafe)).props.disabled, true)
    toggleFileBox(app, c)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 1 个/)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', a)).props.disabled, false)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', b)).props.disabled, false)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-select-batch', batchId).props.disabled, true)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null, 'unsafe path or select-all-only limit must not show the hint')
    toggleFileBox(app, a)
    const hint = byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true')
    assert.ok(hint, 'blocking a displayable file shows the summary hint')
    assert.equal(textOf(hint), SUMMARY_LIMIT_HINT)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 2 个/)
    assert.ok(byData(app.tree(), 'data-cleanup-trash-restore', 'true'))
    assert.ok(byData(app.tree(), 'data-cleanup-trash-clear', 'true'))
    const unsafeRow = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(unsafeRow, 'onMouseEnter')
    app.mounted.flush()
    const tip = findHint(app.tree())
    assert.ok(tip)
    assert.equal(textOf(tip), PATH_UNAVAILABLE_HINT)
    assert.doesNotMatch(textOf(tip), /64 KiB|大小限制|分次恢复/)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('D04 the summary hint disappears as soon as deselecting frees enough capacity', async () => {
  const batchId = 'batch-d04'
  const root = 'E:\\work\\d04'
  const a = asciiPathOfLength(1, 38000)
  const b = asciiPathOfLength(2, 38000)
  const c = asciiPathOfLength(3, 10)
  const batch = makeBoundaryBatch(batchId, root, [a, b, c])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    toggleFileBox(app, a)
    assert.ok(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'))
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', b)).props.disabled, true)
    toggleFileBox(app, a)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', b)).props.disabled, false)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个/)
    toggleFileBox(app, c)
    assert.equal(byData(app.tree(), 'data-cleanup-trash-limit-hint', 'true'), null)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', a)).props.disabled, false)
    assert.equal(checkboxIn(byData(app.tree(), 'data-cleanup-trash-file', b)).props.disabled, false)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('E01 a normal submit sends exactly the confirmed paths and stays within 65536 bytes', async () => {
  const paths = ['out/a.txt', '中文/文件.log', 'emoji😀/x.txt']
  const batch = makeTrashBatch('batch-e01', '2026-12-29T03:00:00.000Z', 'E:\\work\\e01', paths.map((path) => ({ path, size: 12 })))
  const server = makePanelServer({
    trashBatches: makeTrashPayload([batch]),
    handle(call) {
      if (call.method === 'POST' && call.url.endsWith('/restore')) return restoreEcho(call)
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    for (const filePath of paths) toggleFileBox(app, filePath)
    byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
    app.mounted.flush()
    const dialog = restoreDialog(app.tree())
    assert.ok(dialog)
    assert.match(textOf(restoreControl(app.tree(), 'summary')), /3 个文件/)
    restoreControl(app.tree(), 'confirm').props.onClick()
    app.mounted.flush()
    await app.mounted.waitFor((tree) => byData(tree, 'data-cleanup-trash-receipt', 'success'), 'normal restore success')
    const calls = getRestoreCalls(server)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].body, { batchId: batch.batchId, root: batch.root, paths })
    const sentBytes = Buffer.byteLength(calls[0].options.body, 'utf8')
    assert.equal(sentBytes, restoreBodyBytes(batch.batchId, batch.root, paths))
    assert.ok(sentBytes <= RESTORE_LIMIT_BYTES)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('E02 an expired or over-limit confirmation snapshot cannot send a restore request', async () => {
  const batch = makeTrashBatch('batch-e02', '2026-12-29T03:00:00.000Z', 'E:\\work\\e02', [{ path: 'a.txt', size: 10 }, { path: 'b.txt', size: 10 }])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    toggleFileBox(app, 'a.txt')
    byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
    app.mounted.flush()
    const staleConfirm = restoreControl(app.tree(), 'confirm').props.onClick
    toggleFileBox(app, 'b.txt')
    assert.equal(restoreDialog(app.tree()), null)
    assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-notice', 'true')), /已变化|已失效/)
    staleConfirm()
    await tick(25)
    assert.equal(getRestoreCalls(server).length, 0, 'stale confirmation never sends')

    const validate = app.factory.__test.validateRestoreSubmission
    assert.equal(typeof validate, 'function', 'restore submission validation is exported for snapshot checks')
    const batchId = 'batch-e02-limit'
    const root = 'E:\\work\\e02-limit'
    const overPaths = makePathsForBodyBytes({ batchId, root, targetBytes: 65537, count: 8 })
    const overFiles = overPaths.map((path) => ({ path, size: 1 }))
    const overRequest = { batchId, root, paths: overPaths }
    const overResult = validate({
      selectionBatchId: batchId,
      selectionPaths: overPaths,
      batchId,
      root,
      batchFiles: overFiles,
      request: overRequest,
      snapshot: overRequest,
    })
    assert.equal(overResult.ok, false)
    assert.equal(overResult.reason, 'too-large')
    assert.equal(overResult.bytes, 65537)

    const allowedPaths = makePathsForBodyBytes({ batchId, root, targetBytes: 65536, count: 8 })
    const allowedFiles = allowedPaths.map((path) => ({ path, size: 1 }))
    const allowedRequest = { batchId, root, paths: allowedPaths }
    const allowedResult = validate({
      selectionBatchId: batchId,
      selectionPaths: allowedPaths,
      batchId,
      root,
      batchFiles: allowedFiles,
      request: allowedRequest,
      snapshot: allowedRequest,
    })
    assert.equal(allowedResult.ok, true)
    assert.equal(allowedResult.bytes, 65536)

    const unsafePath = 'bad\u0001/x.txt'
    const unsafeResult = validate({
      selectionBatchId: batchId,
      selectionPaths: [unsafePath],
      batchId,
      root,
      batchFiles: [{ path: unsafePath, size: 1 }],
      request: { batchId, root, paths: [unsafePath] },
      snapshot: { batchId, root, paths: [unsafePath] },
    })
    assert.equal(unsafeResult.ok, false)
    assert.equal(unsafeResult.reason, 'path-unavailable')

    const mismatchResult = validate({
      selectionBatchId: batchId,
      selectionPaths: allowedPaths,
      batchId,
      root,
      batchFiles: allowedFiles,
      request: allowedRequest,
      snapshot: { batchId, root, paths: allowedPaths.slice(0, -1) },
    })
    assert.equal(mismatchResult.ok, false)
    assert.equal(mismatchResult.reason, 'snapshot-mismatch')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('E03 HTTP 413 is an explicit rejection that clears selection, refreshes once, never retries and releases the lock', async () => {
  const originalFetch = globalThis.fetch
  try {
    for (const refreshFails of [false, true]) {
      const batch = makeTrashBatch('batch-e03', '2026-12-29T03:00:00.000Z', 'E:\\work\\e03', [{ path: 'a.log', size: 10 }])
      let listAttempt = 0
      const server = makePanelServer({
        trashBatches: makeTrashPayload([batch]),
        handle(call) {
          if (call.method === 'POST' && call.url.endsWith('/restore')) {
            return Promise.resolve({ ok: false, status: 413, json: async () => ({ error: 'body too large' }) })
          }
          if (call.method === 'GET' && call.url.endsWith('/trash-batches')) {
            listAttempt += 1
            if (refreshFails && listAttempt >= 2) {
              return Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'permission denied' }) })
            }
          }
          return undefined
        },
      })
      globalThis.fetch = server.fetch
      const app = makeInteractivePanel()
      const focusLog = []
      try {
        app.openWithoutSession()
        await openBatch(app, batch.batchId)
        attachFocusLog(app, 'data-cleanup-trash-refresh', focusLog)
        toggleFileBox(app, 'a.log')
        byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
        app.mounted.flush()
        restoreControl(app.tree(), 'confirm').props.onClick()
        app.mounted.flush()
        await app.mounted.waitFor((tree) => findRestoreReceipt(tree) && getTrashListCalls(server).length === 2, '413 receipt and one refresh')
        await tick(30)
        const receipt = findRestoreReceipt(app.tree())
        assert.ok(receipt)
        assert.equal(receipt.props['data-cleanup-trash-receipt'], 'rejected')
        assert.equal(textOf(receipt), TOO_LARGE_HINT)
        assert.match(textOf(receipt), /恢复请求内容过大/)
        assert.match(textOf(receipt), /未移动或恢复任何文件/)
        assert.match(textOf(receipt), /请减少勾选数量，分次恢复/)
        assert.doesNotMatch(textOf(receipt), /结果未知|未收到有效恢复回执|待核实|核对工作区和回收站|请先核对/)
        assert.equal(getRestoreCalls(server).length, 1)
        assert.equal(getTrashListCalls(server).length, 2)
        assert.equal(restoreDialog(app.tree()), null)
        assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)
        if (refreshFails) {
          assert.ok(byData(app.tree(), 'data-cleanup-trash-refresh-warning', 'true'), 'refresh failure keeps the receipt and shows the warning')
          assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-refresh-warning', 'true')), /刷新回收站列表失败/)
        } else {
          assert.equal(byData(app.tree(), 'data-cleanup-trash-refresh-warning', 'true'), null)
        }
        assert.equal(focusLog.at(-1), 'data-cleanup-trash-refresh')
        assert.notEqual(byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.disabled, false)
        await tick(40)
        assert.equal(getRestoreCalls(server).length, 1, 'HTTP 413 never auto-retries')
      } finally {
        app.mounted.unmount()
      }
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('E04 HTTP 400 and 409 stay preflight rejections while 500, network and invalid 200 stay unknown', async () => {
  const batch = makeTrashBatch('batch-e04', '2026-12-29T03:00:00.000Z', 'E:\\work\\e04', [{ path: 'e.log', size: 10 }])
  const cases = [
    {
      label: '400',
      state: 'rejected',
      patterns: [/不在该回收站批次中/, /未移动或恢复任何文件/],
      reply: () => Promise.resolve({ ok: false, status: 400, json: async () => ({ error: 'selected path is not in this trash batch' }) }),
    },
    {
      label: '409',
      state: 'rejected',
      patterns: [/回收站批次内容已发生变化/, /未移动或恢复任何文件/],
      reply: () => Promise.resolve({ ok: false, status: 409, json: async () => ({ error: 'trash batch changed' }) }),
    },
    {
      label: '500',
      state: 'unknown',
      patterns: [/结果未知|未收到有效恢复回执/, /不会自动重试|未自动重试/],
      reply: () => Promise.resolve({ ok: false, status: 500, json: async () => ({ error: 'operation failed' }) }),
    },
    {
      label: 'network',
      state: 'unknown',
      patterns: [/结果未知|未收到有效恢复回执/, /不会自动重试|未自动重试/],
      reply: () => Promise.reject(new Error('network down')),
    },
    {
      label: 'invalid-200',
      state: 'unknown',
      patterns: [/结果未知|未收到有效恢复回执/, /不会自动重试|未自动重试/],
      reply: () => jsonResponse({ batchId: 'batch-e04', restored: [], failed: [], pending: false }),
    },
  ]
  let step = 0
  const server = makePanelServer({
    trashBatches: makeTrashPayload([batch]),
    handle(call) {
      if (call.method === 'POST' && call.url.endsWith('/restore')) return cases[step++].reply()
      return undefined
    },
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    for (let i = 0; i < cases.length; i += 1) {
      const current = cases[i]
      await openBatch(app, batch.batchId)
      toggleFileBox(app, 'e.log')
      const beforeLists = getTrashListCalls(server).length
      byData(app.tree(), 'data-cleanup-trash-restore', 'true').props.onClick()
      app.mounted.flush()
      restoreControl(app.tree(), 'confirm').props.onClick()
      app.mounted.flush()
      await app.mounted.waitFor((tree) => {
        const receipt = findRestoreReceipt(tree)
        return receipt && receipt.props['data-cleanup-trash-receipt'] === current.state && getTrashListCalls(server).length === beforeLists + 1
      }, 'classification ' + current.label)
      const receipt = findRestoreReceipt(app.tree())
      assert.equal(receipt.props['data-cleanup-trash-receipt'], current.state, current.label + ' state')
      for (const pattern of current.patterns) assert.match(textOf(receipt), pattern, current.label + ' message')
      assert.match(textOf(byData(app.tree(), 'data-cleanup-trash-selection', 'true')), /已选 0 个 · 0 B/)
      assert.equal(getRestoreCalls(server).length, i + 1, current.label + ' no retry')
    }
    assert.equal(getRestoreCalls(server).length, cases.length)
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

// ---------------------------------------------------------------------------
// v0.8.2 rework: restore tooltip viewport positioning (F01-F08, H01-H07)

const TOOLTIP_MARGIN = 8
const TOOLTIP_GAP = 6

function fRect(left, top, width = 100, height = 30) {
  return { left, top, right: left + width, bottom: top + height, width, height }
}

function fTriggerEvent(rect) {
  return { currentTarget: { getBoundingClientRect: () => rect } }
}

function fSetViewport(app, width, height) {
  app.window.innerWidth = width
  app.window.innerHeight = height
}

function fAttachTooltipBox(app, { width, height, scrollHeight }) {
  const tip = findHint(app.tree())
  assert.ok(tip, 'restore hint is rendered')
  const ref = tip.props.ref
  if (!ref || typeof ref !== 'object') return null
  // The tooltip uses border-box with a 1px border. Re-read layout after
  // each render: a clipped DOMRect cannot reveal the full content height.
  const style = () => findHint(app.tree())?.props.style ?? {}
  const cap = (size, limit) => Number.isFinite(limit) ? Math.min(size, limit) : size
  const node = {
    getBoundingClientRect() {
      const { left, top, maxWidth, maxHeight } = style()
      return fRect(left, top, cap(width, maxWidth), cap(height, maxHeight))
    },
    get offsetHeight() { return this.getBoundingClientRect().height },
    get clientHeight() { return Math.max(0, this.offsetHeight - 2) },
    get scrollHeight() { return Math.max(this.clientHeight, scrollHeight ?? height - 2) },
    contains(target) { return target === this || target?.parentNode === this },
    scrollTop: 0,
    scrolled: 0,
    scrollBy(_x, y) { node.scrolled += y; node.scrollTop += y },
  }
  ref.current = node
  app.mounted.flush()
  return node
}

function assertPureTooltipPosition(app, input, expected) {
  const position = app.factory.__test.positionRestoreTooltip
  assert.equal(typeof position, 'function', 'pure tooltip positioning helper is exported for layout tests')
  assert.deepEqual(position(input), expected)
}

// Exercise the bundled panel with an actual overflow condition. The runtime
// doesn't dispatch DOM events from scrollBy, so deliver the capture phase too.
async function withOverflowHint(openEvent, check, adjacentPath = null) {
  const unsafe = 'bad\u0004/tooltip.txt'
  const batch = makeUnsafeHintBatch('batch-h', unsafe)
  if (adjacentPath) {
    batch.files.unshift({ path: adjacentPath, size: 10 })
    batch.bytes += 10
  }
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batch.batchId)
    fSetViewport(app, 800, 200)
    const row = () => byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    const anchor = fTriggerEvent(fRect(200, 90, 100, 30)).currentTarget
    const hint = () => findHint(app.tree())
    const fire = (name, relatedTarget) => {
      triggerHint(row(), name, { type: name.slice(2).toLowerCase(), currentTarget: anchor, relatedTarget })
      app.mounted.flush()
    }
    fire(openEvent)
    const box = fAttachTooltipBox(app, { width: 360, height: 400 })
    assert.ok(box.scrollHeight > box.clientHeight, 'fixture must overflow')
    await check({ app, row, hint, box, fire, anchor })
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
}

test('H01 clipped height never replaces natural height across repeated resizes', async () => {
  await withOverflowHint('onFocus', ({ app, hint, box }) => {
    for (const height of [200, 600, 200]) {
      fSetViewport(app, 800, height)
      app.emitWindow('resize', {})
      const small = height === 200
      const tip = hint()
      assert.equal(tip.props['data-cleanup-trash-placement'], small ? 'top' : 'bottom')
      assert.equal(box.offsetHeight, small ? 76 : 400)
      assert.equal(tip.props.style.overflowY, small ? 'auto' : 'visible')
      assert.equal(box.scrollHeight, 398)
      assert.ok(box.getBoundingClientRect().bottom <= height - TOOLTIP_MARGIN)
    }
  })
})

test('H02 capture ignores tooltip and descendant scroll but closes on list scroll', async () => {
  await withOverflowHint('onMouseEnter', ({ app, hint, box }) => {
    for (const target of [box, { parentNode: box }]) {
      app.emitWindow('scroll', { target })
      assert.ok(hint(), 'internal scroll must keep the hint open')
    }
    app.emitWindow('scroll', { target: { id: 'trash-list' } })
    assert.equal(hint(), null)
  })
})

test('H03 pointer can cross the gap, stay to scroll, then leave the tooltip', async (t) => {
  await withOverflowHint('onMouseEnter', ({ app, hint, box, fire }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const gap = { id: 'gap' }
    fire('onMouseLeave', gap)
    t.mock.timers.tick(40)
    app.mounted.flush()
    assert.ok(hint(), 'do not dismiss while crossing the 6px gap')
    assert.equal(hint().props.style.pointerEvents, 'auto')
    triggerHint(hint(), 'onMouseEnter', { currentTarget: box, relatedTarget: gap })
    t.mock.timers.tick(1000)
    app.mounted.flush()
    assert.ok(hint(), 'entering the hint cancels the pending close')
    app.emitWindow('scroll', { target: box })
    assert.ok(hint())
    triggerHint(hint(), 'onMouseLeave', { currentTarget: box, relatedTarget: gap })
    t.mock.timers.tick(1000)
    app.mounted.flush()
    assert.equal(hint(), null, 'leaving both surfaces closes the hint')
  })
})

test('H04 PageDown scrolls the clipped text without dismissing it, Escape closes only the hint', async () => {
  await withOverflowHint('onFocus', ({ app, row, hint, box }) => {
    const page = keyEvent('PageDown')
    row().props.onKeyDown(page)
    assert.ok(box.scrollTop > 0, 'PageDown must move inside the hint')
    assert.equal(page.prevented, 1)
    app.emitWindow('scroll', { target: box })
    assert.ok(hint(), 'keyboard scrolling must not close the hint')
    row().props.onKeyDown(keyEvent('Escape'))
    app.mounted.flush()
    assert.equal(hint(), null)
    assert.ok(row(), 'panel stays open')
  })
})

test('H05 returning to the anchor cancels dismissal, leaving for good closes the hint', async (t) => {
  await withOverflowHint('onMouseEnter', ({ app, hint, fire }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const gap = { id: 'gap' }
    fire('onMouseLeave', gap)
    fire('onMouseEnter', gap)
    t.mock.timers.tick(1000)
    app.mounted.flush()
    assert.ok(hint(), 'stale timer must not close a reopened hint')
    fire('onMouseLeave', gap)
    t.mock.timers.tick(1000)
    app.mounted.flush()
    assert.equal(hint(), null)
  })
})

test('H06 crossing a disabled neighbour keeps the original hint reachable, deliberate hover switches it', async (t) => {
  const neighbourPath = 'bad\u0001/neighbour.txt'
  await withOverflowHint('onMouseEnter', ({ app, row, hint, box, fire, anchor }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const neighbour = () => byData(app.tree(), 'data-cleanup-trash-file', neighbourPath)
    const other = fTriggerEvent(fRect(200, 60, 100, 30)).currentTarget
    const enterNeighbour = () => {
      fire('onMouseLeave', other)
      triggerHint(neighbour(), 'onMouseEnter', {
        type: 'mouseenter', currentTarget: other, relatedTarget: anchor, clientX: 220, clientY: 89,
      })
      app.mounted.flush()
    }
    // The upper row occupies the gap between the lower row and its tooltip.
    const targetY = box.getBoundingClientRect().bottom - 1
    assert.equal(targetY, 83)
    assert.equal(row().props['aria-describedby'], hint().props.id)
    enterNeighbour()
    t.mock.timers.tick(40)
    app.mounted.flush()
    assert.ok(hint(), 'hint stays visible while crossing the neighbour')
    const rect = box.getBoundingClientRect()
    assert.ok(rect.top <= targetY && targetY < rect.bottom,
      'original target y=' + targetY + ' missed by tooltip at ' + rect.top + '..' + rect.bottom)
    triggerHint(neighbour(), 'onMouseLeave', { type: 'mouseleave', currentTarget: other, relatedTarget: box })
    triggerHint(hint(), 'onMouseEnter', { type: 'mouseenter', currentTarget: box, relatedTarget: other })
    t.mock.timers.tick(1000)
    app.mounted.flush()
    assert.ok(hint(), 'entering the original hint cancels the pending switch')
    assert.equal(row().props['aria-describedby'], hint().props.id)
    assert.equal(neighbour().props['aria-describedby'], undefined)

    // Returning to the original row, then staying on its neighbour must still switch.
    triggerHint(hint(), 'onMouseLeave', { type: 'mouseleave', currentTarget: box, relatedTarget: anchor })
    fire('onMouseEnter', box)
    enterNeighbour()
    t.mock.timers.tick(1000)
    app.mounted.flush()
    assert.ok(hint(), 'deliberate hover opens the neighbouring hint')
    assert.equal(neighbour().props['aria-describedby'], hint().props.id)
    assert.equal(row().props['aria-describedby'], undefined)
  }, neighbourPath)
})

test('H07 delayed internal scroll after final pointer leave cannot cancel dismissal', async (t) => {
  await withOverflowHint('onMouseEnter', ({ app, hint, box, fire, anchor }) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    fire('onMouseLeave', box)
    triggerHint(hint(), 'onMouseEnter', { type: 'mouseenter', currentTarget: box, relatedTarget: anchor })
    box.scrollBy(0, 24)
    app.emitWindow('scroll', { target: box })
    assert.ok(hint(), 'normal internal scrolling keeps the hint open')
    triggerHint(hint(), 'onMouseLeave', { type: 'mouseleave', currentTarget: box, relatedTarget: {} })
    t.mock.timers.tick(20)
    app.mounted.flush()
    assert.ok(hint(), 'the pointer can still return during the grace period')
    box.scrollBy(0, 8)
    app.emitWindow('scroll', { target: box })
    t.mock.timers.tick(1000)
    app.mounted.flush()
    assert.ok(!hint(), 'late scroll without re-entry left the tooltip visible after 1s')
  })
})

function makeUnsafeHintBatch(batchId, unsafePath = 'bad\u0001/evil.txt') {
  return makeTrashBatch(batchId, '2026-12-29T04:00:00.000Z', 'E:\\work\\' + batchId, [
    { path: unsafePath, size: 10 },
    { path: 'ok.txt', size: 10 },
  ])
}

test('F01 tooltip stays below the trigger when there is enough space', async () => {
  const batchId = 'batch-f01'
  const unsafe = 'bad\u0001/evil.txt'
  const batch = makeUnsafeHintBatch(batchId, unsafe)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    const trigger = fRect(200, 200, 100, 30)
    fSetViewport(app, 800, 600)
    triggerHint(row, 'onMouseEnter', fTriggerEvent(trigger))
    app.mounted.flush()
    fAttachTooltipBox(app, { width: 360, height: 80 })
    const tip = findHint(app.tree())
    assert.ok(tip)
    assert.equal(tip.props.style.left, 200)
    assert.equal(tip.props.style.top, 236)
    assert.equal(tip.props.style.maxHeight, 356)
    assert.equal(tip.props.style.maxWidth, 784)
    assert.equal(tip.props['data-cleanup-trash-placement'], 'bottom')
    assert.equal(tip.props.style.overflowY, 'visible')
    assert.equal(tip.props.style.pointerEvents, 'none')
    assert.ok(tip.props.style.top + 80 <= 600 - TOOLTIP_MARGIN)
    assertPureTooltipPosition(app, {
      trigger,
      tooltip: { width: 360, height: 80 },
      viewport: { width: 800, height: 600 },
    }, {
      left: 200,
      top: 236,
      maxWidth: 784,
      maxHeight: 356,
      placement: 'bottom',
      scrollable: false,
    })
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('F02 tooltip flips above the trigger when there is not enough space below', async () => {
  const batchId = 'batch-f02'
  const unsafe = 'bad\u0002/evil.txt'
  const batch = makeUnsafeHintBatch(batchId, unsafe)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    const trigger = fRect(200, 560, 100, 30)
    fSetViewport(app, 800, 600)
    triggerHint(row, 'onMouseEnter', fTriggerEvent(trigger))
    app.mounted.flush()
    let tip = findHint(app.tree())
    assert.ok(tip)
    assert.ok(tip.props.style.top <= 600 - TOOLTIP_MARGIN, 'initial top stays inside the viewport bottom margin')
    fAttachTooltipBox(app, { width: 360, height: 100 })
    tip = findHint(app.tree())
    assert.equal(tip.props.style.left, 200)
    assert.equal(tip.props.style.top, 454)
    assert.equal(tip.props.style.maxHeight, 546)
    assert.equal(tip.props.style.maxWidth, 784)
    assert.equal(tip.props['data-cleanup-trash-placement'], 'top')
    assert.equal(tip.props.style.overflowY, 'visible')
    assert.ok(tip.props.style.top >= TOOLTIP_MARGIN)
    assert.ok(tip.props.style.top + 100 <= 600 - TOOLTIP_MARGIN)
    assertPureTooltipPosition(app, {
      trigger,
      tooltip: { width: 360, height: 100 },
      viewport: { width: 800, height: 600 },
    }, {
      left: 200,
      top: 454,
      maxWidth: 784,
      maxHeight: 546,
      placement: 'top',
      scrollable: false,
    })
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('F03 tooltip displays below the trigger when space above is insufficient but below is enough', async () => {
  const batchId = 'batch-f03'
  const unsafe = 'bad\u0003/evil.txt'
  const batch = makeUnsafeHintBatch(batchId, unsafe)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    const trigger = fRect(200, 20, 100, 30)
    fSetViewport(app, 800, 600)
    triggerHint(row, 'onMouseEnter', fTriggerEvent(trigger))
    app.mounted.flush()
    fAttachTooltipBox(app, { width: 360, height: 100 })
    const tip = findHint(app.tree())
    assert.equal(tip.props.style.left, 200)
    assert.equal(tip.props.style.top, 56)
    assert.equal(tip.props.style.maxHeight, 536)
    assert.equal(tip.props.style.maxWidth, 784)
    assert.equal(tip.props['data-cleanup-trash-placement'], 'bottom')
    assert.equal(tip.props.style.overflowY, 'visible')
    assert.ok(tip.props.style.top >= TOOLTIP_MARGIN)
    assert.ok(tip.props.style.top + 100 <= 600 - TOOLTIP_MARGIN)
    assertPureTooltipPosition(app, {
      trigger,
      tooltip: { width: 360, height: 100 },
      viewport: { width: 800, height: 600 },
    }, {
      left: 200,
      top: 56,
      maxWidth: 784,
      maxHeight: 536,
      placement: 'bottom',
      scrollable: false,
    })
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('F04 tooltip is constrained with a scrollable max height when neither side has enough space', async () => {
  const batchId = 'batch-f04'
  const unsafe = 'bad\u0004/evil.txt'
  const batch = makeUnsafeHintBatch(batchId, unsafe)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    const trigger = fRect(200, 90, 100, 30)
    fSetViewport(app, 800, 200)
    triggerHint(row, 'onMouseEnter', fTriggerEvent(trigger))
    app.mounted.flush()
    const box = fAttachTooltipBox(app, { width: 360, height: 400 })
    const tip = findHint(app.tree())
    assert.equal(tip.props.style.left, 200)
    assert.equal(tip.props.style.top, 8)
    assert.equal(tip.props.style.maxHeight, 76)
    assert.equal(tip.props.style.maxWidth, 784)
    assert.equal(tip.props['data-cleanup-trash-placement'], 'top')
    assert.equal(tip.props.style.overflowY, 'auto')
    assert.notEqual(tip.props.style.pointerEvents, 'none')
    assert.equal(textOf(tip), PATH_UNAVAILABLE_HINT)
    assert.ok(tip.props.style.top + tip.props.style.maxHeight <= 200 - TOOLTIP_MARGIN)
    assert.ok(box, 'scrollable tooltip exposes a measurable scrolling node')
    assert.equal(typeof row.props.onKeyDown, 'function')
    const pageDown = keyEvent('PageDown')
    row.props.onKeyDown(pageDown)
    assert.ok(box.scrolled > 0, 'keyboard users can scroll the overflowed tooltip content')
    assert.equal(pageDown.prevented, 1)
    assertPureTooltipPosition(app, {
      trigger,
      tooltip: { width: 360, height: 400 },
      viewport: { width: 800, height: 200 },
    }, {
      left: 200,
      top: 8,
      maxWidth: 784,
      maxHeight: 76,
      placement: 'top',
      scrollable: true,
    })
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('F05 tooltip stays inside the left, right and narrow viewport bounds', async () => {
  const batchId = 'batch-f05'
  const unsafe = 'bad\u0005/evil.txt'
  const batch = makeUnsafeHintBatch(batchId, unsafe)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const cases = [
      {
        viewport: { width: 800, height: 600 },
        trigger: fRect(-30, 200, 80, 30),
        expectedLeft: 8,
        expectedWidth: 360,
        expectedMaxWidth: 784,
      },
      {
        viewport: { width: 800, height: 600 },
        trigger: fRect(760, 200, 80, 30),
        expectedLeft: 432,
        expectedWidth: 360,
        expectedMaxWidth: 784,
      },
      {
        viewport: { width: 220, height: 600 },
        trigger: fRect(150, 200, 60, 30),
        expectedLeft: 8,
        expectedWidth: 204,
        expectedMaxWidth: 204,
      },
    ]
    for (const item of cases) {
      let row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
      fSetViewport(app, item.viewport.width, item.viewport.height)
      triggerHint(row, 'onMouseEnter', fTriggerEvent(item.trigger))
      app.mounted.flush()
      fAttachTooltipBox(app, { width: item.expectedWidth, height: 80 })
      const tip = findHint(app.tree())
      assert.equal(tip.props.style.left, item.expectedLeft)
      assert.equal(tip.props.style.width, item.expectedWidth)
      assert.equal(tip.props.style.maxWidth, item.expectedMaxWidth)
      assert.ok(tip.props.style.left >= TOOLTIP_MARGIN)
      assert.ok(tip.props.style.left + item.expectedWidth <= item.viewport.width - TOOLTIP_MARGIN)
      assert.equal(tip.props.style.top, 236)
      assert.equal(tip.props.style.maxHeight, 356)
      assert.equal(tip.props['data-cleanup-trash-placement'], 'bottom')
      assertPureTooltipPosition(app, {
        trigger: item.trigger,
        tooltip: { width: item.expectedWidth, height: 80 },
        viewport: item.viewport,
      }, {
        left: item.expectedLeft,
        top: 236,
        maxWidth: item.expectedMaxWidth,
        maxHeight: 356,
        placement: 'bottom',
        scrollable: false,
      })
      row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
      triggerHint(row, 'onMouseLeave')
      app.mounted.flush()
      assert.equal(findHint(app.tree()), null)
    }
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('F06 tooltip placement follows the actual height of short and multi-line hint content', async () => {
  const batchId = 'batch-f06'
  const { root, longPath, shortPath } = nearLimitFixture(batchId)
  const unsafe = 'bad\u0006/evil.txt'
  const batch = makeBoundaryBatch(batchId, root, [longPath, shortPath, unsafe])
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    toggleFileBox(app, longPath)
    const trigger = fRect(200, 500, 100, 30)
    fSetViewport(app, 800, 600)
    const shortRow = byData(app.tree(), 'data-cleanup-trash-file', shortPath)
    triggerHint(shortRow, 'onMouseEnter', fTriggerEvent(trigger))
    app.mounted.flush()
    fAttachTooltipBox(app, { width: 360, height: 40 })
    let tip = findHint(app.tree())
    assert.equal(textOf(tip), ITEM_LIMIT_HINT)
    assert.equal(tip.props['data-cleanup-trash-placement'], 'bottom')
    assert.equal(tip.props.style.top, 536)
    assert.equal(tip.props.style.maxHeight, 56)
    triggerHint(shortRow, 'onMouseLeave')
    app.mounted.flush()

    const unsafeRow = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(unsafeRow, 'onMouseEnter', fTriggerEvent(trigger))
    app.mounted.flush()
    fAttachTooltipBox(app, { width: 360, height: 200 })
    tip = findHint(app.tree())
    assert.equal(textOf(tip), PATH_UNAVAILABLE_HINT)
    assert.equal(tip.props['data-cleanup-trash-placement'], 'top')
    assert.equal(tip.props.style.top, 294)
    assert.equal(tip.props.style.maxHeight, 486)
    assertPureTooltipPosition(app, {
      trigger,
      tooltip: { width: 360, height: 40 },
      viewport: { width: 800, height: 600 },
    }, {
      left: 200,
      top: 536,
      maxWidth: 784,
      maxHeight: 56,
      placement: 'bottom',
      scrollable: false,
    })
    assertPureTooltipPosition(app, {
      trigger,
      tooltip: { width: 360, height: 200 },
      viewport: { width: 800, height: 600 },
    }, {
      left: 200,
      top: 294,
      maxWidth: 784,
      maxHeight: 486,
      placement: 'top',
      scrollable: false,
    })
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('F07 mouse hover and keyboard focus use the same positioning and all close paths still work', async () => {
  const batchId = 'batch-f07'
  const unsafe = 'bad\u0007/evil.txt'
  const batch = makeUnsafeHintBatch(batchId, unsafe)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    const trigger = fRect(200, 560, 100, 30)
    fSetViewport(app, 800, 600)
    let row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(row, 'onMouseEnter', fTriggerEvent(trigger))
    app.mounted.flush()
    fAttachTooltipBox(app, { width: 360, height: 100 })
    let tip = findHint(app.tree())
    const hoverPlacement = {
      left: tip.props.style.left,
      top: tip.props.style.top,
      maxHeight: tip.props.style.maxHeight,
      placement: tip.props['data-cleanup-trash-placement'],
    }
    assert.equal(hoverPlacement.placement, 'top')
    assert.equal(hoverPlacement.left, 200)
    assert.equal(hoverPlacement.top, 454)
    assert.equal(hoverPlacement.maxHeight, 546)
    triggerHint(row, 'onMouseLeave')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)

    row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(row, 'onFocus', fTriggerEvent(trigger))
    app.mounted.flush()
    fAttachTooltipBox(app, { width: 360, height: 100 })
    tip = findHint(app.tree())
    assert.deepEqual({
      left: tip.props.style.left,
      top: tip.props.style.top,
      maxHeight: tip.props.style.maxHeight,
      placement: tip.props['data-cleanup-trash-placement'],
    }, hoverPlacement)
    triggerHint(row, 'onBlur')
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)

    row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(row, 'onFocus', fTriggerEvent(trigger))
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    const escape = keyEvent('Escape')
    row.props.onKeyDown(escape)
    app.mounted.flush()
    assert.equal(findHint(app.tree()), null)
    assert.equal(escape.prevented, 1)
    assert.equal(escape.stopped, 1)
    assert.ok(byData(app.tree(), 'data-cleanup-trash-view', 'true'))

    row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(row, 'onFocus', fTriggerEvent(trigger))
    app.mounted.flush()
    assert.ok(findHint(app.tree()))
    app.emitWindow('keydown', keyEvent('Escape'))
    assert.equal(findHint(app.tree()), null)
    assert.ok(byData(app.tree(), 'data-cleanup-trash-view', 'true'), 'Escape closes the hint without closing the panel')
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

test('F08 resize repositions the open hint, scroll closes it safely and listeners are cleaned up', async () => {
  const batchId = 'batch-f08'
  const unsafe = 'bad\u0008/evil.txt'
  const batch = makeUnsafeHintBatch(batchId, unsafe)
  const server = makePanelServer({ trashBatches: makeTrashPayload([batch]) })
  const originalFetch = globalThis.fetch
  globalThis.fetch = server.fetch
  const app = makeInteractivePanel()
  const active = new Map()
  const originalAdd = app.window.addEventListener.bind(app.window)
  const originalRemove = app.window.removeEventListener.bind(app.window)
  app.window.addEventListener = (type, listener, options) => {
    if (!active.has(type)) active.set(type, new Set())
    active.get(type).add(listener)
    return originalAdd(type, listener, options)
  }
  app.window.removeEventListener = (type, listener, options) => {
    if (active.has(type)) active.get(type).delete(listener)
    return originalRemove(type, listener, options)
  }
  const activeCount = (type) => (active.has(type) ? active.get(type).size : 0)
  try {
    app.openWithoutSession()
    await openBatch(app, batchId)
    let trigger = fRect(200, 540, 100, 30)
    const anchor = { getBoundingClientRect: () => trigger }
    fSetViewport(app, 800, 600)
    let row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
    triggerHint(row, 'onFocus', { currentTarget: anchor })
    app.mounted.flush()
    fAttachTooltipBox(app, { width: 360, height: 100 })
    let tip = findHint(app.tree())
    assert.equal(tip.props['data-cleanup-trash-placement'], 'top')
    assert.equal(activeCount('resize'), 1)
    assert.equal(activeCount('scroll'), 1)

    trigger = fRect(80, 240, 100, 30)
    fSetViewport(app, 400, 300)
    app.emitWindow('resize', {})
    tip = findHint(app.tree())
    assert.ok(tip, 'resize repositions rather than leaving a stale hint')
    assert.equal(tip.props['data-cleanup-trash-placement'], 'top')
    assert.equal(tip.props.style.left, 32)
    assert.equal(tip.props.style.top, 134)
    assert.equal(tip.props.style.maxHeight, 226)
    assert.equal(tip.props.style.maxWidth, 384)
    assert.ok(tip.props.style.left + 360 <= 400 - TOOLTIP_MARGIN)
    assert.ok(tip.props.style.top >= TOOLTIP_MARGIN)
    assert.ok(tip.props.style.top + 100 <= 300 - TOOLTIP_MARGIN)
    assert.ok(tip.props.style.maxHeight <= 300 - TOOLTIP_MARGIN * 2)

    app.emitWindow('scroll', {})
    assert.equal(findHint(app.tree()), null)
    assert.equal(activeCount('resize'), 0)
    assert.equal(activeCount('scroll'), 0)
    app.emitWindow('resize', {})
    app.emitWindow('scroll', {})
    assert.equal(findHint(app.tree()), null)

    for (let round = 0; round < 2; round += 1) {
      row = byData(app.tree(), 'data-cleanup-trash-file', unsafe)
      triggerHint(row, 'onFocus', { currentTarget: anchor })
      app.mounted.flush()
      assert.equal(activeCount('resize'), 1)
      assert.equal(activeCount('scroll'), 1)
      triggerHint(row, 'onBlur')
      app.mounted.flush()
      assert.equal(findHint(app.tree()), null)
    assert.equal(activeCount('resize'), 0)
      assert.equal(activeCount('scroll'), 0)
    }
  } finally {
    app.mounted.unmount()
    globalThis.fetch = originalFetch
  }
})

// ---------------------------------------------------------------------------
// v0.8.2 rework: restore submission validation performance (G01-G08)

function validateRestoreViaTest(input) {
  const validate = factory.__test.validateRestoreSubmission
  assert.equal(typeof validate, 'function')
  return validate(input)
}

function restoreValidationInput(paths, overrides = {}) {
  const batchId = overrides.batchId === undefined ? 'b' : overrides.batchId
  const root = overrides.root === undefined ? 'C:/w' : overrides.root
  const request = overrides.request || { batchId, root, paths }
  return {
    selectionBatchId: overrides.selectionBatchId === undefined ? batchId : overrides.selectionBatchId,
    selectionPaths: overrides.selectionPaths || paths,
    batchId,
    root,
    batchFiles: overrides.batchFiles || paths.map((path) => ({ path })),
    request,
    snapshot: overrides.snapshot === undefined ? request : overrides.snapshot,
  }
}

function bodyBytesOf(batchId, root, paths) {
  return Buffer.byteLength(JSON.stringify({ batchId, root, paths }), 'utf8')
}

test('G01 large valid selection validates and reports the exact request bytes', () => {
  const paths = Array.from({ length: 9000 }, (_, i) => String(i).padStart(4, '0'))
  const expected = bodyBytesOf('b', 'C:/w', paths)
  assert.equal(expected, 63039)
  const result = validateRestoreViaTest(restoreValidationInput(paths))
  assert.deepEqual(result, { ok: true, reason: null, bytes: 63039 })
})

test('G02 large selection with the same size but one different path returns selection-mismatch', () => {
  const selectionPaths = ['0000', '0001', '0002', '0003']
  const requestPaths = ['0000', '0001', '0002', '0004']
  const batchFiles = ['0000', '0001', '0002', '0003', '0004'].map((path) => ({ path }))
  const expected = bodyBytesOf('b', 'C:/w', requestPaths)
  const result = validateRestoreViaTest(restoreValidationInput(selectionPaths, {
    selectionPaths,
    request: { batchId: 'b', root: 'C:/w', paths: requestPaths },
    batchFiles,
  }))
  assert.deepEqual(result, { ok: false, reason: 'selection-mismatch', bytes: expected })
})

test('G03 duplicate paths are rejected on either or both sides and never hidden by Set deduplication', () => {
  const cases = [
    { label: 'selection duplicates', selectionPaths: ['a', 'a', 'b'], requestPaths: ['a', 'b'] },
    { label: 'request duplicates', selectionPaths: ['a', 'b'], requestPaths: ['a', 'a', 'b'] },
    { label: 'both duplicate', selectionPaths: ['a', 'a', 'b'], requestPaths: ['a', 'a', 'b'] },
  ]
  for (const item of cases) {
    const batchFiles = ['a', 'b'].map((path) => ({ path }))
    const expected = bodyBytesOf('b', 'C:/w', item.requestPaths)
    const result = validateRestoreViaTest(restoreValidationInput(item.selectionPaths, {
      selectionPaths: item.selectionPaths,
      request: { batchId: 'b', root: 'C:/w', paths: item.requestPaths },
      batchFiles,
    }))
    assert.deepEqual(result, { ok: false, reason: 'duplicate-path', bytes: expected }, item.label)
  }
})

test('G04 confirmation snapshot still requires order while selection membership is order-insensitive', () => {
  const batchFiles = ['a', 'b'].map((path) => ({ path }))
  const request = { batchId: 'b', root: 'C:/w', paths: ['a', 'b'] }
  const reversedSnapshot = { batchId: 'b', root: 'C:/w', paths: ['b', 'a'] }
  const expected = bodyBytesOf('b', 'C:/w', request.paths)
  const mismatch = validateRestoreViaTest({
    selectionBatchId: 'b',
    selectionPaths: ['a', 'b'],
    batchId: 'b',
    root: 'C:/w',
    batchFiles,
    request,
    snapshot: reversedSnapshot,
  })
  assert.deepEqual(mismatch, { ok: false, reason: 'snapshot-mismatch', bytes: expected })
  const reorderedSelection = validateRestoreViaTest({
    selectionBatchId: 'b',
    selectionPaths: ['b', 'a'],
    batchId: 'b',
    root: 'C:/w',
    batchFiles,
    request,
    snapshot: request,
  })
  assert.deepEqual(reorderedSelection, { ok: true, reason: null, bytes: expected })
})

test('G05 path, batch, workspace and empty-selection security checks keep their error classes', () => {
  const requestBody = (root, paths) => bodyBytesOf('b', root, paths)
  const notInBatch = validateRestoreViaTest(restoreValidationInput(['a', 'missing'], {
    batchFiles: [{ path: 'a' }],
  }))
  assert.deepEqual(notInBatch, { ok: false, reason: 'path-not-in-batch', bytes: requestBody('C:/w', ['a', 'missing']) })

  const unsafePath = 'bad\u0001/x.txt'
  const unavailable = validateRestoreViaTest(restoreValidationInput([unsafePath]))
  assert.deepEqual(unavailable, { ok: false, reason: 'path-unavailable', bytes: requestBody('C:/w', [unsafePath]) })

  const emptyRequest = { batchId: 'b', root: 'C:/w', paths: [] }
  const empty = validateRestoreViaTest({
    selectionBatchId: 'b',
    selectionPaths: [],
    batchId: 'b',
    root: 'C:/w',
    batchFiles: [],
    request: emptyRequest,
    snapshot: emptyRequest,
  })
  assert.deepEqual(empty, { ok: false, reason: 'empty', bytes: requestBody('C:/w', []) })

  const batchMismatch = validateRestoreViaTest(restoreValidationInput(['a'], { selectionBatchId: 'other' }))
  assert.deepEqual(batchMismatch, { ok: false, reason: 'batch-mismatch', bytes: requestBody('C:/w', ['a']) })

  const workspaceMismatch = validateRestoreViaTest(restoreValidationInput(['a'], {
    request: { batchId: 'b', root: 'D:/x', paths: ['a'] },
  }))
  assert.deepEqual(workspaceMismatch, { ok: false, reason: 'batch-mismatch', bytes: requestBody('D:/x', ['a']) })
})

test('G06 the 65535, 65536 and 65537 request-byte boundaries keep their exact behavior', () => {
  for (const target of [65535, 65536]) {
    const paths = makePathsForBodyBytes({ batchId: 'b', root: 'C:/w', targetBytes: target, count: 16 })
    assert.equal(bodyBytesOf('b', 'C:/w', paths), target)
    const result = validateRestoreViaTest(restoreValidationInput(paths))
    assert.deepEqual(result, { ok: true, reason: null, bytes: target })
  }
  const overPaths = makePathsForBodyBytes({ batchId: 'b', root: 'C:/w', targetBytes: 65537, count: 16 })
  assert.equal(bodyBytesOf('b', 'C:/w', overPaths), 65537)
  const over = validateRestoreViaTest(restoreValidationInput(overPaths))
  assert.deepEqual(over, { ok: false, reason: 'too-large', bytes: 65537 })
})

test('G07 selection membership checks grow linearly instead of rescanning the selected array', () => {
  const counted = (n) => {
    let reads = 0
    const rawSelection = Array.from({ length: n }, (_, i) => String(i).padStart(4, '0'))
    const rawRequest = rawSelection.slice()
    const selectionPaths = new Proxy(rawSelection, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
        return Reflect.get(target, prop, receiver)
      },
    })
    const requestPaths = new Proxy(rawRequest, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) reads += 1
        return Reflect.get(target, prop, receiver)
      },
    })
    const request = { batchId: 'b', root: 'C:/w', paths: requestPaths }
    const result = validateRestoreViaTest({
      selectionBatchId: 'b',
      selectionPaths,
      batchId: 'b',
      root: 'C:/w',
      batchFiles: rawSelection.map((path) => ({ path })),
      request,
      snapshot: request,
    })
    assert.equal(result.ok, true)
    assert.equal(result.bytes, bodyBytesOf('b', 'C:/w', rawSelection))
    return reads
  }
  const small = counted(120)
  const large = counted(240)
  assert.ok(large <= small * 2.5, 'element reads should grow roughly linearly: small=' + small + ' large=' + large)
})

test('G08 a single valid submission does not serialize and encode the same request body twice', () => {
  const paths = Array.from({ length: 1000 }, (_, i) => String(i).padStart(4, '0'))
  const request = { batchId: 'b', root: 'C:/w', paths }
  const input = restoreValidationInput(paths, { request })
  const expectedJson = JSON.stringify({ batchId: request.batchId, root: request.root, paths: request.paths })
  const expectedBytes = Buffer.byteLength(expectedJson, 'utf8')
  const originalStringify = JSON.stringify
  const originalEncode = TextEncoder.prototype.encode
  let stringifyCalls = 0
  let encodeCalls = 0
  let result
  try {
    JSON.stringify = function patchedStringify(value, ...args) {
      if (value && typeof value === 'object' && !Array.isArray(value)
        && value.batchId === 'b' && value.root === 'C:/w' && Array.isArray(value.paths)) {
        stringifyCalls += 1
      }
      return originalStringify.call(this, value, ...args)
    }
    TextEncoder.prototype.encode = function patchedEncode(value, ...args) {
      if (value === expectedJson) encodeCalls += 1
      return originalEncode.call(this, value, ...args)
    }
    result = validateRestoreViaTest(input)
  } finally {
    JSON.stringify = originalStringify
    TextEncoder.prototype.encode = originalEncode
  }
  assert.deepEqual(result, { ok: true, reason: null, bytes: expectedBytes })
  assert.ok(stringifyCalls <= 1, 'request body serialized at most once, got ' + stringifyCalls)
  assert.equal(encodeCalls, 1, 'request body UTF-8 encoded once')
})
