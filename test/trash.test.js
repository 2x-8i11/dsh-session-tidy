import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-home-'))
process.env.DSH_HOME = home

const { moveToTrash, restoreFromTrash, restoreTrashBatch, listBatches, listRestorableBatches, sweepTrash, trashSummary, readRetention, reconcileTrash, writeRetention, retentionFile, baselinesDir, isSafeSessionId, baselinePath, readBaseline, writeBaseline, hasBaseline, pruneEmptyParents, pluginHome } = await import('../src/trash.js')

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-ws-'))
  fs.mkdirSync(path.join(root, '_tmp', 'run'), { recursive: true })
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'notes.log'), 'scratch')
  fs.writeFileSync(path.join(root, 'deliverable.md'), 'keep me')
  return root
}

test('a purge moves the selection aside and keeps it restorable', () => {
  const root = workspace()
  const outcome = moveToTrash({ root, sessionId: 'session-test', paths: ['_tmp/run/notes.log'] })
  assert.ok(outcome.manifest)
  assert.equal(outcome.moved.length, 1)
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'run', 'notes.log')), false)
  // the emptied folders are gone, the deliverable is untouched
  assert.equal(fs.existsSync(path.join(root, '_tmp')), false)
  assert.equal(fs.existsSync(path.join(root, 'deliverable.md')), true)

  const restored = restoreFromTrash({ root, paths: ['_tmp/run/notes.log'] })
  assert.equal(restored.restored.length, 1)
  assert.equal(fs.readFileSync(path.join(root, '_tmp', 'run', 'notes.log'), 'utf8'), 'scratch')
  assert.equal(listBatches().length, 0, 'the empty batch is dropped after a restore')
})

test('a restore never overwrites a file that is already back', () => {
  const root = workspace()
  moveToTrash({ root, sessionId: 'session-test', paths: ['deliverable.md'] })
  fs.writeFileSync(path.join(root, 'deliverable.md'), 'written again by the session')
  const restored = restoreFromTrash({ root, paths: ['deliverable.md'] })
  assert.equal(restored.restored.length, 1)
  assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'written again by the session')
  assert.equal(fs.readFileSync(restored.restored[0].to, 'utf8'), 'keep me')
})

test('a path that leaves the workspace is refused, and the batch is discarded', () => {
  const root = workspace()
  const outcome = moveToTrash({ root, sessionId: 'session-test', paths: ['../outside.txt'] })
  assert.equal(outcome.manifest, null)
  assert.equal(outcome.refused.length, 1)
  assert.equal(trashSummary().batches, 0)
})

test('the summary counts batches, files and bytes', () => {
  const root = workspace()
  moveToTrash({ root, sessionId: 'session-test', paths: ['deliverable.md'] })
  const summary = trashSummary()
  assert.equal(summary.batches, 1)
  assert.equal(summary.files, 1)
  assert.ok(summary.bytes > 0)
})

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-sweep-'))
  process.env.DSH_HOME = dir
  return dir
}

function trashRootOf() {
  return path.join(process.env.DSH_HOME, 'session-tidy', 'trash')
}

/** Make one batch look older than it is; only the manifest carries the date. */
function ageBatch(manifest, days) {
  const file = path.join(trashRootOf(), manifest.id, 'manifest.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  data.createdAt = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
}

test('the sweep drops batches older than the window and keeps the newest', () => {
  freshHome()
  const root = workspace()
  fs.writeFileSync(path.join(root, 'one.md'), 'one')
  const fresh = moveToTrash({ root, sessionId: 'sweep-1', paths: ['one.md'] })
  fs.writeFileSync(path.join(root, 'two.md'), 'two')
  const stale = moveToTrash({ root, sessionId: 'sweep-1', paths: ['two.md'] })
  ageBatch(stale.manifest, 45)

  const swept = sweepTrash({ maxDays: 30, maxBytes: 0 })
  assert.deepEqual(swept.dropped.map((entry) => entry.id), [stale.manifest.id])
  assert.equal(swept.remaining, 1)
  assert.equal(listBatches()[0].id, fresh.manifest.id, 'the newest batch survives')
  assert.equal(fs.existsSync(path.join(trashRootOf(), stale.manifest.id)), false)
})

test('the newest batch is never dropped, even alone and over the cap', () => {
  freshHome()
  const root = workspace()
  const only = moveToTrash({ root, sessionId: 'sweep-2', paths: ['deliverable.md'] })
  ageBatch(only.manifest, 400)
  const swept = sweepTrash({ maxDays: 30, maxBytes: 1 })
  assert.equal(swept.dropped.length, 0)
  assert.equal(swept.remaining, 1)
})

test('the size cap drops the oldest batches first', (t) => {
  freshHome()
  const createdAt = '2026-01-01T00:00:00.000Z'
  t.mock.timers.enable({ apis: ['Date'], now: new Date(createdAt) })
  // Neither ID sort direction matches creation order. The duplicate also forces a retry.
  const suffixes = ['ffff', 'ffff', '0000', '8888']
  t.mock.method(crypto, 'randomBytes', () => Buffer.from(suffixes.shift(), 'hex'))
  const root = workspace()
  for (const name of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(root, name), name)
  const a = moveToTrash({ root, sessionId: 'sweep-3', paths: ['a.txt'] })
  const b = moveToTrash({ root, sessionId: 'sweep-3', paths: ['b.txt'] })
  const c = moveToTrash({ root, sessionId: 'sweep-3', paths: ['c.txt'] })
  const ids = [a.manifest.id, b.manifest.id, c.manifest.id]
  const trashRoot = trashRootOf()
  const readdirSync = fs.readdirSync
  t.mock.method(fs, 'readdirSync', (dir, options) => {
    const entries = readdirSync(dir, options)
    if (dir === trashRoot && options?.withFileTypes) {
      entries.sort((left, right) => ids.indexOf(left.name) - ids.indexOf(right.name))
    }
    return entries
  })
  const batches = listBatches()
  assert.equal(batches.length, 3)
  assert.deepEqual(batches.map((batch) => batch.createdAt), [createdAt, createdAt, createdAt])
  assert.deepEqual(batches.map((batch) => batch.id), [c.manifest.id, b.manifest.id, a.manifest.id])
  const [newest, middle, oldest] = batches.map((batch) => batch.sequence)
  assert.ok([newest, middle, oldest].every(Number.isSafeInteger))
  assert.ok(oldest < middle && middle < newest)

  // A 1-byte cap must drop the two older batches and still keep the newest.
  const swept = sweepTrash({ maxDays: 0, maxBytes: 1 })
  assert.deepEqual(swept.dropped.map((entry) => entry.id), [a.manifest.id, b.manifest.id])
  assert.equal(listBatches().length, 1)
  assert.equal(listBatches()[0].id, c.manifest.id)
})

test('repeated batch ID collisions fail before moving files', (t) => {
  freshHome()
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-01-01T00:00:00.000Z') })
  const randomBytes = t.mock.method(crypto, 'randomBytes', () => Buffer.from('ffff', 'hex'))
  const root = workspace()
  const { manifest } = moveToTrash({ root, sessionId: 'collision', paths: ['deliverable.md'] })
  assert.throws(() => moveToTrash({ root, sessionId: 'collision', paths: ['_tmp/run/notes.log'] }),
    /Could not reserve a unique trash batch directory after 16 attempts/)
  assert.equal(randomBytes.mock.callCount(), 17)
  assert.deepEqual(listBatches(), [manifest])
  assert.equal(fs.readFileSync(path.join(root, '_tmp', 'run', 'notes.log'), 'utf8'), 'scratch')
})

test('zero disables the age rule', () => {
  freshHome()
  const root = workspace()
  fs.writeFileSync(path.join(root, 'x.md'), 'x')
  const batch = moveToTrash({ root, sessionId: 'sweep-4', paths: ['x.md'] })
  ageBatch(batch.manifest, 900)
  const swept = sweepTrash({ maxDays: 0, maxBytes: 0 })
  assert.equal(swept.dropped.length, 0)
  assert.equal(listBatches().length, 1)
})

function storedBatch(root, id, overrides = {}) {
  const entries = overrides.files ?? [{ path: 'a.log', size: 3 }]
  const dir = path.join(trashRootOf(), id)
  const files = path.join(dir, 'files')
  const manifest = path.join(dir, 'manifest.json')
  fs.mkdirSync(files, { recursive: true })
  fs.writeFileSync(path.join(files, 'a.log'), 'abc')
  fs.writeFileSync(manifest, JSON.stringify({
    version: 1,
    id,
    root,
    createdAt: '2000-01-01T00:00:00.000Z',
    sequence: 1,
    sessionId: 'test-session',
    note: null,
    files: entries,
    bytes: entries.reduce((total, file) => total + (file?.size ?? 0), 0),
    ...overrides,
  }))
  return { dir, files, manifest }
}

test('v1 validation binds a manifest to its real batch and rejects unsafe metadata', () => {
  freshHome()
  const root = workspace()
  const invalid = [
    { id: 'victim' },
    { id: '../outside' },
    { version: 2 },
    { createdAt: 'not a date' },
    { createdAt: '2026-02-30T00:00:00.000Z' },
    { sequence: -1 },
    { sessionId: null },
    { note: { text: 'invalid' } },
    { root: 'relative' },
    { root: undefined },
    { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { files: [null] },
    { files: [{ path: 'a//b.log', size: 3 }] },
    { files: [{ path: 'a/../a.log', size: 3 }] },
    { files: [{ path: 'C:/a.log', size: 3 }] },
    { files: [{ path: 'a.log', size: -1 }] },
    { files: [{ path: 'a.log', size: Number.MAX_SAFE_INTEGER }, { path: 'b.log', size: 1 }] },
    { files: [{ path: 'a.log', size: 3 }, { path: 'a.log', size: 3 }] },
    { files: [{ path: 'a.log/b', size: 1 }, { path: 'a.log', size: 3 }] },
  ]
  if (process.platform === 'win32') {
    invalid.push({ files: [{ path: 'a/b', size: 3 }, { path: 'A\\B', size: 3 }] })
  }
  const bad = invalid.map((overrides, index) => storedBatch(root, 'invalid-' + index, overrides))
  const victim = storedBatch(root, 'victim', { createdAt: '2026-01-01T00:00:00.000Z' })
  assert.deepEqual(listBatches().map((batch) => batch.id), ['victim'])
  assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
  assert.equal(restoreFromTrash({ root, paths: ['a.log'] }).restored.length, 1)
  assert.equal(fs.existsSync(victim.dir), false)
  assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
  for (const batch of bad) assert.equal(fs.readFileSync(path.join(batch.files, 'a.log'), 'utf8'), 'abc')
})

test('non-current manifests are counted as abnormal and preserved', () => {
  freshHome()
  const root = workspace()
  const cases = [
    { sequence: undefined },
    { sequence: 0 },
    { sessionId: undefined },
    { note: undefined },
    { createdAt: '2000-01-01T00:00:00Z' },
    { root: '' },
    { root: undefined, files: [] },
    { bytes: undefined },
    { bytes: 0 },
    { bytes: 4 },
    { files: [{ path: 'sub\\a.log', size: 3 }] },
  ]
  const batches = cases.map((overrides, index) => {
    const batch = storedBatch(root, 'invalid-format-' + index, overrides)
    let copy = path.join(batch.files, 'a.log')
    if (overrides.files?.length) {
      const nested = path.join(batch.files, 'sub', 'a.log')
      fs.mkdirSync(path.dirname(nested))
      fs.renameSync(copy, nested)
      copy = nested
    } else if (overrides.files?.length === 0) {
      fs.unlinkSync(copy)
      copy = null
    }
    return { ...batch, copy, raw: fs.readFileSync(batch.manifest, 'utf8') }
  })
  const healthy = moveToTrash({ root, paths: ['deliverable.md'] }).manifest

  assert.equal(reconcileTrash(), 0)
  assert.deepEqual(listBatches(), [healthy])
  assert.equal(trashSummary().abnormal, cases.length)
  assert.equal(restoreFromTrash({ root, paths: ['a.log', 'sub/a.log'] }).restored.length, 0)
  assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
  for (const batch of batches) {
    assert.deepEqual(fs.readdirSync(batch.dir).sort(), ['files', 'manifest.json'])
    assert.equal(fs.readFileSync(batch.manifest, 'utf8'), batch.raw)
    if (batch.copy) assert.equal(fs.readFileSync(batch.copy, 'utf8'), 'abc')
    else assert.deepEqual(fs.readdirSync(batch.files), [])
  }
})

for (const invalidPart of ['operation base', 'published manifest']) {
  test('reconciliation preserves a pending batch with an invalid ' + invalidPart, (t) => {
    freshHome()
    const root = workspace()
    const link = fs.linkSync
    const fault = t.mock.method(fs, 'linkSync', (from, to) => {
      if (path.basename(to) === 'manifest.json') failIO()
      return link(from, to)
    })
    const outcome = moveToTrash({ root, paths: ['deliverable.md'] })
    fault.mock.restore()
    assert.equal(outcome.pending, true)
    const batch = path.join(trashRootOf(), outcome.batchId)
    const journal = path.join(batch, 'operation.json')
    const manifest = path.join(batch, 'manifest.json')
    const operation = JSON.parse(fs.readFileSync(journal, 'utf8'))
    const stage = path.join(batch, '.manifest-' + operation.token + '-' + crypto.randomUUID() + '.tmp')
    fs.writeFileSync(stage, JSON.stringify(operation.base))
    if (invalidPart === 'operation base') {
      delete operation.base.sequence
      fs.writeFileSync(journal, JSON.stringify(operation))
    } else {
      fs.writeFileSync(manifest, JSON.stringify({ ...operation.base, bytes: 0 }))
    }
    const names = fs.readdirSync(batch).sort()
    const metadata = names.filter((name) => name !== 'files').map((name) => {
      const file = path.join(batch, name)
      return [file, fs.readFileSync(file)]
    })

    assert.equal(reconcileTrash(), 1)
    assert.equal(trashSummary().pending, 1)
    assert.equal(restoreFromTrash({ root, paths: ['deliverable.md'] }).restored.length, 0)
    assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
    assert.deepEqual(fs.readdirSync(batch).sort(), names)
    for (const [file, raw] of metadata) assert.deepEqual(fs.readFileSync(file), raw)
    assert.equal(fs.readFileSync(path.join(batch, 'files', 'deliverable.md'), 'utf8'), 'keep me')
    assert.equal(fs.existsSync(path.join(root, 'deliverable.md')), false)
    if (invalidPart === 'operation base') {
      const recreated = path.join(root, 'deliverable.md')
      fs.writeFileSync(recreated, 'replacement')
      const retry = moveToTrash({ root, paths: ['deliverable.md'] })
      assert.equal(retry.moved.length, 0)
      assert.match(retry.failed[0].error, /awaiting verification/)
      assert.equal(fs.readFileSync(recreated, 'utf8'), 'replacement')
      const other = workspace()
      assert.equal(moveToTrash({ root: other, paths: ['deliverable.md'] }).moved.length, 1)
    }
  })
}

test('an unsupported complete prewrite preserves all staging evidence', (t) => {
  freshHome()
  const root = workspace()
  const link = fs.linkSync
  const fault = t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') failIO()
    return link(from, to)
  })
  const outcome = moveToTrash({ root, paths: ['deliverable.md'] })
  fault.mock.restore()
  assert.equal(outcome.pending, true)
  const batch = path.join(trashRootOf(), outcome.batchId)
  const journal = path.join(batch, 'operation.json')
  const operation = JSON.parse(fs.readFileSync(journal, 'utf8'))
  delete operation.base.sequence
  const raw = JSON.stringify(operation)
  const complete = path.join(batch, '.prewrite-ffffffff-ffff-ffff-ffff-ffffffffffff.tmp')
  const partial = path.join(batch, '.prewrite-00000000-0000-0000-0000-000000000000.tmp')
  fs.renameSync(journal, complete)
  fs.writeFileSync(complete, raw)
  fs.writeFileSync(partial, '{"version":1,')

  assert.equal(reconcileTrash(), 1)
  assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
  assert.equal(fs.readFileSync(complete, 'utf8'), raw)
  assert.equal(fs.readFileSync(partial, 'utf8'), '{"version":1,')
  assert.equal(fs.readFileSync(path.join(batch, 'files', 'deliverable.md'), 'utf8'), 'keep me')
  assert.equal(fs.existsSync(path.join(batch, 'manifest.json')), false)
})

test('an inline copy identity keeps a batch pending even with a matching copy receipt', (t) => {
  freshHome()
  const root = workspace()
  const source = path.join(root, 'deliverable.md')
  const rename = fs.renameSync
  const crossDevice = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === source) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
    return rename(from, to)
  })
  const link = fs.linkSync
  const publication = t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') failIO()
    return link(from, to)
  })
  const outcome = moveToTrash({ root, paths: ['deliverable.md'] })
  crossDevice.mock.restore()
  publication.mock.restore()
  assert.equal(outcome.pending, true)
  const batch = path.join(trashRootOf(), outcome.batchId)
  const journal = path.join(batch, 'operation.json')
  const operation = JSON.parse(fs.readFileSync(journal, 'utf8'))
  const receipt = path.join(batch, '.copies-' + operation.token + '.jsonl')
  const receiptRaw = fs.readFileSync(receipt, 'utf8')
  operation.items[0].copy = JSON.parse(receiptRaw).copy
  const journalRaw = JSON.stringify(operation)
  fs.writeFileSync(journal, journalRaw)
  const names = fs.readdirSync(batch).sort()

  assert.equal(reconcileTrash(), 1)
  assert.equal(trashSummary().pending, 1)
  assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
  assert.deepEqual(fs.readdirSync(batch).sort(), names)
  assert.equal(fs.readFileSync(journal, 'utf8'), journalRaw)
  assert.equal(fs.readFileSync(receipt, 'utf8'), receiptRaw)
  assert.equal(fs.readFileSync(path.join(batch, 'files', 'deliverable.md'), 'utf8'), 'keep me')
  assert.equal(fs.existsSync(source), false)
})

test('both retention limits preserve incomplete or unregistered batches', (t) => {
  freshHome()
  const root = workspace()
  const missing = storedBatch(root, 'missing-copy', {
    files: [{ path: 'a.log', size: 3 }, { path: 'missing.log', size: 2 }],
  })
  const extra = storedBatch(root, 'extra-copy')
  fs.writeFileSync(path.join(extra.files, 'extra.log'), 'preserve')
  const malformed = storedBatch(root, 'bad-json')
  fs.writeFileSync(malformed.manifest, '{')
  const noManifest = storedBatch(root, 'missing-manifest')
  fs.unlinkSync(noManifest.manifest)
  const changed = storedBatch(root, 'changed-copy')
  fs.appendFileSync(path.join(changed.files, 'a.log'), 'more')
  const blocked = storedBatch(root, 'unreadable-copy')
  const blockedManifest = storedBatch(root, 'unreadable-manifest')
  const open = fs.openSync
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === path.join(blocked.files, 'a.log') || file === blockedManifest.manifest) {
      throw Object.assign(new Error('unreadable file'), { code: 'EACCES' })
    }
    return open(file, ...args)
  })
  const healthy = storedBatch(root, 'healthy')
  const newest = storedBatch(root, 'newest', { createdAt: '2026-01-01T00:00:00.000Z' })
  const result = sweepTrash({ maxDays: 1, maxBytes: 1 })
  assert.deepEqual(result.dropped.map(({ id }) => id), ['healthy'])
  assert.equal(result.remainingEligibleBytes, trashSummary().eligibleBytes)
  assert.equal(fs.existsSync(healthy.dir), false)
  for (const batch of [missing, extra, malformed, noManifest, changed, blocked, blockedManifest, newest]) {
    assert.equal(fs.existsSync(path.join(batch.files, 'a.log')), true)
  }
  assert.equal(fs.readFileSync(path.join(extra.files, 'extra.log'), 'utf8'), 'preserve')
})

test('newer incomplete or empty batches neither displace protection nor count toward the cap', () => {
  freshHome()
  const root = workspace()
  const oldest = storedBatch(root, 'oldest')
  const newestValid = storedBatch(root, 'newest-valid', { createdAt: '2001-01-01T00:00:00.000Z' })
  const abnormal = storedBatch(root, 'newer-incomplete', {
    files: [{ path: 'a.log', size: 3 }, { path: 'missing.log', size: 10_000 }],
    createdAt: '2002-01-01T00:00:00.000Z',
  })
  const empty = storedBatch(root, 'newer-empty', { files: [], createdAt: '2003-01-01T00:00:00.000Z' })
  fs.unlinkSync(path.join(empty.files, 'a.log'))
  const capacity = sweepTrash({ maxDays: 0, maxBytes: 6 })
  assert.deepEqual(capacity.dropped, [])
  assert.equal(capacity.remainingEligibleBytes, 6)
  assert.equal(capacity.remainingBytes, 10_009)
  const age = sweepTrash({ maxDays: 1, maxBytes: 1 })
  assert.deepEqual(age.dropped.map(({ id }) => id), ['oldest'])
  assert.equal(age.remainingEligibleBytes, 3)
  assert.equal(fs.existsSync(oldest.dir), false)
  for (const batch of [newestValid, abnormal, empty]) assert.equal(fs.existsSync(batch.dir), true)
})

test('a deletion failure counts only bytes unlinked and stops further eviction', (t) => {
  freshHome()
  const root = workspace()
  const oldest = storedBatch(root, 'oldest', {
    files: [{ path: 'a.log', size: 3 }, { path: 'b.log', size: 4 }],
  })
  fs.writeFileSync(path.join(oldest.files, 'b.log'), 'data')
  const middle = storedBatch(workspace(), 'middle', { createdAt: '2001-01-01T00:00:00.000Z' })
  const newest = storedBatch(workspace(), 'newest', { createdAt: '2002-01-01T00:00:00.000Z' })
  const before = fs.readFileSync(oldest.manifest, 'utf8')
  const unlink = fs.unlinkSync
  const deleted = []
  const failEvictionUnlink = t.mock.method(fs, 'unlinkSync', (file) => {
    if (path.dirname(file) === oldest.files && deleted.length) {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    }
    unlink(file)
    if (path.dirname(file) === oldest.files) deleted.push(file)
  })
  const swept = sweepTrash({ maxDays: 0, maxBytes: 1 })
  const expectedBytes = path.basename(deleted[0]) === 'a.log' ? 3 : 4
  assert.deepEqual(swept.dropped, [])
  assert.deepEqual(swept.failed, [{
    id: 'oldest', bytes: expectedBytes, reason: 'over the 1-byte cap', error: 'permission denied',
  }])
  assert.equal(swept.freed, expectedBytes)
  assert.equal(swept.remainingEligibleBytes, 6)
  assert.equal(swept.remainingBytes, 13)
  assert.equal(fs.readFileSync(oldest.manifest, 'utf8'), before)
  assert.equal(fs.readdirSync(oldest.files).length, 1)
  for (const batch of [middle, newest]) assert.equal(fs.readFileSync(path.join(batch.files, 'a.log'), 'utf8'), 'abc')
  const [survivor] = fs.readdirSync(oldest.files)
  const contents = fs.readFileSync(path.join(oldest.files, survivor), 'utf8')
  const secondSweep = sweepTrash({ maxDays: 0, maxBytes: 1 })
  assert.deepEqual(secondSweep.failed, [])
  assert.deepEqual(secondSweep.dropped.map(({ id }) => id), ['middle'])
  assert.equal(fs.readFileSync(oldest.manifest, 'utf8'), before)
  failEvictionUnlink.mock.restore()
  const restored = restoreFromTrash({ root, paths: [survivor] })
  assert.deepEqual(restored.failed, [])
  assert.equal(restored.restored.length, 1)
  assert.equal(fs.readFileSync(restored.restored[0].to, 'utf8'), contents)
  assert.equal(fs.existsSync(path.join(oldest.files, survivor)), false)
})

test('a failure before the first unlink leaves a complete batch in the eligible total', (t) => {
  freshHome()
  const root = workspace()
  const oldest = storedBatch(root, 'oldest')
  storedBatch(root, 'newest', { createdAt: '2001-01-01T00:00:00.000Z' })
  const unlink = fs.unlinkSync
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === path.join(oldest.files, 'a.log')) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    unlink(file)
  })
  const swept = sweepTrash({ maxDays: 0, maxBytes: 1 })
  assert.deepEqual(swept.dropped, [])
  assert.equal(swept.failed[0].id, 'oldest')
  assert.equal(swept.freed, 0)
  assert.equal(swept.remainingBytes, 6)
  assert.equal(swept.remainingEligibleBytes, 6)
  assert.equal(fs.readFileSync(path.join(oldest.files, 'a.log'), 'utf8'), 'abc')
})
test('a final directory removal failure retains the original manifest', (t) => {
  freshHome()
  const root = workspace()
  const oldest = storedBatch(root, 'oldest')
  storedBatch(root, 'newest', { createdAt: '2001-01-01T00:00:00.000Z' })
  const before = fs.readFileSync(oldest.manifest, 'utf8')
  const rmdir = fs.rmdirSync
  t.mock.method(fs, 'rmdirSync', (dir) => {
    if (dir === oldest.dir) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    rmdir(dir)
  })
  const swept = sweepTrash({ maxDays: 0, maxBytes: 1 })
  assert.deepEqual(swept.dropped, [])
  assert.equal(swept.failed[0].id, 'oldest')
  assert.equal(swept.freed, 3)
  assert.equal(fs.readFileSync(oldest.manifest, 'utf8'), before)
})

test('partial restore removes only successful rows and keeps a missing copy reportable', () => {
  freshHome()
  const root = workspace()
  const { files, manifest } = storedBatch(root, 'partial', {
    files: [{ path: 'sub/a.log', size: 3 }, { path: 'sub/missing.log', size: 4 }],
  })
  fs.mkdirSync(path.join(files, 'sub'))
  fs.renameSync(path.join(files, 'a.log'), path.join(files, 'sub', 'a.log'))
  const outcome = restoreFromTrash({ root, paths: ['sub'] })
  assert.deepEqual(outcome.restored.map((file) => file.path), ['sub/a.log'])
  assert.deepEqual(outcome.failed, [{ path: 'sub/missing.log', error: 'the trash copy is gone' }])
  assert.equal(fs.readFileSync(path.join(root, 'sub', 'a.log'), 'utf8'), 'abc')
  const updated = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  assert.deepEqual(updated.files, [{ path: 'sub/missing.log', size: 4 }])
  assert.equal(updated.bytes, 4)
  assert.deepEqual(trashSummary(), { available: true, batches: 0, files: 0, bytes: 0, abnormal: 1, pending: 0, eligibleBatches: 0, eligibleBytes: 0 })
  assert.deepEqual(restoreFromTrash({ root, paths: ['sub/missing.log'] }).failed, outcome.failed)
})

test('successful partial restores update one manifest and lower the eligible capacity', (t) => {
  freshHome()
  const root = workspace()
  const oldest = storedBatch(root, 'oldest')
  const newest = storedBatch(root, 'newest', {
    createdAt: '2001-01-01T00:00:00.000Z',
    files: [{ path: 'a.log', size: 3 }, { path: 'b.log', size: 4 }, { path: 'c.log', size: 5 }],
  })
  fs.writeFileSync(path.join(newest.files, 'b.log'), 'four')
  fs.writeFileSync(path.join(newest.files, 'c.log'), 'five!')
  const rename = fs.renameSync
  let updates = 0
  t.mock.method(fs, 'renameSync', (source, target) => {
    if (target === newest.manifest) updates += 1
    rename(source, target)
  })
  const restored = restoreFromTrash({ root, paths: ['a.log', 'b.log'] })
  assert.deepEqual(restored.restored.map(({ path: name }) => name), ['a.log', 'b.log'])
  assert.deepEqual(restored.failed, [])
  assert.equal(updates, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(newest.manifest, 'utf8')).files, [{ path: 'c.log', size: 5 }])
  const capacity = sweepTrash({ maxDays: 0, maxBytes: 8 })
  assert.deepEqual(capacity.dropped, [])
  assert.equal(capacity.remainingEligibleBytes, 8)
  assert.equal(trashSummary().bytes, 8)
  assert.equal(fs.existsSync(oldest.dir), true)
})

