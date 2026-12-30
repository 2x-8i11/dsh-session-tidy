import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import { createServer } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-plugin-home-'))
process.env.DSH_HOME = home

const { apply, name: pluginName } = await import('../src/index.js')

/** The smallest cordis context the plugin actually uses. */
function fakeContext() {
  const tools = []
  const ctx = {
    logger: { warn() {}, info() {} },
    on() {},
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get() {
      return undefined
    },
    inject(_names, callback) {
      // Cordis hands the injected context its own `effect`; the tool row rides it.
      callback({
        effect: (fn) => {
          const dispose = typeof fn === 'function' ? fn() : undefined
          return typeof dispose === 'function' ? dispose : () => {}
        },
        tools: { register: (definition) => { tools.push(definition); return () => {} } },
      })
    },
  }
  return { ctx, tools }
}

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-plugin-ws-'))
  fs.writeFileSync(path.join(root, 'kept.md'), 'deliverable')
  return root
}

test('the manifest exposes the display name, description and icon', () => {
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  assert.equal(manifest.name, '@2x-8i11/dsh-session-tidy')
  assert.equal(manifest.publishConfig?.access, 'public')
  assert.equal(pluginName, 'session-tidy')
  const patch = fs.readFileSync('cordis.patch.yml', 'utf8')
  assert.match(patch, /id:\s*session-tidy/)
  assert.match(patch, /name:\s*'@2x-8i11\/dsh-session-tidy'/)
  assert.equal(manifest.exports['./client'], './dist/client.js')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.ok(manifest.files.includes('dist/'))
  assert.ok(fs.existsSync('dist/client.js'), 'the built client bundle exists')
  assert.ok(manifest.files.includes('icon.svg'))
  assert.ok(manifest.files.includes('locale/'))

  const zh = JSON.parse(fs.readFileSync(path.join('locale', 'zh.json'), 'utf8'))
  const en = JSON.parse(fs.readFileSync(path.join('locale', 'en.json'), 'utf8'))
  assert.equal(zh.meta.title, '会话清扫')
  assert.ok(zh.meta.description.length > 20)
  assert.equal(en.meta.title, 'Session tidy')
  assert.ok(en.meta.description.length > 20)

  const icon = fs.readFileSync('icon.svg', 'utf8')
  assert.match(icon, /viewBox="0 0 36 36"/)
  assert.match(icon, /width="36"/)
  assert.ok(fs.statSync('icon.svg').size < 256 * 1024, 'the icon stays under the host limit')
})

test('the host half registers one tool whose parameters are a JSON Schema', () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  assert.equal(tools.length, 1)
  const [tool] = tools
  assert.equal(tool.name, 'cleanup_files')
  assert.equal(tool.parameters.type, 'object')
  assert.deepEqual(tool.parameters.properties.mode.type, 'string')
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(typeof tool.execute, 'function')
})

test('distributed README resolves documentation and screenshots through GitHub main', () => {
  const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'))
  const readme = fs.readFileSync('README.md', 'utf8')
  const development = fs.readFileSync('docs/DEVELOPMENT.md', 'utf8')
  assert.ok(manifest.files.includes('README.md'))
  assert.ok(manifest.files.includes('THIRD_PARTY_NOTICES.md'))
  assert.match(development.split('\n').find((line) => line.includes('`files` 白名单')), /THIRD_PARTY_NOTICES\.md/)
  assert.match(readme, /\]\(https:\/\/github\.com\/2x-8i11\/dsh-session-tidy\/blob\/main\/docs\/DEVELOPMENT\.md#8-(?:安装|%E5%AE%89%E8%A3%85)\)/)
  const screenshots = [...readme.matchAll(/<img src="([^"]+\.png)"/g)].map(([, url]) => url)
  assert.deepEqual(screenshots, ['analysis', 'cleanup-confirm', 'sessions', 'settings'].map((name) =>
    'https://raw.githubusercontent.com/2x-8i11/dsh-session-tidy/main/docs/images/' + name + '.png'))
})

test('list, purge and restore run end to end through the registered tool', async () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  const exec = { session: { id: 'session-plugin-test', header: { cwd: root } } }

  // A baseline as the turn hook would have written it, then the session writes.
  const { captureBaseline } = await import('../src/ledger.js')
  const baseline = await captureBaseline(root)
  const { baselinesDir } = await import('../src/trash.js')
  fs.mkdirSync(baselinesDir(), { recursive: true })
  fs.writeFileSync(path.join(baselinesDir(), 'session-plugin-test.json'), JSON.stringify(baseline))
  fs.mkdirSync(path.join(root, '_tmp'), { recursive: true })
  fs.writeFileSync(path.join(root, '_tmp', 'scratch.log'), 'scratch')

  const listed = await tool.execute({ mode: 'list' }, exec)
  assert.match(listed, /created: 1/)
  assert.match(listed, /\+ _tmp\/scratch\.log/)

  const purged = await tool.execute({ mode: 'purge', paths: ['_tmp/scratch.log'] }, exec)
  assert.match(purged, /moved into trash: 1/)
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'scratch.log')), false)
  assert.equal(fs.existsSync(path.join(root, 'kept.md')), true)

  const restored = await tool.execute({ mode: 'restore', paths: ['_tmp/scratch.log'] }, exec)
  assert.match(restored, /restored: 1/)
  assert.equal(fs.readFileSync(path.join(root, '_tmp', 'scratch.log'), 'utf8'), 'scratch')
})

async function blockExpiredBatch(t) {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-sweep-warning-'))
  t.after(() => { process.env.DSH_HOME = previousHome })
  const { moveToTrash, trashRoot } = await import('../src/trash.js')
  const root = workspace()
  const { manifest } = moveToTrash({ root, sessionId: 'private-session-marker', paths: ['kept.md'] })
  const batch = path.join(trashRoot(), manifest.id)
  const manifestPath = path.join(batch, 'manifest.json')
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, createdAt: '2000-01-01T00:00:00.000Z' }))
  const copy = path.join(batch, 'files', 'kept.md')
  const unlink = fs.unlinkSync
  let attempts = 0
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === copy) {
      attempts += 1
      throw new Error('private error marker ' + copy)
    }
    unlink(file)
  })
  return { copy, moveToTrash, id: manifest.id, attempts: () => attempts }
}

test('the startup sweep logs an incomplete batch without private details', async (t) => {
  const { copy, moveToTrash } = await blockExpiredBatch(t)
  moveToTrash({ root: workspace(), sessionId: 'newer', paths: ['kept.md'] })
  const { ctx } = fakeContextWithWeb()
  const warnings = []
  ctx.logger.warn = (message) => warnings.push(message)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  apply(ctx, {})
  t.mock.timers.tick(2999)
  assert.deepEqual(warnings, [])
  t.mock.timers.tick(1)
  assert.deepEqual(warnings, ['session-tidy: trash sweep incomplete for 1 batch(es)'])
  assert.equal(fs.readFileSync(copy, 'utf8'), 'deliverable')
})

test('startup and tool purge pause on unavailable retention and resume on the next confirmed purge', async (t) => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-paused-'))
  t.after(() => { process.env.DSH_HOME = previousHome })
  const { moveToTrash, retentionFile, trashRoot } = await import('../src/trash.js')
  const { manifest } = moveToTrash({ root: workspace(), sessionId: 'older', paths: ['kept.md'] })
  const old = path.join(trashRoot(), manifest.id)
  fs.writeFileSync(path.join(old, 'manifest.json'), JSON.stringify({ ...manifest, createdAt: '2000-01-01T00:00:00.000Z' }))
  const copy = path.join(old, 'files', 'kept.md')
  const config = retentionFile()
  fs.writeFileSync(config, '{ "private-config-marker"')

  const pendingRoot = workspace()
  const link = fs.linkSync
  const publication = t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') throw new Error('private publication error')
    return link(from, to)
  })
  assert.equal(moveToTrash({ root: pendingRoot, sessionId: 'pending', paths: ['kept.md'] }).pending, true)
  publication.mock.restore()

  const { ctx, web, tools } = fakeContextWithWeb()
  const warnings = []
  ctx.logger.warn = (message) => warnings.push(message)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  apply(ctx, {})
  t.mock.timers.tick(3000)
  assert.match(warnings.join('\n'), /自动清退已暂停.*配置文件格式无效/)
  assert.equal(fs.readFileSync(copy, 'utf8'), 'deliverable')
  const route = '/plugins/dsh-session-tidy/retention'
  const headers = { host: '127.0.0.1:3080' }
  const unreadable = await callRoute(web.routes, 'GET', route + '?policyOnly=1', headers)
  assert.equal(unreadable.status, 500)
  assert.deepEqual(unreadable.body, { error: 'invalid configuration' })
  assert.equal(fs.readFileSync(config, 'utf8'), '{ "private-config-marker"')

  fs.writeFileSync(config, JSON.stringify({ trash: { maxDays: 1, maxBytes: 1 } }))
  const open = fs.openSync
  const deny = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === config) throw Object.assign(new Error('private-config-marker ' + file), { code: 'EACCES' })
    return open(file, ...args)
  })
  const [tool] = tools
  const root = workspace()
  const exec = { session: { id: 'paused', header: { cwd: root, createdAt: Date.now() - 60_000 } } }
  fs.writeFileSync(path.join(root, 'scratch.log'), 'scratch')
  const paused = await tool.execute({ mode: 'purge', paths: ['scratch.log'] }, exec)
  assert.match(paused, /moved into trash: 1/)
  assert.match(paused, /自动清退已暂停/)
  const status = await tool.execute({ mode: 'trash' }, exec)
  assert.match(status, /无法读取保留策略，自动清退已暂停.*没有权限/)
  assert.doesNotMatch([paused, status, ...warnings].join('\n'), /private-config-marker/)
  assert.equal(fs.readFileSync(copy, 'utf8'), 'deliverable')
  assert.match(await tool.execute({ mode: 'restore', paths: ['scratch.log'] }, exec), /restored: 1/)
  assert.equal(fs.readFileSync(path.join(root, 'scratch.log'), 'utf8'), 'scratch')
  deny.mock.restore()

  const repaired = await callRoute(web.routes, 'GET', route, headers)
  assert.deepEqual(repaired.body.sweep, { status: 'policy-unavailable' })
  assert.equal(repaired.body.trash.pending, 0, 'reconciliation still completes')
  assert.equal(fs.readFileSync(copy, 'utf8'), 'deliverable', 'reading a repaired policy does not trigger expiry')
  const resumed = await tool.execute({ mode: 'purge', paths: ['scratch.log'] }, exec)
  assert.match(resumed, /自动清退已处理/)
  assert.doesNotMatch(resumed, /已暂停/)
  assert.equal(fs.existsSync(copy), false)
  assert.match(await tool.execute({ mode: 'restore', paths: ['scratch.log'] }, exec), /restored: 1/)
})

test('apply reconciles current operations before the startup sweep', async (t) => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-startup-reconcile-'))
  t.after(() => { process.env.DSH_HOME = previousHome })
  const { moveToTrash, trashRoot } = await import('../src/trash.js')
  const root = workspace()
  const link = fs.linkSync
  const broken = t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') throw new Error('private path')
    return link(from, to)
  })
  const moved = moveToTrash({ root, paths: ['kept.md'] })
  assert.equal(moved.pending, true)
  const batch = path.join(trashRoot(), moved.batchId)
  const record = path.join(batch, 'operation.json')
  broken.mock.restore()

  const { ctx } = fakeContextWithWeb()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  apply(ctx, {})
  assert.equal(fs.existsSync(record), false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(batch, 'manifest.json'), 'utf8')).files[0].path, 'kept.md')
  t.mock.timers.tick(3000)
  assert.equal(fs.readFileSync(path.join(batch, 'files', 'kept.md'), 'utf8'), 'deliverable')
})

test('tool receipts distinguish transferred files from a pending manifest', async (t) => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-tool-reconcile-'))
  t.after(() => { process.env.DSH_HOME = previousHome })
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const root = workspace()
  const exec = { session: { id: 'pending-tool', header: { cwd: root, createdAt: Date.now() - 60_000 } } }
  fs.writeFileSync(path.join(root, 'scratch.log'), 'scratch')
  const link = fs.linkSync
  const broken = t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') throw new Error('private path')
    return link(from, to)
  })
  const purged = await tools[0].execute({ mode: 'purge', paths: ['scratch.log'] }, exec)
  assert.match(purged, /moved into trash: 1/)
  assert.match(purged, /manifest awaiting verification/)
  assert.doesNotMatch(purged, /nothing was moved|restore with|private path/)
  broken.mock.restore()

  apply(ctx, {})
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') throw new Error('private path')
    return rename(from, to)
  })
  const restored = await tools[0].execute({ mode: 'restore', paths: ['scratch.log'] }, exec)
  assert.match(restored, /moved back \(trash manifest awaiting verification\): 1/)
  assert.doesNotMatch(restored, /^restored:|private path/m)
  assert.equal(fs.readFileSync(path.join(root, 'scratch.log'), 'utf8'), 'scratch')
})

