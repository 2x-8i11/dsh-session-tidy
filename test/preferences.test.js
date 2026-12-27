import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-preferences-home-'))
process.env.DSH_HOME = home

const { DEFAULT_PREFERENCES, checkFixedRoute, preferencesFile, readModelCatalog, readPreferences, writePreferences } = await import('../src/preferences.js')
const { readRetention, writeRetention } = await import('../src/trash.js')

test('preferences default to auto-analyse on and following the session model', () => {
  assert.deepEqual(readPreferences(), { autoAnalyze: true, modelMode: 'follow', provider: null, model: null, strategy: 'basic' })
  assert.equal(DEFAULT_PREFERENCES.autoAnalyze, true)
  assert.equal(DEFAULT_PREFERENCES.modelMode, 'follow')
  assert.equal(DEFAULT_PREFERENCES.strategy, 'basic', 'the existing behaviour stays the default strategy')
})

test('preferences and the trash policy share one file without overwriting each other', () => {
  writeRetention({ maxDays: 7, maxBytes: 209715200 })
  writePreferences({ autoAnalyze: false, modelMode: 'fixed', provider: 'test', model: 'test-model', strategy: 'deep' })
  assert.deepEqual(readPreferences(), { autoAnalyze: false, modelMode: 'fixed', provider: 'test', model: 'test-model', strategy: 'deep' })
  assert.deepEqual(readRetention(), { maxDays: 7, maxBytes: 209715200 }, 'the trash section survives the preferences write')

  const raw = JSON.parse(fs.readFileSync(preferencesFile(), 'utf8'))
  assert.equal(raw.trash.maxDays, 7)
  assert.equal(raw.panel.autoAnalyze, false)
  assert.equal(raw.analysis.modelMode, 'fixed')
  assert.equal(raw.analysis.strategy, 'deep')

  writeRetention({ maxDays: 3, maxBytes: 1024 })
  assert.deepEqual(readPreferences(), { autoAnalyze: false, modelMode: 'fixed', provider: 'test', model: 'test-model', strategy: 'deep' }, 'the analysis section survives the trash write')
})

test('malformed preferences are refused and the file is left alone', () => {
  const before = fs.readFileSync(preferencesFile(), 'utf8')
  assert.throws(() => writePreferences({ autoAnalyze: 'yes' }), /boolean/)
  assert.throws(() => writePreferences({ modelMode: 'sometimes' }), /follow|fixed/)
  assert.throws(() => writePreferences({ modelMode: 'fixed', provider: null }), /provider|model/)
  assert.throws(() => writePreferences({ model: 42 }), /string/)
  assert.throws(() => writePreferences({ strategy: 'turbo' }), /basic|deep/)
  assert.equal(fs.readFileSync(preferencesFile(), 'utf8'), before)
})

test('the model catalog mirrors the host directory and keeps a failing provider visible', async () => {
  const catalog = await readModelCatalog({
    listProviders: () => [{ id: 'alpha', name: 'Alpha' }, { id: 'beta' }, { bogus: true }],
    listModels: async (provider) => {
      if (provider === 'beta') throw new Error('provider offline')
      return [{ id: 'm1', name: 'Model One' }, { id: 'm2' }]
    },
  })
  assert.equal(catalog.available, true)
  assert.deepEqual(catalog.providers.map((provider) => provider.id), ['alpha', 'beta'])
  assert.deepEqual(catalog.providers[0].models, [{ id: 'm1', name: 'Model One' }, { id: 'm2', name: 'm2' }])
  assert.match(catalog.providers[1].error, /读取提供方的模型列表失败/)
  assert.deepEqual(catalog.providers[1].models, [])

  const missing = await readModelCatalog(undefined)
  assert.equal(missing.available, false)
  assert.match(missing.error, /listProviders/)
})

test('a fixed route is checked against the live provider list and catalog', async () => {
  const unregistered = await checkFixedRoute({ listProviders: () => [{ id: 'test' }] }, 'gone', 'model')
  assert.equal(unregistered.ok, false)
  assert.match(unregistered.reason, /不在当前可路由的提供方/)

  const retired = await checkFixedRoute({
    listProviders: () => [{ id: 'test' }],
    isModelInCatalog: async () => false,
  }, 'test', 'old-model')
  assert.equal(retired.ok, false)
  assert.match(retired.reason, /不在当前模型目录/)

  const usable = await checkFixedRoute({
    listProviders: () => [{ id: 'test' }],
    isModelInCatalog: async () => true,
  }, 'test', 'model')
  assert.deepEqual(usable, { ok: true })

  const unreadable = await checkFixedRoute({
    listProviders: () => [{ id: 'test' }],
    isModelInCatalog: async () => { throw new Error('catalog down') },
  }, 'test', 'model')
  assert.deepEqual(unreadable, { ok: true }, 'a failed catalog read is not proof the model is gone')

  const empty = await checkFixedRoute({ listProviders: () => [] }, '', '')
  assert.equal(empty.ok, false)
})
test('the deep strategy can be switched on and off, and a bad value falls back to basic', () => {
  writePreferences({ strategy: 'basic' })
  assert.equal(readPreferences().strategy, 'basic')
  writePreferences({ strategy: 'deep' })
  assert.equal(readPreferences().strategy, 'deep')
  // A hand-edited config with an unknown value behaves as basic, never as deep.
  const raw = JSON.parse(fs.readFileSync(preferencesFile(), 'utf8'))
  raw.analysis.strategy = 'turbo'
  fs.writeFileSync(preferencesFile(), JSON.stringify(raw))
  assert.equal(readPreferences().strategy, 'basic')
})

test('P1-5: writePreferences uses a unique temp file with fsync, ignores config.json.tmp, and cleans up on rename failure', (t) => {
  writePreferences({ autoAnalyze: true, strategy: 'basic' })
  const file = preferencesFile()
  const before = fs.readFileSync(file, 'utf8')
  const decoy = path.join(path.dirname(file), 'config.json.tmp')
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
  assert.throws(() => writePreferences({ autoAnalyze: false }))
  assert.equal(seenTemp.length, 1)
  assert.equal(syncedTemp, true)
  assert.equal(fs.existsSync(seenTemp[0]), false)
  assert.equal(fs.readFileSync(file, 'utf8'), before)
  assert.equal(fs.readFileSync(decoy, 'utf8'), 'decoy')
})