test('overlapping restore requests can reach the older batch after the newest match succeeds', () => {
  freshHome()
  const root = workspace()
  for (const [id, contents] of [['oldest', 'old'], ['newest', 'new']]) {
    const { files } = storedBatch(root, id, {
      createdAt: id === 'oldest' ? '2000-01-01T00:00:00.000Z' : '2001-01-01T00:00:00.000Z',
      files: [{ path: 'sub/a.log', size: 3 }],
    })
    fs.mkdirSync(path.join(files, 'sub'))
    fs.unlinkSync(path.join(files, 'a.log'))
    fs.writeFileSync(path.join(files, 'sub', 'a.log'), contents)
  }
  const result = restoreFromTrash({ root, paths: ['sub', 'sub/a.log'] })
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.restored.map(({ to }) => fs.readFileSync(to, 'utf8')), ['new', 'old'])
  assert.equal(listBatches().length, 0)
})

test('POSIX paths may contain colons while drive syntax is refused', { skip: process.platform === 'win32' }, () => {
  freshHome()
  const root = workspace()
  const name = 'report:old.log'
  fs.writeFileSync(path.join(root, name), 'keep')
  fs.writeFileSync(path.join(root, 'C:drive.log'), 'untouched')
  const moved = moveToTrash({ root, sessionId: 'posix', paths: [name, 'C:drive.log'] })
  assert.deepEqual(moved.moved.map((file) => file.path), [name])
  assert.deepEqual(moved.refused.map((file) => file.path), ['C:drive.log'])
  assert.equal(listBatches()[0].files[0].path, name)
  assert.equal(sweepTrash().remainingEligibleBytes, 4)
  assert.equal(restoreFromTrash({ root, paths: [name] }).restored.length, 1)
  assert.equal(fs.readFileSync(path.join(root, name), 'utf8'), 'keep')
  assert.equal(fs.readFileSync(path.join(root, 'C:drive.log'), 'utf8'), 'untouched')
})

test('invalid notes are rejected before any workspace file is moved', () => {
  freshHome()
  const root = workspace()
  assert.throws(() => moveToTrash({ root, paths: ['deliverable.md'], note: {} }), /note must be a string or null/)
  assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'keep me')
  assert.deepEqual(listBatches(), [])
})

test('retention rechecks the observed batch instead of trusting an earlier listing', (t) => {
  freshHome()
  const root = workspace()
  const stale = storedBatch(root, 'stale')
  const newest = storedBatch(root, 'newest', { createdAt: '2026-01-01T00:00:00.000Z' })
  const readdir = fs.readdirSync
  let scans = 0
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === stale.files && ++scans === 2) fs.writeFileSync(path.join(stale.files, 'late.log'), 'late arrival')
    return readdir(dir, ...args)
  })
  const swept = sweepTrash({ maxDays: 0, maxBytes: 1 })
  assert.deepEqual(swept.dropped, [])
  assert.equal(swept.failed[0].id, 'stale')
  assert.equal(swept.freed, 0)
  assert.equal(fs.readFileSync(path.join(stale.files, 'a.log'), 'utf8'), 'abc')
  assert.equal(fs.readFileSync(path.join(stale.files, 'late.log'), 'utf8'), 'late arrival')
  assert.equal(fs.existsSync(newest.dir), true)
})

test('linked plugin storage and linked workspace parents are refused', () => {
  freshHome()
  const root = workspace()
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-outside-'))
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  fs.symlinkSync(outside, pluginHome(), linkType)
  assert.throws(() => moveToTrash({ root, sessionId: 'links', paths: ['deliverable.md'] }), /symbolic link/)
  assert.deepEqual(listBatches(), [])
  assert.deepEqual(sweepTrash().dropped, [])
  assert.deepEqual(fs.readdirSync(outside), [])
  if (process.platform === 'win32') fs.rmdirSync(pluginHome())
  else fs.unlinkSync(pluginHome())
  fs.mkdirSync(pluginHome())
  fs.symlinkSync(outside, trashRootOf(), linkType)
  assert.throws(() => moveToTrash({ root, sessionId: 'links', paths: ['deliverable.md'] }), /symbolic link/)
  assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'keep me')

  freshHome()
  fs.writeFileSync(path.join(outside, 'a.log'), 'outside')
  fs.symlinkSync(outside, path.join(root, 'linked'), linkType)
  const moved = moveToTrash({ root, sessionId: 'links', paths: ['linked/a.log'] })
  assert.equal(moved.manifest, null)
  assert.match(moved.refused[0].error, /symbolic link/)
  const { files } = storedBatch(root, 'linked-target', { files: [{ path: 'linked/a.log', size: 3 }] })
  fs.mkdirSync(path.join(files, 'linked'))
  fs.renameSync(path.join(files, 'a.log'), path.join(files, 'linked', 'a.log'))
  const restored = restoreFromTrash({ root, paths: ['linked/a.log'] })
  assert.equal(restored.restored.length, 0)
  assert.match(restored.failed[0].error, /symbolic link/)
  assert.equal(fs.readFileSync(path.join(outside, 'a.log'), 'utf8'), 'outside')
  assert.equal(fs.readFileSync(path.join(files, 'linked', 'a.log'), 'utf8'), 'abc')
})

test('linked batch, manifest, files root and descendant never authorize cleanup', () => {
  freshHome()
  const root = workspace()
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-linked-'))
  fs.writeFileSync(path.join(outside, 'a.log'), 'abc')
  const linkedBatch = storedBatch(root, 'linked-batch')
  const movedBatch = path.join(outside, 'batch')
  fs.renameSync(linkedBatch.dir, movedBatch)
  fs.symlinkSync(movedBatch, linkedBatch.dir, linkType)
  const linkedManifest = storedBatch(root, 'linked-manifest')
  const outsideManifest = path.join(outside, 'manifest.json')
  fs.renameSync(linkedManifest.manifest, outsideManifest)
  fs.linkSync(outsideManifest, linkedManifest.manifest)
  const linkedFiles = storedBatch(root, 'linked-files')
  fs.unlinkSync(path.join(linkedFiles.files, 'a.log'))
  fs.rmdirSync(linkedFiles.files)
  fs.symlinkSync(outside, linkedFiles.files, linkType)
  const linkedChild = storedBatch(root, 'linked-child', { files: [{ path: 'sub/a.log', size: 3 }] })
  fs.unlinkSync(path.join(linkedChild.files, 'a.log'))
  fs.symlinkSync(outside, path.join(linkedChild.files, 'sub'), linkType)
  storedBatch(root, 'newest', { createdAt: '2026-01-01T00:00:00.000Z', root: workspace() })
  assert.deepEqual(listBatches().map(({ id }) => id), ['newest', 'linked-files', 'linked-child'])
  const restored = restoreFromTrash({ root, paths: ['a.log', 'sub/a.log'] })
  assert.equal(restored.restored.length, 0)
  assert.ok(restored.failed.every(({ error }) => /symbolic link/.test(error)))
  assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
  for (const batch of [linkedBatch, linkedManifest, linkedFiles, linkedChild]) {
    assert.equal(fs.existsSync(batch.dir), true)
  }
  assert.equal(fs.readFileSync(path.join(outside, 'a.log'), 'utf8'), 'abc')
})

test('a destination created before exclusive reservation survives a failed move', (t) => {
  freshHome()
  const root = workspace()
  const open = fs.openSync
  let collision
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    if (flags === 'wx' && path.basename(file) === 'deliverable.md' && !collision) {
      collision = file
      fs.writeFileSync(file, 'other data')
    }
    return open(file, flags, ...args)
  })
  const outcome = moveToTrash({ root, sessionId: 'collision', paths: ['deliverable.md'] })
  assert.equal(outcome.manifest, null)
  assert.equal(outcome.failed.length, 1)
  assert.equal(fs.readFileSync(collision, 'utf8'), 'other data')
  assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'keep me')
})

test('retention limits round-trip through the config file', () => {
  freshHome()
  assert.deepEqual(readRetention(), { maxDays: 30, maxBytes: 1024 * 1024 * 1024 }, 'defaults when no file exists')
  writeRetention({ maxDays: 7, maxBytes: 200 * 1024 * 1024 })
  assert.deepEqual(readRetention(), { maxDays: 7, maxBytes: 200 * 1024 * 1024 })
  const raw = JSON.parse(fs.readFileSync(retentionFile(), 'utf8'))
  assert.deepEqual(raw.trash, { maxDays: 7, maxBytes: 200 * 1024 * 1024 })
})

test('missing and preferences-only configs use defaults, while zero disables both limits', () => {
  for (const config of [undefined, { panel: { autoAnalyze: false } }, { trash: { maxDays: 0, maxBytes: 0 } }]) {
    freshHome()
    const old = storedBatch(workspace(), 'old')
    const latest = storedBatch(workspace(), 'latest', { createdAt: new Date().toISOString() })
    if (config) fs.writeFileSync(retentionFile(), JSON.stringify(config))
    const disabled = Boolean(config?.trash)
    const swept = sweepTrash()
    assert.deepEqual(swept.policy, disabled ? config.trash : { maxDays: 30, maxBytes: 1073741824 })
    assert.equal(fs.existsSync(path.join(old.files, 'a.log')), disabled)
    assert.equal(fs.readFileSync(path.join(latest.files, 'a.log'), 'utf8'), 'abc')
  }
})

test('a temporarily missing locked plugin directory cannot turn zero limits into defaults', (t) => {
  freshHome()
  const old = storedBatch(workspace(), 'old')
  const latest = storedBatch(workspace(), 'latest', { createdAt: new Date().toISOString() })
  writeRetention({ maxDays: 0, maxBytes: 0 })
  const plugin = pluginHome()
  const displaced = plugin + '-displaced'
  const readdir = fs.readdirSync
  let reconciled = 0
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === old.dir || dir === latest.dir) reconciled += 1
    return readdir(dir, ...args)
  })
  const lstat = fs.lstatSync
  let transitions = 0
  const injected = t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file === plugin && reconciled >= 2 && transitions < 2) {
      if (transitions === 0) fs.renameSync(plugin, displaced)
      else fs.renameSync(displaced, plugin)
      transitions += 1
    }
    return lstat(file, ...args)
  })
  const swept = sweepTrash()
  injected.mock.restore()
  assert.equal(transitions, 2, 'the directory returns before batches are scanned')
  assert.equal(swept.policy, null)
  assert.ok(swept.policyError)
  assert.deepEqual(swept.dropped, [])
  assert.equal(fs.readFileSync(path.join(old.files, 'a.log'), 'utf8'), 'abc')
  assert.equal(fs.readFileSync(path.join(latest.files, 'a.log'), 'utf8'), 'abc')
  assert.deepEqual(sweepTrash().policy, { maxDays: 0, maxBytes: 0 })
})

test('a missing config lookup during a directory move cannot override the listed zero policy', (t) => {
  freshHome()
  const old = storedBatch(workspace(), 'old')
  storedBatch(workspace(), 'latest', { createdAt: new Date().toISOString() })
  const plugin = pluginHome()
  const displaced = plugin + '-displaced'
  const config = retentionFile()
  const listed = process.platform === 'win32' ? path.join(plugin, 'CONFIG.JSON') : config
  fs.writeFileSync(listed, '{"trash":{"maxDays":0,"maxBytes":0}}')
  const lstat = fs.lstatSync
  let injected = false
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (file !== config || injected) return lstat(file, ...args)
    injected = true
    fs.renameSync(plugin, displaced)
    try {
      return lstat(file, ...args)
    } finally {
      fs.renameSync(displaced, plugin)
    }
  })
  const swept = sweepTrash()
  assert.equal(injected, true)
  assert.match(swept.policyError, /configuration read failed/)
  assert.deepEqual(swept.dropped, [])
  assert.equal(fs.readFileSync(path.join(old.files, 'a.log'), 'utf8'), 'abc')
})

test('sweeping stops if a policy appears or is replaced during the batch scan', (t) => {
  for (const replace of [false, true]) {
    freshHome()
    const old = storedBatch(workspace(), 'old')
    storedBatch(workspace(), 'latest', { createdAt: new Date().toISOString() })
    if (replace) writeRetention({ maxDays: 30, maxBytes: 0 })
    const config = retentionFile()
    const root = trashRootOf()
    const readdir = fs.readdirSync
    let listings = 0
    const scanning = t.mock.method(fs, 'readdirSync', (dir, options) => {
      if (dir === root && options?.withFileTypes && ++listings === 2) {
        const next = config + '.next'
        fs.writeFileSync(next, '{"trash":{"maxDays":0,"maxBytes":0}}')
        fs.renameSync(next, config)
      }
      return readdir(dir, options)
    })
    const swept = sweepTrash()
    scanning.mock.restore()
    assert.equal(listings, 2)
    assert.match(swept.policyError, /configuration read failed/)
    assert.deepEqual(swept.dropped, [])
    assert.equal(fs.readFileSync(path.join(old.files, 'a.log'), 'utf8'), 'abc')
    assert.deepEqual(sweepTrash().policy, { maxDays: 0, maxBytes: 0 })
  }
})

test('invalid config and incomplete or out-of-range persisted limits pause sweeping and reject writes', () => {
  freshHome()
  const old = storedBatch(workspace(), 'old')
  const latest = storedBatch(workspace(), 'latest', { createdAt: new Date().toISOString() })
  const corrupt = ['{', 'null', '[]', '{"panel":null}', '{"analysis":[]}', ...[
    null, [], {}, { maxDays: 1 }, { maxBytes: 1 },
    { maxDays: '1', maxBytes: 1 }, { maxDays: 1, maxBytes: null },
    { maxDays: 1.5, maxBytes: 1 }, { maxDays: 1, maxBytes: 1.5 },
    { maxDays: -1, maxBytes: 1 }, { maxDays: 1, maxBytes: -1 },
    { maxDays: 3651, maxBytes: 1 }, { maxDays: 1, maxBytes: 1e13 + 1 },
  ].map((trash) => JSON.stringify({ trash }))]
  for (const raw of corrupt) {
    fs.writeFileSync(retentionFile(), raw)
    assert.throws(readRetention, /invalid/)
    const swept = sweepTrash({ maxDays: 1, maxBytes: 1 })
    assert.equal(swept.policy, null)
    assert.match(swept.policyError, /^invalid /)
    assert.deepEqual(swept.dropped, [])
    assert.equal(swept.freed, 0)
    assert.throws(() => writeRetention({ maxDays: 1, maxBytes: 1 }), /invalid/)
    assert.equal(fs.readFileSync(retentionFile(), 'utf8'), raw)
    assert.equal(fs.readFileSync(path.join(old.files, 'a.log'), 'utf8'), 'abc')
  }
  fs.writeFileSync(retentionFile(), JSON.stringify({ trash: { maxDays: 3650, maxBytes: 1e13, future: true }, future: {} }))
  assert.deepEqual(readRetention(), { maxDays: 3650, maxBytes: 1e13 })
  writeRetention({ maxDays: 1, maxBytes: 1 })
  assert.deepEqual(JSON.parse(fs.readFileSync(retentionFile(), 'utf8')), {
    trash: { maxDays: 1, maxBytes: 1, future: true }, future: {},
  })
  assert.deepEqual(sweepTrash().dropped.map(({ id }) => id), ['old'])
  assert.equal(fs.readFileSync(path.join(latest.files, 'a.log'), 'utf8'), 'abc')
})

test('linked configuration and files disappearing during read pause sweeping', (t) => {
  freshHome()
  const old = storedBatch(workspace(), 'old')
  storedBatch(workspace(), 'latest', { createdAt: new Date().toISOString() })
  const file = retentionFile()
  const backup = file + '.backup'
  const linkTarget = workspace()
  fs.symlinkSync(linkTarget, file, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(sweepTrash().policyError, 'symbolic link or redirected path')
  if (process.platform === 'win32') fs.rmdirSync(file)
  else fs.unlinkSync(file)
  fs.writeFileSync(backup, '{}')
  fs.linkSync(backup, file)
  assert.equal(sweepTrash().policyError, 'not a regular file')
  fs.unlinkSync(file)
  assert.equal(fs.readFileSync(backup, 'utf8'), '{}')
  fs.renameSync(backup, file)

  const open = fs.openSync
  const beforeOpen = t.mock.method(fs, 'openSync', (name, ...args) => {
    if (name === file) fs.renameSync(file, backup)
    return open(name, ...args)
  })
  assert.equal(sweepTrash().policyError, 'no longer exists')
  beforeOpen.mock.restore()
  fs.renameSync(backup, file)

  const read = fs.readFileSync
  const opening = t.mock.method(fs, 'openSync', (name, ...args) => {
    const fd = open(name, ...args)
    if (name === file) {
      const reading = t.mock.method(fs, 'readFileSync', (target, ...options) => {
        const value = read(target, ...options)
        if (target === fd) {
          reading.mock.restore()
          fs.renameSync(file, backup)
        }
        return value
      })
    }
    return fd
  })
  assert.ok(sweepTrash().policyError)
  assert.equal(fs.readFileSync(path.join(old.files, 'a.log'), 'utf8'), 'abc')
  opening.mock.restore()
  fs.renameSync(backup, file)
  assert.deepEqual(sweepTrash().dropped.map(({ id }) => id), ['old'])
})

test('a rejected limit leaves the file untouched', () => {
  freshHome()
  writeRetention({ maxDays: 30, maxBytes: 1024 * 1024 * 1024 })
  assert.throws(() => writeRetention({ maxDays: -1, maxBytes: 0 }), /maxDays/)
  assert.throws(() => writeRetention({ maxDays: 30, maxBytes: 1.5 }), /maxBytes/)
  assert.throws(() => writeRetention({ maxDays: 4000, maxBytes: 0 }), /maxDays/)
  assert.deepEqual(readRetention(), { maxDays: 30, maxBytes: 1024 * 1024 * 1024 })
})

const UNSAFE_SESSION_IDS = [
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
  'x' + String.fromCharCode(0) + 'y',
  'C:x',
]

test('baseline creation preserves an entry created by a concurrent writer', (t) => {
  freshHome()
  const id = 'concurrent-baseline'
  const file = baselinePath(id)
  const winner = '{"capturedAt":"winning snapshot"}'
  assert.equal(hasBaseline(id), false)
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (temporary, target) => {
    if (target === file) fs.writeFileSync(file, winner, { flag: 'wx' })
    return link(temporary, target)
  })
  assert.equal(writeBaseline(id, { capturedAt: 'losing snapshot' }), false)
  assert.equal(fs.readFileSync(file, 'utf8'), winner)
  assert.deepEqual(fs.readdirSync(baselinesDir()), [path.basename(file)])
})

test('a partial baseline write leaves the final path free for retry', (t) => {
  freshHome()
  const id = 'retry-baseline'
  const snapshot = { sessionId: id }
  const write = fs.writeFileSync
  const fault = t.mock.method(fs, 'writeFileSync', (fd, raw, options) => {
    write(fd, raw.slice(0, 5), options)
    throw Object.assign(new Error('out of space'), { code: 'ENOSPC' })
  })
  assert.throws(() => writeBaseline(id, snapshot), { code: 'ENOSPC' })
  fault.mock.restore()
  assert.equal(hasBaseline(id), false)
  assert.deepEqual(fs.readdirSync(baselinesDir()), [])
  assert.equal(writeBaseline(id, snapshot), true)
  assert.deepEqual(readBaseline(id), snapshot)
})

test('baseline creation preserves a dangling link without creating its target', () => {
  freshHome()
  const id = 'linked-baseline'
  const file = baselinePath(id)
  const target = path.join(baselinesDir(), 'missing-target')
  fs.mkdirSync(baselinesDir(), { recursive: true })
  fs.symlinkSync(target, file, process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(hasBaseline(id), true)
  assert.equal(writeBaseline(id, { sessionId: id }), false)
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true)
  assert.equal(fs.existsSync(target), false)
})

test('unsafe session ids never resolve to a baseline file', () => {
  freshHome()
  const base = baselinesDir()
  const parent = path.dirname(base)
  const outside = path.join(parent, 'outside.json')
  for (const id of UNSAFE_SESSION_IDS) {
    assert.equal(isSafeSessionId(id), false, 'reject ' + JSON.stringify(id))
    assert.equal(baselinePath(id), null)
    assert.equal(hasBaseline(id), false)
    assert.equal(readBaseline(id), null)
    assert.equal(writeBaseline(id, { root: 'C:/outside' }), false)
  }
  assert.equal(fs.existsSync(outside), false)
  assert.equal(fs.existsSync(base), false)
  assert.equal(fs.existsSync(parent), false, 'invalid ids do not even create the plugin home')

  for (const id of ['session-valid-1', 'plain-valid_2', 'session-abc.DEF-9']) {
    assert.equal(isSafeSessionId(id), true)
    assert.equal(baselinePath(id), path.join(base, id + '.json'))
    assert.equal(writeBaseline(id, { sessionId: id }), true)
    assert.equal(fs.readFileSync(path.join(base, id + '.json'), 'utf8'), JSON.stringify({ sessionId: id }))
    assert.equal(hasBaseline(id), true)
    assert.deepEqual(readBaseline(id), { sessionId: id })
  }
})

test('safe session ids are accepted without a length cap and prefix spellings are validated separately', () => {
  freshHome()
  const base = baselinesDir()
  const longId = 'a'.repeat(201)
  const prefixedLongId = 'session-' + 'b'.repeat(201)
  for (const id of [longId, prefixedLongId, 'session-', 'session-session-con']) {
    assert.equal(isSafeSessionId(id), true, 'accept ' + id.slice(0, 24) + ' (length ' + id.length + ')')
    assert.equal(baselinePath(id), path.join(base, id + '.json'))
  }
  for (const id of ['session-', 'session-session-con', longId]) {
    assert.equal(writeBaseline(id, { sessionId: id }), true)
    assert.equal(hasBaseline(id), true)
    assert.deepEqual(readBaseline(id), { sessionId: id })
  }
  assert.equal(isSafeSessionId('con'), false)
  assert.equal(isSafeSessionId('session-con'), true, 'the baseline file name is safe; a log spelling is filtered on its own')
})

test('pruneEmptyParents removes empty ancestors and stops at the root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-prune-'))
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true })
  fs.writeFileSync(path.join(root, 'a', 'b', 'file.txt'), 'x')
  fs.unlinkSync(path.join(root, 'a', 'b', 'file.txt'))

  pruneEmptyParents(root, path.join('a', 'b', 'file.txt'))
  assert.equal(fs.existsSync(path.join(root, 'a', 'b')), false)
  assert.equal(fs.existsSync(path.join(root, 'a')), false)
  assert.equal(fs.existsSync(root), true, 'the root itself is never removed')
})

test('pruneEmptyParents stops at a non-empty ancestor', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-prune-keep-'))
  fs.mkdirSync(path.join(root, 'a', 'b', 'c'), { recursive: true })
  fs.writeFileSync(path.join(root, 'a', 'b', 'c', 'file.txt'), 'x')
  fs.writeFileSync(path.join(root, 'a', 'keep.txt'), 'keep')
  fs.unlinkSync(path.join(root, 'a', 'b', 'c', 'file.txt'))

  pruneEmptyParents(root, path.join('a', 'b', 'c', 'file.txt'))
  assert.equal(fs.existsSync(path.join(root, 'a', 'b')), false)
  assert.equal(fs.existsSync(path.join(root, 'a')), true)
  assert.equal(fs.readFileSync(path.join(root, 'a', 'keep.txt'), 'utf8'), 'keep')
})

test('pruneEmptyParents does not touch a sibling whose name shares the root prefix', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-prune-boundary-'))
  const sibling = root + '-other'
  fs.mkdirSync(path.join(sibling, 'a', 'b'), { recursive: true })
  // The moved file is gone: leaving a file here would stop any implementation at the non-empty folder.
  const outsideRelative = path.join('..', path.basename(sibling), 'a', 'b', 'file.txt')

  pruneEmptyParents(root, outsideRelative)
  assert.equal(fs.existsSync(sibling), true, 'the sibling root sharing the name prefix must survive')
  assert.equal(fs.existsSync(path.join(sibling, 'a')), true, 'sibling prefix directories must survive')
  assert.equal(fs.existsSync(path.join(sibling, 'a', 'b')), true)
})

test('pruneEmptyParents follows the Windows case rule at the root boundary', (t) => {
  if (process.platform !== 'win32') {
    t.skip('case-insensitive root comparison is only meaningful on win32')
    return
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-prune-case-'))
  fs.mkdirSync(path.join(root, 'Case', 'Deep'), { recursive: true })
  fs.writeFileSync(path.join(root, 'Case', 'Deep', 'file.txt'), 'x')
  fs.unlinkSync(path.join(root, 'Case', 'Deep', 'file.txt'))
  const otherCase = [...root].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join('')
  assert.notEqual(otherCase, root)
  const absolute = path.join(otherCase, 'Case', 'Deep', 'file.txt')

  pruneEmptyParents(root, absolute)
  assert.equal(fs.existsSync(path.join(root, 'Case')), false, 'a differently cased absolute path is still inside the root')
  assert.equal(fs.existsSync(root), true)
})

test('A02-1: missing and permission failures are classified per item without stopping the other moves', () => {
  freshHome()
  const root = workspace()
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'blocked.log'), 'blocked')
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'locked.log'), 'locked')
  const originalLstat = fs.lstatSync
  const originalRename = fs.renameSync
  const originalCopy = fs.copyFileSync
  const permission = (operation, target) => Object.assign(new Error('EACCES: permission denied, ' + operation + " '" + target + "'"), { code: 'EACCES' })
  const blocked = path.join(root, '_tmp', 'run', 'blocked.log')
  const locked = path.join(root, '_tmp', 'run', 'locked.log')
  fs.lstatSync = function patchedLstat(target, ...rest) {
    if (String(target) === blocked) throw permission('lstat', target)
    return originalLstat.call(fs, target, ...rest)
  }
  fs.renameSync = function patchedRename(source, destination) {
    if (String(source) === locked) throw permission('rename', source)
    return originalRename.call(fs, source, destination)
  }
  fs.copyFileSync = function patchedCopy(source, destination) {
    if (String(source) === locked) throw permission('copyfile', source)
    return originalCopy.call(fs, source, destination)
  }
  let outcome
  try {
    outcome = moveToTrash({
      root,
      sessionId: 'session-io-classify',
      paths: ['_tmp/run/blocked.log', '_tmp/run/locked.log', '_tmp/run/missing.log', '_tmp/run/notes.log'],
    })
  } finally {
    fs.lstatSync = originalLstat
    fs.renameSync = originalRename
    fs.copyFileSync = originalCopy
  }

  assert.ok(outcome.manifest, 'one moved file still produces a batch')
  assert.deepEqual(outcome.moved.map((file) => file.path), ['_tmp/run/notes.log'])
  assert.equal(outcome.manifest.files.length, 1)
  assert.equal(outcome.failed.length, 3, 'every per-item IO failure is reported')
  const reasonFor = (relative) => outcome.failed.find((file) => file.path === relative)?.error || ''
  assert.match(reasonFor('_tmp/run/missing.log'), /no longer exists/, 'a missing file is not reported as a permission error')
  assert.match(reasonFor('_tmp/run/blocked.log'), /permission denied/, 'a permission error on lstat names its cause')
  assert.match(reasonFor('_tmp/run/locked.log'), /permission denied/, 'a permission error while moving names its cause')
  assert.equal(fs.existsSync(locked), true, 'a file that could not be moved stays in place')
  assert.equal(fs.readFileSync(locked, 'utf8'), 'locked')
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'run', 'blocked.log')), true)
})