test('tool purge keeps its move receipt when retention reports an incomplete batch', async (t) => {
  const { copy, id } = await blockExpiredBatch(t)
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const root = workspace()
  const exec = { session: { id: 'sweep-tool', header: { cwd: root, createdAt: Date.now() - 60_000 } } }
  fs.writeFileSync(path.join(root, 'scratch.log'), 'scratch')
  const result = await tools[0].execute({ mode: 'purge', paths: ['scratch.log'] }, exec)
  assert.match(result, /moved into trash: 1/)
  assert.match(result, /^warning: 最近一次自动清退未完成，1 批处理失败。$/m)
  for (const privateDetail of [copy, id, 'private error marker', 'private-session-marker']) {
    assert.equal(result.includes(privateDetail), false)
  }
  assert.equal(fs.existsSync(path.join(root, 'scratch.log')), false)
  assert.equal(fs.readFileSync(copy, 'utf8'), 'deliverable')
})

test('3D: a pending tool purge skips sweep, and a thrown sweep keeps a confirmed receipt', async (t) => {
  const { moveToTrash, attempts } = await blockExpiredBatch(t)
  moveToTrash({ root: workspace(), sessionId: 'newer', paths: ['kept.md'] })
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const root = workspace()
  const exec = { session: { id: 'sweep-3d', header: { cwd: root, createdAt: Date.now() - 60_000 } } }
  fs.writeFileSync(path.join(root, 'pending.log'), 'pending')
  fs.writeFileSync(path.join(root, 'confirmed.log'), 'confirmed')
  const link = fs.linkSync
  const publication = t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') throw new Error('private publication error')
    return link(from, to)
  })
  const pending = await tools[0].execute({ mode: 'purge', paths: ['pending.log'] }, exec)
  assert.match(pending, /回收站清单待核实/)
  assert.match(pending, /先核对工作区和回收站两份可能不完整的文件/)
  assert.doesNotMatch(pending, /可用 cleanup_files|private/)
  assert.equal(attempts(), 0)
  publication.mock.restore()

  const rmdir = fs.rmdirSync
  let released = false
  t.mock.method(fs, 'rmdirSync', (dir) => {
    const result = rmdir(dir)
    if (path.basename(dir).startsWith('.operation-')) released = true
    return result
  })
  const now = Date.now
  const time = t.mock.method(Date, 'now', () => {
    if (released) throw new Error('private sweep error ' + root)
    return now()
  })
  const confirmed = await tools[0].execute({ mode: 'purge', paths: ['confirmed.log'] }, exec)
  time.mock.restore()
  assert.match(confirmed, /moved into trash: 1/)
  assert.match(confirmed, /自动清退出错/)
  assert.doesNotMatch(confirmed, /private|pending\.log.*awaiting verification/)
  assert.equal(fs.existsSync(path.join(root, 'confirmed.log')), false)
  const status = await tools[0].execute({ mode: 'trash' }, exec)
  assert.match(status, /自动清退出错/)
})

test('without a baseline, files touched after the session started are listed and can be purged', async () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  const startedAt = Date.now() - 60_000
  const exec = { session: { id: 'session-late-1', header: { cwd: root, createdAt: startedAt } } }

  // A file that predates the session must not be offered.
  const old = path.join(root, 'kept.md')
  fs.utimesSync(old, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-01T00:00:00.000Z'))
  fs.mkdirSync(path.join(root, '_tmp'), { recursive: true })
  fs.writeFileSync(path.join(root, '_tmp', 'scratch.log'), 'scratch')

  const listed = await tool.execute({ mode: 'list' }, exec)
  assert.match(listed, /baseline captured: never/)
  assert.match(listed, /\? _tmp\/scratch\.log/)
  assert.doesNotMatch(listed, /kept\.md/, 'a file older than the session is not a candidate')

  const purged = await tool.execute({ mode: 'purge', paths: ['_tmp/scratch.log'] }, exec)
  assert.match(purged, /moved into trash: 1/)
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'scratch.log')), false)
})

test('a baseline taken after the session already wrote still reports those files', async () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  const { captureBaseline } = await import('../src/ledger.js')
  const { baselinesDir } = await import('../src/trash.js')

  // The session wrote first; the snapshot was taken ten minutes later.
  fs.mkdirSync(path.join(root, '_tmp'), { recursive: true })
  fs.writeFileSync(path.join(root, '_tmp', 'early.log'), 'written before the snapshot')
  const baseline = await captureBaseline(root)
  fs.mkdirSync(baselinesDir(), { recursive: true })
  fs.writeFileSync(path.join(baselinesDir(), 'session-late-2.json'), JSON.stringify(baseline))

  const exec = {
    session: { id: 'session-late-2', header: { cwd: root, createdAt: Date.now() - 10 * 60_000 } },
  }
  const listed = await tool.execute({ mode: 'list' }, exec)
  assert.match(listed, /taken about 10 minute\(s\) after the session started/)
  assert.match(listed, /\? _tmp\/early\.log/)

  const purged = await tool.execute({ mode: 'purge', paths: ['_tmp/early.log'] }, exec)
  assert.match(purged, /moved into trash: 1/)
})

test('purging a path the listing never reported moves nothing', async () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  const exec = { session: { id: 'session-plugin-test-2', header: { cwd: root } } }

  const { captureBaseline } = await import('../src/ledger.js')
  const { baselinesDir } = await import('../src/trash.js')
  const baseline = await captureBaseline(root)
  fs.mkdirSync(baselinesDir(), { recursive: true })
  fs.writeFileSync(path.join(baselinesDir(), 'session-plugin-test-2.json'), JSON.stringify(baseline))

  const out = await tool.execute({ mode: 'purge', paths: ['kept.md'] }, exec)
  assert.match(out, /所选路径均未列入本会话清单，全部拒绝/)
  assert.equal(fs.existsSync(path.join(root, 'kept.md')), true)
})

test('A02-4: cleanup_files deduplicates exact and win32 case/separator variants without trimming, moves the listed spelling once, and reports an unknown path once; restore shares the rule', async () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  const sessionId = 'session-plugin-dedupe'
  const exec = { session: { id: sessionId, header: { cwd: root } } }
  const { captureBaseline } = await import('../src/ledger.js')
  const { baselinesDir, listBatches, trashSummary } = await import('../src/trash.js')
  const baseline = await captureBaseline(root)
  fs.mkdirSync(baselinesDir(), { recursive: true })
  fs.writeFileSync(path.join(baselinesDir(), sessionId + '.json'), JSON.stringify(baseline))
  fs.mkdirSync(path.join(root, '_tmp', 'run'), { recursive: true })
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'notes.log'), 'scratch')
  fs.writeFileSync(path.join(root, ' name.log'), 'leading space')
  fs.writeFileSync(path.join(root, 'name.log'), 'ordinary')
  const filesBefore = trashSummary().files

  const real = '_tmp/run/notes.log'
  const variant = process.platform === 'win32' ? real.toUpperCase() : real
  const slashVariant = process.platform === 'win32' ? real.replaceAll('/', '\\') : real
  if (process.platform === 'win32') assert.notEqual(variant, real, 'the case variant is distinct text on win32')
  const ghost = '_tmp/run/ghost.log'
  const ghostVariant = process.platform === 'win32' ? ghost.toUpperCase() : ghost

  // Non-strings and leading-space variants must never fold onto another file.
  const out = await tool.execute({
    mode: 'purge',
    paths: [variant, real, slashVariant, ghost, ghostVariant, ['name.log']],
  }, exec)
  assert.match(out, /moved into trash: 1 \(/)
  assert.equal((out.match(/not listed/g) || []).length, 2, 'ghost once plus non-string entry refused once')
  assert.match(out, /refused: _tmp\/run\/ghost\.log \(not listed\)/)
  assert.doesNotMatch(out, /failed:/, 'duplicates never turn into a second lstat failure')
  assert.equal(fs.existsSync(path.join(root, real)), false, 'the listed file itself is moved')
  assert.equal(fs.readFileSync(path.join(root, ' name.log'), 'utf8'), 'leading space')
  assert.equal(fs.readFileSync(path.join(root, 'name.log'), 'utf8'), 'ordinary')
  const ownBatch = listBatches().find((manifest) => manifest.sessionId === sessionId)
  assert.ok(ownBatch, 'the dedupe purge wrote its own batch')
  assert.deepEqual(ownBatch.files.map((file) => file.path), [real], 'the manifest records the listing spelling exactly once')
  assert.equal(trashSummary().files, filesBefore + 1, 'the batch counts one moved file')

  // Requesting ' name.log' touches only ' name.log', never 'name.log'.
  const spacePurge = await tool.execute({ mode: 'purge', paths: [' name.log'] }, exec)
  assert.match(spacePurge, /moved into trash: 1 \(/)
  assert.equal(fs.existsSync(path.join(root, ' name.log')), false)
  assert.equal(fs.readFileSync(path.join(root, 'name.log'), 'utf8'), 'ordinary')

  const restored = await tool.execute({
    mode: 'restore',
    paths: [variant, real, slashVariant, ghost, ghostVariant, ['name.log']],
  }, exec)
  assert.match(restored, /restored: 1/)
  assert.equal((restored.match(/failed: _tmp\/run\/ghost\.log/g) || []).length, 1, 'an unknown restore path is reported once')
  assert.equal(fs.existsSync(path.join(root, real)), true)
  assert.equal(fs.readFileSync(path.join(root, real), 'utf8'), 'scratch')
})