test('A02-4: duplicate paths are deduplicated in move and restore, keeping the first spelling without trimming', () => {
  freshHome()
  const root = workspace()
  const first = path.join('_tmp', 'run', 'notes.log').replace(/\\/g, '/')
  const variant = process.platform === 'win32' ? first.toUpperCase() : first
  const slashVariant = process.platform === 'win32' ? first.replaceAll('/', '\\') : first
  const outcome = moveToTrash({
    root,
    sessionId: 'session-dedupe',
    paths: [first, first, variant, slashVariant, ['notes.log'], null],
  })
  assert.equal(outcome.moved.length, 1)
  assert.deepEqual(outcome.moved.map((file) => file.path), [first])
  assert.deepEqual(outcome.failed, [])
  assert.equal(outcome.manifest.files.length, 1)
  assert.equal(fs.existsSync(path.join(root, first)), false)

  const restored = restoreFromTrash({ root, paths: [first, slashVariant, variant, first, ['notes.log']] })
  assert.equal(restored.restored.length, 1)
  assert.deepEqual(restored.failed, [])
  assert.equal(fs.readFileSync(path.join(root, first), 'utf8'), 'scratch')
})

function failIO() {
  throw Object.assign(new Error('private IO details'), { code: 'EACCES' })
}

function onlyBatchDir() {
  const ids = fs.readdirSync(trashRootOf()).filter((name) => !name.startsWith('.operation-'))
  assert.equal(ids.length, 1)
  return path.join(trashRootOf(), ids[0])
}

for (const kind of ['purge', 'restore']) {
  test(kind + ' never transfers a file if operation fsync fails', (t) => {
    freshHome()
    const root = workspace()
    const file = path.join(root, 'deliverable.md')
    if (kind === 'restore') moveToTrash({ root, paths: ['deliverable.md'] })
    const open = fs.openSync
    const sync = fs.fsyncSync
    let recordFd
    t.mock.method(fs, 'openSync', (name, flags, ...args) => {
      const fd = open(name, flags, ...args)
      if (flags === 'wx' && path.basename(name).startsWith('.prewrite-')) recordFd = fd
      return fd
    })
    t.mock.method(fs, 'fsyncSync', (fd) => fd === recordFd ? failIO() : sync(fd))
    const outcome = kind === 'purge' ? moveToTrash({ root, paths: ['deliverable.md'] })
      : restoreFromTrash({ root, paths: ['deliverable.md'] })
    assert.deepEqual(outcome.moved ?? outcome.restored, [])
    assert.match(outcome.failed[0].error, /persist trash operation/)
    assert.equal(fs.existsSync(file), kind === 'purge')
    if (kind === 'restore') {
      assert.equal(fs.readFileSync(path.join(onlyBatchDir(), 'files', 'deliverable.md'), 'utf8'), 'keep me')
      assert.equal(listBatches()[0].files.length, 1)
    }
  })

  test(kind + ' retries manifest publication immediately and preserves the transfer receipt', (t) => {
    freshHome()
    const root = workspace()
    if (kind === 'restore') moveToTrash({ root, paths: ['deliverable.md'] })
    const method = kind === 'purge' ? 'linkSync' : 'renameSync'
    const publish = fs[method]
    let attempts = 0
    t.mock.method(fs, method, (from, to) => {
      if (path.basename(to) === 'manifest.json' && ++attempts === 1) failIO()
      return publish(from, to)
    })
    const result = kind === 'purge' ? moveToTrash({ root, paths: ['deliverable.md'] })
      : restoreFromTrash({ root, paths: ['deliverable.md'] })
    assert.equal((result.moved ?? result.restored).length, 1)
    assert.equal(result.pending, undefined)
    assert.deepEqual(result.failed, [])
    assert.equal(attempts, 2)
    assert.equal(reconcileTrash(), 0)
  })

  test(kind + ' holds persistent publication failures and reconciles mixed results idempotently', (t) => {
    freshHome()
    const root = workspace()
    const paths = ['deliverable.md', 'second.log']
    fs.writeFileSync(path.join(root, paths[1]), 'second')
    if (kind === 'restore') {
      moveToTrash({ root, paths })
      fs.writeFileSync(path.join(root, paths[0]), 'new original')
    }
    const rename = fs.renameSync
    const link = fs.linkSync
    const warnings = []
    const logger = { warn: (message) => warnings.push(message) }
    const rejectRename = t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.basename(from) === paths[1] || path.basename(to) === 'manifest.json') failIO()
      return rename(from, to)
    })
    const rejectLink = t.mock.method(fs, 'linkSync', (from, to) => {
      if (path.basename(to) === 'manifest.json'
          || (kind === 'restore' && path.basename(from) === paths[1])) failIO()
      return link(from, to)
    })
    const result = kind === 'purge' ? moveToTrash({ root, paths, logger }) : restoreFromTrash({ root, paths, logger })
    assert.equal(result.pending, true)
    assert.equal((result.moved ?? result.restored).length, 1)
    assert.ok(result.failed.some(({ path: name }) => name === paths[1]))
    assert.equal(warnings.length, 1)
    assert.doesNotMatch(warnings[0], /private|deliverable|second/)
    const dir = onlyBatchDir()
    const journal = path.join(dir, 'operation.json')
    const recorded = JSON.parse(fs.readFileSync(journal, 'utf8'))
    if (kind === 'restore') {
      assert.equal(recorded.items[0].target, 'deliverable (restored 1).md')
      assert.equal(fs.readFileSync(path.join(root, paths[0]), 'utf8'), 'new original')
      assert.equal(fs.readFileSync(result.restored[0].to, 'utf8'), 'keep me')
    }
    rejectRename.mock.restore()
    rejectLink.mock.restore()
    assert.equal(reconcileTrash(), 0)
    assert.equal(reconcileTrash(), 0)
    assert.equal(fs.existsSync(journal), false)
    assert.deepEqual(listBatches()[0].files.map(({ path: name }) => name), [kind === 'purge' ? paths[0] : paths[1]])
  })
}

test('initial manifest publication never overrides a competing entry', (t) => {
  freshHome()
  const root = workspace()
  const link = fs.linkSync
  let manifest
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json' && !manifest) {
      manifest = to
      fs.writeFileSync(to, 'independent metadata', { flag: 'wx' })
    }
    return link(from, to)
  })
  const result = moveToTrash({ root, paths: ['deliverable.md'] })
  assert.equal(result.moved.length, 1)
  assert.equal(result.manifest, null)
  assert.equal(result.pending, true)
  assert.equal(reconcileTrash(), 1)
  assert.equal(fs.readFileSync(manifest, 'utf8'), 'independent metadata')
  assert.deepEqual(sweepTrash({ maxBytes: 1 }).dropped, [])
})

test('a disk change during manifest publication keeps the operation pending', (t) => {
  freshHome()
  const root = workspace()
  const source = path.join(root, 'deliverable.md')
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to)
    if (path.basename(to) === 'manifest.json') fs.writeFileSync(source, 'new workspace content')
  })
  const result = moveToTrash({ root, paths: ['deliverable.md'] })
  assert.equal(result.moved.length, 1)
  assert.equal(result.pending, true)
  const batch = onlyBatchDir()
  assert.equal(fs.existsSync(path.join(batch, 'operation.json')), true)
  assert.equal(fs.readFileSync(source, 'utf8'), 'new workspace content')
  assert.equal(fs.readFileSync(path.join(batch, 'files', 'deliverable.md'), 'utf8'), 'keep me')
  assert.equal(reconcileTrash(), 1)
})

test('an EXDEV purge records the synced copy identity before removing the source', (t) => {
  freshHome()
  const root = workspace()
  const source = path.join(root, 'deliverable.md')
  const rename = fs.renameSync
  const unlink = fs.unlinkSync
  let copy
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from !== source) return rename(from, to)
    copy = to
    throw Object.assign(new Error('cross-device fixture'), { code: 'EXDEV' })
  })
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === source) {
      const batch = onlyBatchDir()
      const operation = JSON.parse(fs.readFileSync(path.join(batch, 'operation.json'), 'utf8'))
      const receiptFile = path.join(batch, '.copies-' + operation.token + '.jsonl')
      const lines = fs.readFileSync(receiptFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      assert.equal(lines.length, 1)
      assert.equal(lines[0].token, operation.token)
      assert.equal(lines[0].kind, 'purge')
      assert.equal(lines[0].path, 'deliverable.md')
      assert.equal(lines[0].copy.ino, String(fs.lstatSync(copy, { bigint: true }).ino))
      assert.equal(lines[0].copy.hash, operation.items[0].identity.hash)
    }
    return unlink(file)
  })
  const result = moveToTrash({ root, paths: ['deliverable.md'] })
  assert.deepEqual(result.failed, [])
  assert.equal(result.manifest.files.length, 1)
  assert.equal(fs.existsSync(source), false)
  assert.equal(fs.readFileSync(copy, 'utf8'), 'keep me')
})

for (const window of ['purge-before', 'purge-rename', 'purge-link', 'restore-unlink', 'purge-reservation', 'restore-copy-open']) {
  test('a new process reconciles a crash at ' + window, () => {
    freshHome()
    const root = workspace()
    const restoring = window.startsWith('restore-')
    const beforeMove = window === 'purge-before'
    const reservation = window.endsWith('-reservation') || window === 'restore-copy-open'
    if (restoring) {
      moveToTrash({ root, paths: ['deliverable.md'] })
      fs.writeFileSync(path.join(root, 'deliverable.md'), 'still here')
    }
    const program = [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'import { moveToTrash, restoreFromTrash } from ' + JSON.stringify(new URL('../src/trash.js', import.meta.url).href),
      'const method = ' + JSON.stringify(beforeMove || reservation ? 'openSync' : window === 'purge-link' ? 'linkSync' : restoring ? 'unlinkSync' : 'renameSync'),
      ...(restoring && reservation ? [
        'const link = fs.linkSync',
        'fs.linkSync = (from, to) => {',
        '  if (path.basename(to) === "deliverable (restored 1).md") throw Object.assign(new Error(), { code: "EXDEV" })',
        '  return link(from, to)',
        '}',
      ] : []),
      'const transfer = fs[method]',
      'fs[method] = (from, to, ...args) => {',
      ...(reservation ? ["  const fd = transfer(from, to, ...args)",
        "  if (to === " + JSON.stringify(restoring ? 'wx+' : 'wx') + " && path.basename(from) === " + JSON.stringify(restoring ? 'deliverable (restored 1).md' : 'deliverable.md') + ') process.exit(73)',
        '  return fd'] : [
      beforeMove ? "  if (to === 'wx' && path.basename(from) === 'deliverable.md') process.exit(73)" : '  transfer(from, to)',
      beforeMove ? '  return transfer(from, to, ...args)' :
      '  if (path.basename(' + (restoring ? 'from' : 'to') + ') === ' + JSON.stringify(window === 'purge-link' ? 'manifest.json'
        : 'deliverable.md') + ') process.exit(73)']),
      '}',
      (restoring ? 'restoreFromTrash' : 'moveToTrash') + '(' + JSON.stringify({ root, paths: ['deliverable.md'] }) + ')',
    ].join('\n')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
    assert.equal(child.status, 73, child.stderr || String(child.error || ''))
    const dir = onlyBatchDir()
    assert.equal(fs.existsSync(path.join(dir, 'operation.json')), true)
    if (reservation) {
      assert.equal(reconcileTrash(), 1)
      assert.equal(reconcileTrash(), 1)
      const original = path.join(root, 'deliverable.md')
      const copy = path.join(dir, 'files', 'deliverable.md')
      assert.equal(fs.readFileSync(original, 'utf8'), restoring ? 'still here' : 'keep me')
      assert.equal(fs.statSync(restoring ? path.join(root, 'deliverable (restored 1).md') : copy).size, 0)
      if (restoring) assert.equal(fs.readFileSync(copy, 'utf8'), 'keep me')
      assert.equal(fs.existsSync(path.join(dir, 'operation.json')), true)
      return
    }
    assert.equal(reconcileTrash(), 0)
    assert.equal(reconcileTrash(), 0)
    assert.equal(fs.existsSync(path.join(dir, 'operation.json')), false)
    if (beforeMove) {
      assert.deepEqual(listBatches(), [])
      assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'keep me')
    } else if (restoring) {
      assert.equal(listBatches().length, 0)
      assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'still here')
      assert.equal(fs.readFileSync(path.join(root, 'deliverable (restored 1).md'), 'utf8'), 'keep me')
    } else {
      assert.deepEqual(listBatches()[0].files, [{ path: 'deliverable.md', size: 7 }])
      assert.equal(fs.readFileSync(path.join(dir, 'files', 'deliverable.md'), 'utf8'), 'keep me')
    }
  })
}

for (const ambiguity of ['both-present', 'both-missing', 'changed', 'inaccessible', 'linked', 'invalid-record']) {
  test('reconciliation holds ' + ambiguity + ' apart from eligible batches', (t) => {
    freshHome()
    const root = workspace()
    const link = fs.linkSync
    const faults = t.mock.method(fs, 'linkSync', (from, to) => {
      if (path.basename(to) === 'manifest.json') failIO()
      return link(from, to)
    })
    assert.equal(moveToTrash({ root, paths: ['deliverable.md'] }).pending, true)
    faults.mock.restore()
    const dir = onlyBatchDir()
    const source = path.join(root, 'deliverable.md')
    const target = path.join(dir, 'files', 'deliverable.md')
    const journal = path.join(dir, 'operation.json')
    if (ambiguity === 'both-present') fs.writeFileSync(source, 'new workspace content')
    if (ambiguity === 'both-missing') fs.unlinkSync(target)
    if (ambiguity === 'changed') fs.writeFileSync(target, 'newdata')
    if (ambiguity === 'inaccessible') {
      const open = fs.openSync
      t.mock.method(fs, 'openSync', (file, ...args) => file === target ? failIO() : open(file, ...args))
    }
    if (ambiguity === 'linked') {
      const other = path.join(root, 'other.log')
      link(target, other)
    }
    if (ambiguity === 'invalid-record') fs.writeFileSync(journal, '{"version":1}')
    storedBatch(workspace(), 'older-healthy')
    storedBatch(workspace(), 'newer-healthy', { createdAt: '2001-01-01T00:00:00.000Z' })
    const warnings = []
    const sweep = sweepTrash({ maxDays: 1, maxBytes: 1, logger: { warn: (msg) => warnings.push(msg) } })
    assert.deepEqual(sweep.dropped.map(({ id }) => id), ['older-healthy'])
    assert.equal(fs.existsSync(journal), true)
    assert.equal(fs.existsSync(path.join(dir, 'manifest.json')), false)
    assert.equal(fs.existsSync(target), ambiguity !== 'both-missing')
    assert.equal(warnings.length, 1)
    assert.doesNotMatch(warnings[0], /deliverable|private|operation.json/)
    assert.equal(restoreFromTrash({ root, paths: ['deliverable.md'] }).restored.length, 0)
    if (!fs.existsSync(source)) fs.writeFileSync(source, 'must remain')
    if (ambiguity !== 'invalid-record') {
      assert.equal(moveToTrash({ root, paths: ['deliverable.md'] }).moved.length, 0)
      assert.equal(fs.existsSync(source), true)
    }
  })
}

test('a live contender is never taken over, including during a nested scan', (t) => {
  freshHome()
  const root = workspace()
  const link = fs.linkSync
  let scanned = false
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') {
      assert.equal(reconcileTrash(), 1)
      const swept = sweepTrash({ maxDays: 1, maxBytes: 1 })
      assert.deepEqual(swept.dropped, [])
      assert.equal(swept.blocked, 'busy')
      assert.equal(moveToTrash({ root, paths: ['deliverable.md'] }).failed[0].error, 'trash operation is busy')
      assert.equal(restoreFromTrash({ root, paths: ['deliverable.md'] }).failed[0].error, 'trash operation is busy')
      assert.equal(fs.existsSync(path.join(path.dirname(to), 'operation.json')), true)
      scanned = true
    }
    return link(from, to)
  })
  assert.equal(moveToTrash({ root, paths: ['deliverable.md'] }).moved.length, 1)
  assert.equal(scanned, true)
  assert.equal(reconcileTrash(), 0)
  assert.equal(fs.readdirSync(trashRootOf()).some((name) => name.startsWith('.operation-')), false)
})

for (const kind of ['purge', 'restore']) {
  for (const window of ['partial-write', 'linked']) {
    test(kind + ' prewrite survives process exit at ' + window, () => {
      freshHome()
      const root = workspace()
      const source = path.join(root, 'deliverable.md')
      const restoring = kind === 'restore'
      if (restoring) moveToTrash({ root, paths: ['deliverable.md'] })
      const program = [
        "import fs from 'node:fs'",
        "import path from 'node:path'",
        'import { moveToTrash, restoreFromTrash } from ' + JSON.stringify(new URL('../src/trash.js', import.meta.url).href),
        'let prewrite',
        'const open = fs.openSync',
        'const write = fs.writeFileSync',
        'const link = fs.linkSync',
        'fs.openSync = (file, ...args) => {',
        '  const fd = open(file, ...args)',
        "  if (path.basename(file).startsWith('.prewrite-') && args[0] === 'wx') prewrite = fd",
        '  return fd',
        '}',
        ...(window === 'partial-write' ? [
          'fs.writeFileSync = (fd, data, ...args) => {',
          '  write(fd, fd === prewrite ? data.slice(0, 15) : data, ...args)',
          '  if (fd === prewrite) process.exit(74)',
          '}',
        ] : [
          'fs.linkSync = (from, to) => {',
          '  link(from, to)',
          "  if (path.basename(to) === 'operation.json') process.exit(74)",
          '}',
        ]),
        (restoring ? 'restoreFromTrash' : 'moveToTrash') + '(' + JSON.stringify({ root, paths: ['deliverable.md'] }) + ')',
      ].join('\n')
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
      assert.equal(child.status, 74, child.stderr || String(child.error || ''))
      const batch = onlyBatchDir()
      const operation = path.join(batch, 'operation.json')
      assert.equal(fs.existsSync(source), !restoring)
      assert.equal(fs.existsSync(operation), window === 'linked')
      if (window === 'linked') assert.equal(fs.lstatSync(operation).nlink, 2)
      assert.equal(reconcileTrash(), 0)
      assert.equal(reconcileTrash(), 0)
      assert.equal(fs.existsSync(operation), false)
      if (fs.existsSync(batch)) assert.ok(!fs.readdirSync(batch).some((name) => name.startsWith('.prewrite-')))
      assert.equal(fs.existsSync(source), !restoring)
      if (restoring) assert.equal(restoreFromTrash({ root, paths: ['deliverable.md'] }).restored.length, 1)
      else assert.equal(moveToTrash({ root, paths: ['deliverable.md'] }).moved.length, 1)
    })
  }
}

for (const kind of ['purge', 'restore']) {
  test(kind + ' fails safely before transfer when prewrite hard links are unsupported', (t) => {
    freshHome()
    const root = workspace()
    const batch = kind === 'restore' ? storedBatch(root, 'no-links') : null
    const manifest = batch ? fs.readFileSync(batch.manifest, 'utf8') : null
    t.mock.method(fs, 'linkSync', (_from, to) => {
      assert.equal(path.basename(to), 'operation.json')
      throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' })
    })
    const result = batch ? restoreFromTrash({ root, paths: ['a.log'] })
      : moveToTrash({ root, paths: ['deliverable.md'] })
    assert.deepEqual(result.restored ?? result.moved, [])
    assert.match(result.failed[0].error, /persist trash operation/)
    if (batch) {
      assert.equal(fs.existsSync(path.join(root, 'a.log')), false)
      assert.equal(fs.readFileSync(path.join(batch.files, 'a.log'), 'utf8'), 'abc')
      assert.equal(fs.readFileSync(batch.manifest, 'utf8'), manifest)
      assert.deepEqual(fs.readdirSync(batch.dir).sort(), ['files', 'manifest.json'])
    } else {
      assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'keep me')
      assert.deepEqual(fs.readdirSync(trashRootOf()), [])
    }
  })
}

test('an unscoped corrupt record holds older restore fallbacks without freezing unrelated moves', (t) => {
  freshHome()
  const root = workspace()
  const other = workspace()
  storedBatch(root, 'older')
  const link = fs.linkSync
  const fault = t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') failIO()
    return link(from, to)
  })
  const result = moveToTrash({ root, paths: ['deliverable.md'] })
  fault.mock.restore()
  const batch = path.join(trashRootOf(), result.batchId)
  fs.writeFileSync(path.join(batch, 'operation.json'), '{')
  const attempt = restoreFromTrash({ root, paths: ['a.log'] })
  assert.deepEqual(attempt.restored, [])
  assert.match(attempt.failed[0].error, /awaiting verification/)
  assert.equal(fs.existsSync(path.join(trashRootOf(), 'older', 'files', 'a.log')), true)
  const unrelated = moveToTrash({ root: other, paths: ['deliverable.md'] })
  assert.equal(unrelated.moved.length, 1)
  assert.equal(restoreFromTrash({ root: other, paths: ['deliverable.md'] }).restored.length, 1)
  assert.equal(fs.existsSync(path.join(batch, 'operation.json')), true)
})

for (const damage of ['corrupt', 'multiple']) {
  test('a ' + damage + ' record after partial publication protects the whole workspace', (t) => {
    freshHome()
    const root = workspace()
    const other = workspace()
    const older = storedBatch(root, 'older')
    const batch = storedBatch(root, 'partial', {
      createdAt: '2001-01-01T00:00:00.000Z',
      files: [{ path: 'a.log', size: 3 }, { path: 'b.log', size: 4 }],
    })
    storedBatch(other, 'other-workspace')
    fs.writeFileSync(path.join(batch.files, 'b.log'), 'data')
    const original = path.join(root, 'a.log')
    const renamed = path.join(root, 'a (restored 1).log')
    const journal = path.join(batch.dir, 'operation.json')
    fs.writeFileSync(original, 'keep original')
    const unlink = fs.unlinkSync
    const fault = t.mock.method(fs, 'unlinkSync', (file) => {
      if (file === journal) failIO()
      return unlink(file)
    })
    const result = restoreFromTrash({ root, paths: ['a.log'] })
    fault.mock.restore()
    assert.equal(result.pending, true)
    assert.deepEqual(result.restored, [{ path: 'a.log', to: renamed }])
    const published = fs.readFileSync(batch.manifest, 'utf8')
    assert.deepEqual(JSON.parse(published).files, [{ path: 'b.log', size: 4 }])
    if (damage === 'corrupt') fs.writeFileSync(journal, '{')
    else {
      // Case-insensitive volumes cannot create this pair, so inject the second
      // directory entry and exercise the same ambiguity check on all platforms.
      const readdir = fs.readdirSync
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        const names = readdir(dir, ...args)
        return dir === batch.dir && !args[0]?.withFileTypes ? [...names, 'Operation.json'] : names
      })
    }
    assert.equal(reconcileTrash(), 1)
    assert.deepEqual(restoreFromTrash({ root, paths: ['a.log'] }).restored, [])
    assert.equal(fs.existsSync(path.join(older.files, 'a.log')), true)
    const blocked = moveToTrash({ root, paths: ['a.log', 'a (restored 1).log'] })
    assert.equal(blocked.failed.length, 2)
    assert.deepEqual(blocked.moved, [])
    assert.equal(fs.readFileSync(original, 'utf8'), 'keep original')
    assert.equal(fs.readFileSync(renamed, 'utf8'), 'abc')
    assert.equal(restoreFromTrash({ root: other, paths: ['a.log'] }).restored.length, 1)
    assert.equal(moveToTrash({ root: other, paths: ['deliverable.md'] }).moved.length, 1)
    assert.ok(!sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped.some(({ id }) => id === 'partial'))
    assert.equal(fs.readFileSync(batch.manifest, 'utf8'), published)
    assert.equal(fs.existsSync(journal), true)
  })
}

// ── Phase 3C: cross-device transfer, integrity, read-only, O(n) receipts ────

function injectExdev(t, shouldFail) {
  const mocks = ['renameSync', 'linkSync'].map((method) => {
    const transfer = fs[method]
    return t.mock.method(fs, method, (from, to) => {
      if (shouldFail(from, to)) {
        throw Object.assign(new Error('cross-device link not permitted'), { code: 'EXDEV' })
      }
      return transfer(from, to)
    })
  })
  return { mock: { restore: () => mocks.forEach(({ mock }) => mock.restore()) } }
}

test('3C: EXDEV purge and restore handle large multi-chunk files with SHA-256 verification', (t) => {
  freshHome()
  const root = workspace()
  const payload = crypto.randomBytes(210 * 1024)
  const expectedHash = crypto.createHash('sha256').update(payload).digest('hex')
  const file = path.join(root, 'big.bin')
  fs.writeFileSync(file, payload)

  const writeSync = fs.writeSync
  let chunkCalls = 0
  t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
    if (length && length <= 64 * 1024 && buffer.buffer && buffer.buffer.byteLength === 64 * 1024) chunkCalls += 1
    return writeSync(fd, buffer, offset, length, position)
  })
  injectExdev(t, (from, to) => path.basename(from) === 'big.bin' || path.basename(to) === 'big.bin')

  const purged = moveToTrash({ root, sessionId: 'exdev-big', paths: ['big.bin'] })
  assert.equal(purged.pending, undefined)
  assert.deepEqual(purged.failed, [])
  assert.equal(purged.moved.length, 1)
  assert.equal(purged.moved[0].size, payload.length)
  assert.equal(fs.existsSync(file), false)
  assert.ok(chunkCalls >= 4, 'large file copied in bounded 64 KiB chunks')
  const batchDir = path.join(trashRootOf(), purged.manifest.id)
  assert.equal(fs.readdirSync(batchDir).some((name) => name.startsWith('.copies-')), false)

  const restored = restoreFromTrash({ root, paths: ['big.bin'] })
  assert.equal(restored.pending, undefined)
  assert.deepEqual(restored.failed, [])
  assert.equal(restored.restored.length, 1)
  const restoredHash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  assert.equal(restoredHash, expectedHash)
  assert.equal(listBatches().length, 0, 'empty batch is dropped after full EXDEV restore')
})

test('3C: EXDEV restore handles directory prefix and multi-file batch', (t) => {
  freshHome()
  const root = workspace()
  const dir = path.join(root, 'dir', 'sub')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'one.txt'), 'first')
  fs.writeFileSync(path.join(dir, 'two.txt'), 'second')
  const purged = moveToTrash({ root, sessionId: 'exdev-dir', paths: ['dir/sub/one.txt', 'dir/sub/two.txt'] })
  assert.equal(purged.moved.length, 2)

  injectExdev(t, (from) => from.includes(path.sep + 'files' + path.sep))
  const restored = restoreFromTrash({ root, paths: ['dir'] })
  assert.equal(restored.pending, undefined)
  assert.deepEqual(restored.failed, [])
  assert.equal(restored.restored.length, 2)
  assert.equal(fs.readFileSync(path.join(dir, 'one.txt'), 'utf8'), 'first')
  assert.equal(fs.readFileSync(path.join(dir, 'two.txt'), 'utf8'), 'second')
  assert.equal(listBatches().length, 0)
})

test('3C: same-device rename never creates copy receipts or invokes chunked writes', (t) => {
  freshHome()
  const root = workspace()
  const file = path.join(root, 'same-dev.txt')
  fs.writeFileSync(file, 'same device payload')
  const openSync = fs.openSync
  let copyReceiptOpened = false
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (path.basename(String(target)).startsWith('.copies-')) copyReceiptOpened = true
    return openSync(target, flags, ...args)
  })
  const purged = moveToTrash({ root, sessionId: 'same-dev', paths: ['same-dev.txt'] })
  assert.equal(purged.moved.length, 1)
  assert.equal(copyReceiptOpened, false)
  const restored = restoreFromTrash({ root, paths: ['same-dev.txt'] })
  assert.equal(restored.restored.length, 1)
  assert.equal(copyReceiptOpened, false)
})

for (const code of ['EACCES', 'EPERM', 'ENOENT', 'EBUSY']) {
  for (const kind of ['purge', 'restore']) {
    test('3C: non-EXDEV error ' + code + ' during ' + kind + ' never falls back to copy', (t) => {
      freshHome()
      const root = workspace()
      const rel = 'deliverable.md'
      if (kind === 'restore') moveToTrash({ root, paths: [rel] })
      const method = kind === 'restore' ? 'linkSync' : 'renameSync'
      const transfer = fs[method]
      const copyFileSync = fs.copyFileSync
      const openSync = fs.openSync
      const writeSync = fs.writeSync
      let copied = false
      t.mock.method(fs, method, (from, to) => {
        if (path.basename(from) === rel && path.basename(to) !== 'manifest.json') {
          throw Object.assign(new Error('non-EXDEV ' + code), { code })
        }
        return transfer(from, to)
      })
      t.mock.method(fs, 'copyFileSync', (...args) => {
        copied = true
        return copyFileSync(...args)
      })
      t.mock.method(fs, 'openSync', (target, flags, ...args) => {
        if (flags === 'wx+' && path.basename(String(target)) === rel) copied = true
        return openSync(target, flags, ...args)
      })
      t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
        if (buffer && buffer.buffer && buffer.buffer.byteLength === 64 * 1024) copied = true
        return writeSync(fd, buffer, offset, length, position)
      })
      const result = kind === 'purge' ? moveToTrash({ root, paths: [rel] }) : restoreFromTrash({ root, paths: [rel] })
      assert.equal(copied, false, code + ' must never enter copy fallback')
      assert.equal((result.moved ?? result.restored).length, 0)
      assert.equal(result.failed.length, 1)
      assert.equal(result.pending, undefined)
      if (kind === 'purge') {
        assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'keep me')
        assert.deepEqual(listBatches(), [])
      } else {
        assert.equal(fs.existsSync(path.join(root, rel)), false)
        assert.equal(fs.readFileSync(path.join(onlyBatchDir(), 'files', rel), 'utf8'), 'keep me')
      }
    })
  }
}

test('3C: empty files, Chinese paths, spaces and deep directories transfer safely across EXDEV', (t) => {
  freshHome()
  const root = workspace()
  const items = [
    ['empty.txt', ''],
    ['中文目录/带 空格 子目录/说明 文件.md', '中文内容 123'],
    ['a/b/c/d/e/deep file.log', 'deep payload'],
  ]
  for (const [rel, body] of items) {
    const full = path.join(root, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, body, 'utf8')
  }
  injectExdev(t, (from, to) => items.some(([rel]) => from.endsWith(path.basename(rel)) || to.endsWith(path.basename(rel))))
  const purged = moveToTrash({ root, sessionId: 'exdev-unicode', paths: items.map(([rel]) => rel) })
  assert.equal(purged.pending, undefined)
  assert.deepEqual(purged.failed, [])
  assert.equal(purged.moved.length, 3)

  // Create a conflict on the Chinese path so restore must auto-rename across EXDEV.
  const chineseFull = path.join(root, items[1][0])
  fs.mkdirSync(path.dirname(chineseFull), { recursive: true })
  fs.writeFileSync(chineseFull, 'existing content', 'utf8')

  const restored = restoreFromTrash({ root, paths: items.map(([rel]) => rel) })
  assert.equal(restored.pending, undefined)
  assert.deepEqual(restored.failed, [])
  assert.equal(restored.restored.length, 3)
  assert.equal(fs.readFileSync(path.join(root, 'empty.txt'), 'utf8'), '')
  assert.equal(fs.readFileSync(chineseFull, 'utf8'), 'existing content')
  const renamed = restored.restored.find((entry) => entry.path === items[1][0]).to
  assert.match(renamed, /说明 文件 \(restored 1\)\.md$/)
  assert.equal(fs.readFileSync(renamed, 'utf8'), '中文内容 123')
  assert.equal(fs.readFileSync(path.join(root, items[2][0]), 'utf8'), 'deep payload')
  assert.equal(listBatches().length, 0)
})

test('3C: EXDEV restore never overwrites existing files or a racing target', (t) => {
  freshHome()
  const root = workspace()
  const rel = 'report.md'
  fs.writeFileSync(path.join(root, rel), 'v1')
  moveToTrash({ root, paths: [rel] })
  fs.writeFileSync(path.join(root, rel), 'current')
  fs.writeFileSync(path.join(root, 'report (restored 1).md'), 'older-restore')

  injectExdev(t, (from) => path.basename(from) === rel)
  const restored = restoreFromTrash({ root, paths: [rel] })
  assert.equal(restored.restored.length, 1)
  assert.equal(path.basename(restored.restored[0].to), 'report (restored 2).md')
  assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'current')
  assert.equal(fs.readFileSync(path.join(root, 'report (restored 1).md'), 'utf8'), 'older-restore')
  assert.equal(fs.readFileSync(restored.restored[0].to, 'utf8'), 'v1')

  // Race: a competing file appears right before EXDEV openSync('wx+').
  fs.writeFileSync(path.join(root, rel), 'v2')
  moveToTrash({ root, paths: [rel] })
  fs.writeFileSync(path.join(root, rel), 'current-v2')
  const openSync = fs.openSync
  let raced = false
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (flags === 'wx+' && path.basename(String(target)).startsWith('report (restored ') && !raced) {
      raced = true
      fs.writeFileSync(target, 'competitor')
    }
    return openSync(target, flags, ...args)
  })
  const raceResult = restoreFromTrash({ root, paths: [rel] })
  assert.equal(raced, true)
  assert.equal(raceResult.restored.length, 0)
  assert.equal(raceResult.failed.length, 1)
  assert.equal(fs.readFileSync(path.join(root, 'report (restored 3).md'), 'utf8'), 'competitor')
  assert.equal(fs.readFileSync(path.join(onlyBatchDir(), 'files', rel), 'utf8'), 'v2')
})

test('3C: read-only files move on same device, and EXDEV handles Windows vs POSIX safely', (t) => {
  freshHome()
  const root = workspace()
  const ro = path.join(root, 'readonly.txt')
  const rw = path.join(root, 'writable.txt')
  fs.writeFileSync(ro, 'immutable')
  fs.chmodSync(ro, 0o444)
  fs.writeFileSync(rw, 'normal')
  t.after(() => {
    for (const file of [ro, rw]) {
      try { if (fs.existsSync(file)) fs.chmodSync(file, 0o666) } catch { /* ignore */ }
    }
  })

  // Same-device move preserves read-only mode on both platforms.
  const samePurge = moveToTrash({ root, sessionId: 'ro-same', paths: ['readonly.txt'] })
  assert.equal(samePurge.moved.length, 1)
  const batchCopy = path.join(trashRootOf(), samePurge.manifest.id, 'files', 'readonly.txt')
  assert.equal(fs.lstatSync(batchCopy).mode & 0o222, 0)
  const sameRestore = restoreFromTrash({ root, paths: ['readonly.txt'] })
  assert.equal(sameRestore.restored.length, 1)
  assert.equal(fs.lstatSync(ro).mode & 0o222, 0)

  // Cross-device move: never opens target with 'r+', never modifies source mode.
  const openSync = fs.openSync
  const fsyncSync = fs.fsyncSync
  const fchmodSync = fs.fchmodSync
  let openedTargetRPlus = false
  const events = []
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    if (flags === 'r+' && path.basename(String(target)) === 'readonly.txt') openedTargetRPlus = true
    return openSync(target, flags, ...args)
  })
  t.mock.method(fs, 'fsyncSync', (fd) => { events.push('fsync'); return fsyncSync(fd) })
  t.mock.method(fs, 'fchmodSync', (fd, mode) => { events.push('fchmod:' + mode.toString(8)); return fchmodSync(fd, mode) })
  injectExdev(t, (from) => path.basename(from) === 'readonly.txt' || path.basename(from) === 'writable.txt')

  const mixed = moveToTrash({ root, sessionId: 'ro-exdev', paths: ['readonly.txt', 'writable.txt'] })
  assert.equal(openedTargetRPlus, false, 'target copy is never reopened with r+ for fsync')
  if (process.platform === 'win32') {
    assert.equal(mixed.pending, undefined)
    assert.deepEqual(mixed.moved.map((file) => file.path), ['writable.txt'])
    assert.equal(mixed.failed.length, 1)
    assert.match(mixed.failed[0].error, /read-only/)
    assert.equal(fs.lstatSync(ro).mode & 0o222, 0, 'source read-only mode was not modified')
    assert.equal(fs.readFileSync(ro, 'utf8'), 'immutable')
  } else {
    assert.equal(mixed.pending, undefined)
    assert.equal(mixed.moved.length, 2)
    assert.ok(events.includes('fsync'))
    const roCopy = path.join(trashRootOf(), mixed.manifest.id, 'files', 'readonly.txt')
    assert.equal(fs.lstatSync(roCopy).mode & 0o222, 0)
    const fchmodIndex = events.findIndex((e) => e.startsWith('fchmod:'))
    assert.ok(fchmodIndex > 0 && events.slice(0, fchmodIndex).includes('fsync'), 'fsync runs before fchmod')
    const back = restoreFromTrash({ root, paths: ['readonly.txt'] })
    assert.equal(back.restored.length, 1)
    assert.equal(fs.lstatSync(ro).mode & 0o222, 0)
  }
})

test('3C: fchmodSync failure during EXDEV copy cleans target and preserves source', (t) => {
  freshHome()
  const root = workspace()
  const file = path.join(root, 'mode.txt')
  fs.writeFileSync(file, 'payload')
  const openSync = fs.openSync
  const fstatSync = fs.fstatSync
  let copyFd = -1
  let fchmodCalled = false
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args)
    if (flags === 'wx+' && path.basename(String(target)) === 'mode.txt') copyFd = fd
    return fd
  })
  // Force a mode mismatch on the newly opened target fd so fchmodSync runs on every platform.
  let fstatCallsOnCopy = 0
  t.mock.method(fs, 'fstatSync', (fd, ...args) => {
    const st = fstatSync(fd, ...args)
    if (fd === copyFd && ++fstatCallsOnCopy === 2) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: (st.mode & ~0o777) | 0o600 })
    }
    return st
  })
  t.mock.method(fs, 'fchmodSync', () => {
    fchmodCalled = true
    throw Object.assign(new Error('chmod denied'), { code: 'EPERM' })
  })
  injectExdev(t, (from) => path.basename(from) === 'mode.txt')
  const res = moveToTrash({ root, paths: ['mode.txt'] })
  assert.equal(fchmodCalled, true)
  assert.equal(res.moved.length, 0)
  assert.equal(res.failed.length, 1)
  assert.equal(res.pending, undefined)
  assert.equal(fs.readFileSync(file, 'utf8'), 'payload')
  assert.deepEqual(listBatches(), [])
})

test('3C: corrupted copy fails verification and cleans up without touching source', (t) => {
  freshHome()
  const root = workspace()
  const file = path.join(root, 'corrupt.txt')
  fs.writeFileSync(file, 'original-data')
  const writeSync = fs.writeSync
  let corrupted = false
  t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
    if (!corrupted && buffer && buffer.length === 13 && buffer.toString('utf8') === 'original-data') {
      corrupted = true
      return writeSync(fd, Buffer.from('tampered-data'), 0, 13, position)
    }
    return writeSync(fd, buffer, offset, length, position)
  })
  injectExdev(t, (from) => path.basename(from) === 'corrupt.txt')
  const res = moveToTrash({ root, paths: ['corrupt.txt'] })
  assert.equal(corrupted, true)
  assert.equal(res.moved.length, 0)
  assert.equal(res.pending, undefined)
  assert.match(res.failed[0].error, /copy verification failed/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'original-data')
  assert.deepEqual(listBatches(), [])
})

test('3C: externally tampered target is preserved and batch stays pending', (t) => {
  freshHome()
  const root = workspace()
  const file = path.join(root, 'tamper.txt')
  fs.writeFileSync(file, 'safe-source')
  const closeSync = fs.closeSync
  let targetCopy
  let tampered = false
  t.mock.method(fs, 'closeSync', (fd) => {
    closeSync(fd)
    if (targetCopy && !tampered && fs.existsSync(targetCopy) && fs.statSync(targetCopy).size === 11) {
      tampered = true
      fs.writeFileSync(targetCopy, 'external-write')
    }
  })
  injectExdev(t, (from, to) => {
    if (path.basename(from) === 'tamper.txt') { targetCopy = to; return true }
    return false
  })
  const res = moveToTrash({ root, paths: ['tamper.txt'] })
  assert.equal(tampered, true)
  assert.equal(res.moved.length, 0)
  assert.equal(res.pending, true)
  assert.equal(fs.readFileSync(file, 'utf8'), 'safe-source')
  assert.equal(fs.readFileSync(targetCopy, 'utf8'), 'external-write')
})

test('3C: EXDEV restore retains an in-place target edit made before the copy descriptor closes', (t) => {
  freshHome()
  const root = workspace()
  const rel = 'deliverable.md'
  const target = path.join(root, rel)
  moveToTrash({ root, paths: [rel] })
  const batch = onlyBatchDir()
  const source = path.join(batch, 'files', rel)
  const openSync = fs.openSync
  const fsyncSync = fs.fsyncSync
  let copyFd = -1
  let syncs = 0
  injectExdev(t, (from, to) => from === source && to === target)
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const fd = openSync(file, flags, ...args)
    if (file === target && flags === 'wx+') copyFd = fd
    return fd
  })
  t.mock.method(fs, 'fsyncSync', (fd) => {
    fsyncSync(fd)
    if (fd === copyFd && ++syncs === 2) fs.writeFileSync(target, 'user-ed')
  })

  const result = restoreFromTrash({ root, paths: [rel] })
  assert.equal(syncs, 2)
  assert.deepEqual(result.restored, [])
  assert.match(result.failed[0].error, /copy verification failed/)
  assert.equal(fs.readFileSync(target, 'utf8'), 'user-ed')
  assert.equal(fs.readFileSync(source, 'utf8'), 'keep me')
  assert.equal(result.pending, true)

  const trashJs = new URL('../src/trash.js', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { reconcileTrash } from ' + JSON.stringify(trashJs) + '; console.log(reconcileTrash())',
  ], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr || String(child.error || ''))
  assert.equal(child.stdout.trim(), '1')
  assert.equal(fs.existsSync(path.join(batch, 'operation.json')), true)
  assert.equal(fs.readFileSync(target, 'utf8'), 'user-ed')
  assert.equal(fs.readFileSync(source, 'utf8'), 'keep me')
})

test('3C: source modified during EXDEV copy aborts safely and preserves source', (t) => {
  freshHome()
  const root = workspace()
  const file = path.join(root, 'mutating.txt')
  fs.writeFileSync(file, 'abcdef')
  const readSync = fs.readSync
  let inCopy = false
  let mutated = false
  t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
    const count = readSync(fd, buffer, offset, length, position)
    if (inCopy && !mutated && count === 6 && buffer.subarray(0, 6).toString('utf8') === 'abcdef') {
      mutated = true
      fs.writeFileSync(file, 'abcdef-extended')
    }
    return count
  })
  injectExdev(t, (from) => {
    if (path.basename(from) === 'mutating.txt') { inCopy = true; return true }
    return false
  })
  const res = moveToTrash({ root, paths: ['mutating.txt'] })
  assert.equal(mutated, true)
  assert.equal(res.moved.length, 0)
  // Because the source no longer matches its recorded pre-transfer identity,
  // reconciliation conservatively retains the operation record as pending.
  assert.equal(res.pending, true)
  assert.match(res.failed[0].error, /source changed during copy/)
  assert.equal(fs.readFileSync(file, 'utf8'), 'abcdef-extended')
  assert.equal(fs.existsSync(path.join(trashRootOf(), res.batchId, 'files', 'mutating.txt')), false)
  assert.deepEqual(listBatches(), [])
})

for (const kind of ['purge', 'restore']) {
  const targetOutcome = kind === 'purge' ? 'cleans the private target' : 'retains the workspace target'
  test('3C: ENOSPC during EXDEV ' + kind + ' ' + targetOutcome + ' and preserves source', (t) => {
    freshHome()
    const root = workspace()
    const rel = 'space.txt'
    fs.writeFileSync(path.join(root, rel), 'needs space')
    if (kind === 'restore') moveToTrash({ root, paths: [rel] })
    const writeSync = fs.writeSync
    t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
      if (buffer && buffer.length === 11 && buffer.toString('utf8') === 'needs space') {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
      }
      return writeSync(fd, buffer, offset, length, position)
    })
    injectExdev(t, (from) => path.basename(from) === rel)
    const res = kind === 'purge' ? moveToTrash({ root, paths: [rel] }) : restoreFromTrash({ root, paths: [rel] })
    assert.equal((res.moved ?? res.restored).length, 0)
    assert.equal(res.failed[0].error, 'no space left on device')
    if (kind === 'purge') {
      assert.equal(res.pending, undefined)
      assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'needs space')
      assert.deepEqual(listBatches(), [])
    } else {
      assert.equal(res.pending, true)
      assert.equal(fs.statSync(path.join(root, rel)).size, 0)
      assert.equal(fs.readFileSync(path.join(onlyBatchDir(), 'files', rel), 'utf8'), 'needs space')
    }
  })
}

test('3C: target fsync, receipt fsync, and source unlink failures preserve evidence safely', (t) => {
  // 1. Target fsync failure
  freshHome()
  const root1 = workspace()
  const f1 = path.join(root1, 'sync-fail.txt')
  fs.writeFileSync(f1, 'data-1')
  const openSync = fs.openSync
  const fsyncSync = fs.fsyncSync
  let targetFd
  const openMock1 = t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args)
    if (flags === 'wx+' && path.basename(String(target)) === 'sync-fail.txt') targetFd = fd
    return fd
  })
  const fsyncMock1 = t.mock.method(fs, 'fsyncSync', (fd) => {
    if (fd === targetFd) throw Object.assign(new Error('io error'), { code: 'EIO' })
    return fsyncSync(fd)
  })
  const exdev1 = injectExdev(t, (from) => path.basename(from) === 'sync-fail.txt')
  const r1 = moveToTrash({ root: root1, paths: ['sync-fail.txt'] })
  assert.equal(r1.moved.length, 0)
  assert.equal(r1.pending, undefined)
  assert.equal(fs.readFileSync(f1, 'utf8'), 'data-1')
  openMock1.mock.restore()
  fsyncMock1.mock.restore()
  exdev1.mock.restore()

  // 2. Copy receipt fsync failure
  freshHome()
  const root2 = workspace()
  const f2 = path.join(root2, 'receipt-fail.txt')
  fs.writeFileSync(f2, 'data-2')
  let receiptFd
  const openMock2 = t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args)
    if (path.basename(String(target)).startsWith('.copies-')) receiptFd = fd
    return fd
  })
  const fsyncMock2 = t.mock.method(fs, 'fsyncSync', (fd) => {
    if (fd === receiptFd) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    return fsyncSync(fd)
  })
  const exdev2 = injectExdev(t, (from) => path.basename(from) === 'receipt-fail.txt')
  const r2 = moveToTrash({ root: root2, paths: ['receipt-fail.txt'] })
  assert.equal(r2.moved.length, 0)
  assert.equal(r2.pending, true)
  assert.equal(fs.readFileSync(f2, 'utf8'), 'data-2')
  assert.equal(fs.readFileSync(path.join(onlyBatchDir(), 'files', 'receipt-fail.txt'), 'utf8'), 'data-2')
  openMock2.mock.restore()
  fsyncMock2.mock.restore()
  exdev2.mock.restore()

  // 3. Source unlink failure after durable copy receipt
  freshHome()
  const root3 = workspace()
  const f3 = path.join(root3, 'unlink-fail.txt')
  fs.writeFileSync(f3, 'data-3')
  const unlinkSync = fs.unlinkSync
  const unlinkMock3 = t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === f3) throw Object.assign(new Error('locked'), { code: 'EPERM' })
    return unlinkSync(file)
  })
  const exdev3 = injectExdev(t, (from) => path.basename(from) === 'unlink-fail.txt')
  const r3 = moveToTrash({ root: root3, paths: ['unlink-fail.txt'] })
  assert.equal(r3.moved.length, 0)
  assert.equal(r3.pending, true)
  assert.equal(r3.failed[0].error, 'permission denied')
  assert.equal(fs.readFileSync(f3, 'utf8'), 'data-3')
  assert.equal(fs.readFileSync(path.join(onlyBatchDir(), 'files', 'unlink-fail.txt'), 'utf8'), 'data-3')
  unlinkMock3.mock.restore()
  exdev3.mock.restore()
})

for (const kind of ['purge', 'restore']) {
  for (const stage of [
    'copy-incomplete',
    'copy-before-verify',
    'copy-synced-before-receipt',
    'receipt-before-unlink',
    'unlinked-before-manifest',
    'manifest-before-journal-unlink',
    'journal-unlinked-before-copies-unlink',
  ]) {
    test('3C: crash at EXDEV ' + kind + ' stage ' + stage + ' reconciles safely', () => {
      freshHome()
      const root = workspace()
      const rel = 'deliverable.md'
      const restoring = kind === 'restore'
      const targetName = restoring ? 'deliverable (restored 1).md' : rel
      if (restoring) {
        moveToTrash({ root, paths: [rel] })
        fs.writeFileSync(path.join(root, rel), 'newer original')
      }
      const trashJs = new URL('../src/trash.js', import.meta.url).href
      const program = [
        "import fs from 'node:fs'",
        "import path from 'node:path'",
        'import { moveToTrash, restoreFromTrash } from ' + JSON.stringify(trashJs),
        'const stage = ' + JSON.stringify(stage),
        'const targetName = ' + JSON.stringify(targetName),
        'const rel = ' + JSON.stringify(rel),
        'const restoring = ' + JSON.stringify(restoring),
        'const rename = fs.renameSync',
        'const open = fs.openSync',
        'const write = fs.writeFileSync',
        'const writeBuf = fs.writeSync',
        'const sync = fs.fsyncSync',
        'const close = fs.closeSync',
        'const unlink = fs.unlinkSync',
        'const link = fs.linkSync',
        'let copyFd = -1, receiptFd = -1, syncedCopy = false, receiptSynced = false, journalUnlinked = false, manifestPublished = false',
        'fs.renameSync = (from, to) => {',
        '  if (!restoring && path.basename(from) === rel && path.basename(to) !== "manifest.json") {',
        '    throw Object.assign(new Error("EXDEV"), { code: "EXDEV" })',
        '  }',
        '  rename(from, to)',
        '  if (stage === "manifest-before-journal-unlink" && path.basename(to) === "manifest.json") process.exit(75)',
        '}',
        'fs.linkSync = (from, to) => {',
        '  if (restoring && path.basename(from) === rel && path.basename(to) === targetName) {',
        '    throw Object.assign(new Error("EXDEV"), { code: "EXDEV" })',
        '  }',
        '  link(from, to)',
        '  if (stage === "manifest-before-journal-unlink" && path.basename(to) === "manifest.json") process.exit(75)',
        '  if (path.basename(to) === "manifest.json") manifestPublished = true',
        '}',
        'fs.openSync = (file, flags, ...args) => {',
        '  const fd = open(file, flags, ...args)',
        '  const base = path.basename(String(file))',
        '  if (flags === "wx+" && base === targetName) copyFd = fd',
        '  if (base.startsWith(".copies-") && flags === "wx") receiptFd = fd',
        '  return fd',
        '}',
        'fs.writeSync = (fd, buf, off, len, pos) => {',
        '  if (stage === "copy-incomplete" && fd === copyFd) {',
        '    writeBuf(fd, buf, off, Math.min(len, 3), pos)',
        '    process.exit(75)',
        '  }',
        '  return writeBuf(fd, buf, off, len, pos)',
        '}',
        'fs.fsyncSync = (fd) => {',
        '  sync(fd)',
        '  if (fd === copyFd) {',
        '    syncedCopy = true',
        '    if (stage === "copy-synced-before-receipt") process.exit(75)',
        '  }',
        '  if (fd === receiptFd) {',
        '    receiptSynced = true',
        '    if (stage === "receipt-before-unlink") process.exit(75)',
        '  }',
        '}',
        'fs.closeSync = (fd) => {',
        '  close(fd)',
        '  if (stage === "copy-before-verify" && fd === copyFd && syncedCopy) process.exit(75)',
        '}',
        'fs.unlinkSync = (file) => {',
        '  const base = path.basename(String(file))',
        '  unlink(file)',
        '  if (stage === "unlinked-before-manifest" && receiptSynced && base === rel) process.exit(75)',
        '  if (base === "operation.json") {',
        '    journalUnlinked = true',
        '    if (stage === "journal-unlinked-before-copies-unlink") process.exit(75)',
        '  }',
        '}',
        '(restoring ? restoreFromTrash : moveToTrash)(' + JSON.stringify({ root, paths: [rel] }) + ')',
      ].join('\n')
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
      assert.equal(child.status, 75, child.stderr || String(child.error || ''))
      const dir = onlyBatchDir()
      const copies = fs.readdirSync(dir).filter((name) => name.startsWith('.copies-'))

      const uncertain = ['copy-incomplete', 'copy-before-verify', 'copy-synced-before-receipt', 'receipt-before-unlink'].includes(stage)
      if (uncertain) {
        assert.equal(reconcileTrash(), 1)
        assert.equal(reconcileTrash(), 1)
        assert.equal(fs.existsSync(path.join(dir, 'operation.json')), true)
        if (restoring) {
          assert.equal(fs.readFileSync(path.join(dir, 'files', rel), 'utf8'), 'keep me')
          assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'newer original')
        } else {
          assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'keep me')
        }
        assert.ok(fs.existsSync(restoring ? path.join(root, targetName) : path.join(dir, 'files', rel)))
        if (stage === 'receipt-before-unlink') assert.equal(copies.length, 1)
      } else {
        assert.equal(reconcileTrash(), 0)
        assert.equal(reconcileTrash(), 0)
        assert.equal(fs.existsSync(path.join(dir, 'operation.json')), false)
        if (fs.existsSync(dir)) {
          assert.equal(fs.readdirSync(dir).some((name) => name.startsWith('.copies-')), false)
        }
        if (restoring) {
          assert.equal(listBatches().length, 0)
          assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'newer original')
          assert.equal(fs.readFileSync(path.join(root, targetName), 'utf8'), 'keep me')
        } else {
          assert.equal(fs.existsSync(path.join(root, rel)), false)
          assert.equal(fs.readFileSync(path.join(dir, 'files', rel), 'utf8'), 'keep me')
          assert.deepEqual(listBatches()[0].files, [{ path: rel, size: 7 }])
        }
      }
    })
  }
}