test('A02-1/A02-2: POST /purge rejects stale selections, reports partial IO outcomes and leaves sweep scheduled', async (t) => {
  const { attempts, moveToTrash } = await blockExpiredBatch(t)
  moveToTrash({ root: workspace(), sessionId: 'newer', paths: ['kept.md'] })
  const root = workspace()
  const sessionId = 'session-route-purge'
  const sessions = [{ id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }]
  const { ctx, web } = fakeContextWithWeb({
    sessions: { get: (id) => sessions.find((session) => session.id === id), list: () => sessions },
  })
  apply(ctx, {})
  fs.mkdirSync(path.join(root, '_tmp', 'run'), { recursive: true })
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'ok.log'), 'okay')
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'dir.log'), 'x')
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'gone.log'), 'x')
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'busy.log'), 'busy')
  const linkedParent = path.join(root, 'linked-parent')
  const actualParent = path.join(root, 'actual-parent')
  fs.mkdirSync(linkedParent)
  fs.writeFileSync(path.join(linkedParent, 'link.log'), 'through a link')
  const replaced = path.join(root, '_tmp', 'run', 'replaced.log')
  const mtime = new Date(Math.floor(Date.now() / 1000) * 1000)
  fs.writeFileSync(replaced, 'old')
  fs.utimesSync(replaced, mtime, mtime)
  const original = fs.statSync(replaced, { bigint: true })
  fs.writeFileSync(path.join(root, ' name.log'), 'leading space')
  fs.writeFileSync(path.join(root, 'name.log'), 'ordinary')
  if (process.platform !== 'win32') {
    // On a case-insensitive volume the second spelling names the same file.
    const caseTwin = path.join(root, 'NAME.log')
    if (!fs.existsSync(caseTwin)) fs.writeFileSync(caseTwin, 'uppercase')
  }
  const headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
  const base = '/plugins/dsh-session-tidy'

  const started = await callRoute(web.routes, 'POST', base + '/analyze', headers, JSON.stringify({ sessionId }))
  assert.equal(started.status, 200)
  let polled = null
  for (let attempt = 0; attempt < 200; attempt += 1) {
    polled = await callRoute(web.routes, 'GET', base + '/analysis?id=' + started.body.analysisId, headers)
    if (polled.body.state === 'done') break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(polled.body.state, 'done')
  const listed = polled.body.result.entries.map((entry) => entry.path)
  for (const relative of ['_tmp/run/ok.log', '_tmp/run/dir.log', '_tmp/run/gone.log', ' name.log', 'name.log']) {
    assert.ok(listed.includes(relative), relative + ' is in the listing')
  }
  const digest = polled.body.result.digest
  assert.doesNotMatch(JSON.stringify(polled.body), /"(?:dev|ino|birthtimeNs|mtimeNs|ctimeNs|confirmation)"/)

  fs.rmSync(path.join(root, '_tmp', 'run', 'dir.log'))
  fs.mkdirSync(path.join(root, '_tmp', 'run', 'dir.log'))
  fs.rmSync(path.join(root, '_tmp', 'run', 'gone.log'))
  fs.renameSync(linkedParent, actualParent)
  fs.symlinkSync(actualParent, linkedParent, process.platform === 'win32' ? 'junction' : 'dir')
  fs.renameSync(replaced, replaced + '.old')
  fs.writeFileSync(replaced, 'new')
  fs.utimesSync(replaced, mtime, mtime)
  const replacement = fs.statSync(replaced, { bigint: true })
  assert.equal(replacement.size, original.size)
  assert.equal(replacement.mtimeNs, original.mtimeNs)
  assert.notEqual(replacement.ino, original.ino)

  const privatePath = path.join(root, 'private-token.log')
  const unlisted = await callRoute(web.routes, 'POST', base + '/purge', headers,
    JSON.stringify({ analysisId: started.body.analysisId, paths: ['_tmp/run/ok.log', privatePath], digest }))
  assert.equal(unlisted.status, 400, 'one unlisted path still rejects the whole request')
  assert.match(unlisted.body.error, /not in this analysis/)
  assert.doesNotMatch(JSON.stringify(unlisted.body), /private-token/)
  assert.equal(polled.body.result.root, root)
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'run', 'ok.log')), true, 'the rejected request moves nothing')

  const requestPurge = (paths, currentDigest = digest) => callRoute(web.routes, 'POST', base + '/purge', headers,
    JSON.stringify({ analysisId: started.body.analysisId, paths, digest: currentDigest }))
  for (const paths of [[' name.log'], ['_tmp/run/ok.log', ' name.log'], ['_tmp/run/ok.log', 'name.log '],
    ['_tmp/run/ok.log', ['name.log']], ['_tmp/run/ok.log', null]]) {
    const invalid = await requestPurge(paths)
    assert.equal(invalid.status, 400)
    assert.deepEqual(invalid.body, { error: 'selected paths must be nonempty strings without surrounding whitespace' })
    assert.equal(fs.readFileSync(path.join(root, ' name.log'), 'utf8'), 'leading space')
    assert.equal(fs.readFileSync(path.join(root, 'name.log'), 'utf8'), 'ordinary')
    assert.equal(fs.readFileSync(path.join(root, '_tmp', 'run', 'ok.log'), 'utf8'), 'okay')
  }

  const stale = await callRoute(web.routes, 'POST', base + '/purge', headers,
    JSON.stringify({ analysisId: started.body.analysisId, paths: ['_tmp/run/ok.log'], digest: 'not-the-digest' }))
  assert.equal(stale.status, 409)
  assert.match(stale.body.error, /changed since this analysis/)
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'run', 'ok.log')), true, 'the stale request moves nothing')

  for (const relative of ['_tmp/run/dir.log', '_tmp/run/gone.log', '_tmp/run/replaced.log', 'linked-parent/link.log']) {
    const changed = await requestPurge(['_tmp/run/ok.log', relative])
    assert.equal(changed.status, 409)
    assert.deepEqual(changed.body, { error: 'the file list changed since this analysis; run it again' })
    assert.equal(fs.readFileSync(path.join(root, '_tmp', 'run', 'ok.log'), 'utf8'), 'okay')
    assert.equal(fs.readFileSync(replaced, 'utf8'), 'new')
    assert.equal(fs.readFileSync(path.join(actualParent, 'link.log'), 'utf8'), 'through a link')
  }
  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === path.join(root, '_tmp', 'run', 'busy.log')) {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    return rename(from, to)
  })
  const purged = await requestPurge(['_tmp/run/ok.log', '_tmp/run/busy.log', '_tmp/run/ok.log'])
  assert.equal(purged.status, 200, 'a valid digest is not turned into a generic 500 when only some items move')
  assert.equal(purged.body.manifest.files, 1)
  assert.ok(purged.body.manifest.id)
  assert.deepEqual(purged.body.moved.map((file) => file.path), ['_tmp/run/ok.log'])
  assert.deepEqual(purged.body.refused, [])
  assert.deepEqual(purged.body.failed, [{ path: '_tmp/run/busy.log', error: 'file busy' }])
  assert.equal(typeof purged.body.digest, 'string')
  assert.notEqual(purged.body.digest, digest)
  const saved = await callRoute(web.routes, 'POST', base + '/retention', headers, JSON.stringify({ maxDays: 1, maxBytes: 1 }))
  assert.equal(saved.body.saved, true)
  assert.equal(attempts(), 0, 'HTTP purge and saving retention never try to unlink an expired batch')
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'run', 'ok.log')), false)

  const variants = await requestPurge(['name.log', 'NAME.log'], purged.body.digest)
  if (process.platform === 'win32') {
    assert.equal(variants.status, 400)
    assert.deepEqual(variants.body, { error: 'selected paths conflict after case folding' })
    assert.equal(fs.readFileSync(path.join(root, 'name.log'), 'utf8'), 'ordinary')
  } else if (listed.includes('NAME.log')) {
    assert.equal(variants.status, 200)
    assert.deepEqual(variants.body.moved.map(({ path }) => path), ['name.log', 'NAME.log'])
  } else {
    assert.equal(variants.status, 400)
    assert.deepEqual(variants.body, { error: 'paths are not in this analysis' })
    assert.equal(fs.readFileSync(path.join(root, 'name.log'), 'utf8'), 'ordinary')
  }
  assert.equal(fs.readFileSync(path.join(root, ' name.log'), 'utf8'), 'leading space')
  const clock = t.mock.method(Date, 'now', () => polled.body.finishedAt + 30 * 60_000)
  try {
    const expired = await requestPurge(['_tmp/run/busy.log'], purged.body.digest)
    assert.equal(expired.status, 409)
    assert.match(expired.body.error, /unknown or has expired/)
    const missing = await callRoute(web.routes, 'GET', base + '/analysis?id=' + started.body.analysisId, headers)
    assert.equal(missing.status, 404)
    assert.equal(fs.readFileSync(path.join(root, '_tmp/run/busy.log'), 'utf8'), 'busy')
  } finally {
    clock.mock.restore()
  }
})

/** Invoke one registered route with a fake request/response pair. */
async function callRoute(routes, method, url, headers, body) {
  const { EventEmitter } = await import('node:events')
  const pathname = url.split('?')[0]
  const definition = [...routes.values()].find((route) => route.path === pathname)
  assert.ok(definition, 'route ' + pathname + ' is registered')
  const req = new EventEmitter()
  req.method = method
  req.url = url
  req.headers = headers
  req.destroyed = false
  req.destroy = () => { req.destroyed = true }
  const chunks = []
  const res = {
    statusCode: 0,
    headers: null,
    writableEnded: false,
    headersSent: false,
    writeHead(status, extra) {
      this.statusCode = status
      this.headers = extra
      this.headersSent = true
      return this
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)))
      this.writableEnded = true
      return this
    },
  }
  const done = definition.handler(req, res)
  if (body !== undefined) {
    req.emit('data', Buffer.from(body))
  }
  if (!req.destroyed) req.emit('end')
  await done
  const text = Buffer.concat(chunks).toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(text || '{}')
  } catch {
    parsed = { text }
  }
  return { status: res.statusCode, headers: res.headers, body: parsed }
}

test('the settings route reads and writes the retention policy', async () => {
  const { ctx, tools: registered, web } = fakeContextWithWeb()
  apply(ctx, {})
  assert.equal(registered.length, 1)
  const headers = { host: '127.0.0.1:3080' }

  const read = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/retention', headers)
  assert.equal(read.status, 200)
  assert.deepEqual(read.body.policy, { maxDays: 30, maxBytes: 1024 * 1024 * 1024 })
  assert.equal(typeof read.body.file, 'string')

  const written = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/retention',
    { ...headers, 'content-type': 'application/json' },
    JSON.stringify({ maxDays: 7, maxBytes: 209715200 }))
  assert.equal(written.status, 200)
  assert.equal(written.body.saved, true)
  assert.deepEqual(written.body.policy, { maxDays: 7, maxBytes: 209715200 })

  const again = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/retention', headers)
  assert.deepEqual(again.body.policy, { maxDays: 7, maxBytes: 209715200 }, 'the change persists')
})

test('3D: policy-only reads skip trash IO and unreadable statistics never look empty', async (t) => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-stats-'))
  t.after(() => { process.env.DSH_HOME = previousHome })
  const { moveToTrash, trashRoot } = await import('../src/trash.js')
  const root = workspace()
  const { manifest } = moveToTrash({ root, sessionId: 'stats', paths: ['kept.md'] })
  fs.mkdirSync(path.join(trashRoot(), 'unknown'))
  fs.mkdirSync(path.join(trashRoot(), 'pending'))
  fs.writeFileSync(path.join(trashRoot(), 'pending', 'operation.json'), 'private record')
  const { ctx, web, tools } = fakeContextWithWeb()
  apply(ctx, {})
  const route = '/plugins/dsh-session-tidy/retention'
  const headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
  const view = await callRoute(web.routes, 'GET', route, headers)
  assert.deepEqual(view.body.trash, {
    available: true, batches: 1, files: 1, bytes: manifest.bytes,
    abnormal: 2, pending: 1, eligibleBatches: 1, eligibleBytes: manifest.bytes,
  })
  assert.equal(view.body.file, 'config.json')
  const exec = { session: { id: 'stats', header: { cwd: root } } }
  const toolStats = await tools[0].execute({ mode: 'trash' }, exec)
  assert.match(toolStats, /异常 2 项（含待核实 1 项）.*计入容量上限 1 批/)
  assert.doesNotMatch(toolStats, /private record|operation\.json/)
  const listing = await tools[0].execute({ mode: 'list' }, exec)
  assert.equal(listing.includes(root), false)

  const readdir = fs.readdirSync
  let reads = 0
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === trashRoot()) {
      reads += 1
      throw Object.assign(new Error('private diagnostic ' + root), { code: 'EACCES' })
    }
    return readdir(dir, ...args)
  })
  const policy = await callRoute(web.routes, 'GET', route + '?policyOnly=1', headers)
  assert.deepEqual(policy.body, { policy: view.body.policy })
  assert.equal(reads, 0)
  const unavailable = await callRoute(web.routes, 'GET', route, headers)
  assert.deepEqual(unavailable.body.trash, { available: false, error: 'permission denied' })
  assert.match(await tools[0].execute({ mode: 'trash' }, exec), /统计无法读取/)
  const saved = await callRoute(web.routes, 'POST', route, headers, JSON.stringify({ maxDays: 2, maxBytes: 1024 }))
  assert.equal(saved.body.saved, true)
  assert.deepEqual(saved.body.trash, unavailable.body.trash)

  const config = path.join(path.dirname(trashRoot()), 'config.json')
  const unknownConfig = '{ token: "private-config-value"'
  fs.writeFileSync(config, unknownConfig)
  const badRead = await callRoute(web.routes, 'GET', route + '?policyOnly=1', headers)
  assert.deepEqual(badRead.body, { error: 'invalid configuration' })
  const badWrite = await callRoute(web.routes, 'POST', route, headers, JSON.stringify({ maxDays: 3, maxBytes: 1024 }))
  assert.deepEqual(badWrite.body, { error: 'invalid configuration' })
  assert.equal(fs.readFileSync(config, 'utf8'), unknownConfig)
})

test('the settings route refuses bad input and foreign origins', async () => {
  const { ctx, web } = fakeContextWithWeb()
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080' }

  const bad = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/retention',
    { ...headers, 'content-type': 'application/json' }, JSON.stringify({ maxDays: -5, maxBytes: 0 }))
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /maxDays/)

  const wrongType = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/retention',
    { ...headers, 'content-type': 'text/plain' }, 'x')
  assert.equal(wrongType.status, 415)

  const foreign = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/retention',
    { host: '127.0.0.1:3080', origin: 'http://evil.example' })
  assert.equal(foreign.status, 403)

  const rebinding = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/retention',
    { host: 'attacker.example' })
  assert.equal(rebinding.status, 403)
})

function fakeContextWithWeb(services = {}) {
  const registered = []
  const web = { routes: new Map(), register(definition) { web.routes.set(definition.path, definition); return () => {} } }
  const ctx = {
    logger: { warn() {}, info() {} },
    on() {},
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'webServer') return web
      return services[name]
    },
    inject(names, callback) {
      const sub = {
        effect: (fn) => {
          const dispose = typeof fn === 'function' ? fn() : undefined
          return typeof dispose === 'function' ? dispose : () => {}
        },
        get: (name) => (name === 'webServer' ? web : services[name]),
        webServer: web,
        tools: { register: (definition) => { registered.push(definition); return () => {} } },
      }
      if (names.includes('webServer')) { callback(sub); return }
      callback(sub)
    },
  }
  return { ctx, tools: registered, web }
}

test('the analysis routes start a job, poll it and refuse unknown ids', async () => {
  const sessions = [{ id: 'session-route-1', header: { cwd: process.cwd(), createdAt: Date.now(), title: '路由测试' } }]
  const { ctx, web } = fakeContextWithWeb({
    sessions: { get: (id) => sessions.find((session) => session.id === id), list: () => sessions },
  })
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080' }

  const listed = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/sessions', headers)
  assert.equal(listed.status, 200)
  assert.ok(Array.isArray(listed.body.sessions))
  assert.equal(listed.body.sessions.some((row) => row.sessionId === 'session-route-1'), true)

  const started = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/analyze',
    { ...headers, 'content-type': 'application/json' }, JSON.stringify({ sessionId: 'session-route-1' }))
  assert.equal(started.status, 200)
  assert.match(started.body.analysisId, /^[0-9a-f-]{20,}$/)

  const polled = await callRoute(web.routes, 'GET',
    '/plugins/dsh-session-tidy/analysis?id=' + started.body.analysisId, headers)
  assert.equal(polled.status, 200)
  assert.ok(['running', 'done', 'failed'].includes(polled.body.state))

  const missing = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/analysis?id=nope', headers)
  assert.equal(missing.status, 404)

  const purged = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/purge',
    { ...headers, 'content-type': 'application/json' },
    JSON.stringify({ analysisId: 'nope', paths: ['a.txt'], digest: 'd0' }))
  assert.equal(purged.status, 409)
  assert.match(purged.body.error, /unknown or has expired/)
})