test('3C: corrupt, truncated, duplicate and orphan copy receipts hold batches pending and out of sweep', () => {
  freshHome()
  const root = workspace()
  const older = storedBatch(workspace(), 'older-healthy')
  storedBatch(workspace(), 'newer-healthy', { createdAt: '2026-01-01T00:00:00.000Z' })
  const token = crypto.randomUUID()
  const orphan = storedBatch(root, 'orphan-receipt', { createdAt: '2002-01-01T00:00:00.000Z' })
  fs.writeFileSync(path.join(orphan.dir, '.copies-' + token + '.jsonl'), '{"version":1')

  const swept = sweepTrash({ maxDays: 1, maxBytes: 1 })
  assert.deepEqual(swept.dropped.map(({ id }) => id), ['older-healthy'])
  assert.equal(fs.existsSync(older.dir), false)
  assert.equal(fs.existsSync(orphan.dir), true)
  assert.equal(reconcileTrash(), 1)
  assert.equal(restoreFromTrash({ root, paths: ['a.log'] }).restored.length, 0)

  // Duplicate copy receipt file also blocks reconciliation and sweep.
  fs.writeFileSync(path.join(orphan.dir, '.copies-' + crypto.randomUUID() + '.jsonl'), '')
  assert.equal(reconcileTrash(), 1)
  assert.equal(fs.existsSync(orphan.dir), true)
})

test('3C: EXDEV batch of 25 files persists operation.json once and appends O(n) receipts', (t) => {
  freshHome()
  const root = workspace()
  const paths = []
  for (let index = 0; index < 25; index += 1) {
    const rel = 'batch/file-' + String(index).padStart(2, '0') + '.log'
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    fs.writeFileSync(path.join(root, rel), 'payload-' + index)
    paths.push(rel)
  }
  const linkSync = fs.linkSync
  const renameSync = fs.renameSync
  const writeSync = fs.writeSync
  let operationPublishes = 0
  let recordRewrites = 0
  let receiptWrites = 0
  let maxReceiptWriteBytes = 0
  const openSync = fs.openSync
  const receiptFds = new Set()
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args)
    if (path.basename(String(target)).startsWith('.copies-')) receiptFds.add(fd)
    return fd
  })
  t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
    if (receiptFds.has(fd)) {
      receiptWrites += 1
      const size = length ?? buffer.length
      if (size > maxReceiptWriteBytes) maxReceiptWriteBytes = size
    }
    return writeSync(fd, buffer, offset, length, position)
  })
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'operation.json') operationPublishes += 1
    return linkSync(from, to)
  })
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'operation.json') recordRewrites += 1
    if (path.basename(from).startsWith('file-')) {
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
    }
    return renameSync(from, to)
  })

  const purged = moveToTrash({ root, sessionId: 'exdev-batch-25', paths })
  assert.equal(purged.pending, undefined)
  assert.deepEqual(purged.failed, [])
  assert.equal(purged.moved.length, 25)
  assert.equal(operationPublishes, 1, 'operation.json is published exactly once')
  assert.equal(recordRewrites, 0, 'operation.json is never rewritten per file')
  assert.equal(receiptWrites, 25, 'one O(1) append per cross-device file')
  assert.ok(maxReceiptWriteBytes < 1024, 'each receipt append stays small and constant-sized')
})

test('3C: mixed EXDEV batch with ENOSPC failure settles cleanly; unlink failure holds pending', (t) => {
  freshHome()
  const root = workspace()
  for (const name of ['ok1.log', 'full.log', 'ok2.log']) fs.writeFileSync(path.join(root, name), name)
  const writeSync = fs.writeSync
  t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
    if (buffer && buffer.toString('utf8') === 'full.log') {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return writeSync(fd, buffer, offset, length, position)
  })
  const exdev1 = injectExdev(t, (from) => ['ok1.log', 'full.log', 'ok2.log'].includes(path.basename(from)))
  const mixed = moveToTrash({ root, paths: ['ok1.log', 'full.log', 'ok2.log'] })
  exdev1.mock.restore()
  assert.equal(mixed.pending, undefined)
  assert.deepEqual(mixed.moved.map((file) => file.path), ['ok1.log', 'ok2.log'])
  assert.deepEqual(mixed.failed, [{ path: 'full.log', error: 'no space left on device' }])
  assert.equal(fs.readFileSync(path.join(root, 'full.log'), 'utf8'), 'full.log')
  assert.equal(listBatches()[0].files.length, 2)

  // Pending EXDEV batch (source unlink fails) is excluded from sweep & eligible bytes.
  freshHome()
  const root2 = workspace()
  for (const name of ['moved.log', 'stuck.log']) fs.writeFileSync(path.join(root2, name), name)
  const exdev2 = injectExdev(t, (from) => ['moved.log', 'stuck.log'].includes(path.basename(from)))
  const unlinkSync = fs.unlinkSync
  const unlinkMock = t.mock.method(fs, 'unlinkSync', (file) => {
    if (path.basename(file) === 'stuck.log') throw Object.assign(new Error('locked'), { code: 'EPERM' })
    return unlinkSync(file)
  })
  const pending = moveToTrash({ root: root2, paths: ['moved.log', 'stuck.log'] })
  unlinkMock.mock.restore()
  exdev2.mock.restore()
  assert.equal(pending.pending, true)
  assert.equal(pending.manifest, null)
  assert.deepEqual(pending.moved.map((file) => file.path), ['moved.log'])
  assert.equal(pending.failed[0].path, 'stuck.log')
  const older = storedBatch(workspace(), 'old-cap')
  const newest = storedBatch(workspace(), 'new-cap', { createdAt: '2026-01-01T00:00:00.000Z' })
  const swept = sweepTrash({ maxDays: 1, maxBytes: 1 })
  assert.deepEqual(swept.dropped.map(({ id }) => id), ['old-cap'])
  assert.equal(fs.existsSync(older.dir), false)
  assert.equal(fs.existsSync(newest.dir), true)
  assert.equal(fs.existsSync(path.join(trashRootOf(), pending.batchId)), true)
})

test('3C: fallbackChmod handles ENOSYS safely and never chmods or unlinks an externally replaced target', (t) => {
  // Scenario A: ENOSYS triggers chmodSync safely when target identity is intact.
  freshHome()
  const rootA = workspace()
  const fileA = path.join(rootA, 'fallback-ok.txt')
  fs.writeFileSync(fileA, 'fallback payload')
  const openSync = fs.openSync
  const fstatSync = fs.fstatSync
  const fchmodSync = fs.fchmodSync
  const chmodSync = fs.chmodSync
  let copyFdA = -1
  let fstatCallsA = 0
  let chmodCalledA = false
  const mOpenA = t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args)
    if (flags === 'wx+' && path.basename(String(target)) === 'fallback-ok.txt') copyFdA = fd
    return fd
  })
  const mFstatA = t.mock.method(fs, 'fstatSync', (fd, ...args) => {
    const st = fstatSync(fd, ...args)
    if (fd === copyFdA && ++fstatCallsA === 2) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: (st.mode & ~0o777) | 0o600 })
    }
    return st
  })
  const mFchmodA = t.mock.method(fs, 'fchmodSync', () => {
    throw Object.assign(new Error('not supported'), { code: 'ENOSYS' })
  })
  const mChmodA = t.mock.method(fs, 'chmodSync', (target, mode) => {
    if (path.basename(String(target)) === 'fallback-ok.txt') chmodCalledA = true
    return chmodSync(target, mode)
  })
  const exdevA = injectExdev(t, (from) => path.basename(from) === 'fallback-ok.txt')
  const resA = moveToTrash({ root: rootA, paths: ['fallback-ok.txt'] })
  assert.equal(chmodCalledA, true)
  assert.equal(resA.pending, undefined)
  assert.deepEqual(resA.failed, [])
  assert.equal(resA.moved.length, 1)
  mOpenA.mock.restore()
  mFstatA.mock.restore()
  mFchmodA.mock.restore()
  mChmodA.mock.restore()
  exdevA.mock.restore()

  // Scenario B: target replaced between closeSync(dstFd) and chmodSync(target).
  freshHome()
  const rootB = workspace()
  const fileB = path.join(rootB, 'fallback-race.txt')
  fs.writeFileSync(fileB, 'source payload')
  const closeSync = fs.closeSync
  let copyFdB = -1
  let fstatCallsB = 0
  let targetB = null
  let replacedB = false
  let chmodOnTargetB = false
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args)
    if (flags === 'wx+' && path.basename(String(target)) === 'fallback-race.txt') {
      copyFdB = fd
      targetB = target
    }
    return fd
  })
  t.mock.method(fs, 'fstatSync', (fd, ...args) => {
    const st = fstatSync(fd, ...args)
    if (fd === copyFdB && ++fstatCallsB === 2) {
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { mode: (st.mode & ~0o777) | 0o600 })
    }
    return st
  })
  t.mock.method(fs, 'fchmodSync', () => {
    throw Object.assign(new Error('not supported'), { code: 'ENOSYS' })
  })
  t.mock.method(fs, 'closeSync', (fd) => {
    closeSync(fd)
    if (fd === copyFdB && targetB && !replacedB) {
      replacedB = true
      fs.unlinkSync(targetB)
      fs.writeFileSync(targetB, 'external file B')
    }
  })
  t.mock.method(fs, 'chmodSync', (target, mode) => {
    if (targetB && String(target) === targetB) chmodOnTargetB = true
    return chmodSync(target, mode)
  })
  injectExdev(t, (from) => path.basename(from) === 'fallback-race.txt')
  const resB = moveToTrash({ root: rootB, paths: ['fallback-race.txt'] })
  assert.equal(replacedB, true)
  assert.equal(chmodOnTargetB, false, 'chmodSync must never run on an externally replaced file')
  assert.equal(resB.moved.length, 0)
  assert.equal(resB.pending, true)
  assert.equal(fs.readFileSync(fileB, 'utf8'), 'source payload')
  assert.equal(fs.readFileSync(targetB, 'utf8'), 'external file B', 'external file B must never be unlinked')
})

test('3C: appendCopyReceipt failure short-circuits remaining files in a multi-file EXDEV batch', (t) => {
  freshHome()
  const root = workspace()
  const paths = ['s1.log', 's2.log', 's3.log', 's4.log', 's5.log']
  for (const rel of paths) fs.writeFileSync(path.join(root, rel), 'data-' + rel)
  const openSync = fs.openSync
  const fsyncSync = fs.fsyncSync
  const copyAttempts = []
  let receiptFd = -1
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const base = path.basename(String(target))
    if (flags === 'wx+' && paths.includes(base)) copyAttempts.push(base)
    const fd = openSync(target, flags, ...args)
    if (base.startsWith('.copies-')) receiptFd = fd
    return fd
  })
  t.mock.method(fs, 'fsyncSync', (fd) => {
    if (fd === receiptFd) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    return fsyncSync(fd)
  })
  injectExdev(t, (from) => paths.includes(path.basename(from)))

  const res = moveToTrash({ root, sessionId: 'exdev-short-circuit', paths })
  assert.equal(res.pending, true)
  assert.equal(res.moved.length, 0)
  assert.equal(res.failed.length, 5)
  assert.deepEqual(copyAttempts, ['s1.log'], 'subsequent files must not be copied after receipt failure')
  const filesDir = path.join(trashRootOf(), res.batchId, 'files')
  for (const rel of paths.slice(1)) {
    assert.equal(fs.existsSync(path.join(filesDir, rel)), false)
  }
  for (const rel of paths) {
    assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'data-' + rel)
  }
})

test('3C: zero-byte copy receipt alongside operation.json is treated as truncated and holds batch pending', () => {
  freshHome()
  const root = workspace()
  const trashJs = new URL('../src/trash.js', import.meta.url).href
  const program = [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    'import { moveToTrash } from ' + JSON.stringify(trashJs),
    'const open = fs.openSync',
    'const link = fs.linkSync',
    'let stop = false',
    'fs.linkSync = (from, to) => { link(from, to); if (path.basename(to) === "operation.json") stop = true }',
    'fs.renameSync = () => { throw Object.assign(new Error("EXDEV"), { code: "EXDEV" }) }',
    'fs.openSync = (file, flags, ...args) => {',
    '  const fd = open(file, flags, ...args)',
    '  if (stop && path.basename(String(file)).startsWith(".copies-")) process.exit(75)',
    '  return fd',
    '}',
    'moveToTrash(' + JSON.stringify({ root, paths: ['deliverable.md'] }) + ')',
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
  assert.equal(child.status, 75, child.stderr || String(child.error || ''))
  const dir = onlyBatchDir()
  const receipts = fs.readdirSync(dir).filter((name) => name.startsWith('.copies-'))
  assert.equal(receipts.length, 1)
  assert.equal(fs.statSync(path.join(dir, receipts[0])).size, 0)
  assert.equal(reconcileTrash(), 1)
  assert.equal(fs.existsSync(path.join(dir, 'operation.json')), true)
  assert.equal(fs.existsSync(path.join(dir, receipts[0])), true)
  assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'keep me')
})

test('3C: Windows read-only cross-device restore fails without modifying trash copy mode', (t) => {
  freshHome()
  const root = workspace()
  const ro = path.join(root, 'ro-restore.txt')
  fs.writeFileSync(ro, 'immutable-restore')
  fs.chmodSync(ro, 0o444)
  const purged = moveToTrash({ root, sessionId: 'ro-restore-same', paths: ['ro-restore.txt'] })
  assert.equal(purged.moved.length, 1)
  const batchCopy = path.join(trashRootOf(), purged.manifest.id, 'files', 'ro-restore.txt')
  t.after(() => {
    for (const file of [ro, batchCopy]) {
      try { if (fs.existsSync(file)) fs.chmodSync(file, 0o666) } catch { /* ignore */ }
    }
  })
  assert.equal(fs.lstatSync(batchCopy).mode & 0o222, 0)

  injectExdev(t, (from) => path.basename(from) === 'ro-restore.txt')
  const res = restoreFromTrash({ root, paths: ['ro-restore.txt'] })
  if (process.platform === 'win32') {
    assert.equal(res.pending, undefined)
    assert.equal(res.restored.length, 0)
    assert.equal(res.failed.length, 1)
    assert.match(res.failed[0].error, /read-only/)
    assert.equal(fs.existsSync(ro), false)
    assert.equal(fs.lstatSync(batchCopy).mode & 0o222, 0, 'trash copy mode must remain read-only')
    assert.equal(fs.readFileSync(batchCopy, 'utf8'), 'immutable-restore')
  } else {
    assert.equal(res.pending, undefined)
    assert.equal(res.restored.length, 1)
    assert.equal(fs.lstatSync(ro).mode & 0o222, 0)
    assert.equal(fs.readFileSync(ro, 'utf8'), 'immutable-restore')
  }
})

test('3C: writeAll handles repeated short writes in EXDEV copy and multi-file receipt appends', (t) => {
  freshHome()
  const root = workspace()
  const items = [
    ['short-1.bin', crypto.randomBytes(120)],
    ['short-2.bin', crypto.randomBytes(75 * 1024)],
    ['short-3.bin', crypto.randomBytes(97)],
  ]
  const hashes = new Map()
  for (const [rel, body] of items) {
    fs.writeFileSync(path.join(root, rel), body)
    hashes.set(rel, crypto.createHash('sha256').update(body).digest('hex'))
  }
  const openSync = fs.openSync
  const writeSync = fs.writeSync
  const trackedFds = new Set()
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = openSync(target, flags, ...args)
    const base = path.basename(String(target))
    if (flags === 'wx+' && hashes.has(base) || base.startsWith('.copies-')) trackedFds.add(fd)
    return fd
  })
  t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
    if (trackedFds.has(fd) && length > 19) {
      return writeSync(fd, buffer, offset, 19, position)
    }
    return writeSync(fd, buffer, offset, length, position)
  })
  injectExdev(t, (from, to) => hashes.has(path.basename(from)) || hashes.has(path.basename(to)))

  const purged = moveToTrash({ root, sessionId: 'exdev-short-write', paths: items.map(([rel]) => rel) })
  assert.equal(purged.pending, undefined)
  assert.deepEqual(purged.failed, [])
  assert.equal(purged.moved.length, 3)

  const restored = restoreFromTrash({ root, paths: items.map(([rel]) => rel) })
  assert.equal(restored.pending, undefined)
  assert.deepEqual(restored.failed, [])
  assert.equal(restored.restored.length, 3)
  for (const [rel] of items) {
    const actual = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex')
    assert.equal(actual, hashes.get(rel), rel)
  }
  assert.equal(listBatches().length, 0)
})

test('3C: orphan copy receipt partial-restore recovery preserves remaining files and isolates same workspace only', () => {
  // Scenario A: partial restore crashes after operation.json unlink and before .copies- unlink.
  freshHome()
  const root = workspace()
  fs.writeFileSync(path.join(root, 'keep-in-trash.log'), 'stay')
  moveToTrash({ root, sessionId: 'partial-orphan', paths: ['deliverable.md', 'keep-in-trash.log'] })
  const trashJs = new URL('../src/trash.js', import.meta.url).href
  const program = [
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    'import { restoreFromTrash } from ' + JSON.stringify(trashJs),
    'const link = fs.linkSync',
    'const unlink = fs.unlinkSync',
    'fs.linkSync = (from, to) => {',
    '  if (path.basename(from) === "deliverable.md" && path.basename(to) !== "manifest.json") {',
    '    throw Object.assign(new Error("EXDEV"), { code: "EXDEV" })',
    '  }',
    '  return link(from, to)',
    '}',
    'fs.unlinkSync = (file) => {',
    '  unlink(file)',
    '  if (path.basename(String(file)) === "operation.json") process.exit(75)',
    '}',
    'restoreFromTrash(' + JSON.stringify({ root, paths: ['deliverable.md'] }) + ')',
  ].join('\n')
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' })
  assert.equal(child.status, 75, child.stderr || String(child.error || ''))
  const dir = onlyBatchDir()
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith('.copies-')), true)
  assert.equal(reconcileTrash(), 0)
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith('.copies-')), false)
  assert.equal(fs.readFileSync(path.join(root, 'deliverable.md'), 'utf8'), 'keep me')
  assert.deepEqual(listBatches()[0].files, [{ path: 'keep-in-trash.log', size: 4 }])
  const second = restoreFromTrash({ root, paths: ['keep-in-trash.log'] })
  assert.equal(second.restored.length, 1)
  assert.equal(listBatches().length, 0)

  // Scenario B: invalid orphan receipt isolates its own workspace only.
  freshHome()
  const wsA = workspace()
  const wsB = workspace()
  const batchA = storedBatch(wsA, 'orphan-ws-a')
  fs.writeFileSync(path.join(batchA.dir, '.copies-' + crypto.randomUUID() + '.jsonl'), '{corrupt')
  const blockedPurge = moveToTrash({ root: wsA, paths: ['deliverable.md'] })
  assert.equal(blockedPurge.moved.length, 0)
  assert.match(blockedPurge.failed[0].error, /manifest update is awaiting verification/)
  const blockedRestore = restoreFromTrash({ root: wsA, paths: ['a.log'] })
  assert.equal(blockedRestore.restored.length, 0)
  assert.match(blockedRestore.failed[0].error, /manifest update is awaiting verification/)
  const okB = moveToTrash({ root: wsB, paths: ['deliverable.md'] })
  assert.equal(okB.moved.length, 1)
  assert.deepEqual(okB.failed, [])
})

test('an orphan copy receipt with an unsupported manifest still blocks same-workspace conflicts', (t) => {
  freshHome()
  const root = workspace()
  const relative = 'deliverable.md'
  const source = path.join(root, relative)
  const rename = fs.renameSync
  const crossDevice = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === source) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' })
    return rename(from, to)
  })
  const unlink = fs.unlinkSync
  const retainReceipt = t.mock.method(fs, 'unlinkSync', (file) => {
    if (path.basename(file).startsWith('.copies-')) failIO()
    return unlink(file)
  })
  const outcome = moveToTrash({ root, paths: [relative] })
  crossDevice.mock.restore()
  retainReceipt.mock.restore()
  assert.equal(outcome.pending, true)
  const batch = path.join(trashRootOf(), outcome.batchId)
  const names = fs.readdirSync(batch).sort()
  assert.equal(names.length, 3)
  const receiptPath = path.join(batch, names.find((name) => name.startsWith('.copies-')))
  const receipt = fs.readFileSync(receiptPath)
  const manifestPath = path.join(batch, 'manifest.json')
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  delete manifest.sequence
  const original = JSON.stringify(manifest)
  fs.writeFileSync(manifestPath, original)

  assert.equal(reconcileTrash(), 1)
  assert.deepEqual(listBatches(), [])
  assert.equal(restoreFromTrash({ root, paths: [relative] }).restored.length, 0)
  assert.equal(fs.existsSync(source), false)
  fs.writeFileSync(source, 'recreated content')
  const blocked = moveToTrash({ root, paths: [relative] })
  assert.deepEqual(blocked.moved, [])
  assert.match(blocked.failed[0].error, /awaiting verification/)
  assert.equal(fs.readFileSync(source, 'utf8'), 'recreated content')
  const other = workspace()
  assert.equal(moveToTrash({ root: other, paths: [relative] }).moved.length, 1)
  assert.deepEqual(sweepTrash({ maxDays: 1, maxBytes: 1 }).dropped, [])
  assert.deepEqual(fs.readdirSync(batch).sort(), names)
  assert.deepEqual(fs.readFileSync(receiptPath), receipt)
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), original)
  assert.equal(fs.readFileSync(path.join(batch, 'files', relative), 'utf8'), 'keep me')
})

test('3C: source truncated or same-size mutated during EXDEV copy aborts safely', (t) => {
  for (const mode of ['truncate', 'same-size']) {
    freshHome()
    const root = workspace()
    const file = path.join(root, 'mutate-' + mode + '.txt')
    fs.writeFileSync(file, 'abcdef')
    const readSync = fs.readSync
    let inCopy = false
    let mutated = false
    const readMock = t.mock.method(fs, 'readSync', (fd, buffer, offset, length, position) => {
      const count = readSync(fd, buffer, offset, length, position)
      if (inCopy && !mutated && count === 6 && buffer.subarray(0, 6).toString('utf8') === 'abcdef') {
        mutated = true
        fs.writeFileSync(file, mode === 'truncate' ? 'ab' : 'ABCDEF')
      }
      return count
    })
    const exdevMock = injectExdev(t, (from) => {
      if (path.basename(from) === path.basename(file)) { inCopy = true; return true }
      return false
    })
    const res = moveToTrash({ root, paths: [path.basename(file)] })
    readMock.mock.restore()
    exdevMock.mock.restore()
    assert.equal(mutated, true, mode)
    assert.equal(res.moved.length, 0, mode)
    assert.equal(res.pending, true, mode)
    assert.match(res.failed[0].error, /source changed during copy/, mode)
    assert.equal(fs.readFileSync(file, 'utf8'), mode === 'truncate' ? 'ab' : 'ABCDEF', mode)
    assert.equal(fs.existsSync(path.join(trashRootOf(), res.batchId, 'files', path.basename(file))), false, mode)
  }
})

test('P1-1: leading-space filenames and non-string entries are never folded into distinct files', () => {
  freshHome()
  const root = workspace()
  fs.writeFileSync(path.join(root, ' name.log'), 'leading space')
  fs.writeFileSync(path.join(root, 'name.log'), 'ordinary')
  const outcome = moveToTrash({ root, sessionId: 'p1-1', paths: [' name.log', ['name.log'], 123] })
  assert.deepEqual(outcome.moved.map((file) => file.path), [' name.log'])
  assert.equal(fs.existsSync(path.join(root, ' name.log')), false)
  assert.equal(fs.readFileSync(path.join(root, 'name.log'), 'utf8'), 'ordinary')

  // Duplicate separator variants on Windows must not fall through to an older batch.
  if (process.platform === 'win32') {
    const subFile = path.join(root, 'sub', 'a.log')
    fs.mkdirSync(path.dirname(subFile), { recursive: true })
    fs.writeFileSync(subFile, 'older')
    moveToTrash({ root, sessionId: 'p1-1-old', paths: ['sub/a.log'] })
    fs.mkdirSync(path.dirname(subFile), { recursive: true })
    fs.writeFileSync(subFile, 'newer')
    moveToTrash({ root, sessionId: 'p1-1-new', paths: ['sub/a.log'] })
    const restored = restoreFromTrash({ root, paths: ['sub/a.log', 'sub\\a.log'] })
    assert.equal(restored.restored.length, 1)
    assert.equal(fs.readFileSync(subFile, 'utf8'), 'newer')
    assert.equal(listBatches().filter((batch) => batch.files.some((file) => file.path === 'sub/a.log')).length, 1)
  }
})

test('P1-2: startOperation failing after operation.json link preserves files/ and reconciles cleanly', (t) => {
  for (const kind of ['purge', 'restore']) {
    freshHome()
    const root = workspace()
    if (kind === 'restore') moveToTrash({ root, sessionId: 'p1-2', paths: ['deliverable.md'] })
    const unlink = fs.unlinkSync
    let failUnlink = true
    const unlinkMock = t.mock.method(fs, 'unlinkSync', (target) => {
      if (failUnlink && path.basename(target).startsWith('.prewrite-')) {
        failUnlink = false
        throw Object.assign(new Error('busy'), { code: 'EBUSY' })
      }
      return unlink(target)
    })
    const outcome = kind === 'purge'
      ? moveToTrash({ root, sessionId: 'p1-2', paths: ['deliverable.md'] })
      : restoreFromTrash({ root, paths: ['deliverable.md'] })
    unlinkMock.mock.restore()
    assert.equal((outcome.moved ?? outcome.restored).length, 0, kind)
    assert.equal(outcome.pending, undefined, kind + ' recovers the published no-transfer operation')
    assert.equal(reconcileTrash(), 0, kind)
    const retry = kind === 'purge'
      ? moveToTrash({ root, sessionId: 'p1-2', paths: ['deliverable.md'] })
      : restoreFromTrash({ root, paths: ['deliverable.md'] })
    assert.equal((retry.moved ?? retry.restored).length, 1, kind + ' retry succeeds without wedged path')
  }
})

test('P1-2: persistent error after operation.json link keeps files/ intact and reports pending: true', (t) => {
  freshHome()
  const root = workspace()
  const unlink = fs.unlinkSync
  let blocked = true
  const unlinkMock = t.mock.method(fs, 'unlinkSync', (target) => {
    if (blocked && path.basename(target).startsWith('.prewrite-')) {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    }
    return unlink(target)
  })
  const outcome = moveToTrash({ root, sessionId: 'p1-2-stuck', paths: ['deliverable.md'] })
  assert.equal(outcome.moved.length, 0)
  assert.equal(outcome.pending, true)
  assert.ok(outcome.batchId)
  assert.equal(fs.existsSync(path.join(trashRootOf(), outcome.batchId, 'files')), true, 'files/ must not be deleted while operation.json exists')
  blocked = false
  unlinkMock.mock.restore()
  assert.equal(reconcileTrash(), 0)
  assert.equal(fs.existsSync(path.join(trashRootOf(), outcome.batchId)), false)
})

test('P1-3: sweepTrash removes an oldest batch containing a read-only file without deadlocking', () => {
  freshHome()
  const root = workspace()
  const ro = path.join(root, 'readonly.txt')
  fs.writeFileSync(ro, 'immutable')
  fs.chmodSync(ro, 0o444)
  const oldest = moveToTrash({ root, sessionId: 'p1-3', paths: ['readonly.txt'] })
  assert.equal(oldest.moved.length, 1)
  ageBatch(oldest.manifest, 45)
  const newest = moveToTrash({ root, sessionId: 'p1-3', paths: ['deliverable.md'] })
  assert.equal(newest.moved.length, 1)

  const swept = sweepTrash({ maxDays: 30, maxBytes: 0 })
  assert.deepEqual(swept.failed, [])
  assert.deepEqual(swept.dropped.map((entry) => entry.id), [oldest.manifest.id])
  assert.equal(fs.existsSync(path.join(trashRootOf(), oldest.manifest.id)), false)
  assert.equal(listBatches()[0].id, newest.manifest.id)
})

test('P1-5: writeRetention uses a unique temp file with fsync, ignores config.json.tmp, and cleans up on rename failure', (t) => {
  freshHome()
  writeRetention({ maxDays: 10, maxBytes: 4096 })
  const file = retentionFile()
  const dir = path.dirname(file)
  const before = fs.readFileSync(file, 'utf8')
  const decoy = path.join(dir, 'config.json.tmp')
  fs.writeFileSync(decoy, 'decoy')

  const open = fs.openSync
  const sync = fs.fsyncSync
  const rename = fs.renameSync
  const seenTemp = []
  let syncedTemp = false
  let tempFd
  t.mock.method(fs, 'openSync', (target, flags, ...args) => {
    const fd = open(target, flags, ...args)
    if (flags === 'wx' && path.basename(target).startsWith('.config-') && target.endsWith('.tmp')) {
      seenTemp.push(target)
      tempFd = fd
    }
    return fd
  })
  t.mock.method(fs, 'fsyncSync', (fd) => {
    if (fd === tempFd) syncedTemp = true
    return sync(fd)
  })
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.resolve(to) === path.resolve(file)) throw Object.assign(new Error('rename blocked'), { code: 'EBUSY' })
    return rename(from, to)
  })
  assert.throws(() => writeRetention({ maxDays: 20, maxBytes: 8192 }))
  assert.equal(seenTemp.length, 1)
  assert.equal(syncedTemp, true)
  assert.equal(fs.existsSync(seenTemp[0]), false, 'temp file cleaned up on rename failure')
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'original config untouched')
  assert.equal(fs.readFileSync(decoy, 'utf8'), 'decoy', 'config.json.tmp decoy ignored')
})

test('P2-5: validateManifest rejects non-canonical manifest.root with .. segments', () => {
  freshHome()
  const root = workspace()
  const id = '2026-01-01T00-00-00-000Z-aaaa'
  const dir = path.join(trashRootOf(), id)
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'files', 'a.log'), 'abc')
  const nonCanonical = root + path.sep + 'sub' + path.sep + '..'
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    version: 1, id, createdAt: '2026-01-01T00:00:00.000Z', sequence: 1, sessionId: 's', root: nonCanonical, note: null, bytes: 3,
    files: [{ path: 'a.log', size: 3 }],
  }))
  assert.equal(listBatches().length, 0)
})

test('P2-6: reconcileTrash removes empty generated unstarted batches but preserves unknown user directories', () => {
  freshHome()
  const emptyId = '2026-01-02T00-00-00-000Z-beef'
  const emptyDir = path.join(trashRootOf(), emptyId)
  fs.mkdirSync(path.join(emptyDir, 'files', 'nested'), { recursive: true })
  const userDir = path.join(trashRootOf(), 'my-manual-backup')
  fs.mkdirSync(path.join(userDir, 'files'), { recursive: true })
  assert.equal(reconcileTrash(), 0)
  assert.equal(fs.existsSync(emptyDir), false)
  assert.equal(fs.existsSync(userDir), true)
})

test('P2-7: isSafeSessionId rejects Windows reserved device names with trailing spaces and CONIN$/CONOUT$', () => {
  for (const name of ['NUL .txt', 'CON .log', 'CONIN$', 'CONOUT$', 'CONIN$.txt', 'AUX  .md']) {
    assert.equal(isSafeSessionId(name), false, name)
  }
  for (const name of ['console.log', 'aux_file.txt', 'com10.txt', 'nul1.txt']) {
    assert.equal(isSafeSessionId(name), true, name)
  }
})

/**
 * #1 交接设计（docs/DEVELOPMENT.md §12）。以下为拟实施步骤，D1 先交付红灯测试。
 *
 * D1a 从 trashSummary 提取共享只读扫描。区分不存在、空和不可读，过滤操作锁，
 * 用 pendingBatches 识别未结算记录，再校验非空 v1 清单及完整目录树，包含扫描前后
 * 的批次一致性。异常仅计数，待核实是其子集。沿用 BigInt 累加与 reportedBytes。
 * D1b 对正常批次按 createdAt、sequence、id 依次降序，按 T02/T11 白名单投影。
 * 不读副本正文，不建目录或锁，不清锁、清退、对账。目标工作区可用性留给 D2。
 * T13/T14 固定旧接口契约。D1 跑绿本文件和 npm test 后独立验收提交。
 *
 * D2a 先提取单文件规划和单批执行，保留 restoreFromTrash 最新批次、目录前缀、
 * 重叠请求回退、逐项失败及绝对目标回执。纯重构单独回归提交（D2-T36..40）。
 * D2b 新入口 restoreTrashBatch({ batchId, root, paths, logger }) 的测试边界：
 *   T01..05 同路径新旧版本指定其一、批次消失、跨工作区、部分恢复后重选。
 *   T06..12 拒绝非法 ID、伪造根、空数组、非字符串、首尾空白、重复或大小写冲突、
 *   目录前缀、绝对路径、反斜杠、越界及混合非法项。禁止静默去重和跨批回退。
 *   T13..18 withTrashGuard(false) 内重读指定批次，核对 ID 和清单 root，仅用清单根
 *   操作。复核清单和整树（含未选文件、缺失、大小变化、链接、替换），按原始拼写
 *   精确匹配。预检全部源身份、目标父目录、freeTarget 预留名和原路径/目标待核实冲突。
 *   参数错误映射 400，批次变化或冲突映射 409。预检失败零移动，不建目标目录或日志。
 *   T19..25 预检通过再 startOperation、runTransfer、结算。验证单/多选、重名不覆盖、
 *   计划内冲突、剩余清单与容量、空批次处理。返回 { batchId, restored: [{ path, to }],
 *   failed: [{ path, error }], pending }，to 为实际相对路径。v1 不保证移入时内容哈希。
 * D2c T26..35 注入锁冲突、同批和跨批待核实、改名冲突、目标抢占、EXDEV、空间不足、
 * 副本登记/源移除/日志/清单发布故障及崩溃对账。执行中允许部分成功，保留真实回执
 * 和待核实记录，不自动回滚。独立安全复核并通过本文件、npm test、git diff --check
 * 后提交精确恢复。HTTP 和面板留给 D3 以后。
 */
test.describe('D1 listRestorableBatches', () => {
  test.beforeEach(() => { freshHome() })

  function inventory(ids, { files = ids.length, bytes = files * 3, abnormal = 0, pending = 0 } = {}) {
    const result = listRestorableBatches()
    assert.equal(result.available, true)
    assert.deepEqual(result.batches.map((batch) => batch.batchId), ids)
    assert.deepEqual(result.summary, { batches: ids.length, files, bytes, abnormal, pending })
    const entries = result.batches.flatMap((batch) => batch.files)
    assert.equal(result.summary.files, entries.length)
    assert.equal(result.summary.bytes, entries.reduce((sum, entry) => sum + entry.size, 0))
    assert.ok(result.summary.pending <= result.summary.abnormal)
    return result
  }

  test('D1-T01 missing and empty trash both yield an empty inventory without initialization', () => {
    assert.deepEqual(fs.readdirSync(process.env.DSH_HOME), [])
    const empty = inventory([])
    assert.deepEqual(fs.readdirSync(process.env.DSH_HOME), [])
    fs.mkdirSync(trashRootOf(), { recursive: true })
    assert.deepEqual(inventory([]), empty)
    assert.deepEqual(fs.readdirSync(trashRootOf()), [])
  })

  test('D1-T02 lists normal batches across workspaces, newest first, with exact totals', () => {
    const older = workspace()
    const newer = workspace()
    storedBatch(older, 'z-old', { sequence: 5 })
    const files = [{ path: 'a.log', size: 3 }, { path: 'sub/b.txt', size: 2 }]
    const createdAt = '2026-01-01T00:00:00.000Z'
    const batch = storedBatch(newer, 'a-new', { files, createdAt, sessionId: 'second' })
    fs.mkdirSync(path.join(batch.files, 'sub'))
    fs.writeFileSync(path.join(batch.files, 'sub', 'b.txt'), 'xy')
    const result = inventory(['a-new', 'z-old'], { files: 3, bytes: 8 })
    const { revision, ...listed } = result.batches[0]
    assert.match(revision, /\S/)
    assert.deepEqual(listed, {
      batchId: 'a-new', createdAt, root: newer, sessionId: 'second', bytes: 5, files,
    })
    assert.equal(result.batches[1].root, older)
  })

  test('D1-T03 equal timestamps sort by descending sequence then descending id', (t) => {
    const root = workspace()
    storedBatch(root, 'z')
    storedBatch(root, 'a', { sequence: 2 })
    storedBatch(root, 'b', { sequence: 2 })
    const read = fs.readdirSync
    t.mock.method(fs, 'readdirSync', (dir, options) => {
      const entries = read(dir, options)
      return dir === trashRootOf() ? entries.reverse() : entries
    })
    inventory(['b', 'a', 'z'])
  })

  test('D1-T04 missing, corrupt, invalid and empty manifests count only as abnormal', () => {
    const root = workspace()
    fs.unlinkSync(storedBatch(root, 'missing').manifest)
    fs.writeFileSync(storedBatch(root, 'corrupt').manifest, '{')
    storedBatch(root, 'invalid', { bytes: 42 })
    fs.unlinkSync(path.join(storedBatch(root, 'empty', { files: [] }).files, 'a.log'))
    inventory([], { abnormal: 4 })
  })

  test('D1-T05 missing, extra and resized copies exclude whole batches', () => {
    const root = workspace()
    storedBatch(root, 'good')
    fs.unlinkSync(path.join(storedBatch(root, 'missing').files, 'a.log'))
    fs.writeFileSync(path.join(storedBatch(root, 'extra').files, 'other.txt'), 'x')
    fs.writeFileSync(path.join(storedBatch(root, 'resized').files, 'a.log'), 'abcd')
    inventory(['good'], { abnormal: 3 })
  })

  test('D1-T06 rejects a redirected subtree and a directory in place of a regular file', () => {
    const root = workspace()
    const linked = storedBatch(root, 'linked', { files: [{ path: 'sub/a.log', size: 3 }] })
    fs.unlinkSync(path.join(linked.files, 'a.log'))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-link-'))
    fs.writeFileSync(path.join(outside, 'a.log'), 'abc')
    fs.symlinkSync(outside, path.join(linked.files, 'sub'), process.platform === 'win32' ? 'junction' : 'dir')
    const file = path.join(storedBatch(root, 'directory').files, 'a.log')
    fs.unlinkSync(file)
    fs.mkdirSync(file)
    inventory([], { abnormal: 2 })
  })

  test('D1-T07 operation and orphan copy records count as pending within abnormal', () => {
    const root = workspace()
    storedBatch(root, 'ok')
    storedBatch(root, 'invalid', { version: 2 })
    fs.writeFileSync(path.join(storedBatch(root, 'active').dir, 'operation.json'), '{')
    fs.writeFileSync(path.join(storedBatch(root, 'orphan').dir, '.copies-' + crypto.randomUUID() + '.jsonl'), '')
    inventory(['ok'], { abnormal: 3, pending: 2 })
  })

  test('D1-T08 excludes guard directories from all counts', () => {
    storedBatch(workspace(), 'ok')
    fs.mkdirSync(path.join(trashRootOf(), '.operation-' + process.pid + '-' + crypto.randomUUID()))
    inventory(['ok'])
  })

  test('D1-T09 root enumeration failure is unavailable with a sanitized diagnostic', (t) => {
    storedBatch(workspace(), 'hidden')
    const read = fs.readdirSync
    t.mock.method(fs, 'readdirSync', (dir, options) => {
      if (dir === trashRootOf()) failIO()
      return read(dir, options)
    })
    assert.deepEqual(listRestorableBatches(), { available: false, error: 'permission denied' })
  })

  test('D1-T10 excludes a batch whose valid manifest changes while enumerating copies', (t) => {
    const root = workspace()
    storedBatch(root, 'stable')
    const batch = storedBatch(root, 'racing')
    const manifest = JSON.parse(fs.readFileSync(batch.manifest, 'utf8'))
    const read = fs.readdirSync
    let changed = false
    t.mock.method(fs, 'readdirSync', (dir, options) => {
      const entries = read(dir, options)
      if (!changed && dir === batch.files) {
        changed = true
        fs.writeFileSync(batch.manifest, JSON.stringify({ ...manifest, sequence: 20 }))
      }
      return entries
    })
    inventory(['stable'], { abnormal: 1 })
    assert.equal(changed, true)
  })

  test('D1-T11 projects only public fields at every level, including file entries', () => {
    const root = workspace()
    storedBatch(root, 'public', {
      note: 'private note', internal: 'private metadata',
      files: [{ path: 'a.log', size: 3, extra: 'private file metadata' }],
    })
    fs.writeFileSync(path.join(storedBatch(root, 'private').dir, 'operation.json'), 'private log')
    const result = inventory(['public'], { abnormal: 1, pending: 1 })
    const { revision } = result.batches[0]
    assert.match(revision, /^[a-f0-9]{64}$/)
    assert.deepEqual(result, {
      available: true,
      batches: [{
        batchId: 'public', root, sessionId: 'test-session', createdAt: '2000-01-01T00:00:00.000Z',
        revision, bytes: 3, files: [{ path: 'a.log', size: 3 }],
      }],
      summary: { batches: 1, files: 1, bytes: 3, abnormal: 1, pending: 1 },
    })
  })

  test('D1-T12 no writes, transient locks, cleanup, reconciliation or copy content reads', (t) => {
    const root = workspace()
    const batch = storedBatch(root, 'old')
    storedBatch(root, 'new', { createdAt: '2026-01-01T00:00:00.000Z' })
    const pending = storedBatch(root, 'pending')
    fs.writeFileSync(path.join(pending.dir, 'operation.json'), '{')
    const guard = path.join(trashRootOf(), '.operation-99999999-' + crypto.randomUUID())
    fs.mkdirSync(guard)
    const rootEntries = fs.readdirSync(trashRootOf()).sort()
    // Record attempts even when the scanner catches an I/O error or removes a temporary lock.
    const violations = []
    const copies = new Set()
    function observe(method, inspect) {
      const original = fs[method]
      t.mock.method(fs, method, (...args) => {
        inspect(...args)
        return original(...args)
      })
    }
    for (const method of [
      'mkdirSync', 'mkdtempSync', 'rmdirSync', 'rmSync', 'renameSync', 'unlinkSync', 'linkSync',
      'symlinkSync', 'writeFileSync', 'appendFileSync', 'writeSync', 'copyFileSync', 'cpSync',
      'chmodSync', 'fchmodSync', 'truncateSync', 'ftruncateSync', 'utimesSync',
    ]) observe(method, () => violations.push(method))

    const open = fs.openSync
    const isCopy = (file) => typeof file === 'string' && file.startsWith(trashRootOf() + path.sep)
      && file.split(path.sep).includes('files')
    t.mock.method(fs, 'openSync', (file, flags, ...rest) => {
      const writable = typeof flags === 'number'
        ? flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)
        : /[wa+]/.test(flags)
      if (writable) violations.push('writable open')
      const fd = open(file, flags, ...rest)
      if (isCopy(file)) copies.add(fd)
      return fd
    })
    observe('closeSync', (fd) => copies.delete(fd))
    for (const method of ['readFileSync', 'readSync', 'readvSync']) {
      observe(method, (file) => {
        if (isCopy(file) || copies.has(file)) violations.push(method)
      })
    }
    try {
      inventory(['new', 'old'], { abnormal: 1, pending: 1 })
    } finally {
      t.mock.restoreAll()
    }
    assert.deepEqual(violations, [])
    assert.deepEqual(fs.readdirSync(trashRootOf()).sort(), rootEntries)
    assert.equal(fs.readFileSync(path.join(batch.files, 'a.log'), 'utf8'), 'abc')
    assert.equal(fs.readFileSync(path.join(pending.dir, 'operation.json'), 'utf8'), '{')
  })

  test('D1-T13 trashSummary preserves eligibility fields and abnormal/pending counts', () => {
    const root = workspace()
    storedBatch(root, 'ok')
    storedBatch(root, 'invalid', { version: 2 })
    fs.writeFileSync(path.join(storedBatch(root, 'pending').dir, 'operation.json'), '{')
    assert.deepEqual(trashSummary(), {
      available: true, batches: 1, files: 1, bytes: 3, abnormal: 2, pending: 1,
      eligibleBatches: 1, eligibleBytes: 3,
    })
  })

  test('D1-T14 listBatches still returns full valid manifests even with missing copies', () => {
    const root = workspace()
    const first = storedBatch(root, 'first', { note: 'preserved' })
    const last = storedBatch(root, 'last', { sequence: 2 })
    fs.unlinkSync(path.join(last.files, 'a.log'))
    storedBatch(root, 'invalid', { version: 2 })
    assert.deepEqual(listBatches(), [last, first].map((batch) => JSON.parse(fs.readFileSync(batch.manifest, 'utf8'))))
  })
})

// D2a freezes the existing tool contract before extracting shared restore logic.
// Exact-batch selection and all-or-nothing preflight belong to the later panel API.
test.describe('D2a restoreFromTrash compatibility', () => {
  test.beforeEach(() => { freshHome() })

  test('D2-T36 selects only the newest matching version in the requested workspace', () => {
    const root = workspace()
    const older = storedBatch(root, 'older')
    const newer = storedBatch(root, 'newer', { sequence: 2 })
    fs.writeFileSync(path.join(newer.files, 'a.log'), 'new')
    const other = storedBatch(workspace(), 'other', { sequence: 3 })
    fs.writeFileSync(path.join(other.files, 'a.log'), 'xyz')

    const result = restoreFromTrash({ root, paths: ['a.log'] })
    assert.deepEqual(result.failed, [])
    assert.equal(result.restored.length, 1)
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'new')
    assert.deepEqual(listBatches().map(({ id }) => id), ['other', 'older'])
    assert.equal(fs.readFileSync(path.join(older.files, 'a.log'), 'utf8'), 'abc')
    assert.equal(fs.readFileSync(path.join(other.files, 'a.log'), 'utf8'), 'xyz')
  })

  test('D2-T37 directory prefixes include descendants but exclude similarly named siblings', () => {
    const root = workspace()
    const paths = ['logs/a.txt', 'logs/sub/b.txt', 'logs-old/c.txt']
    for (const file of paths) {
      const target = path.join(root, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, file)
    }
    const batch = moveToTrash({ root, sessionId: 'prefix', paths })
    assert.equal(batch.moved.length, 3)

    const result = restoreFromTrash({ root, paths: ['logs'] })
    assert.deepEqual(result.failed, [])
    assert.deepEqual(result.restored.map((item) => item.path).sort(), paths.slice(0, 2))
    for (const file of paths.slice(0, 2)) assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), file)
    assert.equal(fs.existsSync(path.join(root, paths[2])), false)
    assert.deepEqual(listBatches().map(({ files }) => files.map((file) => file.path)), [[paths[2]]])
  })

  test('D2-T38 exact request then overlapping prefix reaches the older version in order', () => {
    const root = workspace()
    const file = '_tmp/run/notes.log'
    for (const version of ['old', 'new']) {
      fs.mkdirSync(path.join(root, '_tmp', 'run'), { recursive: true })
      fs.writeFileSync(path.join(root, file), version)
      const batch = moveToTrash({ root, sessionId: version, paths: [file] })
      assert.equal(batch.moved.length, 1)
      if (version === 'old') ageBatch(batch.manifest, 1)
    }

    const result = restoreFromTrash({ root, paths: [file, '_tmp'] })
    assert.deepEqual(result.failed, [])
    assert.deepEqual(result.restored.map((item) => item.path), [file, file])
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'new')
    assert.equal(fs.readFileSync(path.join(root, '_tmp/run/notes (restored 1).log'), 'utf8'), 'old')
    assert.deepEqual(listBatches(), [])
  })

  test('D2-T39 per-item failures preserve the tool receipt and absolute renamed destination', () => {
    const root = workspace()
    storedBatch(root, 'receipt')
    const original = path.join(root, 'a.log')
    fs.writeFileSync(original, 'current')
    const to = path.join(root, 'a (restored 1).log')

    const result = restoreFromTrash({ root, paths: ['missing.log', 'a.log'] })
    assert.deepEqual(result, {
      restored: [{ path: 'a.log', to }],
      failed: [{ path: 'missing.log', error: 'no trash batch holds this path' }],
    })
    assert.equal(fs.readFileSync(original, 'utf8'), 'current')
    assert.equal(fs.readFileSync(to, 'utf8'), 'abc')
  })

  test('D2-T40 sweep evicts only the expired remainder after purge and partial restore', () => {
    const root = workspace()
    const file = '_tmp/run/notes.log'
    const batch = moveToTrash({ root, sessionId: 'partial', paths: [file, 'deliverable.md'] })
    assert.equal(batch.moved.length, 2)
    assert.equal(fs.existsSync(path.join(root, file)), false)
    assert.equal(fs.existsSync(path.join(root, 'deliverable.md')), false)
    const result = restoreFromTrash({ root, paths: [file] })
    assert.deepEqual(result, { restored: [{ path: file, to: path.join(root, file) }], failed: [] })
    assert.deepEqual(listBatches()[0].files, [{ path: 'deliverable.md', size: 7 }])

    fs.writeFileSync(path.join(root, 'keep.log'), 'keep')
    const latest = moveToTrash({ root, sessionId: 'latest', paths: ['keep.log'] })
    assert.equal(latest.moved.length, 1)
    ageBatch(batch.manifest, 45)
    const swept = sweepTrash({ maxDays: 30, maxBytes: 0 })
    assert.deepEqual(swept.dropped.map(({ id, bytes }) => ({ id, bytes })), [{ id: batch.manifest.id, bytes: 7 }])
    assert.deepEqual(listBatches().map(({ id }) => id), [latest.manifest.id])
    assert.equal(fs.existsSync(path.join(trashRootOf(), batch.manifest.id)), false)
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'scratch')
    assert.equal(fs.existsSync(path.join(root, 'deliverable.md')), false)
    assert.equal(trashSummary().bytes, 4)
  })
})