test('the session list route defaults to unarchived, serves archived and all, and refuses an unknown mode', async () => {
  const now = 1_700_000_000_000
  const sessions = [
    { id: 'session-route-u1', header: { cwd: 'E:/work', createdAt: now + 5000, title: '未归档一' } },
    { id: 'session-route-a1', header: { cwd: 'E:/work', createdAt: now + 4000, title: '已归档一' } },
    { id: 'route-bare-a2', header: { cwd: 'E:/work', createdAt: now + 3000, title: '已归档二（裸 id）' } },
    { id: 'session-route-u2', header: { cwd: 'E:/work', createdAt: now + 2000, title: '未归档二' } },
  ]
  let archiveReads = 0
  const workspaceRegistry = {
    get archivedSessionIds() { archiveReads += 1; return ['session-route-a1', 'session-route-bare-a2'] },
    list: () => [],
    archiveSession() { throw new Error('the list route must not archive') },
    unarchiveSession() { throw new Error('the list route must not unarchive') },
  }
  const { ctx, web } = fakeContextWithWeb({
    sessions: { get: (id) => sessions.find((session) => session.id === id), list: () => sessions },
    workspaceRegistry,
  })
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080' }
  const base = '/plugins/dsh-session-tidy/sessions'

  const plain = await callRoute(web.routes, 'GET', base, headers)
  assert.equal(plain.status, 200)
  assert.deepEqual(plain.body.sessions.map((row) => row.sessionId), ['session-route-u1', 'session-route-u2'])
  assert.deepEqual(plain.body.sessions.map((row) => row.archived), [false, false])
  assert.equal(archiveReads >= 1, true, 'the default list reads the host archive set')

  const empty = await callRoute(web.routes, 'GET', base + '?archive=', headers)
  assert.deepEqual(empty.body.sessions.map((row) => row.sessionId), ['session-route-u1', 'session-route-u2'], 'an empty archive value falls back to the default')

  const archived = await callRoute(web.routes, 'GET', base + '?archive=archived', headers)
  assert.equal(archived.status, 200)
  assert.deepEqual(archived.body.sessions.map((row) => [row.sessionId, row.archived]), [
    ['session-route-a1', true],
    ['route-bare-a2', true],
  ])

  const all = await callRoute(web.routes, 'GET', base + '?archive=all', headers)
  assert.equal(all.status, 200)
  assert.deepEqual(all.body.sessions.map((row) => [row.sessionId, row.archived]), [
    ['session-route-u1', false],
    ['session-route-a1', true],
    ['route-bare-a2', true],
    ['session-route-u2', false],
  ])

  const invalid = await callRoute(web.routes, 'GET', base + '?archive=everything', headers)
  assert.equal(invalid.status, 400)
  assert.match(invalid.body.error, /archive/)
  assert.equal(Array.isArray(invalid.body.sessions), false, 'an unknown mode returns an error, not a silently complete list')
})

test('the sessions route caps at 100 after archive filtering and hasMore is true only above 100', async () => {
  const now = 1_700_000_000_000
  for (const count of [99, 100, 101]) {
    const unarchived = Array.from({ length: count }, (_, index) => ({
      id: 'session-count-u-' + String(index).padStart(3, '0'),
      header: { cwd: 'E:/work', createdAt: now + index * 1000, title: '未归档计数 ' + index },
    }))
    // Archived sessions are newer than every unarchived one: filtering has to
    // happen before the cap or the counts below would be crowded out.
    const archived = Array.from({ length: 3 }, (_, index) => ({
      id: 'session-count-a-' + index,
      header: { cwd: 'E:/work', createdAt: now + (count + index) * 1000, title: '已归档计数 ' + index },
    }))
    const sessions = [...unarchived, ...archived]
    const workspaceRegistry = {
      archivedSessionIds: archived.map((session) => session.id),
      list: () => [],
      archiveSession() { throw new Error('the list route must not archive') },
      unarchiveSession() { throw new Error('the list route must not unarchive') },
    }
    const { ctx, web } = fakeContextWithWeb({
      sessions: { get: (id) => sessions.find((session) => session.id === id), list: () => sessions },
      workspaceRegistry,
    })
    apply(ctx, {})
    const headers = { host: '127.0.0.1:3080' }
    const base = '/plugins/dsh-session-tidy/sessions'

    const plain = await callRoute(web.routes, 'GET', base, headers)
    assert.equal(plain.status, 200)
    assert.equal(plain.body.sessions.length, Math.min(count, 100), 'unarchived rows after filtering and capping at ' + count)
    assert.equal(plain.body.hasMore, count > 100, 'hasMore is strictly more than 100 at ' + count)
    assert.equal(plain.body.sessions.every((row) => row.archived === false), true, 'newer archived rows never leak into the default view')
    assert.equal(plain.body.sessions[0].sessionId, 'session-count-u-' + String(count - 1).padStart(3, '0'))
    assert.equal(plain.body.sessions.some((row) => row.sessionId === 'session-count-a-0'), false)

    const onlyArchived = await callRoute(web.routes, 'GET', base + '?archive=archived', headers)
    assert.equal(onlyArchived.status, 200)
    assert.equal(onlyArchived.body.sessions.length, 3)
    assert.equal(onlyArchived.body.hasMore, false, 'a short archived view is never capped wording')
    assert.deepEqual(onlyArchived.body.sessions.map((row) => row.archived), [true, true, true])

    const all = await callRoute(web.routes, 'GET', base + '?archive=all', headers)
    assert.equal(all.status, 200)
    assert.equal(all.body.sessions.length, 100)
    assert.equal(all.body.hasMore, true, 'the combined view exceeds 100 at ' + count)
    assert.equal(all.body.sessions[0].sessionId, 'session-count-a-2', 'newest overall row first')
    assert.equal(all.body.sessions.filter((row) => row.archived).length, 3)
  }
})

test('the sessions route searches the whole archive scope by title, cwd and sessionId before capping', async () => {
  const now = 1_700_000_000_000
  const sessions = Array.from({ length: 120 }, (_, index) => ({
    id: 'route-q-new-' + index,
    header: { cwd: 'E:/route/new/' + index, createdAt: now + 10_000 + index, title: '较新不匹配 ' + index },
  }))
  sessions.push(
    { id: 'route-q-title', header: { cwd: 'E:/route/other/logs', createdAt: now + 1000, title: '电脑黑屏提示设置' } },
    { id: 'route-q-cwd', header: { cwd: 'E:/route/电脑黑屏提示设置/logs', createdAt: now + 2000, title: '旧路径' } },
    { id: 'route-q-电脑黑屏-id', header: { cwd: 'E:/route/id', createdAt: now + 3000, title: '旧编号' } },
    { id: 'route-q-archived', header: { cwd: 'E:/route/arch', createdAt: now + 4000, title: '已归档 电脑黑屏' } },
    { id: 'route-q-archived-other', header: { cwd: 'E:/route/arch-other', createdAt: now + 5000, title: '已归档其他' } },
    { id: 'route-q-special', header: { cwd: 'E:/route/special', createdAt: now + 6000, title: '进度 100% & a+b #hash' } },
    { id: 'route-q-decoy', header: { cwd: 'E:/route/decoy', createdAt: now + 7000, title: '进度 100x & aab #hash' } },
  )
  const workspaceRegistry = {
    archivedSessionIds: ['route-q-archived', 'route-q-archived-other'],
    list: () => [],
    archiveSession() { throw new Error('the search route must not archive') },
    unarchiveSession() { throw new Error('the search route must not unarchive') },
  }
  const { ctx, web } = fakeContextWithWeb({
    sessions: { list: () => sessions, get: () => { throw new Error('the search route must not open a session') } },
    workspaceRegistry,
    sessionPersistence: {
      list: async () => { throw new Error('the search route must not list conversations') },
      stat: async () => { throw new Error('the search route must not read a conversation') },
    },
  })
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080' }
  const base = '/plugins/dsh-session-tidy/sessions'
  const q = encodeURIComponent('  电脑黑屏  ')

  const plain = await callRoute(web.routes, 'GET', base, headers)
  assert.equal(plain.status, 200)
  assert.equal(plain.body.sessions.length, 100)
  assert.equal(plain.body.hasMore, true)
  assert.equal(plain.body.total, 125, 'without a query total is the unfiltered archive-scope size')
  assert.equal(plain.body.sessions[0].sessionId, 'route-q-new-119')
  assert.equal(plain.body.sessions.some((row) => row.sessionId === 'route-q-title'), false, 'the old match is outside the newest 100 without a query')

  const searched = await callRoute(web.routes, 'GET', base + '?q=' + q, headers)
  assert.equal(searched.status, 200)
  assert.deepEqual(searched.body.sessions.map((row) => row.sessionId), ['route-q-电脑黑屏-id', 'route-q-cwd', 'route-q-title'], 'trimmed, case-insensitive matching across id, cwd and title before the cap')
  assert.deepEqual([searched.body.total, searched.body.hasMore], [3, false])
  assert.deepEqual(searched.body.sessions.slice(1).map((row) => row.cwd), [
    'E:/route/电脑黑屏提示设置/logs', 'E:/route/other/logs',
  ])
  const parent = await callRoute(web.routes, 'GET', base + '?q=' + encodeURIComponent('/电脑黑屏提示设置/'), headers)
  assert.deepEqual(parent.body.sessions.map(({ cwd }) => cwd), ['E:/route/电脑黑屏提示设置/logs'])
  assert.deepEqual(searched.body.sessions.map((row) => row.archived), [false, false, false])

  const archived = await callRoute(web.routes, 'GET', base + '?archive=archived&q=' + q, headers)
  assert.deepEqual(archived.body.sessions.map((row) => row.sessionId), ['route-q-archived'])
  assert.deepEqual([archived.body.total, archived.body.hasMore], [1, false])
  assert.equal(archived.body.sessions[0].archived, true)

  const all = await callRoute(web.routes, 'GET', base + '?archive=all&q=' + q, headers)
  assert.deepEqual(all.body.sessions.map((row) => row.sessionId), ['route-q-archived', 'route-q-电脑黑屏-id', 'route-q-cwd', 'route-q-title'])
  assert.deepEqual([all.body.total, all.body.hasMore], [4, false])
  assert.equal(all.body.sessions.some((row) => row.sessionId === 'route-q-archived-other'), false)

  const special = await callRoute(web.routes, 'GET', base + '?q=' + encodeURIComponent(' 100% & a+b #hash '), headers)
  assert.equal(special.status, 200)
  assert.deepEqual(special.body.sessions.map((row) => row.sessionId), ['route-q-special'], 'encoded %, &, + and # stay one literal substring')
  assert.deepEqual([special.body.total, special.body.hasMore], [1, false])
  const percent = await callRoute(web.routes, 'GET', base + '?q=' + encodeURIComponent('100%'), headers)
  assert.deepEqual(percent.body.sessions.map((row) => row.sessionId), ['route-q-special'], '% is not a wildcard')

  const blank = await callRoute(web.routes, 'GET', base + '?q=' + encodeURIComponent('   '), headers)
  assert.deepEqual(blank.body, plain.body, 'a whitespace-only q is the same unfiltered response as no q')
  const badArchive = await callRoute(web.routes, 'GET', base + '?archive=everything&q=x', headers)
  assert.equal(badArchive.status, 400)
})