// D2b: exact batch + exact file selection. Keep the D2a tool contract independent.
test.describe('D2b restoreTrashBatch', () => {
  let root
  test.beforeEach(() => {
    freshHome()
    root = workspace()
  })

  function seed(contents = { 'a.log': 'abc' }, { id = 'selected', sequence = 1, owner = root } = {}) {
    const files = Object.entries(contents).map(([name, data]) => ({ path: name, size: Buffer.byteLength(data) }))
    const batch = storedBatch(owner, id, { files, sequence })
    fs.unlinkSync(path.join(batch.files, 'a.log'))
    for (const [name, data] of Object.entries(contents)) {
      const target = path.join(batch.files, name)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, data)
    }
    return batch
  }

  function versions() {
    seed({ 'a.log': 'old' }, { id: 'old' })
    seed({ 'a.log': 'new' }, { id: 'new', sequence: 2 })
  }

  function request(paths = ['a.log'], batchId = 'selected') {
    return { batchId, root, paths }
  }

  // Do not traverse a redirected subtree, even in test assertions.
  function snapshot(file) {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink()) return { link: fs.readlinkSync(file) }
    if (!stat.isDirectory()) return fs.readFileSync(file)
    return fs.readdirSync(file).sort().map((name) => [name, snapshot(path.join(file, name))])
  }

  function expectStatus(input, status) {
    assert.throws(() => restoreTrashBatch(input), (error) => {
      // Preserve unexpected exceptions (including an unimplemented export) verbatim.
      if (error.status === undefined) throw error
      assert.equal(error.status, status)
      return true
    })
  }

  function rejectUnchanged(input, status, ...extraRoots) {
    const trees = [trashRootOf(), root, ...extraRoots]
    const before = trees.map(snapshot)
    expectStatus(input, status)
    assert.deepEqual(trees.map(snapshot), before, 'rejection must preserve all copies, manifests and workspaces')
  }

  function restored(input) {
    const result = restoreTrashBatch(input)
    assert.deepEqual(result.failed, [])
    assert.equal(result.pending, false)
    assert.equal(result.batchId, input.batchId)
    assert.deepEqual(result.restored.map(({ path }) => path).sort(), [...input.paths].sort())
    return result.restored
  }

  test('D2-T01 selecting an older version never substitutes the newest match', () => {
    versions()
    restored(request(['a.log'], 'old'))
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'old')
    assert.deepEqual(listBatches().map(({ id }) => id), ['new'])
    assert.equal(fs.readFileSync(path.join(trashRootOf(), 'new/files/a.log'), 'utf8'), 'new')
  })

  test('D2-T02 selecting the newer version leaves the older batch intact', () => {
    versions()
    const older = path.join(trashRootOf(), 'old')
    const before = snapshot(older)
    restored(request(['a.log'], 'new'))
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'new')
    assert.deepEqual(snapshot(older), before)
    assert.deepEqual(listBatches().map(({ id }) => id), ['old'])
  })

  test('D2-T03 a vanished batch conflicts even if another batch still holds the path', () => {
    versions()
    const selected = listRestorableBatches().batches[0]
    assert.equal(selected.batchId, 'new')
    assert.equal(restoreFromTrash({ root, paths: ['a.log'] }).restored.length, 1)
    assert.deepEqual(listBatches().map(({ id }) => id), ['old'])
    rejectUnchanged(request(['a.log'], selected.batchId), 409)
  })

  test('D2-T04 same relative path across workspaces restores only in the selected workspace', () => {
    const other = workspace()
    seed()
    const foreign = seed({ 'a.log': 'other' }, { owner: other, id: 'foreign', sequence: 2 })
    const before = snapshot(foreign.dir)
    restored(request())
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'abc')
    assert.equal(fs.existsSync(path.join(other, 'a.log')), false)
    assert.deepEqual(snapshot(foreign.dir), before)
  })

  test('D2-T05 partial restore invalidates removed paths but the remainder is selectable', () => {
    seed({ 'a.log': 'abc', 'b.log': 'remaining' })
    assert.equal(restoreFromTrash({ root, paths: ['a.log'] }).restored.length, 1)
    rejectUnchanged(request(['b.log', 'a.log']), 400)
    restored(request(['b.log']))
    assert.equal(fs.readFileSync(path.join(root, 'b.log'), 'utf8'), 'remaining')
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'abc')
  })

  test('D2-T06 unsafe batch identifiers are invalid before directory lookup', () => {
    seed()
    for (const batchId of ['', null, 7, '.', '..', '../selected', 'x/../selected', 'x\\selected', 'NUL', 'bad\0id']) {
      rejectUnchanged({ ...request(), batchId }, 400)
    }
  })

  test('D2-T07 malformed roots are invalid and a different absolute workspace conflicts', () => {
    seed()
    const other = workspace()
    rejectUnchanged({ ...request(), root: other }, 409, other)
    for (const value of ['', null, 123, 'relative/root']) rejectUnchanged({ ...request(), root: value }, 400)
  })

  test('D2-T08 invalid selections cannot be trimmed, coerced or silently filtered', () => {
    seed()
    for (const paths of [[], null, 'a.log', {}, [''], [' '], [' a.log'], ['a.log '], ['a.log', null], [1]]) {
      rejectUnchanged(request(paths), 400)
    }
  })

  test('D2-T09 a directory prefix cannot expand into one or more selected files', () => {
    seed({ 'dir/a.log': 'a', 'dir/sub/b.log': 'b' })
    for (const prefix of ['dir', 'dir/', 'dir/sub']) rejectUnchanged(request([prefix]), 400)
  })

  test('D2-T10 duplicates, case collisions and non-exact spelling are rejected', () => {
    seed()
    for (const paths of [['a.log', 'a.log'], ['a.log', 'A.LOG'], ['A.LOG']]) rejectUnchanged(request(paths), 400)
  })

  test('D2-T11 only canonical forward-slash relative paths are accepted', () => {
    seed({ 'dir/a.log': 'a' })
    for (const name of [path.join(root, 'dir', 'a.log'), '/dir/a.log', 'C:/dir/a.log', '../dir/a.log',
      'dir/../dir/a.log', './dir/a.log', 'dir//a.log', 'dir\\a.log', 'dir/a.log\0']) {
      rejectUnchanged(request([name]), 400)
    }
  })

  test('D2-T12 a valid first item plus a path from another batch rejects the entire selection', () => {
    seed({ 'nested/first.txt': 'first' })
    seed({ 'elsewhere.txt': 'other' }, { id: 'other' })
    rejectUnchanged(request(['nested/first.txt', 'elsewhere.txt']), 400)
  })

  test('D2-T13 missing selected copy conflicts without falling back to an older batch', () => {
    seed({ 'a.log': 'old' }, { id: 'old' })
    const batch = seed({ 'a.log': 'new' }, { sequence: 2 })
    fs.unlinkSync(path.join(batch.files, 'a.log'))
    rejectUnchanged(request(), 409)
  })

  test('D2-T14 missing unselected copies and unregistered files invalidate the entire tree', () => {
    const batch = seed({ 'a.log': 'abc', 'b.log': 'b' })
    const sibling = path.join(batch.files, 'b.log')
    fs.unlinkSync(sibling)
    rejectUnchanged(request(), 409)
    fs.writeFileSync(sibling, 'b')
    fs.writeFileSync(path.join(batch.files, 'extra.log'), 'unexpected')
    rejectUnchanged(request(), 409)
  })

  test('D2-T15 a resized second copy prevents the first transfer', () => {
    const batch = seed({ 'first.txt': 'ok', 'a.log': 'abc' })
    fs.appendFileSync(path.join(batch.files, 'a.log'), 'changed')
    rejectUnchanged(request(['first.txt', 'a.log']), 409)
  })

  test('D2-T16 redirected copy directories and non-regular copies invalidate a batch', () => {
    const batch = seed({ 'sub/a.log': 'abc' })
    const sub = path.join(batch.files, 'sub')
    const target = path.join(process.env.DSH_HOME, 'redirect')
    fs.renameSync(sub, target)
    fs.symlinkSync(target, sub, process.platform === 'win32' ? 'junction' : 'dir')
    rejectUnchanged(request(['sub/a.log']), 409, target)
    const second = seed({ 'a.log': 'abc' }, { id: 'second' })
    const file = path.join(second.files, 'a.log')
    fs.unlinkSync(file)
    fs.mkdirSync(file)
    rejectUnchanged(request(['a.log'], 'second'), 409)
  })

  test('D2-T17 a manifest changed during copy enumeration is rejected and never overwritten', (t) => {
    const batch = seed()
    const replacement = JSON.stringify({ ...JSON.parse(fs.readFileSync(batch.manifest, 'utf8')), sequence: 2 })
    const before = snapshot(root)
    const read = fs.readdirSync
    let changed = false
    t.mock.method(fs, 'readdirSync', (dir, options) => {
      const entries = read(dir, options)
      if (!changed && dir === batch.files) {
        changed = true
        fs.writeFileSync(batch.manifest, replacement)
      }
      return entries
    })
    expectStatus(request(), 409)
    assert.equal(changed, true)
    assert.deepEqual(snapshot(root), before)
    assert.equal(fs.readFileSync(batch.manifest, 'utf8'), replacement)
    assert.equal(fs.readFileSync(path.join(batch.files, 'a.log'), 'utf8'), 'abc')
    assert.deepEqual(fs.readdirSync(batch.dir).sort(), ['files', 'manifest.json'])
  })

  test('D2-T18 unsafe second parent blocks the entire plan before directory or journal creation', (t) => {
    const paths = ['missing/first.txt', 'redirect/second.txt']
    const batch = seed({ [paths[0]]: 'first', [paths[1]]: 'second' })
    const outside = workspace()
    fs.symlinkSync(outside, path.join(root, 'redirect'), process.platform === 'win32' ? 'junction' : 'dir')
    const writes = []
    const mkdir = fs.mkdirSync
    const open = fs.openSync
    t.mock.method(fs, 'mkdirSync', (dir, ...args) => {
      if (dir === path.join(root, 'missing')) writes.push(dir)
      return mkdir(dir, ...args)
    })
    t.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const writable = typeof flags === 'number'
        ? flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)
        : /[wa+]/.test(flags)
      if (writable && path.dirname(file) === batch.dir) writes.push(file)
      return open(file, flags, ...args)
    })
    rejectUnchanged(request(paths), 409, outside)
    assert.deepEqual(writes, [])
  })

  test('D2-T19 a single file is restored to its original relative path', () => {
    seed()
    assert.deepEqual(restoreTrashBatch(request()), {
      batchId: 'selected', restored: [{ path: 'a.log', to: 'a.log' }], failed: [], pending: false,
    })
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'abc')
  })

  test('D2-T20 restores multiple exact files including an empty copy and missing parents', () => {
    const contents = { 'notes/a.txt': '笔记', 'sub/deep/empty.txt': '', 'b.log': 'second' }
    seed(contents)
    const rows = restored(request(Object.keys(contents).reverse()))
    for (const row of rows) {
      assert.equal(row.to, row.path)
      assert.equal(fs.readFileSync(path.join(root, row.path), 'utf8'), contents[row.path])
    }
  })

  test('D2-T21 existing original and first alternate are preserved on automatic rename', () => {
    seed()
    fs.writeFileSync(path.join(root, 'a.log'), 'current')
    fs.writeFileSync(path.join(root, 'a (restored 1).log'), 'previous')
    assert.deepEqual(restored(request()), [{ path: 'a.log', to: 'a (restored 2).log' }])
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'current')
    assert.equal(fs.readFileSync(path.join(root, 'a (restored 1).log'), 'utf8'), 'previous')
    assert.equal(fs.readFileSync(path.join(root, 'a (restored 2).log'), 'utf8'), 'abc')
  })

  test('D2-T22 reserved destinations cannot collide with a second selected filename', () => {
    const contents = { 'a.log': 'first', 'a (restored 1).log': 'second' }
    seed(contents)
    fs.writeFileSync(path.join(root, 'a.log'), 'current')
    const rows = restored(request(Object.keys(contents)))
    assert.equal(new Set(rows.map(({ to }) => to)).size, 2)
    assert.equal(fs.readFileSync(path.join(root, 'a.log'), 'utf8'), 'current')
    for (const row of rows) assert.equal(fs.readFileSync(path.join(root, row.to), 'utf8'), contents[row.path])
  })

  test('D2-T23 partial restore leaves exactly the unselected entries and remaining bytes', () => {
    const batch = seed({ 'a.log': 'abc', 'sub/b.txt': 'keep', 'c.log': '12345' })
    restored(request(['a.log', 'c.log']))
    const manifest = JSON.parse(fs.readFileSync(batch.manifest, 'utf8'))
    assert.deepEqual(manifest.files, [{ path: 'sub/b.txt', size: 4 }])
    assert.equal(manifest.bytes, 4)
    assert.equal(fs.readFileSync(path.join(batch.files, 'sub/b.txt'), 'utf8'), 'keep')
    assert.equal(fs.existsSync(path.join(root, 'sub/b.txt')), false)
    assert.deepEqual(listRestorableBatches().summary, { batches: 1, files: 1, bytes: 4, abnormal: 0, pending: 0 })
  })

  test('D2-T24 restoring the final copy removes the exhausted batch and its records', () => {
    const batch = seed({ 'sub/deep/a.log': 'abc' })
    restored(request(['sub/deep/a.log']))
    assert.equal(fs.readFileSync(path.join(root, 'sub/deep/a.log'), 'utf8'), 'abc')
    assert.equal(fs.existsSync(batch.dir), false)
    assert.deepEqual(fs.readdirSync(trashRootOf()), [])
    assert.deepEqual(listRestorableBatches().summary, { batches: 0, files: 0, bytes: 0, abnormal: 0, pending: 0 })
  })

  test('D2-T25 real purge round trip reports only forward-slash relative paths, including renames', () => {
    const file = '_tmp/run/notes.log'
    const { manifest } = moveToTrash({ root, sessionId: 'round-trip', paths: [file] })
    assert.ok(manifest)
    fs.mkdirSync(path.join(root, '_tmp/run'), { recursive: true })
    fs.writeFileSync(path.join(root, file), 'replacement')
    const to = '_tmp/run/notes (restored 1).log'
    assert.deepEqual(restoreTrashBatch(request([file], manifest.id)), {
      batchId: manifest.id, restored: [{ path: file, to }], failed: [], pending: false,
    })
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'replacement')
    assert.equal(fs.readFileSync(path.join(root, to), 'utf8'), 'scratch')
  })

  for (const paths of [
    ['a.txt', 'a (restored 1).txt/b.txt'],
    ['a (restored 1).txt/b.txt', 'a.txt'],
  ]) {
    test('D2b rejects a renamed target that would also be a parent, starting with ' + paths[0], () => {
      seed({ 'a.txt': 'copy', 'a (restored 1).txt/b.txt': 'nested' })
      fs.writeFileSync(path.join(root, 'a.txt'), 'existing')
      rejectUnchanged(request(paths), 409)
    })
  }

  for (const { copy, paths } of [
    { copy: 'x.log', paths: ['a.log', 'x.log'] },
    { copy: 'nested/x.log', paths: ['a.log'] },
  ]) {
    test('D2b rejects a same-size replacement after the first inspection of ' + copy, (t) => {
      const batch = seed({ 'a.log': 'first', [copy]: 'abc' })
      const file = path.join(batch.files, copy)
      const saved = path.join(process.env.DSH_HOME, 'original.log')
      const before = snapshot(root)
      const manifest = fs.readFileSync(batch.manifest)
      const open = fs.openSync
      const close = fs.closeSync
      let copyFd
      let replaced = false
      t.mock.method(fs, 'openSync', (name, ...args) => {
        const fd = open(name, ...args)
        if (!replaced && name === file) copyFd = fd
        return fd
      })
      t.mock.method(fs, 'closeSync', (fd) => {
        close(fd)
        if (fd !== copyFd || replaced) return
        replaced = true
        fs.renameSync(file, saved)
        fs.writeFileSync(file, 'xyz')
      })

      expectStatus(request(paths), 409)
      assert.equal(replaced, true)
      assert.deepEqual(snapshot(root), before)
      assert.deepEqual(fs.readdirSync(trashRootOf()), ['selected'])
      assert.deepEqual(fs.readdirSync(batch.dir).sort(), ['files', 'manifest.json'])
      assert.deepEqual(fs.readFileSync(batch.manifest), manifest)
      assert.equal(fs.readFileSync(path.join(batch.files, 'a.log'), 'utf8'), 'first')
      assert.equal(fs.readFileSync(file, 'utf8'), 'xyz')
      assert.equal(fs.readFileSync(saved, 'utf8'), 'abc')
    })
  }

  for (const pendingScan of [false, true]) {
    test('D2b returns a sanitized 500 when ' + (pendingScan ? 'pending' : 'guard') + ' enumeration is denied', (t) => {
      seed()
      const trash = trashRootOf()
      const before = [snapshot(trash), snapshot(root)]
      const read = fs.readdirSync
      const mock = t.mock.method(fs, 'readdirSync', (dir, options) => {
        if (dir === trash && Boolean(options?.withFileTypes) === pendingScan) {
          throw Object.assign(new Error('cannot read ' + trash), { code: 'EACCES' })
        }
        return read(dir, options)
      })
      assert.throws(() => restoreTrashBatch(request()), { status: 500, message: 'operation failed' })
      mock.mock.restore()
      assert.deepEqual([snapshot(trash), snapshot(root)], before)
    })
  }

  test('D2b keeps missing trash and a live guard as 409 conflicts', () => {
    expectStatus(request(), 409)
    seed()
    fs.mkdirSync(path.join(trashRootOf(), '.operation-' + process.pid + '-' + crypto.randomUUID()))
    rejectUnchanged(request(), 409)
  })
})

// Exercise the public exact-batch API on real purge batches. Faults are scoped
// to the test workspace and to the particular transfer or metadata file.
test.describe('D2c restoreTrashBatch concurrency and recovery + #6 deletion', () => {
  let root
  test.beforeEach(() => {
    freshHome()
    root = workspace()
  })

  function purge(contents) {
    const paths = Object.keys(contents)
    for (const name of paths) fs.writeFileSync(path.join(root, name), contents[name])
    const result = moveToTrash({ root, sessionId: 'd2c', paths })
    assert.deepEqual(result.failed, [])
    assert.equal(result.moved.length, paths.length)
    const batchId = result.manifest.id
    const dir = path.join(trashRootOf(), batchId)
    return {
      dir, journal: path.join(dir, 'operation.json'), manifest: path.join(dir, 'manifest.json'),
      copy: (name) => path.join(dir, 'files', name),
      request: { root, batchId, paths },
    }
  }

  const read = (file) => fs.readFileSync(file, 'utf8')
  const target = (name) => path.join(root, name)

  function expectPending(batch) {
    assert.equal(fs.existsSync(batch.journal), true)
    const inventory = listRestorableBatches()
    assert.equal(inventory.summary.pending, 1)
    assert.ok(!inventory.batches.some(({ batchId }) => batchId === batch.request.batchId))
  }

  // Interrupt only the child. The parent observes the persisted journal and
  // performs the next operation without synthesizing recovery metadata.
  function interruptRestore(request, stage) {
    const program = [
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      'import { restoreTrashBatch } from ' + JSON.stringify(new URL('../src/trash.js', import.meta.url).href),
      'const input = ' + JSON.stringify(request),
      'const destination = path.join(input.root, input.paths[0])',
      'const { linkSync, unlinkSync } = fs',
      stage === 'before-link'
        ? 'fs.linkSync = (from, to) => { if (to === destination) process.exit(73); return linkSync(from, to) }'
        : 'fs.unlinkSync = (file) => { unlinkSync(file); if (path.basename(file) === input.paths[0]) process.exit(73) }',
      'restoreTrashBatch(input)',
    ].join('\n')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8', timeout: 30000 })
    assert.equal(child.status, 73, child.stderr || String(child.error || 'unexpected child exit'))
  }

  test.describe('#6 permanent deletion', async () => {
    const { deleteTrashBatch } = await import('../src/trash.js')

    function selection(batch, paths = batch.request.paths) {
      const listed = listRestorableBatches().batches.find(b => b.batchId === batch.request.batchId)
      assert.ok(listed)
      return { ...batch.request, paths, revision: listed.revision }
    }

    test('D1-01 delete only selected copies and restore the remainder', () => {
      const batch = purge({ a: 'abc', b: '余' })
      fs.writeFileSync(target('a'), 'new')
      const input = selection(batch, ['a'])
      assert.deepEqual(deleteTrashBatch(input), {
        batchId: input.batchId, deleted: [{ path: 'a', size: 3 }], failed: [], pending: [], freedBytes: 3,
      })
      assert.equal(read(target('a')), 'new')
      assert.equal(fs.existsSync(batch.copy('a')), false)
      const manifest = JSON.parse(read(batch.manifest))
      assert.equal(manifest.bytes, 3)
      assert.deepEqual(manifest.files.map(f => f.path), ['b'])
      assert.notEqual(selection(batch).revision, input.revision)
      assert.equal(restoreTrashBatch({ ...batch.request, paths: ['b'] }).restored.length, 1)
      assert.equal(read(target('b')), '余')
    })

    test('D1-02 no fallback to another batch with the same path', () => {
      const old = purge({ a: 'old' })
      const latest = purge({ a: 'new' })
      const input = selection(old)
      deleteTrashBatch(input)
      assert.equal(fs.existsSync(old.dir), false)
      assert.throws(() => deleteTrashBatch(input), { status: 409 })
      assert.equal(read(latest.copy('a')), 'new')
    })

    test('D1-03 manual full delete of latest protected batch even after workspace moved', () => {
      const batch = purge({ a: 'abc', b: '' })
      const input = selection(batch)
      assert.deepEqual(sweepTrash({ maxBytes: 1, maxDays: 0 }).dropped, [])
      assert.equal(read(batch.copy('a')), 'abc')
      fs.renameSync(root, root + '-moved')
      const receipt = deleteTrashBatch(input)
      assert.equal(receipt.deleted.length, 2)
      assert.equal(receipt.freedBytes, 3)
      assert.equal(fs.existsSync(batch.dir), false)
      assert.equal(listRestorableBatches().summary.bytes, 0)
      assert.equal(fs.existsSync(root), false)
    })

    test('D1-04 invalid or mixed selections reject before any mutation', () => {
      const batch = purge({ a: 'abc', '_tmp/run/b': 'def' })
      const input = selection(batch)
      const original = read(batch.manifest)
      for (const paths of [[], ...['../b', target('b'), '_tmp', '_tmp/run/', 'a', 'A', 'absent', './b'].map(p => ['a', p])]) {
        assert.throws(() => deleteTrashBatch({ ...input, paths }), { status: 400 }, JSON.stringify(paths))
        assert.equal(read(batch.copy('a')), 'abc')
        assert.equal(read(batch.copy('_tmp/run/b')), 'def')
        assert.equal(read(batch.manifest), original)
        assert.equal(fs.existsSync(batch.journal), false)
      }
    })

    for (const defect of ['manifest', 'pending', 'missing', 'extra', 'directory', 'linked parent']) {
      test('D1-05 refuse unsafe batch: ' + defect, () => {
        const batch = purge({ a: 'abc', b: 'def' })
        const input = selection(batch)
        const b = batch.copy('b')
        if (defect === 'manifest') fs.writeFileSync(batch.manifest, '{')
        if (defect === 'pending') fs.writeFileSync(batch.journal, '{}')
        if (defect === 'missing') fs.unlinkSync(b)
        if (defect === 'extra') fs.writeFileSync(batch.copy('foreign'), 'private')
        if (defect === 'directory') { fs.unlinkSync(b); fs.mkdirSync(b) }
        if (defect === 'linked parent') {
          fs.renameSync(batch.copy(''), target('external'))
          fs.symlinkSync(target('external'), batch.copy(''), process.platform === 'win32' ? 'junction' : 'dir')
        }
        assert.throws(() => deleteTrashBatch(input), { status: 409 })
        assert.equal(read(batch.copy('a')), 'abc')
        if (defect === 'extra') assert.equal(read(batch.copy('foreign')), 'private')
        if (defect === 'linked parent') assert.equal(read(target('external/b')), 'def')
      })
    }

    test('D1-06 stale manifest, same-size replacement and replay never authorize deletion', () => {
      const batch = purge({ a: 'abc', b: 'def' })
      const initial = selection(batch, ['a'])
      fs.writeFileSync(batch.manifest, JSON.stringify({ ...JSON.parse(read(batch.manifest)), note: 'changed' }))
      assert.throws(() => deleteTrashBatch(initial), { status: 409 })
      const second = selection(batch, ['a'])
      fs.renameSync(batch.copy('a'), target('old'))
      fs.writeFileSync(batch.copy('a'), 'xyz')
      assert.throws(() => deleteTrashBatch(second), { status: 409 })
      assert.equal(read(batch.copy('a')), 'xyz')
      const current = selection(batch, ['a'])
      deleteTrashBatch(current)
      assert.throws(() => deleteTrashBatch(current), { status: 409 })
      assert.equal(read(batch.copy('b')), 'def')
    })

    test('D1-07 delete holds shared lock and rechecks identity between unlinks', (t) => {
      const other = purge({ c: 'old' })
      const input = selection(other)
      const batch = purge({ a: 'abc', b: 'def' })
      const unlink = fs.unlinkSync
      let busy, restoreError, deleteError
      t.mock.method(fs, 'unlinkSync', file => {
        if (file === batch.copy('a')) {
          busy = sweepTrash({ maxBytes: 1 }).blocked
          try { restoreTrashBatch(other.request) } catch (e) { restoreError = e }
          try { deleteTrashBatch(input) } catch (e) { deleteError = e }
          fs.renameSync(batch.copy('b'), target('old'))
          fs.writeFileSync(batch.copy('b'), 'new')
        }
        return unlink(file)
      })
      const result = deleteTrashBatch(selection(batch))
      assert.equal(busy, 'busy')
      assert.equal(restoreError?.status, 409)
      assert.equal(deleteError?.status, 409)
      assert.equal(read(other.copy('c')), 'old')
      assert.equal(read(batch.copy('b')), 'new')
      assert.ok(!result.deleted.some(f => f.path === 'b'))
      assert.equal(result.pending.length > 0, true)
    })

    test('D1-07 replacement parent cannot redirect the next unlink', (t) => {
      const batch = purge({ a: 'abc', '_tmp/run/b': 'def' })
      const unlink = fs.unlinkSync
      t.mock.method(fs, 'unlinkSync', file => {
        unlink(file)
        if (file !== batch.copy('a')) return
        fs.renameSync(batch.copy('_tmp/run'), target('saved'))
        fs.mkdirSync(target('outside'))
        fs.writeFileSync(target('outside/b'), 'new')
        fs.symlinkSync(target('outside'), batch.copy('_tmp/run'), process.platform === 'win32' ? 'junction' : 'dir')
      })
      const result = deleteTrashBatch(selection(batch))
      assert.equal(read(target('outside/b')), 'new')
      assert.equal(read(target('saved/b')), 'def')
      assert.ok(!result.deleted.some(f => f.path === '_tmp/run/b'))
    })

    for (const stop of ['a', 'b']) {
      test('D1-08 unlink failure stops at ' + stop + ' and accounts for every path', (t) => {
        const batch = purge({ a: 'abc', b: 'def', c: 'ghi' })
        const unlink = fs.unlinkSync
        t.mock.method(fs, 'unlinkSync', file => file === batch.copy(stop) ? failIO() : unlink(file))
        const result = deleteTrashBatch(selection(batch))
        const remaining = stop === 'a' ? ['a', 'b', 'c'] : ['b', 'c']
        assert.deepEqual(result.deleted, stop === 'a' ? [] : [{ path: 'a', size: 3 }])
        assert.equal(result.freedBytes, stop === 'a' ? 0 : 3)
        assert.deepEqual(result.failed.map(f => f.path).sort(), remaining)
        assert.deepEqual(result.pending, [])
        assert.deepEqual(fs.readdirSync(batch.copy('')).sort(), remaining)
        const manifest = JSON.parse(read(batch.manifest))
        assert.deepEqual(manifest.files.map(f => f.path).sort(), remaining)
        assert.equal(manifest.bytes, remaining.length * 3)
      })
    }

    for (const stage of ['journal', 'manifest']) {
      test('D1-09 publication failure: ' + stage, (t) => {
        const batch = purge({ a: 'abc', b: 'def' })
        const original = read(batch.manifest)
        const input = selection(batch, ['a'])
        const method = stage === 'journal' ? 'linkSync' : 'renameSync'
        const publish = fs[method]
        let hit = false
        t.mock.method(fs, method, (from, to) => {
          if (to === batch[stage]) { hit = true; failIO() }
          return publish(from, to)
        })
        if (stage === 'journal') {
          assert.throws(() => deleteTrashBatch(input), error =>
            error?.code === 'EACCES' || error?.status === 500)
          assert.equal(read(batch.copy('a')), 'abc')
        } else {
          const result = deleteTrashBatch(input)
          assert.equal(fs.existsSync(batch.copy('a')), false)
          assert.deepEqual(result.pending.map(f => f.path), ['a'])
          assert.deepEqual(result.deleted, [])
          assert.equal(result.freedBytes, 0)
          expectPending(batch)
        }
        assert.ok(hit)
        assert.equal(read(batch.manifest), original)
        assert.equal(read(batch.copy('b')), 'def')
      })
    }

    for (const stage of ['before', 'after', 'published']) {
      test('D1-10 recovery never resumes deletion: ' + stage, () => {
        const batch = purge({ a: 'abc', b: 'def', c: 'ghi' })
        const input = selection(batch, ['a', 'b'])
        const program = [
          "import fs from 'node:fs'",
          'import { deleteTrashBatch } from ' + JSON.stringify(new URL('../src/trash.js', import.meta.url).href),
          'const { unlinkSync, renameSync } = fs',
          'const first = ' + JSON.stringify(batch.copy('a')),
          'const manifest = ' + JSON.stringify(batch.manifest),
          stage === 'published'
            ? 'fs.renameSync = (a,b) => { renameSync(a,b); if (b === manifest) process.exit(73) }'
            : 'fs.unlinkSync = f => { if (f !== first) return unlinkSync(f); ' +
              (stage === 'after' ? 'unlinkSync(f); ' : '') + 'process.exit(73) }',
          'deleteTrashBatch(' + JSON.stringify(input) + ')',
        ].join('\n')
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8', timeout: 30000 })
        assert.equal(child.status, 73, child.stderr)
        expectPending(batch)
        const retained = stage === 'before' ? ['a', 'b', 'c'] : stage === 'after' ? ['b', 'c'] : ['c']
        for (let i = 0; i < 2; i++) {
          reconcileTrash()
          assert.deepEqual(fs.readdirSync(batch.copy('')).sort(), retained)
          assert.equal(read(batch.copy('c')), 'ghi')
          if (fs.existsSync(batch.journal)) expectPending(batch)
          else {
            const inventory = listRestorableBatches()
            assert.deepEqual(inventory.batches[0].files.map(f => f.path).sort(), retained)
            assert.equal(inventory.summary.bytes, retained.length * 3)
          }
        }
      })
    }
  })


  test('D2-T26 a live restore excludes another batch restore and retention sweep', (t) => {
    const other = purge({ 'other.log': 'older' })
    const active = purge({ 'active.log': 'active' })
    ageBatch({ id: other.request.batchId }, 45)
    const link = fs.linkSync
    let blocked
    let sweep
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (from === active.copy('active.log')) {
        try { restoreTrashBatch(other.request) } catch (error) { blocked = error }
        sweep = sweepTrash({ maxDays: 1, maxBytes: 1 })
      }
      return link(from, to)
    })
    const result = restoreTrashBatch(active.request)
    assert.equal(blocked?.status, 409)
    assert.equal(sweep?.blocked, 'busy')
    assert.deepEqual(sweep.dropped, [])
    assert.equal(read(other.copy('other.log')), 'older')
    assert.equal(fs.existsSync(target('other.log')), false)
    assert.deepEqual(result.restored, [{ path: 'active.log', to: 'active.log' }])
    assert.equal(result.pending, false)
    assert.equal(read(target('active.log')), 'active')
    assert.equal(restoreTrashBatch(other.request).pending, false)
    assert.equal(read(target('other.log')), 'older')
  })

  test('D2-T27 an unfinished operation blocks even a disjoint selection in its own batch', () => {
    const batch = purge({ 'first.log': 'first', 'other.log': 'other' })
    interruptRestore({ ...batch.request, paths: ['first.log'] }, 'before-link')
    const journal = read(batch.journal)
    const manifest = read(batch.manifest)
    assert.throws(() => restoreTrashBatch({ ...batch.request, paths: ['other.log'] }), { status: 409 })
    expectPending(batch)
    assert.equal(read(batch.journal), journal)
    assert.equal(read(batch.manifest), manifest)
    for (const name of batch.request.paths) {
      assert.equal(fs.existsSync(target(name)), false)
      assert.equal(read(batch.copy(name)), path.parse(name).name)
    }
  })

  for (const renamed of [false, true]) {
    const title = renamed
      ? 'D2-T29 a pending path in another batch blocks the planned automatic rename'
      : 'D2-T28 a pending path in another batch blocks its original name'
    test(title, () => {
      const conflict = renamed ? 'x (restored 1).log' : 'x.log'
      const pending = purge({ [conflict]: 'pending' })
      const selected = purge({ 'safe.log': 'safe', 'x.log': 'selected' })
      const independent = purge({ 'separate.log': 'unrelated' })
      if (renamed) fs.writeFileSync(target('x.log'), 'current')
      interruptRestore(pending.request, 'before-link')
      const journal = read(pending.journal)
      const manifest = read(selected.manifest)
      assert.throws(() => restoreTrashBatch(selected.request), { status: 409 })
      assert.equal(fs.existsSync(target('safe.log')), false)
      assert.equal(fs.existsSync(target(conflict)), false)
      if (renamed) assert.equal(read(target('x.log')), 'current')
      assert.equal(read(selected.copy('safe.log')), 'safe')
      assert.equal(read(selected.copy('x.log')), 'selected')
      assert.equal(read(selected.manifest), manifest)
      assert.equal(fs.existsSync(selected.journal), false)
      assert.equal(restoreTrashBatch(independent.request).pending, false)
      assert.equal(read(target('separate.log')), 'unrelated')
      expectPending(pending)
      assert.equal(read(pending.journal), journal)
      assert.equal(read(pending.copy(conflict)), 'pending')
    })
  }

  test('D2-T30 a competing writer wins the planned target before exclusive publication', (t) => {
    const batch = purge({ 'x.log': 'copy' })
    fs.writeFileSync(target('x.log'), 'current')
    const destination = target('x (restored 1).log')
    const link = fs.linkSync
    let raced = false
    t.mock.method(fs, 'linkSync', (from, file) => {
      if (!raced && file === destination) {
        raced = true
        fs.writeFileSync(file, 'competitor', { flag: 'wx' })
      }
      return link(from, file)
    })
    const result = restoreTrashBatch(batch.request)
    assert.equal(raced, true)
    assert.deepEqual(result.restored, [])
    assert.deepEqual(result.failed, [{ path: 'x.log', error: 'destination already exists' }])
    assert.equal(result.pending, true)
    assert.equal(reconcileTrash(), 1)
    expectPending(batch)
    assert.equal(read(target('x.log')), 'current')
    assert.equal(read(destination), 'competitor')
    assert.equal(read(batch.copy('x.log')), 'copy')
    assert.equal(fs.existsSync(target('x (restored 2).log')), false)
  })

  test('D2-T31 EXDEV records a verified multi-chunk copy before source removal', (t) => {
    const payload = crypto.randomBytes(2 * 65536 + 19)
    const batch = purge({ 'data.bin': payload })
    const source = batch.copy('data.bin')
    fs.writeFileSync(target('data.bin'), 'current')
    const to = 'data (restored 1).bin'
    injectExdev(t, (from) => from === source)
    const unlink = fs.unlinkSync
    let receipt
    t.mock.method(fs, 'unlinkSync', (file) => {
      if (file === source) {
        const op = JSON.parse(read(batch.journal))
        receipt = JSON.parse(read(path.join(batch.dir, '.copies-' + op.token + '.jsonl')))
      }
      return unlink(file)
    })
    const result = restoreTrashBatch(batch.request)
    assert.equal(receipt?.kind, 'restore')
    assert.equal(receipt.path, 'data.bin')
    assert.equal(receipt.target, to)
    assert.equal(receipt.copy.hash, crypto.createHash('sha256').update(payload).digest('hex'))
    assert.deepEqual(result, {
      batchId: batch.request.batchId, restored: [{ path: 'data.bin', to }], failed: [], pending: false,
    })
    assert.deepEqual(fs.readFileSync(target(to)), payload)
    assert.equal(read(target('data.bin')), 'current')
    assert.equal(fs.existsSync(batch.dir), false)
  })

  test('D2-T32 ENOSPC midway through an EXDEV copy preserves earlier success and both endpoints', (t) => {
    const payload = Buffer.alloc(150000, 0x61)
    const batch = purge({ 'first.log': 'done', 'full.bin': payload })
    const source = batch.copy('full.bin')
    const destination = target('full.bin')
    injectExdev(t, (from) => from === source)
    const { openSync, writeSync } = fs
    let copyFd
    let written = 0
    let injected = false
    t.mock.method(fs, 'openSync', (file, flags, ...args) => {
      const fd = openSync(file, flags, ...args)
      if (file === destination && flags === 'wx+') copyFd = fd
      return fd
    })
    t.mock.method(fs, 'writeSync', (fd, ...args) => {
      if (fd !== copyFd || injected) return writeSync(fd, ...args)
      if (written) {
        injected = true
        throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' })
      }
      written = writeSync(fd, ...args)
      return written
    })
    const result = restoreTrashBatch(batch.request)
    assert.equal(injected, true)
    assert.ok(written > 0 && written < payload.length)
    assert.deepEqual(result.restored, [{ path: 'first.log', to: 'first.log' }])
    assert.deepEqual(result.failed, [{ path: 'full.bin', error: 'no space left on device' }])
    assert.equal(result.pending, true)
    assert.equal(reconcileTrash(), 1)
    expectPending(batch)
    assert.equal(read(target('first.log')), 'done')
    assert.equal(fs.existsSync(batch.copy('first.log')), false)
    assert.deepEqual(fs.readFileSync(source), payload)
    assert.deepEqual(fs.readFileSync(destination), payload.subarray(0, written))
  })

  test('D2-T33 EXDEV receipt or source removal failure retains evidence without claiming success', (t) => {
    for (const stage of ['receipt', 'unlink']) {
      freshHome()
      root = workspace()
      const batch = purge(stage === 'receipt' ? { 'x.log': 'copy', 'later.log': 'later' } : { 'x.log': 'copy' })
      const source = batch.copy('x.log')
      injectExdev(t, (from) => from === source)
      const { openSync, unlinkSync } = fs
      let injected = false
      t.mock.method(fs, 'openSync', (file, flags, ...args) => {
        if (stage === 'receipt' && flags === 'wx' && path.basename(file).startsWith('.copies-')) {
          injected = true
          failIO()
        }
        return openSync(file, flags, ...args)
      })
      t.mock.method(fs, 'unlinkSync', (file) => {
        if (stage === 'unlink' && file === source) {
          injected = true
          failIO()
        }
        return unlinkSync(file)
      })
      const result = restoreTrashBatch(batch.request)
      t.mock.restoreAll()
      assert.equal(injected, true, stage)
      assert.deepEqual(result.restored, [])
      assert.deepEqual(result.failed.map(({ path }) => path), batch.request.paths)
      assert.equal(result.pending, true)
      assert.equal(reconcileTrash(), 1)
      expectPending(batch)
      assert.equal(read(source), 'copy')
      assert.equal(read(target('x.log')), 'copy')
      if (stage === 'receipt') {
        assert.equal(read(batch.copy('later.log')), 'later')
        assert.equal(fs.existsSync(target('later.log')), false)
      } else {
        const { token } = JSON.parse(read(batch.journal))
        assert.equal(JSON.parse(read(path.join(batch.dir, '.copies-' + token + '.jsonl'))).path, 'x.log')
      }
    }
  })

  test('D2-T34 journal failure prevents transfer, manifest failure preserves the actual receipt', (t) => {
    const batch = purge({ 'x.log': 'copy', 'untouched.log': 'other' })
    const input = { ...batch.request, paths: ['x.log'] }
    const before = read(batch.manifest)
    const { linkSync, renameSync } = fs
    let journalBlocked = false
    const link = t.mock.method(fs, 'linkSync', (from, to) => {
      if (to === batch.journal) {
        journalBlocked = true
        failIO()
      }
      return linkSync(from, to)
    })
    const aborted = restoreTrashBatch(input)
    link.mock.restore()
    assert.equal(journalBlocked, true)
    assert.deepEqual(aborted.restored, [])
    assert.deepEqual(aborted.failed, [{ path: 'x.log', error: 'could not persist trash operation' }])
    assert.equal(aborted.pending, false)
    assert.equal(fs.existsSync(target('x.log')), false)
    assert.equal(read(batch.copy('x.log')), 'copy')
    assert.equal(read(batch.manifest), before)
    assert.deepEqual(fs.readdirSync(batch.dir).sort(), ['files', 'manifest.json'])

    let attempts = 0
    const rename = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === batch.manifest) {
        attempts += 1
        failIO()
      }
      return renameSync(from, to)
    })
    const moved = restoreTrashBatch(input)
    rename.mock.restore()
    assert.ok(attempts >= 2, 'publication must be retried')
    assert.deepEqual(moved.restored, [{ path: 'x.log', to: 'x.log' }])
    assert.deepEqual(moved.failed, [])
    assert.equal(moved.pending, true)
    expectPending(batch)
    assert.equal(read(batch.manifest), before)
    assert.equal(fs.existsSync(batch.copy('x.log')), false)
    assert.equal(read(target('x.log')), 'copy')
    assert.equal(reconcileTrash(), 0)
    assert.equal(fs.existsSync(batch.journal), false)
    assert.deepEqual(JSON.parse(read(batch.manifest)).files, [{ path: 'untouched.log', size: 5 }])
    assert.equal(read(batch.copy('untouched.log')), 'other')
  })

  test('D2-T35 crash after the first source unlink reconciles only completed moves and never replays the rest', () => {
    const batch = purge({ 'a.log': 'first', 'b.log': 'second' })
    interruptRestore(batch.request, 'after-unlink')
    expectPending(batch)
    assert.equal(fs.existsSync(batch.copy('a.log')), false)
    assert.equal(read(target('a.log')), 'first')
    assert.equal(JSON.parse(read(batch.manifest)).files.length, 2)
    assert.equal(reconcileTrash(), 0)
    const published = read(batch.manifest)
    assert.deepEqual(JSON.parse(published).files, [{ path: 'b.log', size: 6 }])
    assert.equal(reconcileTrash(), 0)
    assert.equal(read(batch.manifest), published)
    assert.equal(fs.existsSync(batch.journal), false)
    assert.equal(read(target('a.log')), 'first')
    assert.equal(fs.existsSync(target('b.log')), false)
    assert.equal(read(batch.copy('b.log')), 'second')
    assert.deepEqual(listRestorableBatches().summary, { batches: 1, files: 1, bytes: 6, abnormal: 0, pending: 0 })
    assert.deepEqual(restoreTrashBatch({ ...batch.request, paths: ['b.log'] }).restored, [{ path: 'b.log', to: 'b.log' }])
    assert.equal(read(target('b.log')), 'second')
    assert.equal(fs.existsSync(batch.dir), false)
  })
})