test('the sessions route search total and hasMore cover exactly 100 and 101 matches', async () => {
  const now = 1_700_000_000_000
  const headers = { host: '127.0.0.1:3080' }
  for (const count of [100, 101]) {
    const matches = Array.from({ length: count }, (_, index) => ({
      id: 'route-search-count-match-' + String(index).padStart(3, '0'),
      header: { cwd: 'E:/route/match', createdAt: now + 1000 + index, title: '计数组 命中 ' + index },
    }))
    const newer = Array.from({ length: 120 }, (_, index) => ({
      id: 'route-search-count-new-' + index,
      header: { cwd: 'E:/route/new', createdAt: now + 100_000 + index, title: '较新不匹配 ' + index },
    }))
    const { ctx, web } = fakeContextWithWeb({ sessions: { list: () => [...newer, ...matches] } })
    apply(ctx, {})
    const response = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/sessions?q=' + encodeURIComponent('计数组'), headers)
    assert.equal(response.status, 200)
    assert.equal(response.body.total, count, 'total is the full match count at ' + count)
    assert.equal(response.body.hasMore, count > 100, 'hasMore is strictly above 100 at ' + count)
    assert.equal(response.body.sessions.length, 100)
    assert.equal(response.body.sessions[0].sessionId, 'route-search-count-match-' + String(count - 1).padStart(3, '0'), 'newest match first')
    assert.equal(response.body.sessions.at(-1).sessionId, 'route-search-count-match-' + String(count - 100).padStart(3, '0'))
    assert.equal(response.body.sessions.some((row) => row.sessionId === 'route-search-count-match-000'), count === 100, 'a 101st match pushes the oldest match out of the page')
  }
})
test('the detail title route reads the sidebar title by id from host metadata and reports a missing title as null', async () => {
  const live = { id: 'session-title-route-live', header: { id: 'session-title-route-live' } }
  const coldHeader = { id: 'session-title-route-cold', version: 4, createdAt: 10, cwd: 'E:/work', isSeeded: false }
  let listed = 0
  const { ctx, web } = fakeContextWithWeb({
    sessions: {
      get: (id) => (id === live.id ? live : undefined),
      list: () => { listed += 1; throw new Error('the title route must not list sessions') },
    },
    sessionProjections: {
      getProjections: (session, keys) => (session.id === live.id && keys.join(',') === 'title' ? { values: { title: '实时宿主标题' } } : { values: {} }),
      getProjectionsFromCache: (header, keys) => (header.id === coldHeader.id && keys.join(',') === 'title' ? { values: { title: '缓存侧边栏标题' } } : undefined),
    },
    sessionPersistence: {
      stat: async (id) => (id === coldHeader.id ? { header: coldHeader, revision: 'r1', eventCount: 5 } : undefined),
      list: async () => { listed += 1; throw new Error('the title route must not list persisted sessions') },
    },
  })
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080' }
  const route = (id) => '/plugins/dsh-session-tidy/session-title' + (id === undefined ? '' : '?id=' + encodeURIComponent(id))

  const liveRead = await callRoute(web.routes, 'GET', route(live.id), headers)
  assert.equal(liveRead.status, 200)
  assert.deepEqual(liveRead.body, { sessionId: live.id, title: '实时宿主标题', source: 'live' })

  const coldRead = await callRoute(web.routes, 'GET', route(coldHeader.id), headers)
  assert.equal(coldRead.status, 200)
  assert.deepEqual(coldRead.body, { sessionId: coldHeader.id, title: '缓存侧边栏标题', source: 'cache' })

  const missing = await callRoute(web.routes, 'GET', route('session-title-route-missing'), headers)
  assert.equal(missing.status, 200)
  assert.deepEqual(missing.body, { sessionId: 'session-title-route-missing', title: null, source: null })

  const blank = await callRoute(web.routes, 'GET', route('   '), headers)
  assert.equal(blank.status, 400)
  assert.match(blank.body.error, /id is required/)

  const foreign = await callRoute(web.routes, 'GET', route(live.id), { host: '127.0.0.1:3080', origin: 'http://evil.example' })
  assert.equal(foreign.status, 403)
  assert.equal(listed, 0, 'the title route never reads a session list')
})
test('the preferences route stores analysis settings and keeps the trash policy', async () => {
  const { ctx, web } = fakeContextWithWeb()
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080' }
  const json = { ...headers, 'content-type': 'application/json' }

  const read = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/preferences', headers)
  assert.equal(read.status, 200)
  assert.deepEqual(read.body.preferences, { autoAnalyze: true, modelMode: 'follow', provider: null, model: null, strategy: 'basic' })
  assert.equal(typeof read.body.file, 'string')

  const written = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/preferences', json,
    JSON.stringify({ autoAnalyze: false, modelMode: 'fixed', provider: 'p', model: 'm', strategy: 'deep' }))
  assert.equal(written.status, 200)
  assert.equal(written.body.saved, true)
  assert.deepEqual(written.body.preferences, { autoAnalyze: false, modelMode: 'fixed', provider: 'p', model: 'm', strategy: 'deep' })

  // A trash write must not erase the analysis section, and vice versa.
  const policy = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/retention', json,
    JSON.stringify({ maxDays: 5, maxBytes: 1024 }))
  assert.equal(policy.status, 200)
  const prefsAgain = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/preferences', headers)
  assert.equal(prefsAgain.body.preferences.modelMode, 'fixed')
  assert.equal(prefsAgain.body.preferences.provider, 'p')
  assert.equal(prefsAgain.body.preferences.strategy, 'deep')
  const retentionAgain = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/retention', headers)
  assert.deepEqual(retentionAgain.body.policy, { maxDays: 5, maxBytes: 1024 })

  const bad = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/preferences', json,
    JSON.stringify({ autoAnalyze: 'yes' }))
  assert.equal(bad.status, 400)
  assert.match(bad.body.error, /boolean/)
  const afterBad = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/preferences', headers)
  assert.deepEqual(afterBad.body.preferences, { autoAnalyze: false, modelMode: 'fixed', provider: 'p', model: 'm', strategy: 'deep' })
})

test('the reveal-trash route opens only the plugin trash root', async () => {
  let opened = null
  const { ctx, web } = fakeContextWithWeb()
  apply(ctx, { openTrash: async (dir) => { opened = dir } })
  const headers = { host: '127.0.0.1:3080' }

  const res = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/reveal-trash',
    { ...headers, 'content-type': 'application/json' }, '{}')
  assert.equal(res.status, 200)
  assert.equal(res.body.opened, true)
  assert.deepEqual(res.body, { opened: true })
  assert.match(opened, /(\\|\/)trash$/, 'only the plugin-owned trash root can be opened')

  const wrongMethod = await callRoute(web.routes, 'GET', '/plugins/dsh-session-tidy/reveal-trash', headers)
  assert.equal(wrongMethod.status, 405)

  const failing = fakeContextWithWeb()
  apply(failing.ctx, { openTrash: async () => { throw new Error('no file manager') } })
  const failed = await callRoute(failing.web.routes, 'POST', '/plugins/dsh-session-tidy/reveal-trash',
    { ...headers, 'content-type': 'application/json' }, '{}')
  assert.equal(failed.status, 500)
  assert.deepEqual(failed.body, { error: 'operation failed' })
})

test('the model catalog route mirrors the host directory and degrades without llm', async () => {
  const live = fakeContextWithWeb({
    llm: {
      listProviders: () => [{ id: 'alpha', name: 'Alpha' }],
      listModels: async () => [{ id: 'm1', name: 'Model One' }],
    },
  })
  apply(live.ctx, {})
  const headers = { host: '127.0.0.1:3080' }
  const catalog = await callRoute(live.web.routes, 'GET', '/plugins/dsh-session-tidy/models', headers)
  assert.equal(catalog.status, 200)
  assert.equal(catalog.body.available, true)
  assert.deepEqual(catalog.body.providers, [{ id: 'alpha', name: 'Alpha', models: [{ id: 'm1', name: 'Model One' }] }])

  const absent = fakeContextWithWeb()
  apply(absent.ctx, {})
  const degraded = await callRoute(absent.web.routes, 'GET', '/plugins/dsh-session-tidy/models', headers)
  assert.equal(degraded.status, 200)
  assert.equal(degraded.body.available, false)
  assert.match(degraded.body.error, /listProviders/)
})

function eventContext() {
  const handlers = {}
  const warnings = []
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), info() {} },
    on(name, fn) { handlers[name] = fn },
    effect(fn) {
      const dispose = typeof fn === 'function' ? fn() : undefined
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get() { return undefined },
    inject() {},
  }
  return { ctx, handlers, warnings }
}

const UNSAFE_TOOL_SESSION_IDS = [
  '../outside',
  '..\\outside',
  'a/b',
  'a\\b',
  '/abs',
  'C:\\x',
  '.',
  '..',
  '',
  'session-..',
  'C:x',
]

test('cleanup_files refuses unsafe session ids before touching baseline paths', async () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  for (const sessionId of UNSAFE_TOOL_SESSION_IDS.filter(Boolean)) {
    await assert.rejects(
      () => tool.execute({ mode: 'list', sessionId }, { session: { header: { cwd: root, createdAt: Date.now() } } }),
      /session id/i,
      'explicit id ' + JSON.stringify(sessionId),
    )
  }
  await assert.rejects(
    () => tool.execute({ mode: 'list' }, { session: { id: '../outside', header: { cwd: root, createdAt: Date.now() } } }),
    /session id/i,
    'the id inherited from the calling session is checked too',
  )
  assert.equal(fs.existsSync(path.join(home, 'session-tidy', 'outside.json')), false)
})

test('session/event ignores unsafe session ids without logging or touching baseline storage', async () => {
  const saved = process.env.DSH_HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-event-home-'))
  process.env.DSH_HOME = dir
  try {
    const { ctx, handlers, warnings } = eventContext()
    apply(ctx, {})
    assert.equal(typeof handlers['session/event'], 'function')
    const root = workspace()
    for (const id of UNSAFE_TOOL_SESSION_IDS.filter(Boolean)) {
      assert.doesNotThrow(() => handlers['session/event']({ id, header: { cwd: root, createdAt: Date.now() } }, { type: 'turn/start' }))
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(warnings, [])
    assert.equal(fs.existsSync(path.join(dir, 'session-tidy')), false, 'unsafe events never reach baseline storage')
  } finally {
    process.env.DSH_HOME = saved
  }
})

test('turn start skips corrupt and null baselines before scanning the workspace', async (t) => {
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-event-preserve-'))
  t.after(() => { process.env.DSH_HOME = saved })
  const { baselinesDir, baselinePath, readBaseline } = await import('../src/trash.js')
  fs.mkdirSync(baselinesDir(), { recursive: true })
  const fixtures = [['corrupt-baseline', '{broken'], ['null-baseline', 'null']]
  for (const [id, raw] of fixtures) fs.writeFileSync(baselinePath(id), raw)

  const { ctx, handlers, warnings } = eventContext()
  apply(ctx, {})
  const root = workspace()
  const readdir = fs.readdirSync
  const scans = []
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === root) scans.push(dir)
    return readdir(dir, ...args)
  })
  for (const id of [...fixtures.map(([id]) => id), 'fresh-baseline']) {
    handlers['session/event']({ id, header: { cwd: root } }, { type: 'turn/start' })
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(scans, [root])
  for (const [id, raw] of fixtures) assert.equal(fs.readFileSync(baselinePath(id), 'utf8'), raw)
  assert.equal(readBaseline('fresh-baseline').files['kept.md'][0], 'deliverable'.length)
  assert.deepEqual(warnings, [])
})

test('a baseline write failure is reported and does not escape the host event handler', async () => {
  const saved = process.env.DSH_HOME
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-event-warn-'))
  process.env.DSH_HOME = dir
  try {
    fs.mkdirSync(path.join(dir, 'session-tidy'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'session-tidy', 'baselines'), 'not a directory')
    const { ctx, handlers, warnings } = eventContext()
    apply(ctx, {})
    const root = workspace()
    handlers['session/event']({ id: 'session-write-fails-1', header: { cwd: root, createdAt: Date.now() } }, { type: 'turn/start' })
    const deadline = Date.now() + 2000
    while (warnings.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.ok(warnings.length > 0, 'the host warning path is used')
    assert.match(warnings[0], /baseline for session-write-fails-1 failed/)
    assert.equal(warnings[0].includes(dir), false, 'baseline warning must not expose absolute paths')
  } finally {
    process.env.DSH_HOME = saved
  }
})

test('the analyze route answers 400 for unsafe session ids', async () => {
  const { ctx, web } = fakeContextWithWeb({ sessions: { get: () => undefined, list: () => [] } })
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
  for (const sessionId of UNSAFE_TOOL_SESSION_IDS) {
    const res = await callRoute(web.routes, 'POST', '/plugins/dsh-session-tidy/analyze', headers, JSON.stringify({ sessionId }))
    assert.equal(res.status, 400, 'rejects ' + JSON.stringify(sessionId))
    assert.match(String(res.body.error), /sessionId/)
  }
})

test('baseline file paths are built in exactly one place', () => {
  const hits = []
  for (const name of fs.readdirSync('src').filter((file) => file.endsWith('.js'))) {
    const text = fs.readFileSync(path.join('src', name), 'utf8')
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!/baselinesDir\s*\(/.test(line)) continue
      if (/export\s+function\s+baselinesDir\s*\(/.test(line)) continue
      hits.push(name + ':' + (index + 1) + ': ' + line.trim())
    }
  }
  assert.equal(hits.length, 1, 'one shared baseline path builder, found:\n' + hits.join('\n'))
  assert.match(hits[0], /^trash\.js:/)
  const index = fs.readFileSync(path.join('src', 'index.js'), 'utf8')
  const analyze = fs.readFileSync(path.join('src', 'analyze.js'), 'utf8')
  assert.match(index, /\bhasBaseline\s*\(/)
  assert.match(index, /\bwriteBaseline\s*\(/)
  assert.match(analyze, /\breadBaseline\s*\(/)
  assert.match(analyze, /\bhasBaseline\s*\(/)
  for (const [name, text] of [['index.js', index], ['analyze.js', analyze]]) {
    assert.doesNotMatch(text, /baselinesDir\s*\(/, name + ' must go through the shared baseline helpers')
  }
})

test('startup inspects only the current plugin directory', async (t) => {
  const previousHome = process.env.DSH_HOME
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-startup-isolation-'))
  process.env.DSH_HOME = home
  t.after(() => { process.env.DSH_HOME = previousHome })
  const { pluginHome } = await import('../src/trash.js')
  const sibling = path.join(home, 'previous-data')
  fs.mkdirSync(path.join(sibling, 'trash'), { recursive: true })
  const config = path.join(sibling, 'config.json')
  fs.writeFileSync(config, '{"trash":{"maxDays":10,"maxBytes":4096}}')
  const lstat = fs.lstatSync
  const inspected = []
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (typeof file === 'string' && path.dirname(file) === home && file !== pluginHome()) inspected.push(file)
    return lstat(file, ...args)
  })

  const { ctx } = fakeContextWithWeb()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  apply(ctx, {})
  t.mock.timers.tick(3000)

  assert.deepEqual(inspected, [])
  assert.deepEqual(fs.readdirSync(sibling).sort(), ['config.json', 'trash'])
  assert.equal(fs.readFileSync(config, 'utf8'), '{"trash":{"maxDays":10,"maxBytes":4096}}')
  assert.deepEqual(fs.readdirSync(path.join(sibling, 'trash')), [])
  assert.equal(fs.existsSync(pluginHome()), false)
})

test('3C: cleanup_files handles EXDEV purge and restore and reports pending zero-restore accurately', async (t) => {
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-tool-exdev-'))
  t.after(() => { process.env.DSH_HOME = saved })
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  const file = path.join(root, 'exdev.log')
  fs.writeFileSync(file, 'cross-device tool payload')
  const exec = { session: { id: 'tool-exdev', header: { cwd: root, createdAt: Date.now() - 60_000 } } }
  const rename = fs.renameSync
  const unlink = fs.unlinkSync
  const exdev = t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(from) === 'exdev.log' && path.basename(to) !== 'manifest.json') {
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
    }
    return rename(from, to)
  })

  const purged = await tool.execute({ mode: 'purge', paths: ['exdev.log'] }, exec)
  assert.match(purged, /moved into trash: 1/)
  assert.equal(fs.existsSync(file), false)

  // Auto-rename conflict across EXDEV restore.
  fs.writeFileSync(file, 'already here')
  const restored = await tool.execute({ mode: 'restore', paths: ['exdev.log'] }, exec)
  assert.match(restored, /restored: 1/)
  assert.match(restored, /exdev \(restored 1\)\.log/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'already here')
  assert.equal(fs.readFileSync(path.join(root, 'exdev (restored 1).log'), 'utf8'), 'cross-device tool payload')

  // Zero-restored pending: unlink fails after EXDEV copy receipt during restore.
  await tool.execute({ mode: 'purge', paths: ['exdev.log'] }, exec)
  const blockUnlink = t.mock.method(fs, 'unlinkSync', (target) => {
    if (target.includes(path.sep + 'files' + path.sep) && path.basename(target) === 'exdev.log') {
      throw Object.assign(new Error('locked'), { code: 'EPERM' })
    }
    return unlink(target)
  })
  const pendingRestore = await tool.execute({ mode: 'restore', paths: ['exdev.log'] }, exec)
  assert.match(pendingRestore, /restore: transfer awaiting verification/)
  assert.doesNotMatch(pendingRestore, /^restored:/m)
  assert.doesNotMatch(pendingRestore, /moved back \(trash manifest awaiting verification\): 0/)
  blockUnlink.mock.restore()
  exdev.mock.restore()
})

test('P2-3: connection.requestRejection primary path, missing Host, reveal-trash content-type, and non-object JSON', async () => {
  const seen = []
  let reply = 401
  const { ctx, web } = fakeContextWithWeb({
    connection: {
      requestRejection(req) {
        seen.push(req.url)
        if (reply === 'throw') throw new Error('boom')
        return reply
      },
    },
  })
  apply(ctx, { openTrash: async () => {} })
  const headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
  const base = '/plugins/dsh-session-tidy'

  reply = 401
  const r401 = await callRoute(web.routes, 'GET', base + '/retention', headers)
  assert.equal(r401.status, 401)
  assert.equal(r401.body.text, 'unauthorized')

  reply = 403
  const r403 = await callRoute(web.routes, 'GET', base + '/retention', headers)
  assert.equal(r403.status, 403)
  assert.equal(r403.body.text, 'forbidden')

  reply = undefined
  const ok = await callRoute(web.routes, 'GET', base + '/retention', headers)
  assert.equal(ok.status, 200)

  reply = 'throw'
  const noHost = await callRoute(web.routes, 'GET', base + '/retention', {})
  assert.equal(noHost.status, 403)
  const crossSite = await callRoute(web.routes, 'GET', base + '/retention', { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site' })
  assert.equal(crossSite.status, 403)
  assert.ok(seen.length >= 5)

  reply = undefined
  const wrongType = await callRoute(web.routes, 'POST', base + '/reveal-trash', { host: '127.0.0.1:3080' }, '{}')
  assert.equal(wrongType.status, 415)
  for (const raw of ['null', '[]', '"str"', '123']) {
    const badBody = await callRoute(web.routes, 'POST', base + '/analyze', headers, raw)
    assert.equal(badBody.status, 400, raw)
  }
})

test('4A: cold no-baseline session present only in session_projcache works in both POST /analyze and cleanup_files list', async () => {
  const root = workspace()
  const sessionId = 'cold-projcache-4a'
  const createdAt = Date.now() - 120_000
  fs.writeFileSync(path.join(root, 'cold-artifact.log'), 'hello-cold')
  const { ctx, web, tools } = fakeContextWithWeb({
    storageDomain: {
      get: (domain) => domain === 'session_projcache'
        ? {
            table: (tableName) => tableName === 'sessions'
              ? { get: (id) => id === sessionId ? { identity: { cwd: root, createdAt }, rows: { title: { val: 'Cold Session' } } } : undefined }
              : undefined,
          }
        : undefined,
    },
  })
  apply(ctx, {})
  const headers = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
  const base = '/plugins/dsh-session-tidy'

  const started = await callRoute(web.routes, 'POST', base + '/analyze', headers, JSON.stringify({ sessionId }))
  assert.equal(started.status, 200)
  let polled = null
  for (let attempt = 0; attempt < 200; attempt += 1) {
    polled = await callRoute(web.routes, 'GET', base + '/analysis?id=' + started.body.analysisId, headers)
    if (polled.body.state === 'done' || polled.body.state === 'failed') break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal(polled.body.state, 'done')
  assert.equal(polled.body.result.root, path.resolve(root))
  assert.equal(polled.body.result.approximate, true)
  assert.ok(polled.body.result.entries.some((entry) => entry.path === 'cold-artifact.log' && entry.approx === true))

  const [tool] = tools
  const listing = await tool.execute({ mode: 'list', sessionId }, {})
  assert.match(listing, /baseline captured: never/)
  assert.match(listing, /cold-artifact\.log/)
})

test.describe('D3 trash HTTP routes', async () => {
  const { diagnosticText } = await import('../src/diagnostics.js')
  const { moveToTrash, pluginHome, reconcileTrash, trashRoot } = await import('../src/trash.js')
  const BASE = '/plugins/dsh-session-tidy'
  const LIST_ROUTE = BASE + '/trash-batches'
  const RESTORE_ROUTE = BASE + '/restore'
  const JSON_HEADERS = { host: '127.0.0.1:3080', 'content-type': 'application/json' }
  const GET_HEADERS = { host: '127.0.0.1:3080' }

  let savedHome
  let currentHome
  test.beforeEach(() => {
    savedHome = process.env.DSH_HOME
    currentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-d3-'))
    process.env.DSH_HOME = currentHome
  })
  test.afterEach(() => {
    process.env.DSH_HOME = savedHome
    fs.rmSync(currentHome, { recursive: true, force: true })
  })

  function seedFiles(ws, files) {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(ws, relative)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, content)
    }
  }

  function purgeFiles(ws, files, sessionId = 'd3-session') {
    seedFiles(ws, files)
    const outcome = moveToTrash({ root: ws, sessionId, paths: Object.keys(files) })
    assert.ok(outcome.manifest, JSON.stringify(outcome))
    return outcome.manifest
  }

  function rewriteManifest(batchId, patch) {
    const file = path.join(trashRoot(), batchId, 'manifest.json')
    const current = JSON.parse(fs.readFileSync(file, 'utf8'))
    const next = { ...current, ...patch }
    fs.writeFileSync(file, JSON.stringify(next, null, 2))
    return next
  }

  test.describe('#6 permanent deletion', () => {
    const route = BASE + '/trash-delete'

    async function setup(services = {}) {
      const { ctx, web, tools } = fakeContextWithWeb(services)
      apply(ctx, {})
      const root = workspace()
      const batch = purgeFiles(root, { a: 'abc', b: 'def' })
      const dir = path.join(trashRoot(), batch.id)
      const list = () => callRoute(web.routes, 'GET', LIST_ROUTE, GET_HEADERS)
      const { revision } = (await list()).body.batches[0]
      const input = { batchId: batch.id, root, paths: ['a'], revision }
      const post = body => callRoute(web.routes, 'POST', route, JSON_HEADERS, JSON.stringify(body))
      return { web, tools, input, list, post, dir, copy: name => path.join(dir, 'files', name) }
    }

    test('D2-01 list exposes a stable read-only revision sensitive to file identity', async () => {
      const { input, list, dir, copy } = await setup()
      assert.match(input.revision, /\S/)
      const names = fs.readdirSync(dir)
      const manifest = path.join(dir, 'manifest.json')
      const before = fs.statSync(manifest)
      assert.equal((await list()).body.batches[0].revision, input.revision)
      assert.deepEqual(fs.readdirSync(dir), names)
      assert.equal(fs.statSync(manifest).mtimeMs, before.mtimeMs)
      fs.renameSync(copy('b'), path.join(input.root, 'original'))
      fs.writeFileSync(copy('b'), 'xyz')
      const next = (await list()).body.batches[0].revision
      assert.match(next, /\S/)
      assert.notEqual(next, input.revision)
    })

    for (const partial of [false, true]) {
      test('D2-02 deletion receipt matches disk, partial=' + partial, async (t) => {
        const { post, input, copy, list } = await setup()
        const older = purgeFiles(input.root, { untouched: 'old' })
        rewriteManifest(older.id, { createdAt: '2000-01-01T00:00:00.000Z' })
        if (partial) {
          input.paths.push('b')
          const unlink = fs.unlinkSync
          t.mock.method(fs, 'unlinkSync', file => {
            if (file === copy('b')) throw Object.assign(new Error('private-marker'), { code: 'EACCES' })
            return unlink(file)
          })
        }
        const { status, body } = await post(input)
        assert.equal(status, 200)
        assert.deepEqual(body, {
          batchId: input.batchId, deleted: [{ path: 'a', size: 3 }], pending: [],
          failed: partial ? [{ path: 'b', error: 'permission denied' }] : [], freedBytes: 3,
        })
        assert.equal(fs.existsSync(copy('a')), false)
        assert.equal(fs.readFileSync(copy('b'), 'utf8'), 'def')
        assert.equal(fs.readFileSync(path.join(trashRoot(), older.id, 'files', 'untouched'), 'utf8'), 'old')
        assert.equal((await list()).body.summary.bytes, 6)
      })
    }

    test('D2-03 admission precedes parsing, POST only, bounded JSON', async () => {
      let denied = false
      const { web, copy } = await setup({ connection: { requestRejection: () => denied ? 403 : undefined } })
      assert.equal(web.routes.get(route)?.kind, 'exact')
      for (const [method, raw, status] of [
        ['POST', '{', 403], ['GET', undefined, 405], ['POST', '{', 400], ['POST', ' '.repeat(65537), 413],
      ]) {
        denied = status === 403
        const res = await callRoute(web.routes, method, route, JSON_HEADERS, raw)
        assert.equal(res.status, status)
        assert.equal(fs.readFileSync(copy('a'), 'utf8'), 'abc')
      }
    })

    test('D2-04 malformed requests and stale selections leave all copies intact', async () => {
      const { input, post, copy } = await setup()
      for (const [patch, status] of [
        ...Object.keys(input).map(key => [{ [key]: undefined }, 400]),
        [{ paths: [] }, 400], [{ paths: ['a', '../b'] }, 400], [{ paths: ['a', 'missing'] }, 400],
        [{ batchId: 'missing' }, 409], [{ root: path.join(input.root, 'other') }, 409],
      ]) {
        assert.equal((await post({ ...input, ...patch })).status, status, Object.keys(patch).join())
      }
      rewriteManifest(input.batchId, { note: 'changed' })
      assert.equal((await post(input)).status, 409)
      assert.equal(fs.readFileSync(copy('a'), 'utf8'), 'abc')
      assert.equal(fs.readFileSync(copy('b'), 'utf8'), 'def')
    })

    test('D2-05 tool and purge cannot delete copies, unexpected errors stay private', async (t) => {
      const { input, post, copy, web, tools, dir } = await setup()
      await tools[0].execute({ ...input, mode: 'delete', sessionId: 'd3-session' }, { session: { id: 'd3-session', header: { cwd: input.root } } })
      const purge = await callRoute(web.routes, 'POST', BASE + '/purge', JSON_HEADERS, JSON.stringify(input))
      assert.equal(purge.status, 409)
      assert.equal(fs.readFileSync(copy('a'), 'utf8'), 'abc')
      const stat = fs.lstatSync
      let hit = false
      t.mock.method(fs, 'lstatSync', (file, ...args) => {
        if (file === dir) {
          hit = true
          throw Object.assign(new Error('private-marker ' + dir), { code: 'EIO' })
        }
        return stat(file, ...args)
      })
      const res = await post(input)
      assert.ok(hit)
      assert.equal(res.status, 500)
      assert.deepEqual(res.body, { error: 'operation failed' })
      assert.equal(fs.readFileSync(copy('a'), 'utf8'), 'abc')
    })
  })


  test('D3-T01 exact route registration and per-request admission before body or trash IO', async (t) => {
    let reply = 401
    let admitCalls = 0
    const seen = []
    const { ctx, web } = fakeContextWithWeb({
      connection: {
        admit() {
          admitCalls += 1
          throw new Error('admit must not be called')
        },
        requestRejection(req) {
          seen.push(req.url)
          if (reply === 'throw') throw new Error('boom')
          return reply
        },
      },
    })
    apply(ctx, {})
    assert.equal(web.routes.get(LIST_ROUTE)?.kind, 'exact')
    assert.equal(web.routes.get(RESTORE_ROUTE)?.kind, 'exact')

    const root = trashRoot()
    let trashAccesses = 0
    const { readdirSync, lstatSync } = fs
    t.mock.method(fs, 'readdirSync', (dir, ...args) => {
      if (typeof dir === 'string' && dir.startsWith(root)) trashAccesses += 1
      return readdirSync(dir, ...args)
    })
    t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (typeof file === 'string' && file.startsWith(root)) trashAccesses += 1
      return lstatSync(file, ...args)
    })

    for (const [code, text] of [[401, 'unauthorized'], [403, 'forbidden']]) {
      reply = code
      const listRes = await callRoute(web.routes, 'GET', LIST_ROUTE, GET_HEADERS)
      assert.equal(listRes.status, code)
      assert.equal(listRes.body.text, text)
      assert.equal(listRes.headers['cache-control'], 'no-store')

      const restoreRes = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS, '{}')
      assert.equal(restoreRes.status, code)
      assert.equal(restoreRes.body.text, text)
      assert.equal(restoreRes.headers['cache-control'], 'no-store')
    }

    reply = 'throw'
    const fallbackCases = [
      {},
      { host: 'attacker.example', 'content-type': 'application/json' },
      { host: '127.0.0.1:3080', origin: 'http://evil.example', 'content-type': 'application/json' },
      { host: '127.0.0.1:3080', 'sec-fetch-site': 'cross-site', 'content-type': 'application/json' },
    ]
    for (const headers of fallbackCases) {
      const listRes = await callRoute(web.routes, 'GET', LIST_ROUTE, headers)
      assert.equal(listRes.status, 403)
      const restoreRes = await callRoute(web.routes, 'POST', RESTORE_ROUTE, headers, '{}')
      assert.equal(restoreRes.status, 403)
    }

    const noConn = fakeContextWithWeb()
    apply(noConn.ctx, {})
    for (const headers of fallbackCases) {
      const listRes = await callRoute(noConn.web.routes, 'GET', LIST_ROUTE, headers)
      assert.equal(listRes.status, 403)
      const restoreRes = await callRoute(noConn.web.routes, 'POST', RESTORE_ROUTE, headers, '{}')
      assert.equal(restoreRes.status, 403)
    }

    assert.equal(admitCalls, 0)
    assert.equal(trashAccesses, 0)
    assert.ok(seen.length >= 12)
  })

  test('D3-T02 method, content-type, body size limit, and JSON object validation', async (t) => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})
    const root = trashRoot()
    let trashAccesses = 0
    const { readdirSync } = fs
    t.mock.method(fs, 'readdirSync', (dir, ...args) => {
      if (typeof dir === 'string' && dir.startsWith(root)) trashAccesses += 1
      return readdirSync(dir, ...args)
    })

    for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
      const res = await callRoute(web.routes, method, LIST_ROUTE, JSON_HEADERS, '{}')
      assert.equal(res.status, 405, LIST_ROUTE + ' ' + method)
      assert.deepEqual(res.body, { error: 'GET required' })
      assert.notEqual(diagnosticText(res.body.error), '未知原因')
    }

    for (const method of ['GET', 'PUT', 'DELETE']) {
      const res = await callRoute(web.routes, method, RESTORE_ROUTE, GET_HEADERS)
      assert.equal(res.status, 405, RESTORE_ROUTE + ' ' + method)
      assert.deepEqual(res.body, { error: 'POST required' })
    }

    for (const headers of [GET_HEADERS, { ...GET_HEADERS, 'content-type': 'text/plain' }]) {
      const res = await callRoute(web.routes, 'POST', RESTORE_ROUTE, headers, '{}')
      assert.equal(res.status, 415)
      assert.deepEqual(res.body, { error: 'application/json required' })
    }

    const oversized = JSON.stringify({ batchId: 'b', root: workspace(), paths: ['a'.repeat(65 * 1024)] })
    const tooLarge = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS, oversized)
    assert.equal(tooLarge.status, 413)
    assert.deepEqual(tooLarge.body, { error: 'body too large' })

    for (const raw of ['{broken', 'null', '[]', '"str"', '123']) {
      const res = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS, raw)
      assert.equal(res.status, 400, raw)
      assert.deepEqual(res.body, { error: 'body is not JSON' })
    }

    assert.equal(trashAccesses, 0)
  })

  test('D3-T03 GET /trash-batches is read-only, distinguishes empty vs missing root, sorts valid batches newest-first, and sanitizes abnormal/pending counts', async () => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})

    const missing = await callRoute(web.routes, 'GET', LIST_ROUTE, GET_HEADERS)
    assert.equal(missing.status, 200)
    assert.equal(missing.headers['cache-control'], 'no-store')
    assert.equal(missing.headers['x-content-type-options'], 'nosniff')
    assert.deepEqual(missing.body, {
      batches: [],
      summary: { batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0 },
    })
    assert.equal(fs.existsSync(trashRoot()), false)

    fs.mkdirSync(trashRoot(), { recursive: true })
    const empty = await callRoute(web.routes, 'GET', LIST_ROUTE, GET_HEADERS)
    assert.equal(empty.status, 200)
    assert.deepEqual(empty.body, missing.body)

    const ws = workspace()
    const batchA = purgeFiles(ws, { 'out/report.txt': 'from-A', 'out/a.log': 'log-A' }, 'session-a')
    rewriteManifest(batchA.id, { createdAt: '2020-01-01T00:00:00.000Z' })
    const batchB = purgeFiles(ws, { 'out/report.txt': 'from-B' }, 'session-b')
    rewriteManifest(batchB.id, { createdAt: '2026-01-01T00:00:00.000Z' })

    const brokenDir = path.join(trashRoot(), 'broken-batch')
    fs.mkdirSync(brokenDir)
    fs.writeFileSync(path.join(brokenDir, 'manifest.json'), 'secret-abnormal-marker')

    const pendingDir = path.join(trashRoot(), 'pending-batch')
    fs.mkdirSync(pendingDir)
    fs.writeFileSync(path.join(pendingDir, 'operation.json'), 'secret-pending-marker')
    fs.writeFileSync(path.join(pendingDir, '.copies-00000000-0000-4000-8000-000000000000.jsonl'), 'secret-pending-marker\n')

    const res = await callRoute(web.routes, 'GET', LIST_ROUTE, GET_HEADERS)
    assert.equal(res.status, 200)
    assert.deepEqual(Object.keys(res.body).sort(), ['batches', 'summary'])
    assert.deepEqual(res.body.batches.map((b) => b.batchId), [batchB.id, batchA.id])
    for (const batch of res.body.batches) {
      assert.deepEqual(Object.keys(batch).sort(), ['batchId', 'bytes', 'createdAt', 'files', 'revision', 'root', 'sessionId'])
      assert.match(batch.revision, /\S/)
      for (const file of batch.files) {
        assert.deepEqual(Object.keys(file).sort(), ['path', 'size'])
      }
    }
    assert.deepEqual(res.body.summary, {
      batches: 2,
      files: 3,
      bytes: batchA.bytes + batchB.bytes,
      abnormal: 2,
      pending: 1,
    })

    const serialized = JSON.stringify(res.body)
    for (const leak of [trashRoot(), 'operation.json', '.copies-', 'secret-abnormal-marker', 'secret-pending-marker']) {
      assert.equal(serialized.includes(leak), false, 'response leaked ' + leak)
    }
    assert.equal(fs.existsSync(path.join(trashRoot(), batchA.id)), true)
    assert.equal(fs.readFileSync(path.join(pendingDir, 'operation.json'), 'utf8'), 'secret-pending-marker')
  })

  test('D3-T04 GET /trash-batches returns sanitized 500 when trash root is unreadable', async (t) => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})
    const root = trashRoot()
    fs.mkdirSync(root, { recursive: true })

    for (const [code, expected] of [['EACCES', 'permission denied'], ['EIO', 'operation failed']]) {
      const { readdirSync } = fs
      const mock = t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === root) throw Object.assign(new Error('private-secret-' + code + ' ' + root), { code })
        return readdirSync(dir, ...args)
      })
      const res = await callRoute(web.routes, 'GET', LIST_ROUTE, GET_HEADERS)
      mock.mock.restore()
      assert.equal(res.status, 500, code)
      assert.deepEqual(res.body, { error: expected }, code)
      const serialized = JSON.stringify(res.body)
      assert.equal(serialized.includes(root), false, code)
      assert.equal(serialized.includes('private-secret'), false, code)
    }
  })

  test('D6-A1 POST /restore returns JSON 413 for an oversized body over localhost HTTP', async () => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})
    const server = createServer(web.routes.get(RESTORE_ROUTE).handler)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${RESTORE_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ padding: 'x'.repeat(64 * 1024) }),
        signal: AbortSignal.timeout(3000),
      })
      assert.equal(response.status, 413)
      assert.deepEqual(await response.json(), { error: 'body too large' })
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('D6-A1-1MiB POST /restore returns JSON 413 for a 1 MiB body over localhost HTTP', async () => {
    const bodySize = 1048576
    const emptyBody = JSON.stringify({ padding: '' })
    const body = JSON.stringify({ padding: 'x'.repeat(bodySize - Buffer.byteLength(emptyBody)) })
    assert.equal(Buffer.byteLength(body), bodySize)

    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})
    const server = createServer(web.routes.get(RESTORE_ROUTE).handler)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${RESTORE_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(3000),
      })
      assert.equal(response.status, 413)
      assert.deepEqual(await response.json(), { error: 'body too large' })
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('D3-T05 POST /restore restores exact selection from targeted older batch with auto-rename, forward-slash relative receipt, and zero sweep', async () => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})

    const otherWs = workspace()
    const expired = purgeFiles(otherWs, { 'old.log': 'expired' }, 'expired')
    rewriteManifest(expired.id, { createdAt: '2000-01-01T00:00:00.000Z' })

    const ws = workspace()
    const batchA = purgeFiles(ws, { 'out/report.txt': 'from-A', 'out/stay.log': 'stay' }, 'batch-a')
    rewriteManifest(batchA.id, { createdAt: '2020-01-01T00:00:00.000Z' })
    const batchB = purgeFiles(ws, { 'out/report.txt': 'from-B' }, 'batch-b')
    rewriteManifest(batchB.id, { createdAt: '2026-01-01T00:00:00.000Z' })

    seedFiles(ws, { 'out/report.txt': 'current-workspace' })
    const res = await callRoute(
      web.routes,
      'POST',
      RESTORE_ROUTE,
      { host: '127.0.0.1:3080', 'content-type': 'application/json; charset=utf-8' },
      JSON.stringify({ batchId: batchA.id, root: ws, paths: ['out/report.txt'], ignoredExtra: true }),
    )
    assert.equal(res.status, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.deepEqual(res.body, {
      batchId: batchA.id,
      restored: [{ path: 'out/report.txt', to: 'out/report (restored 1).txt' }],
      failed: [],
      pending: false,
    })
    assert.equal(fs.readFileSync(path.join(ws, 'out', 'report.txt'), 'utf8'), 'current-workspace')
    assert.equal(fs.readFileSync(path.join(ws, 'out', 'report (restored 1).txt'), 'utf8'), 'from-A')
    assert.equal(fs.readFileSync(path.join(trashRoot(), batchB.id, 'files', 'out', 'report.txt'), 'utf8'), 'from-B')
    assert.equal(fs.readFileSync(path.join(trashRoot(), batchA.id, 'files', 'out', 'stay.log'), 'utf8'), 'stay')
    assert.equal(fs.readFileSync(path.join(trashRoot(), expired.id, 'files', 'old.log'), 'utf8'), 'expired')
  })

  test('D3-T06 POST /restore rejects invalid fields and mixed invalid paths with 400 and zero moves', async () => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})

    const ws = workspace()
    const batch = purgeFiles(ws, { 'out/report.txt': 'from-A', 'out/second.log': 'second' })
    const manifestBefore = fs.readFileSync(path.join(trashRoot(), batch.id, 'manifest.json'))

    const badPayloads = [
      { batchId: '', root: ws, paths: ['out/report.txt'] },
      { batchId: '../escape', root: ws, paths: ['out/report.txt'] },
      { batchId: 123, root: ws, paths: ['out/report.txt'] },
      { root: ws, paths: ['out/report.txt'] },
      { batchId: batch.id, root: '', paths: ['out/report.txt'] },
      { batchId: batch.id, root: 'relative/dir', paths: ['out/report.txt'] },
      { batchId: batch.id, root: null, paths: ['out/report.txt'] },
      { batchId: batch.id, root: path.join(pluginHome(), 'nested'), paths: ['out/report.txt'] },
      { batchId: batch.id, root: ws, paths: [] },
      { batchId: batch.id, root: ws, paths: 'out/report.txt' },
      { batchId: batch.id, root: ws },
      { batchId: batch.id, root: ws, paths: ['out/report.txt', 'out/not-in-batch.txt'] },
      { batchId: batch.id, root: ws, paths: ['out/report.txt', 'out'] },
      { batchId: batch.id, root: ws, paths: ['out/report.txt', '../outside.txt'] },
      { batchId: batch.id, root: ws, paths: ['out/report.txt', 'out\\report.txt'] },
      { batchId: batch.id, root: ws, paths: ['out/report.txt', ' out/report.txt'] },
      { batchId: batch.id, root: ws, paths: ['out/report.txt', 'OUT/report.txt'] },
    ]
    for (const payload of badPayloads) {
      const res = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS, JSON.stringify(payload))
      assert.equal(res.status, 400, JSON.stringify(payload))
      assert.equal(typeof res.body.error, 'string', JSON.stringify(payload))
      assert.notEqual(diagnosticText(res.body.error), '未知原因', JSON.stringify(res.body))
      assert.equal(res.body.error.includes(trashRoot()), false, JSON.stringify(res.body))
      assert.equal(res.body.error.includes(ws), false, JSON.stringify(res.body))
    }
    assert.equal(fs.existsSync(path.join(ws, 'out', 'report.txt')), false)
    assert.equal(fs.existsSync(path.join(ws, 'out', 'second.log')), false)
    assert.deepEqual(fs.readFileSync(path.join(trashRoot(), batch.id, 'manifest.json')), manifestBefore)
  })

  test('D3-T07 POST /restore returns 409 with zero moves on stale/mismatched/conflicting batch and never falls back to another batch', async (t) => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})

    const ws = workspace()
    const otherWs = workspace()
    const batch = purgeFiles(ws, { 'a.log': 'first', 'sub/b.log': 'second' })

    const missing = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
      JSON.stringify({ batchId: 'does-not-exist', root: ws, paths: ['a.log'] }))
    assert.equal(missing.status, 409)
    assert.deepEqual(missing.body, { error: 'trash batch is no longer available' })
    assert.notEqual(diagnosticText(missing.body.error), '未知原因')
    assert.equal(fs.existsSync(path.join(ws, 'a.log')), false)

    const mismatch = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
      JSON.stringify({ batchId: batch.id, root: otherWs, paths: ['a.log'] }))
    assert.equal(mismatch.status, 409)
    assert.deepEqual(mismatch.body, { error: 'trash batch belongs to a different workspace' })
    assert.notEqual(diagnosticText(mismatch.body.error), '未知原因')
    assert.equal(fs.existsSync(path.join(ws, 'a.log')), false)
    assert.equal(fs.existsSync(path.join(otherWs, 'a.log')), false)

    const journal = path.join(trashRoot(), batch.id, 'operation.json')
    fs.writeFileSync(journal, 'pending-record')
    const pendingRes = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
      JSON.stringify({ batchId: batch.id, root: ws, paths: ['a.log'] }))
    assert.equal(pendingRes.status, 409)
    assert.notEqual(diagnosticText(pendingRes.body.error), '未知原因')
    assert.equal(fs.existsSync(path.join(ws, 'a.log')), false)
    fs.unlinkSync(journal)

    const targetB = path.join(ws, 'sub', 'b.log')
    fs.mkdirSync(path.dirname(targetB), { recursive: true })
    const { lstatSync, openSync } = fs
    let racedDest = false
    const destMock = t.mock.method(fs, 'lstatSync', (file, ...args) => {
      const stat = lstatSync(file, ...args)
      if (!racedDest && file === targetB && !stat) {
        fs.writeFileSync(targetB, 'competitor', { flag: 'wx' })
        racedDest = true
      }
      return stat
    })
    const destConflict = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
      JSON.stringify({ batchId: batch.id, root: ws, paths: ['a.log', 'sub/b.log'] }))
    destMock.mock.restore()
    assert.equal(racedDest, true)
    assert.equal(destConflict.status, 409)
    assert.deepEqual(destConflict.body, { error: 'destination already exists' })
    assert.notEqual(diagnosticText(destConflict.body.error), '未知原因')
    assert.equal(fs.existsSync(path.join(ws, 'a.log')), false)
    assert.equal(fs.readFileSync(targetB, 'utf8'), 'competitor')
    fs.unlinkSync(targetB)

    const manifestFile = path.join(trashRoot(), batch.id, 'manifest.json')
    const secondCopy = path.join(trashRoot(), batch.id, 'files', 'sub', 'b.log')
    let reads = 0
    let mutated = false
    const readMock = t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === manifestFile && ++reads === 2) {
        fs.renameSync(secondCopy, path.join(currentHome, 'saved-b.log'))
        fs.writeFileSync(secondCopy, 'mutated')
        mutated = true
      }
      return openSync(file, ...args)
    })
    const changedRes = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
      JSON.stringify({ batchId: batch.id, root: ws, paths: ['a.log', 'sub/b.log'] }))
    readMock.mock.restore()
    assert.equal(mutated, true)
    assert.equal(changedRes.status, 409)
    assert.deepEqual(changedRes.body, { error: 'trash batch changed' })
    assert.notEqual(diagnosticText(changedRes.body.error), '未知原因')
    assert.equal(fs.existsSync(path.join(ws, 'a.log')), false)
    assert.equal(fs.existsSync(targetB), false)
  })

  test('D3-T08 POST /restore returns sanitized 500 on preflight I/O error and sanitized 200 partial/pending receipts on execution failure', async (t) => {
    const { ctx, web } = fakeContextWithWeb()
    apply(ctx, {})

    const ws = workspace()
    const batch = purgeFiles(ws, { 'a.log': 'aaa', 'b.log': 'bbb' })
    const manifestFile = path.join(trashRoot(), batch.id, 'manifest.json')
    const { openSync, linkSync, lstatSync } = fs

    for (const code of ['EIO', 'EACCES']) {
      const mock = t.mock.method(fs, 'openSync', (file, ...args) => {
        if (file === manifestFile) throw Object.assign(new Error('private-secret-marker ' + trashRoot()), { code })
        return openSync(file, ...args)
      })
      const res = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
        JSON.stringify({ batchId: batch.id, root: ws, paths: ['a.log'] }))
      mock.mock.restore()
      assert.equal(res.status, 500, code)
      assert.deepEqual(res.body, { error: 'operation failed' }, code)
      assert.equal(fs.existsSync(path.join(ws, 'a.log')), false, code)
    }

    const sourceB = path.join(trashRoot(), batch.id, 'files', 'b.log')
    const busyMock = t.mock.method(fs, 'linkSync', (from, to) => {
      if (from === sourceB) throw Object.assign(new Error('private-secret-busy ' + trashRoot()), { code: 'EBUSY' })
      return linkSync(from, to)
    })
    const partial = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
      JSON.stringify({ batchId: batch.id, root: ws, paths: ['a.log', 'b.log'] }))
    busyMock.mock.restore()
    assert.equal(partial.status, 200)
    assert.deepEqual(Object.keys(partial.body).sort(), ['batchId', 'failed', 'pending', 'restored'])
    assert.deepEqual(partial.body, {
      batchId: batch.id,
      restored: [{ path: 'a.log', to: 'a.log' }],
      failed: [{ path: 'b.log', error: 'file busy' }],
      pending: false,
    })
    assert.equal(JSON.stringify(partial.body).includes('private-secret-busy'), false)
    assert.equal(JSON.stringify(partial.body).includes(trashRoot()), false)

    const targetB = path.join(ws, 'b.log')
    let linked = false
    const pendingLinkMock = t.mock.method(fs, 'linkSync', (from, to) => {
      linkSync(from, to)
      if (from === sourceB && to === targetB) linked = true
    })
    const pendingStatMock = t.mock.method(fs, 'lstatSync', (file, ...args) => {
      if (linked && file === targetB) throw Object.assign(new Error('private-secret-stat ' + trashRoot()), { code: 'EIO' })
      return lstatSync(file, ...args)
    })
    const pendingRes = await callRoute(web.routes, 'POST', RESTORE_ROUTE, JSON_HEADERS,
      JSON.stringify({ batchId: batch.id, root: ws, paths: ['b.log'] }))
    pendingLinkMock.mock.restore()
    pendingStatMock.mock.restore()
    assert.equal(linked, true)
    assert.equal(pendingRes.status, 200)
    assert.deepEqual(pendingRes.body, {
      batchId: batch.id,
      restored: [],
      failed: [{ path: 'b.log', error: 'trash manifest update is awaiting verification' }],
      pending: true,
    })
    const pendingText = JSON.stringify(pendingRes.body)
    assert.equal(pendingText.includes('private-secret-stat'), false)
    assert.equal(pendingText.includes(trashRoot()), false)
    assert.equal(pendingText.includes('operation.json'), false)
    assert.equal(reconcileTrash(), 1)
    assert.equal(fs.readFileSync(sourceB, 'utf8'), 'bbb')
    assert.equal(fs.readFileSync(targetB, 'utf8'), 'bbb')
  })
})