test.describe('D2d restoreTrashBatch safety regressions', () => {
  let root
  const batchId = 'selected'
  test.beforeEach(() => {
    freshHome()
    root = workspace()
  })

  function attempt(paths) {
    try {
      return { receipt: restoreTrashBatch({ root, batchId, paths }) }
    } catch (error) {
      if (error.status === undefined) throw error
      return { status: error.status, message: error.message }
    }
  }

  function assertIntact(batch, manifest) {
    assert.deepEqual(fs.readdirSync(trashRootOf()), [batchId])
    assert.deepEqual(fs.readdirSync(batch.dir).sort(), ['files', 'manifest.json'])
    assert.deepEqual(fs.readFileSync(batch.manifest), manifest)
    assert.equal(fs.readFileSync(path.join(batch.files, 'a.log'), 'utf8'), 'abc')
    assert.equal(fs.existsSync(path.join(root, 'a.log')), false)
  }

  test('D2-T41 a competing target claim must survive same-volume publication', (t) => {
    const batch = storedBatch(root, batchId)
    const destination = path.join(root, 'a.log')
    const source = path.join(batch.files, 'a.log')
    let raced = false
    const link = fs.linkSync
    t.mock.method(fs, 'linkSync', (from, to) => {
      if (from === source && to === destination) {
        fs.writeFileSync(to, 'competitor', { flag: 'wx' })
        raced = true
      }
      return link(from, to)
    })
    const result = attempt(['a.log'])
    assert.equal(raced, true, 'the concurrent write must reach the publication window')
    assert.equal(fs.readFileSync(destination, 'utf8'), 'competitor')
    assert.equal(fs.readFileSync(source, 'utf8'), 'abc')
    assert.deepEqual(result.receipt.restored, [])
    assert.deepEqual(result.receipt.failed.map(({ path }) => path), ['a.log'])
    assert.equal(result.receipt.pending, true)
    assert.equal(reconcileTrash(), 1)
    assert.equal(fs.readFileSync(destination, 'utf8'), 'competitor')
    assert.equal(fs.readFileSync(source, 'utf8'), 'abc')
  })

  for (const [title, parentChanged, duringSourceCheck] of [
    ['D2-T42 a parent becoming a file during preflight blocks every move', true],
    ['D2-T43 a planned target claimed during preflight blocks every move', false],
    ['D2-T48 a parent becoming a file during the final source check blocks every move', true, true],
    ['D2-T49 a target claimed during the final source check blocks every move', false, true],
  ]) {
    test(title, (t) => {
      const second = 'sub/b.log'
      const batch = storedBatch(root, batchId, {
        files: [{ path: 'a.log', size: 3 }, { path: second, size: 3 }],
      })
      fs.mkdirSync(path.join(batch.files, 'sub'))
      fs.writeFileSync(path.join(batch.files, second), 'xyz')
      const manifest = fs.readFileSync(batch.manifest)
      const destination = path.join(root, second)
      const competitor = parentChanged ? path.dirname(destination) : destination
      if (!parentChanged) fs.mkdirSync(path.dirname(destination))
      let raced = false
      function claim() {
        fs.writeFileSync(competitor, 'competitor', { flag: 'wx' })
        raced = true
      }
      if (duringSourceCheck) {
        const open = fs.openSync
        let reads = 0
        t.mock.method(fs, 'openSync', (file, ...args) => {
          if (file === batch.manifest && ++reads === 2) claim()
          return open(file, ...args)
        })
      } else {
        const lstat = fs.lstatSync
        t.mock.method(fs, 'lstatSync', (file, ...args) => {
          const stat = lstat(file, ...args)
          if (!raced && file === destination && !stat) claim()
          return stat
        })
      }
      const result = attempt(['a.log', second])
      assert.equal(raced, true, 'the second target must change during preflight')
      assert.equal(fs.readFileSync(competitor, 'utf8'), 'competitor')
      assert.equal(result.status, 409, JSON.stringify(result))
      assertIntact(batch, manifest)
      assert.equal(fs.readFileSync(path.join(batch.files, second), 'utf8'), 'xyz')
      if (!parentChanged) assert.deepEqual(fs.readdirSync(path.dirname(destination)), ['b.log'])
    })
  }

  for (const [id, code, method, entry, occurrence = 1] of [
    ['D2-T44', 'EACCES', 'openSync', 'manifest'],
    ['D2-T45', 'EIO', 'openSync', 'manifest'],
    ['D2-T50', 'EIO', 'openSync', 'manifest', 2],
    ['D2-T50', 'EACCES', 'openSync', 'copy'],
    ['D2-T50', 'EIO', 'readdirSync', 'files'],
    ['D2-T50', 'EMFILE', 'lstatSync', 'target'],
  ]) {
    test(id + ' ' + code + ' on ' + entry + ' returns a sanitized 500 without moving files', (t) => {
      const batch = storedBatch(root, batchId)
      const manifest = fs.readFileSync(batch.manifest)
      const watched = { ...batch, copy: path.join(batch.files, 'a.log'), target: path.join(root, 'a.log') }[entry]
      const original = fs[method]
      let reads = 0
      const mock = t.mock.method(fs, method, (file, ...args) => {
        if (file === watched && ++reads >= occurrence) {
          throw Object.assign(new Error(code + ': cannot read ' + file), { code })
        }
        return original(file, ...args)
      })
      const result = attempt(['a.log'])
      mock.mock.restore()
      assert.ok(reads >= occurrence)
      assertIntact(batch, manifest)
      assert.deepEqual(result, { status: 500, message: 'operation failed' })
    })
  }

  for (const [id, legacy, afterLink] of [
    ['D2-T46', false, false], ['D2-T47', false, true],
    ['D2-T52', true, false], ['D2-T52', true, true],
  ]) {
    const api = legacy ? 'restoreFromTrash' : 'restoreTrashBatch'
    const race = afterLink ? 'replacement after linking' : 'claim before linking'
    test(id + ' ' + api + ' preserves a competing ' + race, (t) => {
      const batch = storedBatch(root, batchId)
      const source = path.join(batch.files, 'a.log')
      const target = path.join(root, 'a.log')
      const { linkSync, openSync } = fs
      let copied = false
      t.mock.method(fs, 'openSync', (file, flags, ...args) => {
        if (file === target && flags === 'wx+') copied = true
        return openSync(file, flags, ...args)
      })
      let raced = false
      t.mock.method(fs, 'linkSync', (from, to) => {
        if (from !== source || to !== target || raced) return linkSync(from, to)
        if (!afterLink) {
          fs.writeFileSync(to, 'competitor', { flag: 'wx' })
          raced = true
          return linkSync(from, to)
        }
        linkSync(from, to)
        // Replace the directory entry, never write through the shared inode.
        const fresh = path.join(root, 'writer.tmp')
        fs.writeFileSync(fresh, 'competitor', { flag: 'wx' })
        fs.renameSync(fresh, to)
        raced = true
      })
      const input = { root, batchId, paths: ['a.log'] }
      const result = legacy ? restoreFromTrash({ root, paths: input.paths }) : restoreTrashBatch(input)
      assert.equal(raced, true, race)
      assert.equal(copied, false)
      function checkBoth() {
        assert.equal(fs.readFileSync(target, 'utf8'), 'competitor')
        assert.equal(fs.readFileSync(source, 'utf8'), 'abc')
      }
      checkBoth()
      assert.deepEqual(result.restored, [])
      assert.deepEqual(result.failed.map(({ path }) => path), ['a.log'])
      assert.equal(result.pending, true)
      assert.equal(reconcileTrash(), 1)
      checkBoth()
    })
  }

  test('same-volume restore uses only a direct hard link and source unlink', (t) => {
    const batch = storedBatch(root, batchId)
    const source = path.join(batch.files, 'a.log')
    const target = path.join(root, 'a.log')
    const actions = []
    let scans = 0
    const read = fs.readdirSync
    t.mock.method(fs, 'readdirSync', (dir, ...args) => {
      if (dir === batch.files && actions.length === 0) scans += 1
      return read(dir, ...args)
    })
    for (const method of ['openSync', 'linkSync', 'renameSync', 'unlinkSync']) {
      const original = fs[method]
      t.mock.method(fs, method, (from, to, ...args) => {
        if (method === 'openSync' ? from === target && to !== 'r'
          : from === source || from === target || to === target) actions.push(method)
        return original(from, ...(method === 'unlinkSync' ? [] : [to, ...args]))
      })
    }
    const result = attempt(['a.log'])
    assert.deepEqual(result.receipt.restored, [{ path: 'a.log', to: 'a.log' }])
    assert.equal(result.receipt.pending, false)
    assert.deepEqual(actions, ['linkSync', 'unlinkSync'])
    assert.equal(scans, 1)
    assert.equal(fs.readFileSync(target, 'utf8'), 'abc')
    assert.equal(fs.statSync(target).nlink, 1)
  })

  test('restore falls back to exclusive copy when linking returns ENOTSUP, EOPNOTSUPP, or ENOSYS', (t) => {
    for (const code of ['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']) {
      freshHome()
      const ws = workspace()
      const batch = storedBatch(ws, batchId)
      const source = path.join(batch.files, 'a.log')
      const target = path.join(ws, 'a.log')
      const { linkSync, openSync } = fs
      const writes = []
      t.mock.method(fs, 'linkSync', (from, to) => {
        if (from === source && to === target) throw Object.assign(new Error(code), { code })
        return linkSync(from, to)
      })
      t.mock.method(fs, 'openSync', (file, flags, ...args) => {
        if (file === target && flags !== 'r') writes.push(flags)
        return openSync(file, flags, ...args)
      })
      const result = restoreTrashBatch({ root: ws, batchId, paths: ['a.log'] })
      t.mock.restoreAll()
      assert.deepEqual(result.restored, [{ path: 'a.log', to: 'a.log' }], code)
      assert.equal(result.pending, false, code)
      assert.deepEqual(writes, ['wx+'], code)
      assert.equal(fs.readFileSync(target, 'utf8'), 'abc', code)
      assert.equal(fs.existsSync(source), false, code)
    }
  })

  test('restore aborts fallback copy when destination parent is replaced before ENOTSUP', (t) => {
    for (const legacy of [false, true]) {
      freshHome()
      const ws = workspace()
      const batch = storedBatch(ws, batchId, { files: [{ path: 'sub/b.log', size: 3 }] })
      fs.unlinkSync(path.join(batch.files, 'a.log'))
      fs.mkdirSync(path.join(batch.files, 'sub'))
      const source = path.join(batch.files, 'sub/b.log')
      fs.writeFileSync(source, 'xyz')
      const subDir = path.join(ws, 'sub')
      fs.mkdirSync(subDir)
      const target = path.join(ws, 'sub/b.log')
      const { linkSync, openSync } = fs
      let copied = false
      let swapped = false
      t.mock.method(fs, 'openSync', (file, flags, ...args) => {
        if (file === target && flags === 'wx+') copied = true
        return openSync(file, flags, ...args)
      })
      t.mock.method(fs, 'linkSync', (from, to) => {
        if (from === source && to === target) {
          fs.renameSync(subDir, path.join(ws, 'sub-original'))
          fs.mkdirSync(subDir)
          swapped = true
          throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' })
        }
        return linkSync(from, to)
      })
      const result = legacy
        ? restoreFromTrash({ root: ws, paths: ['sub/b.log'] })
        : restoreTrashBatch({ root: ws, batchId, paths: ['sub/b.log'] })
      t.mock.restoreAll()
      const label = legacy ? 'restoreFromTrash' : 'restoreTrashBatch'
      assert.equal(swapped, true, label)
      assert.equal(copied, false, label)
      assert.equal(fs.existsSync(target), false, label)
      assert.deepEqual(fs.readdirSync(subDir), [], label)
      assert.equal(fs.readFileSync(source, 'utf8'), 'xyz', label)
      assert.deepEqual(result.restored, [], label)
      assert.deepEqual(result.failed.map(({ path: p }) => p), ['sub/b.log'], label)
      assert.equal(result.pending, true, label)
      assert.equal(fs.existsSync(path.join(batch.dir, 'operation.json')), true, label)
      assert.equal(reconcileTrash(), 0, label)
      assert.equal(fs.readFileSync(source, 'utf8'), 'xyz', label)
      assert.equal(fs.existsSync(target), false, label)
    }
  })

  test('restore rejects batch when a second source changes during the final manifest read', (t) => {
    const batch = storedBatch(root, batchId, {
      files: [{ path: 'a.log', size: 3 }, { path: 'sub/b.log', size: 3 }],
    })
    fs.mkdirSync(path.join(batch.files, 'sub'))
    const second = path.join(batch.files, 'sub/b.log')
    fs.writeFileSync(second, 'xyz')
    const manifest = fs.readFileSync(batch.manifest)
    const { openSync } = fs
    let reads = 0
    let mutated = false
    t.mock.method(fs, 'openSync', (file, ...args) => {
      if (file === batch.manifest && ++reads === 2) {
        fs.renameSync(second, path.join(process.env.DSH_HOME, 'saved-b.log'))
        fs.writeFileSync(second, 'uvw')
        mutated = true
      }
      return openSync(file, ...args)
    })
    const result = attempt(['a.log', 'sub/b.log'])
    t.mock.restoreAll()
    assert.equal(mutated, true)
    assert.equal(result.status, 409, JSON.stringify(result))
    assertIntact(batch, manifest)
    assert.equal(fs.existsSync(path.join(root, 'sub', 'b.log')), false)
  })

  for (const change of ['post-link EXDEV', 'third link', 'same-size content change']) {
    test('restore retains both names after ' + change, (t) => {
      const batch = storedBatch(root, batchId)
      const source = path.join(batch.files, 'a.log')
      const target = path.join(root, 'a.log')
      const extra = path.join(root, 'extra.log')
      const { linkSync, lstatSync } = fs
      let published = false
      t.mock.method(fs, 'linkSync', (from, to) => {
        linkSync(from, to)
        if (from !== source || to !== target) return
        published = true
        if (change === 'third link') linkSync(from, extra)
        if (change === 'same-size content change') fs.writeFileSync(to, 'xyz')
      })
      t.mock.method(fs, 'lstatSync', (file, ...args) => {
        if (published && file === target && change === 'post-link EXDEV') {
          throw Object.assign(new Error('post-link failure'), { code: 'EXDEV' })
        }
        return lstatSync(file, ...args)
      })
      const result = attempt(['a.log'])
      t.mock.restoreAll()
      assert.equal(published, true)
      assert.deepEqual(result.receipt.restored, [])
      assert.equal(result.receipt.pending, true)
      assert.equal(reconcileTrash(), 1)
      const data = change === 'same-size content change' ? 'xyz' : 'abc'
      assert.equal(fs.readFileSync(source, 'utf8'), data)
      assert.equal(fs.readFileSync(target, 'utf8'), data)
      assert.equal(fs.statSync(source).nlink, change === 'third link' ? 3 : 2)
    })
  }

  test('D2-T51 a crash immediately after linking preserves both names and evidence across reconciliation', () => {
    const batch = storedBatch(root, batchId)
    const source = path.join(batch.files, 'a.log')
    const target = path.join(root, 'a.log')
    const manifest = fs.readFileSync(batch.manifest)
    const input = { root, batchId, paths: ['a.log'] }
    const program = [
      "import fs from 'node:fs'",
      'import { restoreTrashBatch } from ' + JSON.stringify(new URL('../src/trash.js', import.meta.url).href),
      'const link = fs.linkSync',
      'fs.linkSync = (from, to) => {',
      '  link(from, to)',
      '  if (to === ' + JSON.stringify(target) + ') process.exit(73)',
      '}',
      'restoreTrashBatch(' + JSON.stringify(input) + ')',
    ].join('\n')
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8', timeout: 30000 })
    assert.equal(child.status, 73, child.stderr || String(child.error || 'unexpected child exit'))
    const journal = path.join(batch.dir, 'operation.json')
    const evidence = fs.readFileSync(journal)
    const original = fs.lstatSync(source, { bigint: true })
    // Two live names are ambiguous. Never replay the move or silently
    // discard either endpoint while the journal is awaiting verification.
    for (let pass = 0; pass <= 2; pass++) {
      if (pass) assert.equal(reconcileTrash(), 1)
      for (const file of [source, target]) {
        const stat = fs.lstatSync(file, { bigint: true })
        assert.deepEqual([stat.dev, stat.ino, stat.nlink], [original.dev, original.ino, 2n])
        assert.equal(fs.readFileSync(file, 'utf8'), 'abc')
      }
      assert.deepEqual(fs.readFileSync(journal), evidence)
      assert.deepEqual(fs.readFileSync(batch.manifest), manifest)
      const inventory = listRestorableBatches()
      assert.equal(inventory.summary.pending, 1)
      assert.deepEqual(inventory.batches, [])
    }
  })
})