test('issue #5: cleanup_files lists .tmp/.temp with original case, ignores editor/system files, and purges listed temp file', async () => {
  const { ctx, tools } = fakeContext()
  apply(ctx, {})
  const [tool] = tools
  const root = workspace()
  const sessionId = 'session-plugin-issue5'
  const exec = { session: { id: sessionId, header: { cwd: root } } }
  const write = (relative, content) => {
    const target = path.join(root, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }

  write('unchanged.tmp', 'stay')
  const { captureBaseline } = await import('../src/ledger.js')
  const baseline = await captureBaseline(root)
  const { baselinesDir } = await import('../src/trash.js')
  fs.mkdirSync(baselinesDir(), { recursive: true })
  fs.writeFileSync(path.join(baselinesDir(), sessionId + '.json'), JSON.stringify(baseline))

  write('a.tmp', 'tmp-a')
  write('SubDir/Draft.TMP', 'draft-tmp')
  write('c.temp', 'temp-c')
  write('Mixed/Note.TeMp', 'note-temp')
  write('d1/a.swp', 'swap')
  write('d2/b.SWP', 'swap')
  write('d3/c.swo', 'swap')
  write('d4/d.SwO', 'swap')
  write('~$document.docx', 'lock')
  write('sub/NODE_MODULES/hidden.tmp', 'dep-tmp')
  write('d1/THUMBS.DB', 'thumbs')

  const listed = await tool.execute({ mode: 'list' }, exec)
  assert.match(listed, /\+ a\.tmp /)
  assert.match(listed, /\+ SubDir\/Draft\.TMP /)
  assert.match(listed, /\+ c\.temp /)
  assert.match(listed, /\+ Mixed\/Note\.TeMp /)
  assert.doesNotMatch(listed, /unchanged\.tmp/)
  assert.doesNotMatch(listed, /\.swp/i)
  assert.doesNotMatch(listed, /\.swo/i)
  assert.doesNotMatch(listed, /~\$document\.docx/)
  assert.doesNotMatch(listed, /NODE_MODULES/i)
  assert.doesNotMatch(listed, /THUMBS\.DB/i)

  const purged = await tool.execute({ mode: 'purge', paths: ['SubDir/Draft.TMP'] }, exec)
  assert.match(purged, /moved into trash: 1/)
  assert.equal(fs.existsSync(path.join(root, 'SubDir', 'Draft.TMP')), false)
})
