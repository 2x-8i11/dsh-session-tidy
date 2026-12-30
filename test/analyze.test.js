import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-analyze-home-'))
process.env.DSH_HOME = home

const { captureBaseline } = await import('../src/ledger.js')
const { baselinesDir } = await import('../src/trash.js')
const { writePreferences } = await import('../src/preferences.js')
const { classifyByRule, collectCandidates, createAnalyzer, digestTranscript, listSessions, listSessionsPage, matchGlob, normalizeVerdict, parseModelJson, readRules, readTranscript, resolveSessionTitle } = await import('../src/analyze.js')

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-analyze-ws-'))
  fs.mkdirSync(path.join(root, '_tmp', 'run'), { recursive: true })
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'probe.log'), 'scratch')
  fs.writeFileSync(path.join(root, 'README.md'), '# readme')
  fs.mkdirSync(path.join(root, 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'money.ts'), 'export const x = 1')
  return root
}

function fakeCtx({ sessions = [], answer = null, route = { provider: 'test', model: 'test-model' }, agents = null, llmExtra = {}, onPrepare = null } = {}) {
  return {
    get(name) {
      if (name === 'sessions') return { list: () => sessions, get: (id) => sessions.find((session) => session.id === id) }
      if (name === 'storageDomain') return { get: () => ({ table: () => ({ entries: () => new Map() }) }) }
      if (name === 'agents') return agents
      if (name === 'agentDefaultModel') return { currentSelection: () => route }
      if (name === 'llm') {
        if (answer === null) return undefined
        return {
          ...llmExtra,
          prepareCall: async (config) => {
            if (typeof onPrepare === 'function') onPrepare(config)
            return {
              config: { temperature: 0 },
              stream: async function* () {
                yield { type: 'text-delta', text: answer }
                yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } }
              },
            }
          },
        }
      }
      return undefined
    },
  }
}

function seedBaseline(sessionId, root) {
  return captureBaseline(root).then((snapshot) => {
    fs.mkdirSync(baselinesDir(), { recursive: true })
    fs.writeFileSync(path.join(baselinesDir(), sessionId + '.json'), JSON.stringify({ ...snapshot, sessionId }))
  })
}

test('globs match the way a workspace rule file would write them', () => {
  assert.equal(matchGlob('_tmp/**', '_tmp/run/probe.log'), true)
  assert.equal(matchGlob('**/*.log', 'deep/er/file.log'), true)
  assert.equal(matchGlob('src/*.ts', 'src/money.ts'), true)
  assert.equal(matchGlob('src/*.ts', 'src/deep/money.ts'), false)
  assert.equal(matchGlob('AGENTS.md', 'AGENTS.md'), true)
  assert.equal(matchGlob('*.md', 'README.md'), true)
})

test('A04-1: matchGlob respects segment boundaries, literal metacharacters and platform case rules', () => {
  const cases = [
    ['a/**/b', 'a/b', true],
    ['a/**/b', 'a/x/b', true],
    ['a/**/b', 'a/x/y/b', true],
    ['a/**/b', 'a/xb', false],
    ['**/*.log', 'x.log', true],
    ['**/*.log', 'a/x.log', true],
    ['**/*.log', 'a/b/x.log', true],
    ['src/*.js', 'src/a.js', true],
    ['src/*.js', 'src/a/b.js', false],
    ['?.md', 'a.md', true],
    ['?.md', 'a/b.md', false],
    ['[ab].txt', '[ab].txt', true],
    ['[ab].txt', 'a.txt', false],
    ['[ab].txt', 'b.txt', false],
    ['**', 'x', true],
    ['**', 'a/b', true],
    ['**', 'a/b/c', true],
    ['**/x', 'x', true],
    ['**/x', 'nested/x', true],
    ['**/x', 'nested/deeper/x', true],
    ['**/x', 'ax', false],
    ['dir/**', 'dir/a', true],
    ['dir/**', 'dir/a/b', true],
    ['dir/**', 'dir2/a', false],
    ['a**b', 'axxb', true],
    ['a**b', 'a/x/b', false],
    ['a***b', 'axxb', true],
    ['a***b', 'a/x/b', false],
    ['src/**.js', 'src/a.js', true],
    ['src/**.js', 'src/a/b.js', false],
    ['src\\*.ts', 'src\\money.ts', true],
    ['a/**/b', 'a\\x\\b', true],
    ['foo+bar(1).js', 'foo+bar(1).js', true],
    ['foo+bar(1).js', 'fooxbar1xjs', false],
    ['', 'anything', false],
    ['*.log', 'nested/x.log', false],
  ]
  for (const [pattern, relative, expected] of cases) {
    assert.equal(matchGlob(pattern, relative), expected, pattern + ' x ' + relative)
  }
  const caseInsensitive = process.platform === 'win32'
  assert.equal(matchGlob('README.md', 'readme.md'), caseInsensitive, 'Windows ignores case; POSIX keeps it')
  assert.equal(matchGlob('SRC/*.JS', 'src/app.js'), caseInsensitive, 'glob case follows the platform rule')
  assert.equal(matchGlob('[', 'x'), false, 'an unmatched bracket stays literal instead of throwing')
  assert.equal(matchGlob('**/[unterminated', 'anything'), false)
  assert.doesNotThrow(() => matchGlob('**/[unterminated', 'anything'))
  assert.equal(matchGlob(null, 'null'), false, 'a null pattern is rejected')
  assert.equal(matchGlob(undefined, 'undefined'), false, 'an undefined pattern is rejected')
  assert.equal(matchGlob(['**'], 'x'), false, 'an array pattern is rejected')
  assert.equal(matchGlob(123, '123'), false, 'a number pattern is rejected')
})

test('rule classification covers scratch, documents and the ambiguous middle', () => {
  const rules = { source: 'structural', keep: [], purge: [] }
  assert.equal(classifyByRule('_tmp/run/probe.log', 10, rules).verdict, 'purge')
  assert.equal(classifyByRule('build/out.js', 10, rules).verdict, 'purge')
  assert.equal(classifyByRule('notes.log', 10, rules).verdict, 'purge')
  assert.equal(classifyByRule('README.md', 10, rules).verdict, 'keep')
  assert.equal(classifyByRule('src/money.ts', 10, rules).verdict, 'unsure')

  const explicit = { source: 'cleanup.json', keep: ['src/**'], purge: ['README.md'] }
  assert.equal(classifyByRule('src/money.ts', 10, explicit).verdict, 'keep')
  assert.equal(classifyByRule('README.md', 10, explicit).verdict, 'purge', 'keep wins in the SOP, but the explicit purge list is checked second here')
})

test('A04-2: structural keep only matches explicit root-level document names', () => {
  const structural = { source: 'structural', keep: [], purge: [] }
  for (const relative of ['README.md', 'LICENSE', 'AGENTS.md', 'AGENT.md', 'package.json', 'CHANGELOG.md', 'DECISIONS.md']) {
    const result = classifyByRule(relative, 10, structural)
    assert.equal(result.verdict, 'keep', relative + ' is a root-level long-term document')
    assert.equal(result.reason, '根目录长期文档或工程清单', relative + ' should carry the root-document reason')
  }

  const negatives = [
    ['myreadme.txt', 'unsure'],
    ['readme-notes.md', 'unsure'],
    ['license-server.js', 'unsure'],
    ['package.json.bak', 'purge'],
    ['CHANGELOG-old.txt', 'unsure'],
    ['agents.mdx', 'unsure'],
    ['docs/README.md', 'unsure'],
    ['sub/LICENSE', 'unsure'],
  ]
  for (const [relative, verdict] of negatives) {
    const result = classifyByRule(relative, 10, structural)
    assert.equal(result.verdict, verdict, relative + ' must not be kept by the document-name rule')
    assert.notEqual(result.reason, '根目录长期文档或工程清单', relative + ' must not claim the root-document reason')
  }

  const explicit = { source: 'cleanup.json', keep: ['README.md', 'docs/README.md'], purge: ['README.md', '_tmp/**'] }
  assert.equal(classifyByRule('docs/README.md', 10, explicit).verdict, 'keep')
  assert.match(classifyByRule('docs/README.md', 10, explicit).reason, /keep：docs\/README\.md/)
  const keepWins = classifyByRule('README.md', 10, explicit)
  assert.equal(keepWins.verdict, 'keep', 'explicit keep wins over explicit purge')
  assert.match(keepWins.reason, /keep：README\.md/)

  const purgeRootDoc = { source: 'cleanup.json', keep: [], purge: ['README.md'] }
  const purged = classifyByRule('README.md', 10, purgeRootDoc)
  assert.equal(purged.verdict, 'purge', 'explicit purge overrides the structural keep rule')
  assert.match(purged.reason, /purge：README\.md/)

  const keepNegative = { source: 'cleanup.json', keep: ['license-server.js'], purge: [] }
  assert.equal(classifyByRule('license-server.js', 10, keepNegative).verdict, 'keep')
})

test('a workspace cleanup.json is read; its absence falls back to structure', () => {
  const root = workspace()
  assert.equal(readRules(root).source, 'structural')
  fs.mkdirSync(path.join(root, '.dsh'), { recursive: true })
  fs.writeFileSync(path.join(root, '.dsh', 'cleanup.json'), JSON.stringify({ keep: ['src/**'], purge: ['_tmp/**'] }))
  const rules = readRules(root)
  assert.equal(rules.source, 'cleanup.json')
  assert.deepEqual(rules.keep, ['src/**'])
})

test('the model answer is parsed even when it arrives fenced or with prose around it', () => {
  assert.deepEqual(parseModelJson('{"items":[],"note":"ok"}'), { items: [], note: 'ok' })
  assert.deepEqual(parseModelJson('\u0060\u0060\u0060json\n{"items":[{"id":"i1","verdict":"keep","reason":"x"}]}\n\u0060\u0060\u0060'), { items: [{ id: 'i1', verdict: 'keep', reason: 'x' }] })
  assert.equal(parseModelJson('sorry, no idea'), null)
})

test('candidates come from the baseline and carry a rule verdict', async () => {
  const root = workspace()
  const session = { id: 'session-analyze-1', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-analyze-1', root)
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'new.log'), 'after the snapshot')

  const collected = await collectCandidates(fakeCtx({ sessions: [session] }), { sessionId: 'session-analyze-1' })
  const byPath = new Map(collected.entries.map((entry) => [entry.path, entry]))
  assert.equal(byPath.get('_tmp/run/new.log').verdict, 'purge')
  assert.equal(byPath.get('_tmp/run/new.log').by, 'rule')
  assert.equal(byPath.has('README.md'), false, 'a file older than the baseline is not a candidate')
})

test('the model refines the ambiguous entries and supplies the advice note', async () => {
  const root = workspace()
  const session = { id: 'session-analyze-2', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-analyze-2', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')

  const answer = JSON.stringify({
    items: [{ id: 'i1', verdict: 'keep', reason: '这是刚写好的实现，别清' }],
    note: '只清临时目录里的东西。',
  })
  const analyzer = createAnalyzer(fakeCtx({ sessions: [session], answer }))
  const { analysisId } = analyzer.start({ sessionId: 'session-analyze-2' })

  let job = analyzer.get(analysisId)
  for (let attempt = 0; attempt < 100 && job.state === 'running'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    job = analyzer.get(analysisId)
  }
  assert.equal(job.state, 'done')
  const entries = job.result.entries
  const answered = entries.find((entry) => entry.by === 'model')
  assert.ok(answered, 'the model verdict replaced a rule verdict')
  assert.equal(answered.verdict, 'keep')
  assert.match(answered.reason, /别清/)
  assert.match(job.result.note, /只清临时目录/)
  assert.equal(job.result.counts.keep >= 1, true)
  assert.match(job.result.digest, /^d[0-9a-f]+$/)
})

test('without a model the analysis still finishes, and says it was not reviewed', async () => {
  const root = workspace()
  const session = { id: 'session-analyze-3', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-analyze-3', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')

  const analyzer = createAnalyzer(fakeCtx({ sessions: [session], answer: null }))
  const { analysisId } = analyzer.start({ sessionId: 'session-analyze-3' })
  let job = analyzer.get(analysisId)
  for (let attempt = 0; attempt < 100 && job.state === 'running'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    job = analyzer.get(analysisId)
  }
  assert.equal(job.state, 'done')
  assert.match(job.result.note, /模型未复核/)
  assert.ok(job.result.degraded)
  assert.equal(job.result.entries.every((entry) => entry.by === 'rule'), true)
})

test('a purge needs the exact listing: wrong digest and unlisted paths are refused', async () => {
  const root = workspace()
  const session = { id: 'session-analyze-4', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-analyze-4', root)
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'gone.log'), 'x')

  const analyzer = createAnalyzer(fakeCtx({ sessions: [session], answer: null }))
  const { analysisId } = analyzer.start({ sessionId: 'session-analyze-4' })
  let job = analyzer.get(analysisId)
  for (let attempt = 0; attempt < 100 && job.state === 'running'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    job = analyzer.get(analysisId)
  }
  const digest = job.result.digest

  assert.throws(() => analyzer.purge({ analysisId, paths: ['_tmp/run/gone.log'], digest: 'wrong' }), /changed since this analysis/)
  assert.throws(() => analyzer.purge({ analysisId, paths: ['README.md'], digest }), /not in this analysis/)
  assert.throws(() => analyzer.purge({ analysisId: 'nope', paths: [], digest }), /unknown or has expired/)

  const done = analyzer.purge({ analysisId, paths: ['_tmp/run/gone.log'], digest })
  assert.equal(done.manifest.files, 1)
  assert.equal(fs.existsSync(path.join(root, '_tmp', 'run', 'gone.log')), false)
  assert.notEqual(done.digest, digest, 'the listing is re-digested after the move')
  assert.equal(analyzer.get(analysisId).result.entries.some((entry) => entry.path === '_tmp/run/gone.log'), false)
})

test('a pending trash manifest does not erase the analyzer move receipt', async (t) => {
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-analyze-reconcile-'))
  t.after(() => { process.env.DSH_HOME = previousHome })
  const root = workspace()
  const sessionId = 'pending-analyze'
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)
  const relative = '_tmp/run/pending.log'
  fs.writeFileSync(path.join(root, relative), 'x')
  const analyzer = createAnalyzer(fakeCtx({ sessions: [session], answer: null }))
  const { analysisId } = analyzer.start({ sessionId })
  let job = analyzer.get(analysisId)
  for (let attempt = 0; attempt < 100 && job.state === 'running'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    job = analyzer.get(analysisId)
  }
  assert.equal(job.state, 'done')
  const { digest } = job.result
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (path.basename(to) === 'manifest.json') throw new Error('private path')
    return link(from, to)
  })
  const result = analyzer.purge({ analysisId, paths: [relative], digest })
  assert.equal(result.pending, true)
  assert.equal(result.manifest, null)
  assert.deepEqual(result.moved, [{ path: relative, size: 1 }])
  assert.notEqual(result.digest, digest)
  assert.deepEqual(result.failed, [])
  assert.equal(fs.existsSync(path.join(root, relative)), false)
  assert.equal(analyzer.get(analysisId).result.entries.some(({ path }) => path === relative), false)
})

/** The host's digest recipe, repeated here so a test can recompute it from the entries it sees. */
function digestOfEntries(entries) {
  const input = entries.map((entry) => entry.path + '\u0000' + entry.size + '\u0000' + entry.mtimeMs).join('\n')
  let hash = 0
  for (let index = 0; index < input.length; index += 1) hash = (hash * 31 + input.charCodeAt(index)) | 0
  return 'd' + (hash >>> 0).toString(16)
}

function countsOf(entries) {
  const counts = { purge: 0, keep: 0, unsure: 0 }
  for (const entry of entries) counts[entry.verdict] += 1
  return counts
}

async function settleJob(analyzer, analysisId) {
  let job = analyzer.get(analysisId)
  for (let attempt = 0; attempt < 200 && job.state === 'running'; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    job = analyzer.get(analysisId)
  }
  assert.equal(job.state, 'done')
  return job
}

test('analysis expires at 30 minutes after completion independently at every entry point', async (t) => {
  const root = workspace()
  const sessionId = 'expiry-boundary'
  await seedBaseline(sessionId, root)
  const relative = '_tmp/run/expiry.log'
  fs.writeFileSync(path.join(root, relative), 'expires')
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  const analyzer = createAnalyzer(fakeCtx({ sessions: [session] }))
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const jobs = []
  for (let index = 0; index < 3; index += 1) {
    const { analysisId } = analyzer.start({ sessionId })
    now += 60_000
    const job = await settleJob(analyzer, analysisId)
    assert.ok(job.finishedAt > job.startedAt)
    assert.equal(job.finishedAt, now)
    jobs.push(job)
  }
  const selection = (job) => ({ analysisId: job.analysisId, paths: [relative], digest: job.result.digest })
  const ttl = 30 * 60_000
  for (const [index, job] of jobs.entries()) {
    now = job.finishedAt + ttl - 1
    assert.equal(analyzer.get(job.analysisId).state, 'done')
    assert.deepEqual(analyzer.cancel(job.analysisId), { cancelled: false, reason: 'analysis already settled' })
    assert.throws(() => analyzer.purge({ ...selection(job), paths: [] }), { status: 400 })
    now += 1
    if (index === 0) assert.equal(analyzer.get(job.analysisId), null)
    if (index === 1) assert.deepEqual(analyzer.cancel(job.analysisId), { cancelled: false, reason: 'no such analysis' })
    if (index === 2) assert.throws(() => analyzer.purge(selection(job)), { status: 409 })
    assert.equal(analyzer.get(job.analysisId), null)
  }
  assert.equal(fs.readFileSync(path.join(root, relative), 'utf8'), 'expires')
})

test('a replacement during trash journal publication rejects the selected batch before any move', async (t) => {
  const root = workspace()
  const sessionId = 'replace-during-plan'
  await seedBaseline(sessionId, root)
  const paths = ['_tmp/run/first.log', '_tmp/run/second.log']
  const second = path.join(root, paths[1])
  for (const relative of paths) fs.writeFileSync(path.join(root, relative), 'old')
  const analyzer = createAnalyzer(fakeCtx({
    sessions: [{ id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }],
  }))
  const { analysisId } = analyzer.start({ sessionId })
  const { result: { digest } } = await settleJob(analyzer, analysisId)
  const link = fs.linkSync
  let replaced = false
  t.mock.method(fs, 'linkSync', (from, to) => {
    const result = link(from, to)
    if (!replaced && path.basename(to) === 'operation.json') {
      fs.renameSync(second, second + '.old')
      fs.writeFileSync(second, 'new')
      replaced = true
    }
    return result
  })
  assert.throws(() => analyzer.purge({ analysisId, paths, digest }), { status: 409 })
  assert.equal(replaced, true)
  assert.equal(fs.readFileSync(path.join(root, paths[0]), 'utf8'), 'old')
  assert.equal(fs.readFileSync(second, 'utf8'), 'new')
  assert.equal(analyzer.get(analysisId).result.digest, digest)
  assert.deepEqual(analyzer.purge({ analysisId, paths: paths.slice(0, 1), digest }).moved, [{ path: paths[0], size: 3 }])
})

async function confirmedFiles(t, names = ['first.log', 'second.log']) {
  const root = workspace()
  const sessionId = 'confirmed-transfer'
  const currentHome = process.env.DSH_HOME
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-confirmed-'))
  process.env.DSH_HOME = isolatedHome
  t.after(() => { process.env.DSH_HOME = currentHome })
  await seedBaseline(sessionId, root)
  const files = names.map((name) => path.join(root, name))
  for (const file of files) fs.writeFileSync(file, 'old')
  const analyzer = createAnalyzer(fakeCtx({
    sessions: [{ id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }],
  }))
  const { analysisId } = analyzer.start({ sessionId })
  const { result: { digest, entries } } = await settleJob(analyzer, analysisId)
  return { root, files, digest, entries, purge: () => analyzer.purge({ analysisId, paths: names, digest }) }
}

test('the first transfer recheck rejects a replacement made during the batch recheck', async (t) => {
  const { files: [first, second], purge } = await confirmedFiles(t)
  let journal
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to)
    if (path.basename(to) === 'operation.json') journal = to
  })
  let replaced = false
  const stat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (journal && !replaced && file === second && options?.bigint) {
      fs.renameSync(first, first + '.old')
      fs.writeFileSync(first, 'new')
      replaced = true
    }
    return stat(file, options)
  })
  assert.throws(purge, { status: 409 })
  assert.equal(replaced, true)
  assert.equal(fs.existsSync(journal), false)
  assert.equal(fs.readFileSync(first, 'utf8'), 'new')
  assert.equal(fs.readFileSync(second, 'utf8'), 'old')
})

test('replacing the second file while reserving the first rejects the whole three-file batch with no residue', async (t) => {
  const { files: [first, second, third], purge } = await confirmedFiles(t, ['first.log', 'second.log', 'third.log'])
  let trashDir
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to)
    if (path.basename(to) === 'operation.json') trashDir = path.dirname(path.dirname(to))
  })
  let replaced = false
  const open = fs.openSync
  t.mock.method(fs, 'openSync', (file, ...args) => {
    const fd = open(file, ...args)
    if (trashDir && !replaced && args[0] === 'wx' && typeof file === 'string' && file.endsWith(path.sep + 'first.log')) {
      fs.renameSync(second, second + '.old')
      fs.writeFileSync(second, 'new')
      replaced = true
    }
    return fd
  })
  assert.throws(purge, { status: 409 })
  assert.equal(replaced, true)
  assert.deepEqual(fs.readdirSync(trashDir), [])
  assert.equal(fs.readFileSync(first, 'utf8'), 'old')
  assert.equal(fs.readFileSync(second, 'utf8'), 'new')
  assert.equal(fs.readFileSync(third, 'utf8'), 'old')
})

test('replacing the first file while checking the third rejects the whole three-file batch before any move', async (t) => {
  const { files: [first, second, third], purge } = await confirmedFiles(t, ['first.log', 'second.log', 'third.log'])
  let journal
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to)
    if (path.basename(to) === 'operation.json') journal = to
  })
  let replaced = false
  const stat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (journal && !replaced && file === third && options?.bigint) {
      fs.renameSync(first, first + '.old')
      fs.writeFileSync(first, 'new')
      replaced = true
    }
    return stat(file, options)
  })
  assert.throws(purge, { status: 409 })
  assert.equal(replaced, true)
  assert.equal(fs.existsSync(journal), false)
  assert.equal(fs.readFileSync(first, 'utf8'), 'new')
  assert.equal(fs.readFileSync(second, 'utf8'), 'old')
  assert.equal(fs.readFileSync(third, 'utf8'), 'old')
})

test('replacing the second file during the final three-file check stops before the third and preserves receipts', async (t) => {
  const { files: [first, second, third], entries, purge } = await confirmedFiles(t, ['first.log', 'second.log', 'third.log'])
  let journal
  const link = fs.linkSync
  t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to)
    if (path.basename(to) === 'operation.json') journal = to
  })
  let replaced = false
  const stat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (journal && !replaced && file === third && options?.bigint) {
      fs.renameSync(second, second + '.old')
      fs.writeFileSync(second, 'new')
      replaced = true
    }
    return stat(file, options)
  })
  assert.deepEqual(purge(), {
    pending: true,
    manifest: null,
    moved: [{ path: 'first.log', size: 3 }],
    refused: [],
    failed: [
      { path: 'second.log', error: 'the file list changed since this analysis; run it again' },
      { path: 'third.log', error: 'the file list changed since this analysis; run it again' },
    ],
    digest: digestOfEntries(entries.filter(({ path }) => path !== 'first.log')),
  })
  assert.equal(replaced, true)
  assert.equal(fs.existsSync(first), false)
  assert.equal(fs.readFileSync(second, 'utf8'), 'new')
  assert.equal(fs.readFileSync(third, 'utf8'), 'old')
  assert.equal(fs.existsSync(journal), true)
})

test('preflight fails closed when a selected identity cannot be read', async (t) => {
  const { files: [first, second], purge } = await confirmedFiles(t)
  const stat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (file === second && options?.bigint) throw Object.assign(new Error('denied'), { code: 'EACCES' })
    return stat(file, options)
  })
  assert.throws(purge, { status: 409 })
  assert.equal(fs.readFileSync(first, 'utf8'), 'old')
})

test('a rename of a replacement keeps the journal and earlier receipts, then stops', async (t) => {
  const { files: [first, second, third], entries, purge } = await confirmedFiles(t, ['first.log', 'second.log', 'third.log'])
  const rename = fs.renameSync
  let target
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === second) {
      rename(second, second + '.old')
      fs.writeFileSync(second, 'new')
      target = to
    }
    return rename(from, to)
  })
  assert.deepEqual(purge(), {
    pending: true,
    manifest: null,
    moved: [{ path: 'first.log', size: 3 }],
    refused: [],
    failed: [
      { path: 'second.log', error: 'trash manifest update is awaiting verification' },
      { path: 'third.log', error: 'trash manifest update is awaiting verification' },
    ],
    digest: digestOfEntries(entries.filter(({ path }) => path !== 'first.log')),
  })
  assert.equal(fs.existsSync(first), false)
  assert.equal(fs.readFileSync(target, 'utf8'), 'new')
  assert.equal(fs.readFileSync(third, 'utf8'), 'old')
  assert.equal(fs.existsSync(path.join(path.dirname(target), '..', 'operation.json')), true)
})

test('EXDEV source replacement after the copy keeps both files and stops the batch', async (t) => {
  const { files: [first, second], digest, purge } = await confirmedFiles(t)
  const rename = fs.renameSync
  let target
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from !== first) return rename(from, to)
    target = to
    throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
  })
  const open = fs.openSync
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && path.basename(file).startsWith('.copies-') && args[0] === 'wx') {
      rename(first, first + '.old')
      fs.writeFileSync(first, 'new')
    }
    return open(file, ...args)
  })
  assert.deepEqual(purge(), {
    pending: true,
    manifest: null,
    moved: [],
    refused: [],
    failed: [
      { path: 'first.log', error: 'trash manifest update is awaiting verification' },
      { path: 'second.log', error: 'trash manifest update is awaiting verification' },
    ],
    digest,
  })
  assert.equal(fs.readFileSync(first, 'utf8'), 'new')
  assert.equal(fs.readFileSync(target, 'utf8'), 'old')
  assert.equal(fs.readFileSync(second, 'utf8'), 'old')
  assert.equal(fs.existsSync(path.join(path.dirname(target), '..', 'operation.json')), true)
})

test('a POSIX name with a literal backslash is refused without blocking a valid file', { skip: process.platform === 'win32' }, async (t) => {
  const forbidden = 'literal\\name.log'
  const { files: [first, second], purge } = await confirmedFiles(t, ['first.log', forbidden])
  const receipt = purge()
  assert.deepEqual(receipt.moved, [{ path: 'first.log', size: 3 }])
  assert.deepEqual(receipt.refused.map(({ path }) => path), [forbidden])
  assert.equal(fs.existsSync(first), false)
  assert.equal(fs.readFileSync(second, 'utf8'), 'old')
})

test('the panel records identity during the metadata scan before model review', async (t) => {
  const root = workspace()
  const sessionId = 'replace-during-analysis'
  await seedBaseline(sessionId, root)
  const relative = 'ambiguous.txt'
  const file = path.join(root, relative)
  fs.writeFileSync(file, 'private fixture contents')
  const open = fs.openSync
  let contentOpens = 0
  const reads = t.mock.method(fs, 'openSync', (target, ...args) => {
    if (target === file) contentOpens += 1
    return open(target, ...args)
  })
  let modelInput
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  const ctx = fakeCtx({ sessions: [session] })
  const get = ctx.get.bind(ctx)
  ctx.get = (name) => name === 'llm' ? {
    prepareCall: async () => ({
      stream: async function* ({ messages }) {
        modelInput = JSON.stringify(messages)
        reads.mock.restore()
        fs.renameSync(file, file + '.old')
        fs.writeFileSync(file, 'new')
        yield { type: 'text-delta', text: '{"items":[{"id":"i1","verdict":"keep"}]}' }
      },
    }),
  } : get(name)
  const analyzer = createAnalyzer(ctx)
  const { analysisId } = analyzer.start({ sessionId })
  const { result } = await settleJob(analyzer, analysisId)
  assert.equal(contentOpens, 0)
  assert.equal(result.entries[0].by, 'model')
  assert.match(modelInput, /ambiguous\.txt/)
  assert.doesNotMatch(modelInput, /private fixture contents|birthtimeNs|ctimeNs|mtimeNs/)
  assert.throws(() => analyzer.purge({ analysisId, paths: [relative], digest: result.digest }), { status: 409 })
  assert.equal(fs.readFileSync(file, 'utf8'), 'new')
})

test('A02-1/A02-2: only moved entries leave the listing and the fresh digest allows retry after IO failure', async (t) => {
  const root = workspace()
  const sessionId = 'session-analyze-purge-mixed'
  const startedAt = Date.now() - 11 * 60_000
  const session = { id: sessionId, header: { cwd: root, createdAt: startedAt } }

  // An entry that only appears through the late-baseline time window, so the
  // result starts with a time-approximate boolean that must be recalculated.
  const early = path.join(root, '_tmp', 'run', 'early.log')
  fs.writeFileSync(early, 'early')
  const earlyTime = new Date(Date.now() - 5 * 60_000)
  fs.utimesSync(early, earlyTime, earlyTime)
  await seedBaseline(sessionId, root)
  const baselineFile = path.join(baselinesDir(), sessionId + '.json')
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'))
  baseline.capturedAt = new Date(Date.now() - 5 * 60_000).toISOString()
  fs.writeFileSync(baselineFile, JSON.stringify(baseline))

  fs.writeFileSync(path.join(root, '_tmp', 'run', 'ok.log'), 'okay')
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'busy.log'), 'temporarily busy')

  const analyzer = createAnalyzer(fakeCtx({ sessions: [session], answer: null }))
  const { analysisId } = analyzer.start({ sessionId })
  const job = await settleJob(analyzer, analysisId)
  const initial = job.result
  const earlyEntry = initial.entries.find((entry) => entry.path === '_tmp/run/early.log')
  assert.ok(earlyEntry, 'the late-baseline window contributes an approximate entry')
  assert.equal(earlyEntry.approx, true)
  assert.equal(initial.approximate, true)
  assert.equal(initial.entries.length, 3)
  const initialDigest = initial.digest

  const rename = fs.renameSync
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === path.join(root, '_tmp', 'run', 'busy.log')) {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    }
    return rename(from, to)
  })

  const done = analyzer.purge({
    analysisId,
    paths: ['_tmp/run/ok.log', '_tmp/run/busy.log', '_tmp/run/early.log'],
    digest: initialDigest,
  })

  assert.ok(done.manifest, 'a partial success still reports its batch')
  assert.equal(done.manifest.files, 2)
  assert.equal(done.manifest.bytes, done.moved.reduce((sum, file) => sum + file.size, 0))
  assert.deepEqual(done.moved.map((file) => file.path).sort(), ['_tmp/run/early.log', '_tmp/run/ok.log'])
  assert.deepEqual(done.refused, [])
  assert.deepEqual(done.failed, [{ path: '_tmp/run/busy.log', error: 'file busy' }])

  const after = analyzer.get(analysisId).result
  assert.deepEqual(after.entries.map((entry) => entry.path), ['_tmp/run/busy.log'], 'unmoved entries stay in the result')
  assert.equal(after.entries[0].verdict, 'purge', 'the original verdict of an unmoved entry is preserved')
  assert.equal(done.digest, after.digest, 'the reply digest matches the stored result digest')
  assert.equal(after.digest, digestOfEntries(after.entries), 'the digest covers exactly the remaining entries')
  assert.deepEqual(after.counts, countsOf(after.entries))
  assert.deepEqual(after.counts, { purge: 1, keep: 0, unsure: 0 })
  assert.equal(after.approximate, false, 'no approximate entries remain, so the approximate flag follows the remaining entries')
  assert.equal(after.approximate, after.entries.some((entry) => entry.approx === true))

  fail.mock.restore()
  const retried = analyzer.purge({ analysisId, paths: ['_tmp/run/busy.log'], digest: done.digest })
  assert.equal(retried.manifest.files, 1)
  assert.deepEqual(retried.moved.map((file) => file.path), ['_tmp/run/busy.log'])
  assert.deepEqual(retried.refused, [])
  assert.deepEqual(retried.failed, [])
  const final = analyzer.get(analysisId).result
  assert.deepEqual(final.entries, [])
  assert.equal(final.digest, retried.digest)
  assert.equal(final.digest, digestOfEntries(final.entries))
  assert.deepEqual(final.counts, countsOf(final.entries))
  assert.deepEqual(final.counts, { purge: 0, keep: 0, unsure: 0 })
})

test('A02-2: a purge that moves nothing returns a null manifest with every IO failure visible', async (t) => {
  const root = workspace()
  const sessionId = 'session-analyze-purge-none'
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'late-dir.log'), 'x')
  fs.writeFileSync(path.join(root, '_tmp', 'run', 'late-gone.log'), 'y')

  const analyzer = createAnalyzer(fakeCtx({ sessions: [session], answer: null }))
  const { analysisId } = analyzer.start({ sessionId })
  const job = await settleJob(analyzer, analysisId)
  const before = job.result
  assert.deepEqual(before.entries.map((entry) => entry.path).sort(), ['_tmp/run/late-dir.log', '_tmp/run/late-gone.log'])

  const rename = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === path.join(root, '_tmp', 'run', 'late-dir.log')) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    if (from === path.join(root, '_tmp', 'run', 'late-gone.log')) throw Object.assign(new Error('permission'), { code: 'EACCES' })
    return rename(from, to)
  })

  const done = analyzer.purge({
    analysisId,
    paths: ['_tmp/run/late-dir.log', '_tmp/run/late-gone.log'],
    digest: before.digest,
  })
  assert.equal(done.manifest, null, 'nothing moved means no fake success manifest')
  assert.deepEqual(done.moved, [])
  assert.deepEqual(done.refused, [])
  assert.deepEqual(done.failed, [
    { path: '_tmp/run/late-dir.log', error: 'file busy' },
    { path: '_tmp/run/late-gone.log', error: 'permission denied' },
  ])
  assert.equal(done.digest, before.digest)

  const after = analyzer.get(analysisId).result
  assert.deepEqual(after.entries.map((entry) => entry.path), before.entries.map((entry) => entry.path))
  assert.equal(after.digest, before.digest)
  assert.deepEqual(after.counts, before.counts)
})

test('the session list merges titles, workspaces and baseline state', async () => {
  const root = workspace()
  const session = { id: 'session-analyze-5', header: { cwd: root, createdAt: 1_700_000_000_000, title: '旧会话' } }
  await seedBaseline('session-analyze-5', root)
  const listed = listSessions(fakeCtx({ sessions: [session] }))
  const row = listed.find((entry) => entry.sessionId === 'session-analyze-5')
  assert.equal(row.title, '旧会话')
  assert.equal(row.cwd, root)
  assert.equal(row.running, true)
  assert.equal(row.hasBaseline, true)
})
test('the session list carries last activity and a workspace name, and orders by activity', () => {
  const activeRoot = workspace()
  const quietRoot = workspace()
  const created = Date.now() - 3_600_000
  const activeAt = Date.now() - 60_000
  const quietAt = created + 30_000
  const active = { id: 'order-live', header: { cwd: activeRoot, createdAt: created, title: '最近活跃' } }
  const quiet = { id: 'session-order-quiet', header: { cwd: quietRoot, createdAt: created + 5_000, title: '很久没动' } }

  const writeLog = (sessionId, mtime) => {
    const folder = path.join(home, 'sessions', '--order--', sessionId)
    fs.mkdirSync(folder, { recursive: true })
    const log = path.join(folder, 'session.v4.jsonl.zstd')
    fs.writeFileSync(log, 'x')
    fs.utimesSync(log, new Date(mtime), new Date(mtime))
  }
  writeLog('session-order-live', activeAt)
  writeLog('session-order-quiet', quietAt)

  const registry = {
    list: () => [{ path: activeRoot, title: '演示项目', sessionIds: ['session-order-live'] }],
  }
  const ctx = fakeCtx({ sessions: [active, quiet] })
  const originalGet = ctx.get
  ctx.get = (name) => (name === 'workspaceRegistry' ? registry : originalGet(name))

  const listed = listSessions(ctx)
  assert.deepEqual(listed.slice(0, 2).map((entry) => entry.sessionId), ['order-live', 'session-order-quiet'])
  const row = listed[0]
  assert.equal(row.workspaceName, '演示项目', 'a bare uuid row still matches the registry\'s session- prefixed id')
  assert.equal(Math.abs(row.lastActiveAt - activeAt) < 2000, true)
  assert.equal(row.cwd, activeRoot)
  const quietRow = listed[1]
  assert.equal(quietRow.workspaceName, path.basename(quietRoot), 'a session outside the registry falls back to its directory name')
  assert.equal(Math.abs(quietRow.lastActiveAt - quietAt) < 2000, true)
})

test('the session list filters by the workspace archive set before the 100 row cap', () => {
  const base = 1_700_000_000_000
  const sessions = Array.from({ length: 130 }, (_, index) => ({
    id: 'session-arch-' + String(index).padStart(3, '0'),
    header: { cwd: 'E:/work', createdAt: base + index * 1000, title: '归档筛选 ' + index },
  }))
  // The registry stores lifecycle ids (`session-<uuid>`). One entry is written
  // with the bare spelling so the comparison has to tolerate the prefix too.
  const registry = {
    archivedSessionIds: ['session-arch-000', 'arch-120'],
    list: () => [],
    archiveSession() { throw new Error('the session list must not archive') },
    unarchiveSession() { throw new Error('the session list must not unarchive') },
  }
  const ctx = fakeCtx({ sessions })
  const originalGet = ctx.get
  ctx.get = (name) => (name === 'workspaceRegistry' ? registry : originalGet(name))

  const defaults = listSessions(ctx)
  assert.equal(defaults.length, 100, 'the default mode still caps at the most recent 100')
  assert.equal(defaults[0].sessionId, 'session-arch-129')
  assert.equal(defaults.every((row) => row.archived === false), true, 'every returned row carries a boolean archive state')
  assert.equal(defaults.some((row) => row.sessionId === 'session-arch-120'), false, 'a recently archived row is filtered out before the cap')
  assert.equal(defaults.some((row) => row.sessionId === 'session-arch-000'), false)
  assert.equal(defaults.some((row) => row.sessionId === 'session-arch-029'), true, '100 unarchived rows are still returned after filtering')
  assert.equal(defaults.some((row) => row.sessionId === 'session-arch-028'), false)

  const archivedOnly = listSessions(ctx, { archive: 'archived' })
  assert.deepEqual(archivedOnly.map((row) => row.sessionId), ['session-arch-120', 'session-arch-000'], 'an archived row older than the newest 100 is still listed, and the bare prefix is not a separate row')
  assert.deepEqual(archivedOnly.map((row) => row.archived), [true, true])
  assert.equal(archivedOnly[0].sessionId, 'session-arch-120', 'the existing row id is preserved; archive matching does not rewrite it')

  const all = listSessions(ctx, { archive: 'all' })
  assert.equal(all.length, 100)
  assert.equal(all.some((row) => row.sessionId === 'session-arch-000'), false, 'the cap still applies to the complete mode')
  assert.deepEqual(all.filter((row) => row.archived).map((row) => row.sessionId), ['session-arch-120'])
  assert.equal(all.filter((row) => row.sessionId === 'session-arch-000').length, 0)
  assert.equal(all.every((row) => typeof row.archived === 'boolean'), true)

  assert.throws(() => listSessions(ctx, { archive: 'everything' }), /archive/, 'an unknown mode is refused instead of silently returning everything')
})

test('archive membership tolerates the session- prefix in either spelling and never guesses from other fields', () => {
  const base = 1_700_000_000_000
  const sessions = [
    { id: 'route-bare-archived', header: { cwd: 'E:/work', createdAt: base + 3000, title: '已归档（无前缀）' } },
    { id: 'session-prefixed-archived', header: { cwd: 'E:/work', createdAt: base + 2000, title: '已归档（有前缀）' } },
    { id: 'session-plain', header: { cwd: 'E:/work', createdAt: base + 1000, title: '标题里写着 archived 的未归档会话' } },
  ]
  const registry = {
    archivedSessionIds: ['session-route-bare-archived', 'prefixed-archived'],
    list: () => [],
  }
  const ctx = fakeCtx({ sessions })
  const originalGet = ctx.get
  ctx.get = (name) => (name === 'workspaceRegistry' ? registry : originalGet(name))

  const all = listSessions(ctx, { archive: 'all' })
  assert.deepEqual(all.map((row) => [row.sessionId, row.archived]), [
    ['route-bare-archived', true],
    ['session-prefixed-archived', true],
    ['session-plain', false],
  ])
  assert.deepEqual(listSessions(ctx, { archive: 'archived' }).map((row) => row.sessionId), ['route-bare-archived', 'session-prefixed-archived'])
  assert.deepEqual(listSessions(ctx, { archive: 'unarchived' }).map((row) => row.sessionId), ['session-plain'])

  // Without the registry archive set nothing is known to be archived; the
  // default view keeps showing the same list as before rather than hiding rows.
  const noRegistry = listSessions(fakeCtx({ sessions }), { archive: 'archived' })
  assert.deepEqual(noRegistry, [])
  assert.equal(listSessions(fakeCtx({ sessions })).length, 3)
  assert.equal(listSessions(fakeCtx({ sessions }))[0].archived, false)
})

test('session metadata search covers the whole archive scope before the 100 row cap and stays metadata-only', () => {
  const base = 1_700_000_000_000
  const make = (id, title, cwd, createdAt) => ({ id, header: { cwd, createdAt, title } })
  const sessions = []
  for (let index = 0; index < 120; index += 1) {
    sessions.push(make('session-search-new-' + index, '较新不匹配 ' + index, 'E:/work/search/new/' + index, base + 10_000 + index * 1000))
  }
  sessions.push(
    make('session-search-title', '电脑黑屏提示设置', 'E:/work/search/title', base + 1000),
    make('session-search-cwd', '旧路径命中', 'E:/work/电脑黑屏提示设置/logs', base + 2000),
    make('session-电脑黑屏-id', '旧编号命中', 'E:/work/search/id', base + 3000),
    make('session-search-case', 'BLACK SCREEN log', 'E:/work/search/case', base + 4000),
    make('session-search-special', '设置 100% & a+b (test) [x]', 'E:/work/search/special', base + 5000),
    make('session-search-decoy', '设置 100x & aab (test) [x]', 'E:/work/search/decoy', base + 6000),
    make('session-search-archived', '已归档 电脑黑屏', 'E:/work/search/arch', base + 7000),
    make('session-search-archived-other', '已归档别的东西', 'E:/work/search/arch-other', base + 8000),
    make('session-search-logonly', '只看日志关键词', 'E:/work/search/log', base + 9000),
  )
  // Conversation content holds a word no session metadata has. Searching it must
  // stay empty: only the metadata fields take part, never a log body.
  const logFolder = path.join(home, 'sessions', '--search-only--', 'session-search-logonly')
  fs.mkdirSync(logFolder, { recursive: true })
  const logFile = path.join(logFolder, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logFile, 'conversation body 日志专有词')
  const oldTime = new Date(base + 500)
  fs.utimesSync(logFile, oldTime, oldTime)
  const registry = {
    archivedSessionIds: ['session-search-archived', 'session-search-archived-other'],
    list: () => [],
    archiveSession() { throw new Error('search must not archive') },
    unarchiveSession() { throw new Error('search must not unarchive') },
  }
  const ctx = fakeCtx({ sessions })
  const originalGet = ctx.get
  ctx.get = (name) => {
    if (name === 'workspaceRegistry') return registry
    if (name === 'sessions') return { list: () => sessions, get: () => { throw new Error('search must not open a session') } }
    if (name === 'sessionPersistence') {
      return {
        list: async () => { throw new Error('search must not list persisted sessions') },
        stat: async () => { throw new Error('search must not stat persisted sessions') },
      }
    }
    return originalGet(name)
  }

  const defaults = listSessions(ctx)
  assert.equal(Array.isArray(defaults), true, 'listSessions keeps returning a plain array')
  assert.equal(defaults.length, 100, 'the default call still caps at the newest 100 rows')
  assert.equal(defaults.some((row) => row.sessionId === 'session-search-title'), false, 'the old title match is outside the newest 100')
  assert.equal(defaults.some((row) => row.sessionId === 'session-search-cwd'), false)
  assert.equal(defaults.some((row) => row.sessionId === 'session-search-logonly'), false, 'an old log-bearing row is also outside the default page')
  assert.equal(listSessions(ctx, { archive: 'archived' }).length, 2)

  const found = listSessions(ctx, { q: '  电脑黑屏  ' })
  assert.equal(Array.isArray(found), true, 'a query still returns a plain array from listSessions')
  assert.deepEqual(found.map((row) => row.sessionId), ['session-电脑黑屏-id', 'session-search-cwd', 'session-search-title'], 'title, cwd and sessionId each matched; trimmed; newest first')
  assert.equal(found.every((row) => row.archived === false), true)
  const foundPage = listSessionsPage(ctx, { q: '电脑黑屏' })
  assert.equal(foundPage.total, 3, 'total counts every match in scope, not only returned rows')
  assert.equal(foundPage.hasMore, false)
  assert.deepEqual(foundPage.sessions, found, 'the page helper and listSessions agree on the rows')

  const archivedPage = listSessionsPage(ctx, { archive: 'archived', q: '电脑黑屏' })
  assert.deepEqual(archivedPage.sessions.map((row) => row.sessionId), ['session-search-archived'])
  assert.deepEqual([archivedPage.total, archivedPage.hasMore], [1, false])
  assert.equal(archivedPage.sessions[0].archived, true)
  assert.deepEqual(listSessions(ctx, { archive: 'archived', q: '电脑黑屏' }).map((row) => row.sessionId), ['session-search-archived'])

  const allPage = listSessionsPage(ctx, { archive: 'all', q: '电脑黑屏' })
  assert.deepEqual(allPage.sessions.map((row) => row.sessionId), ['session-search-archived', 'session-电脑黑屏-id', 'session-search-cwd', 'session-search-title'])
  assert.deepEqual([allPage.total, allPage.hasMore], [4, false])
  assert.equal(allPage.sessions.some((row) => row.sessionId === 'session-search-archived-other'), false)

  assert.deepEqual(listSessions(ctx, { q: '  black  ' }).map((row) => row.sessionId), ['session-search-case'], 'the query is trimmed and matched case-insensitively')
  assert.deepEqual(listSessions(ctx, { q: ' 100% & a+b ' }).map((row) => row.sessionId), ['session-search-special'], 'special characters match as a literal substring')
  assert.equal(listSessions(ctx, { q: '100%' }).some((row) => row.sessionId === 'session-search-decoy'), false, 'a literal % is not a wildcard')
  assert.equal(listSessions(ctx, { q: '(test) [x]' }).length, 2, 'parentheses and brackets are literal too')
  assert.deepEqual(listSessions(ctx, { q: '日志专有词' }), [], 'conversation log content is never searched')
  assert.deepEqual(listSessions(ctx, { q: '只看日志关键词' }).map((row) => row.sessionId), ['session-search-logonly'])
  assert.deepEqual(listSessionsPage(ctx, { q: '   ' }), listSessionsPage(ctx), 'a blank query is the original unfiltered page')
})

test('session search totals and hasMore cover exactly 100 and 101 matches before capping', () => {
  const base = 1_700_000_000_000
  const matches = Array.from({ length: 100 }, (_, index) => ({
    id: 'session-cap-match-' + String(index).padStart(3, '0'),
    header: { cwd: 'E:/work/cap/match', createdAt: base + 1000 + index, title: '目标 匹配 ' + index },
  }))
  const newer = Array.from({ length: 120 }, (_, index) => ({
    id: 'session-cap-new-' + index,
    header: { cwd: 'E:/work/cap/new', createdAt: base + 100_000 + index, title: '较新 不匹配 ' + index },
  }))
  const hundred = listSessionsPage(fakeCtx({ sessions: [...newer, ...matches] }), { q: '目标', limit: 100 })
  assert.equal(hundred.total, 100)
  assert.equal(hundred.hasMore, false, 'exactly 100 matches do not claim more')
  assert.equal(hundred.sessions.length, 100)
  assert.equal(hundred.sessions[0].sessionId, 'session-cap-match-099', 'the newest matching row is first')
  assert.equal(hundred.sessions.at(-1).sessionId, 'session-cap-match-000')
  assert.equal(listSessions(fakeCtx({ sessions: [...newer, ...matches] }), { q: '目标' }).length, 100, 'listSessions still caps at its limit after matching')

  const oldest = { id: 'session-cap-match-oldest', header: { cwd: 'E:/work/cap/match', createdAt: base + 500, title: '目标 匹配 最旧' } }
  const sessions101 = [...newer, ...matches, oldest]
  const hundredOne = listSessionsPage(fakeCtx({ sessions: sessions101 }), { q: '目标', limit: 100 })
  assert.equal(hundredOne.total, 101)
  assert.equal(hundredOne.hasMore, true, 'a 101st match sets hasMore')
  assert.equal(hundredOne.sessions.length, 100)
  assert.equal(hundredOne.sessions.some((row) => row.sessionId === 'session-cap-match-oldest'), false, 'the oldest 101st match falls beyond the page')
  assert.equal(hundredOne.sessions[0].sessionId, 'session-cap-match-099')
  assert.equal(hundredOne.sessions.at(-1).sessionId, 'session-cap-match-000')
  assert.equal(listSessions(fakeCtx({ sessions: sessions101 }), { q: '目标' }).some((row) => row.sessionId === 'session-cap-match-oldest'), false)

  const defaults = listSessions(fakeCtx({ sessions: sessions101 }))
  assert.equal(defaults.length, 100, 'without a query the newest 100 input rows are still the default page')
  assert.equal(defaults[0].sessionId, 'session-cap-new-119')
  const defaultsPage = listSessionsPage(fakeCtx({ sessions: sessions101 }))
  assert.deepEqual([defaultsPage.total, defaultsPage.hasMore, defaultsPage.sessions.length], [221, true, 100])
})
test('the detail title uses the live sidebar projection for the actual target id', async () => {
  const live = { id: 'session-title-live', header: { id: 'session-title-live', cwd: 'E:/work' } }
  const seen = []
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        return {
          get: (id) => { seen.push('sessions.get:' + id); return id === live.id ? live : undefined },
          list: () => { seen.push('sessions.list'); return [] },
        }
      }
      if (name === 'sessionProjections') {
        return {
          getProjections: (session, keys) => {
            seen.push('getProjections:' + session.id + ':' + keys.join(','))
            return { values: { title: '  修复会话标题  ' } }
          },
        }
      }
      if (name === 'storageDomain') {
        return { get: () => ({ table: () => ({ get: () => { seen.push('cache.get'); return { rows: { title: { val: '旧缓存标题' } } } } }) }) }
      }
      return undefined
    },
  }
  assert.deepEqual(await resolveSessionTitle(ctx, 'session-title-live'), { sessionId: 'session-title-live', title: '修复会话标题', source: 'live' })
  assert.deepEqual(seen, ['sessions.get:session-title-live', 'getProjections:session-title-live:title'], 'only the live title projection is read: no list and no cache scan')
})

test('a cold session title is read by id from its stored header and projection cache, not from the capped list', async () => {
  const header = { id: 'session-title-cold', version: 4, createdAt: 10, cwd: 'E:/work', isSeeded: false }
  const cacheCalls = []
  const seen = []
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        return { get: (id) => { seen.push('get:' + id); return undefined }, list: () => { throw new Error('the title lookup must not list sessions') } }
      }
      if (name === 'sessionPersistence') {
        return {
          stat: async (id) => { seen.push('stat:' + id); return id === header.id ? { header, revision: 'r1' } : undefined },
          list: async () => { throw new Error('the title lookup must not list persisted sessions') },
        }
      }
      if (name === 'sessionProjections') {
        return {
          getProjectionsFromCache: (givenHeader, keys, options) => {
            cacheCalls.push([givenHeader.id, keys, options])
            return options && options.acceptLowerFormatVersion === true ? { values: { title: '缓存里的侧边栏标题' } } : undefined
          },
        }
      }
      if (name === 'storageDomain') {
        return { get: () => ({ table: () => ({
          get: () => { throw new Error('the verified cache read comes first') },
          entries: () => { throw new Error('must not enumerate the cache table') },
        }) }) }
      }
      return undefined
    },
  }
  const result = await resolveSessionTitle(ctx, ' session-title-cold ')
  assert.deepEqual(result, { sessionId: 'session-title-cold', title: '缓存里的侧边栏标题', source: 'cache' })
  assert.equal(seen.includes('stat:session-title-cold'), true, 'the stored header comes from a metadata stat for the exact id')
  assert.equal(seen.some((entry) => entry.startsWith('get:')), true)
  assert.deepEqual(cacheCalls.map(([id, keys, options]) => [id, keys.join(','), Boolean(options && options.acceptLowerFormatVersion)]), [
    ['session-title-cold', 'title', false],
    ['session-title-cold', 'title', true],
  ])
  assert.deepEqual(await resolveSessionTitle(ctx, 'session-title-other'), { sessionId: 'session-title-other', title: null, source: null })
})

test('a missing, blank or failed title falls back to the full id; the raw cache row is only a by-id fallback', async () => {
  const tableCalls = []
  const cacheOnly = {
    get(name) {
      if (name === 'sessions') return { get: () => undefined }
      if (name === 'storageDomain') {
        return { get: (domain) => ({ table: (tableName) => ({
          get: (id) => {
            tableCalls.push([domain, tableName, id])
            return { rows: { title: { val: id === 'session-title-row' ? '投影缓存标题' : '   ' } } }
          },
          entries: () => { throw new Error('must not enumerate the cache table') },
        }) }) }
      }
      return undefined
    },
  }
  assert.deepEqual(await resolveSessionTitle(cacheOnly, 'session-title-row'), { sessionId: 'session-title-row', title: '投影缓存标题', source: 'cache' })
  assert.deepEqual(tableCalls, [['session_projcache', 'sessions', 'session-title-row']])
  assert.deepEqual(await resolveSessionTitle(cacheOnly, 'session-title-blank'), { sessionId: 'session-title-blank', title: null, source: null })

  const stale = {
    get(name) {
      if (name === 'sessions') return { get: () => ({ id: 'session-title-new', header: { id: 'session-title-new' } }) }
      if (name === 'sessionProjections') return { getProjections: () => ({ values: { title: null } }) }
      if (name === 'storageDomain') return { get: () => ({ table: () => ({ get: () => { throw new Error('a live title-less session must not borrow a stale cache row') } }) }) }
      return undefined
    },
  }
  assert.deepEqual(await resolveSessionTitle(stale, 'session-title-new'), { sessionId: 'session-title-new', title: null, source: null })

  const legacy = { get: (name) => (name === 'sessions' ? { get: () => ({ id: 'session-title-legacy', header: { title: '旧会话标题' } }) } : undefined) }
  assert.deepEqual(await resolveSessionTitle(legacy, 'session-title-legacy'), { sessionId: 'session-title-legacy', title: '旧会话标题', source: 'header' })

  const resilient = {
    get(name) {
      if (name === 'sessions') return { get() { throw new Error('live sessions unavailable') } }
      if (name === 'sessionPersistence') return { stat: async () => { throw new Error('stored header unreadable') } }
      if (name === 'sessionProjections') return { getProjectionsFromCache: () => { throw new Error('verified cache unreadable') } }
      if (name === 'storageDomain') return { get: () => ({ table: () => ({ get: () => ({ rows: { title: { val: '容错缓存标题' } } }) }) }) }
      return undefined
    },
  }
  assert.deepEqual(await resolveSessionTitle(resilient, 'session-title-resilient'), { sessionId: 'session-title-resilient', title: '容错缓存标题', source: 'cache' })

  const unitless = {
    get(name) {
      if (name === 'sessions') return { get: () => ({ id: 'session-title-unitless', header: { id: 'session-title-unitless' } }) }
      if (name === 'sessionProjections') return { getProjections: () => ({ values: {} }) }
      if (name === 'storageDomain') return { get: () => ({ table: () => ({ get: () => ({ rows: { title: { val: '无投影单元时的缓存标题' } } }) }) }) }
      return undefined
    },
  }
  assert.deepEqual(await resolveSessionTitle(unitless, 'session-title-unitless'), { sessionId: 'session-title-unitless', title: '无投影单元时的缓存标题', source: 'cache' })

  const failing = { get() { throw new Error('all services unavailable') } }
  assert.deepEqual(await resolveSessionTitle(failing, 'session-title-failed'), { sessionId: 'session-title-failed', title: null, source: null })
  assert.deepEqual(await resolveSessionTitle(failing, '   '), { sessionId: '', title: null, source: null })
})

function hangingCtx({ sessions }) {
  return {
    get(name) {
      if (name === 'sessions') return { list: () => sessions, get: (id) => sessions.find((session) => session.id === id) }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'hang' }) }
      if (name === 'llm') {
        return {
          prepareCall: async () => ({
            config: {},
            // A provider stream that never yields and ignores the abort signal.
            stream: async function* () { await new Promise(() => {}) },
          }),
        }
      }
      return undefined
    },
  }
}

async function settle(analyzer, analysisId, ms = 3000) {
  const deadline = Date.now() + ms
  let job = analyzer.get(analysisId)
  while (job.state === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    job = analyzer.get(analysisId)
  }
  return job
}

test('a model stream that never returns cannot leave the job running', async () => {
  const root = workspace()
  const session = { id: 'session-hang-1', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-hang-1', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')

  const analyzer = createAnalyzer(hangingCtx({ sessions: [session] }), { modelTimeoutMs: 30, modelGraceMs: 30 })
  const { analysisId } = analyzer.start({ sessionId: 'session-hang-1' })
  const job = await settle(analyzer, analysisId, 2000)
  assert.equal(job.state, 'done', 'the analysis settles instead of hanging')
  assert.match(job.result.note, /模型未复核/)
  assert.match(job.result.degraded, /超时/)
})

test('the job watchdog fails an analysis that outlives its budget', async () => {
  const root = workspace()
  const session = { id: 'session-hang-2', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-hang-2', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')

  const analyzer = createAnalyzer(hangingCtx({ sessions: [session] }), { modelTimeoutMs: 10_000, jobTimeoutMs: 80 })
  const { analysisId } = analyzer.start({ sessionId: 'session-hang-2' })
  const job = await settle(analyzer, analysisId, 2000)
  assert.equal(job.state, 'failed')
  assert.match(job.error, /分析超时/)
})

test('cancel settles the job at once and a late result cannot overwrite it', async () => {
  const root = workspace()
  const session = { id: 'session-hang-3', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-hang-3', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')

  const analyzer = createAnalyzer(hangingCtx({ sessions: [session] }), { modelTimeoutMs: 10_000 })
  const { analysisId } = analyzer.start({ sessionId: 'session-hang-3' })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.deepEqual(analyzer.cancel(analysisId), { cancelled: true })
  const job = analyzer.get(analysisId)
  assert.equal(job.state, 'cancelled')
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(analyzer.get(analysisId).state, 'cancelled', 'a late settle keeps the cancellation')
})

function duplexCtx({ sessions, answers }) {
  let call = 0
  return {
    get(name) {
      if (name === 'sessions') return { list: () => sessions, get: (id) => sessions.find((session) => session.id === id) }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'duplex' }) }
      if (name === 'llm') {
        return {
          prepareCall: async () => {
            const text = answers[Math.min(call, answers.length - 1)]
            call += 1
            return {
              config: {},
              // A provider that emits both views of the same text: appending
              // both used to produce "{…}{…}" and fail every parse.
              stream: async function* () {
                yield { type: 'text-delta', text }
                yield { type: 'block-end', block: { type: 'text', text } }
                yield { type: 'usage', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } }
              },
            }
          },
        }
      }
      return undefined
    },
  }
}

async function runOnce(ctx, sessionId) {
  const analyzer = createAnalyzer(ctx)
  const { analysisId } = analyzer.start({ sessionId })
  const deadline = Date.now() + 3000
  let job = analyzer.get(analysisId)
  while (job.state === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    job = analyzer.get(analysisId)
  }
  return job
}

test('a provider that emits both deltas and blocks is parsed once, not twice', async () => {
  const root = workspace()
  const session = { id: 'session-duplex-1', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-duplex-1', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  // The id is chosen at runtime, so answer for every plausible id.
  const answer = JSON.stringify({ items: [{ id: 'i1', verdict: 'keep', reason: '先留着' }], note: '没问题' })
  const job = await runOnce(duplexCtx({ sessions: [session], answers: [answer] }), 'session-duplex-1')
  assert.equal(job.state, 'done')
  assert.equal(job.result.degraded, null)
  assert.equal(job.result.entries.some((entry) => entry.by === 'model'), true)
  assert.equal(job.result.note, '没问题')
})

test('a malformed first answer is retried once with a stricter instruction', async () => {
  const root = workspace()
  const session = { id: 'session-duplex-2', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-duplex-2', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  const good = JSON.stringify({ items: [{ id: 'i1', verdict: 'purge', reason: '模型说可以清' }], note: '按建议清' })
  const job = await runOnce(duplexCtx({ sessions: [session], answers: ['好的，我认为这些文件都可以清理。', good] }), 'session-duplex-2')
  assert.equal(job.state, 'done')
  assert.equal(job.result.entries.some((entry) => entry.by === 'model' && entry.verdict === 'purge'), true)
  assert.equal(job.result.note, '按建议清')
  assert.equal(job.result.usage.totalTokens, 120, 'both attempts are billed')
})

test('two unreadable answers degrade without exposing model output', async () => {
  const root = workspace()
  const session = { id: 'session-duplex-3', header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline('session-duplex-3', root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  const job = await runOnce(duplexCtx({ sessions: [session], answers: ['我看不清这些文件。', '还是看不清。'] }), 'session-duplex-3')
  assert.equal(job.state, 'done')
  assert.match(job.result.note, /无法解析/)
  assert.doesNotMatch(JSON.stringify(job.result), /我看不清|还是看不清/)
  assert.equal(job.result.modelRaw, undefined)
})

test('parseModelJson accepts trailing commas, array roots and one object per line', () => {
  assert.deepEqual(parseModelJson('{"items":[{"id":"i1","verdict":"purge","reason":"x"},],"note":"n"}'), { items: [{ id: 'i1', verdict: 'purge', reason: 'x' }], note: 'n' })
  assert.deepEqual(parseModelJson('[{"id":"i1","verdict":"keep","reason":"y"}]'), { items: [{ id: 'i1', verdict: 'keep', reason: 'y' }] })
  assert.deepEqual(parseModelJson('{"id":"i1","verdict":"keep","reason":"z"}\n{"id":"i2","verdict":"purge","reason":"w"}'), { items: [{ id: 'i1', verdict: 'keep', reason: 'z' }] })
})

test('verdict aliases tolerate capitalisation and Chinese answers', () => {
  assert.equal(normalizeVerdict('PURGE'), 'purge')
  assert.equal(normalizeVerdict('清理'), 'purge')
  assert.equal(normalizeVerdict('retain'), 'keep')
  assert.equal(normalizeVerdict('待定'), 'unsure')
  assert.equal(normalizeVerdict('whatever'), null)
})
test('a fixed analysis model is used regardless of the session default', async () => {
  const root = workspace()
  const sessionId = 'session-fixed-1'
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  writePreferences({ modelMode: 'fixed', provider: 'fixed-provider', model: 'fixed-model' })

  const used = []
  const answer = JSON.stringify({ items: [{ id: 'i1', verdict: 'keep', reason: '先留着' }], note: '固定模型复核过' })
  const job = await runOnce(fakeCtx({
    sessions: [session],
    answer,
    llmExtra: {
      listProviders: () => [{ id: 'fixed-provider', name: 'Fixed' }, { id: 'test', name: 'Default' }],
      isModelInCatalog: async (provider, model) => provider === 'fixed-provider' && model === 'fixed-model',
    },
    onPrepare: (config) => used.push(config),
  }), sessionId)

  assert.equal(job.state, 'done')
  assert.equal(used.length, 1)
  assert.equal(used[0].provider, 'fixed-provider')
  assert.equal(used[0].model, 'fixed-model')
  assert.equal(job.result.model.provider, 'fixed-provider')
  assert.equal(job.result.model.source, 'fixed')
  assert.equal(job.result.modelError, null)
  assert.equal(job.result.note, '固定模型复核过')
  writePreferences({ modelMode: 'follow' })
})

test('a fixed model that is not routable degrades with the reason and makes no call', async () => {
  const root = workspace()
  const sessionId = 'session-fixed-2'
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  writePreferences({ modelMode: 'fixed', provider: 'gone-provider', model: 'gone-model' })

  let calls = 0
  const job = await runOnce(fakeCtx({
    sessions: [session],
    answer: JSON.stringify({ items: [], note: '不该被叫到' }),
    llmExtra: { listProviders: () => [{ id: 'test' }], isModelInCatalog: async () => true },
    onPrepare: () => { calls += 1 },
  }), sessionId)

  assert.equal(job.state, 'done')
  assert.equal(calls, 0, 'an unroutable fixed route is reported instead of called')
  assert.match(job.result.degraded, /已配置的固定模型 gone-provider\/gone-model 不可用/)
  assert.match(job.result.note, /模型未复核/)
  assert.equal(job.result.model.provider, 'gone-provider')
  assert.equal(job.result.model.source, 'fixed')
  assert.ok(job.result.modelError)
  assert.equal(job.result.entries.every((entry) => entry.by === 'rule'), true)
  writePreferences({ modelMode: 'follow' })
})

test('follow mode prefers the live session selection over the deployment default', async () => {
  const root = workspace()
  const sessionId = 'session-follow-live'
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')

  const used = []
  const agents = {
    get: (id) => (id === sessionId ? { model: { current: () => ({ provider: 'live-provider', model: 'live-model' }) } } : undefined),
  }
  const job = await runOnce(fakeCtx({
    sessions: [session],
    agents,
    answer: JSON.stringify({ items: [{ id: 'i1', verdict: 'keep', reason: 'x' }], note: 'n' }),
    onPrepare: (config) => used.push(config),
  }), sessionId)

  assert.equal(job.state, 'done')
  assert.equal(used[0].provider, 'live-provider')
  assert.equal(used[0].model, 'live-model')
  assert.equal(job.result.model.source, 'session')
})

function deepCtx({ sessions, answer, onStream = null, query = null }) {
  return {
    get(name) {
      if (name === 'sessions') return { list: () => sessions, get: (id) => sessions.find((session) => session.id === id) }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test', model: 'deep-model' }) }
      if (name === 'sessionQuery') return query || undefined
      if (name === 'llm') {
        return {
          prepareCall: async () => ({
            config: {},
            stream: async function* (params) {
              if (onStream) onStream(params)
              yield { type: 'text-delta', text: answer }
            },
          }),
        }
      }
      return undefined
    },
  }
}

test('the transcript digest keeps what was asked and what the tools did, dropping plumbing', () => {
  const messages = [
    { role: 'system', content: [{ type: 'text', text: 'SYSTEM PROMPT NOISE' }], source: { kind: 'system-prompt' } },
    { role: 'user', content: [{ type: 'text', text: '请保留 src/money.ts，它是这次交付的成果' }], source: { kind: 'user' } },
    { role: 'user', content: [{ type: 'text', text: 'INJECTED SKILL CONTEXT' }], source: { kind: 'skill' } },
    { role: 'assistant', content: [
      { type: 'reasoning', text: 'PRIVATE REASONING' },
      { type: 'text', text: '已经把改动写进 src/money.ts' },
      { type: 'tool-call', id: 'c1', name: 'run_code', arguments: '{"description":"edit"}' },
    ] },
    { role: 'tool', content: [{ type: 'text', text: 'TOOL OUTPUT ' + 'x'.repeat(5000) }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'read', arguments: '{"file_path":"README.md"}' }] },
  ]
  const digest = digestTranscript(messages)
  assert.match(digest.text, /请保留 src\/money\.ts/)
  assert.match(digest.text, /已经把改动写进 src\/money\.ts/)
  assert.match(digest.text, /→ 调用 run_code/)
  assert.match(digest.text, /TOOL OUTPUT/)
  assert.match(digest.text, /\[省略/)
  assert.match(digest.text, /→ 调用 read/)
  assert.doesNotMatch(digest.text, /PRIVATE REASONING/, 'private reasoning is not forwarded')
  assert.doesNotMatch(digest.text, /SYSTEM PROMPT NOISE/)
  assert.doesNotMatch(digest.text, /INJECTED SKILL CONTEXT/)
  assert.equal(digest.total, 4)
  assert.equal(digest.included, 4)
  assert.equal(digest.omitted, 0)
})

test('the transcript digest keeps the newest lines and reports what it dropped', () => {
  const messages = Array.from({ length: 20 }, (_, i) => ({ role: 'user', content: [{ type: 'text', text: 'message ' + i + ' ' + 'z'.repeat(300) }], source: { kind: 'user' } }))
  const digest = digestTranscript(messages, { maxChars: 1200 })
  assert.ok(digest.included >= 1 && digest.included < 20)
  assert.equal(digest.text.includes('message 19'), true, 'the newest message is kept')
  assert.equal(digest.text.includes('message 0 '), false, 'the oldest message is dropped first')
  assert.equal(digest.omitted, 20 - digest.included)
  assert.ok(digest.chars <= 1200)
})

test('the deep strategy sends a bounded transcript excerpt to the analysis model', async () => {
  const root = workspace()
  const sessionId = 'session-deep-1'
  let streamed = null
  let deriveCalls = 0
  const session = {
    id: sessionId,
    header: { cwd: root, createdAt: Date.now() - 60_000 },
    deriveMessages: () => {
      deriveCalls += 1
      return [
        { role: 'system', content: [{ type: 'text', text: 'SYSTEM PROMPT SHOULD NOT BE SENT' }], source: { kind: 'system-prompt' } },
        { role: 'user', content: [{ type: 'text', text: '请把 src/scratch.ts 当作交付物保留' }], source: { kind: 'user' } },
        { role: 'user', content: [{ type: 'text', text: 'INJECTED CONTEXT SHOULD NOT BE SENT' }], source: { kind: 'skill' } },
        { role: 'assistant', content: [
          { type: 'reasoning', text: 'PRIVATE REASONING SHOULD NOT BE SENT' },
          { type: 'text', text: '已完成 src/scratch.ts' },
          { type: 'tool-call', id: 'c1', name: 'run_code', arguments: '{"code":"' + 'x'.repeat(4000) + '"}' },
        ] },
        { role: 'tool', content: [{ type: 'text', text: 'TOOL_OUTPUT ' + 'y'.repeat(3000) }] },
      ]
    },
  }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  const answer = JSON.stringify({ items: [{ id: 'i1', verdict: 'keep', reason: '用户说要保留' }], note: '深度判断过' })
  const analyzer = createAnalyzer(deepCtx({ sessions: [session], answer, onStream: (params) => { streamed = params } }))
  const { analysisId } = analyzer.start({ sessionId, strategy: 'deep' })
  const job = await settle(analyzer, analysisId, 3000)
  assert.equal(job.state, 'done')
  assert.equal(job.result.strategy, 'deep')
  assert.equal(job.result.strategyRequested, 'deep')
  assert.equal(job.result.strategyNote, '')
  assert.equal(job.result.transcript.origin, 'live')
  assert.equal(job.result.transcript.included, 3)
  assert.ok(deriveCalls >= 1)
  assert.ok(streamed, 'the model stream was called')
  assert.equal(streamed.sessionId, 'cleanup-review', 'conversation content never gets the real session id')
  assert.equal(streamed.purpose, 'cleanup-analysis')
  const prompt = streamed.messages[0].content[0].text
  assert.match(prompt, /请把 src\/scratch\.ts 当作交付物保留/)
  assert.match(prompt, /已完成 src\/scratch\.ts/)
  assert.match(prompt, /→ 调用 run_code/)
  assert.match(prompt, /TOOL_OUTPUT/)
  assert.match(prompt, /\[省略/)
  assert.match(prompt, /src\/scratch\.ts/)
  assert.doesNotMatch(prompt, /PRIVATE REASONING SHOULD NOT BE SENT/)
  assert.doesNotMatch(prompt, /SYSTEM PROMPT SHOULD NOT BE SENT/)
  assert.doesNotMatch(prompt, /INJECTED CONTEXT SHOULD NOT BE SENT/)
  assert.equal(job.result.entries.some((entry) => entry.by === 'model'), true)
})

test('the basic strategy never reads the transcript and sends only the path metadata', async () => {
  const root = workspace()
  const sessionId = 'session-deep-basic-1'
  let streamed = null
  const session = {
    id: sessionId,
    header: { cwd: root, createdAt: Date.now() - 60_000 },
    deriveMessages: () => { throw new Error('the basic strategy must not read the transcript') },
  }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  const answer = JSON.stringify({ items: [{ id: 'i1', verdict: 'keep', reason: 'x' }], note: '基础判断' })
  const analyzer = createAnalyzer(deepCtx({ sessions: [session], answer, onStream: (params) => { streamed = params } }))
  const { analysisId } = analyzer.start({ sessionId })
  const job = await settle(analyzer, analysisId, 3000)
  assert.equal(job.state, 'done')
  assert.equal(job.result.strategy, 'basic')
  assert.equal(job.result.strategyRequested, 'basic')
  assert.equal(job.result.transcript, null)
  assert.equal(job.result.strategyNote, '')
  const prompt = streamed.messages[0].content[0].text
  assert.doesNotMatch(prompt, /【用户】/)
  assert.match(prompt, /src\/scratch\.ts/)
})

test('deep strategy falls back to basic with a visible reason when the transcript cannot be read', async () => {
  const root = workspace()
  const sessionId = 'session-deep-fallback-1'
  let streamed = null
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  const answer = JSON.stringify({ items: [{ id: 'i1', verdict: 'keep', reason: 'x' }], note: '基础判断' })
  const analyzer = createAnalyzer(deepCtx({ sessions: [session], answer, onStream: (params) => { streamed = params } }))
  const { analysisId } = analyzer.start({ sessionId, strategy: 'deep' })
  const job = await settle(analyzer, analysisId, 3000)
  assert.equal(job.state, 'done')
  assert.equal(job.result.strategyRequested, 'deep')
  assert.equal(job.result.strategy, 'basic')
  assert.match(job.result.strategyNote, /没有读到/)
  assert.equal(job.result.transcript, null)
  const prompt = streamed.messages[0].content[0].text
  assert.doesNotMatch(prompt, /【用户】/)
  assert.match(prompt, /src\/scratch\.ts/)
})

test('readTranscript falls back to sessionQuery.readSurface for a session that is not live', async () => {
  const ctx = {
    get(name) {
      if (name === 'sessionQuery') {
        return {
          readSurface: async (id) => ({
            session: { id },
            events: [
              { type: 'system/message', data: { message: { content: [{ type: 'text', text: 'sys' }] } } },
              { type: 'user/message', data: { content: [{ type: 'text', text: 'ask' }], source: { kind: 'user' } } },
              { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'assistant says' }] } } },
              { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'tool out' }] } } },
            ],
          }),
        }
      }
      return undefined
    },
  }
  const got = await readTranscript(ctx, 'session-cold')
  assert.equal(got.origin, 'query')
  assert.deepEqual(got.messages.map((message) => message.role), ['system', 'user', 'assistant', 'tool'])
  assert.equal(got.messages[1].content[0].text, 'ask')
  assert.equal(got.messages[2].content[0].text, 'assistant says')
  const digest = digestTranscript(got.messages)
  assert.match(digest.text, /【用户】ask/)
  assert.match(digest.text, /assistant says/)
  assert.match(digest.text, /tool out/)
})

test('the deep strategy preference is read when an analysis starts', async () => {
  const root = workspace()
  const sessionId = 'session-deep-pref-1'
  let streamed = null
  const session = {
    id: sessionId,
    header: { cwd: root, createdAt: Date.now() - 60_000 },
    deriveMessages: () => [
      { role: 'user', content: [{ type: 'text', text: 'PREF-PROMPT: 保留 src/scratch.ts' }], source: { kind: 'user' } },
    ],
  }
  await seedBaseline(sessionId, root)
  fs.writeFileSync(path.join(root, 'src', 'scratch.ts'), 'wip')
  const answer = JSON.stringify({ items: [{ id: 'i1', verdict: 'keep', reason: 'x' }], note: 'n' })
  writePreferences({ strategy: 'deep' })
  try {
    const job = await runOnce(deepCtx({ sessions: [session], answer, onStream: (params) => { streamed = params } }), sessionId)
    assert.equal(job.state, 'done')
    assert.equal(job.result.strategy, 'deep')
    assert.match(streamed.messages[0].content[0].text, /PREF-PROMPT: 保留 src\/scratch\.ts/)
  } finally {
    writePreferences({ strategy: 'basic' })
  }
})

test('an analysis refuses a session id that is not a single safe name segment', async () => {
  const analyzer = createAnalyzer(fakeCtx())
  const unsafe = ['../outside', '..\\outside', 'a/b', 'a\\b', '/abs', 'C:\\x', '.', '..', '', 'session-..', 'x' + String.fromCharCode(0) + 'y']
  for (const sessionId of unsafe) {
    assert.throws(() => analyzer.start({ sessionId }), (error) => error.status === 400, 'start rejects ' + JSON.stringify(sessionId))
    await assert.rejects(() => collectCandidates(fakeCtx(), { sessionId }), (error) => error.status === 400, 'collect rejects ' + JSON.stringify(sessionId))
  }
})

test('the session list skips unsafe ids and never probes a baseline outside its directory', () => {
  const pluginHomePath = path.join(home, 'session-tidy')
  fs.mkdirSync(pluginHomePath, { recursive: true })
  const outside = path.join(pluginHomePath, 'outside.json')
  fs.writeFileSync(outside, JSON.stringify({
    root: path.join(home, 'outside-root-must-not-leak'),
    capturedAt: new Date().toISOString(),
    files: {},
  }))
  try {
    const evil = { id: '../outside', header: { cwd: '', createdAt: 1_700_000_000_000, title: '非法' } }
    const good = { id: 'session-list-safe-1', header: { cwd: path.join(home, 'work'), createdAt: 1_700_000_000_100, title: '合法' } }
    const listed = listSessions(fakeCtx({ sessions: [evil, good] }), { archive: 'all' })
    assert.equal(listed.some((row) => row.sessionId === '../outside'), false, 'an unsafe row is skipped by the list')
    const row = listed.find((entry) => entry.sessionId === 'session-list-safe-1')
    assert.ok(row, 'an ordinary row is still listed')
    assert.equal(row.hasBaseline, false)
    assert.equal(row.cwd, path.join(home, 'work'))
  } finally {
    fs.rmSync(outside, { force: true })
  }
})

test('3C: analyzer.purge handles EXDEV success, ENOSPC partial failure retry, and unlink EPERM pending', async (t) => {
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-analyze-exdev-'))
  t.after(() => { process.env.DSH_HOME = saved })
  const root = workspace()
  const sessionId = 'analyze-exdev'
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)
  const okRel = '_tmp/run/ok-exdev.log'
  const fullRel = '_tmp/run/full-exdev.log'
  const stuckRel = '_tmp/run/stuck-exdev.log'
  fs.writeFileSync(path.join(root, okRel), 'ok-data')
  fs.writeFileSync(path.join(root, fullRel), 'full-data')
  fs.writeFileSync(path.join(root, stuckRel), 'stuck-data')

  const analyzer = createAnalyzer(fakeCtx({ sessions: [session], answer: null }))
  const { analysisId } = analyzer.start({ sessionId })
  const job = await settleJob(analyzer, analysisId)
  const rename = fs.renameSync
  const writeSync = fs.writeSync
  const unlinkSync = fs.unlinkSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (['ok-exdev.log', 'full-exdev.log', 'stuck-exdev.log'].includes(path.basename(from)) && path.basename(to) !== 'manifest.json') {
      throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
    }
    return rename(from, to)
  })
  const enospc = t.mock.method(fs, 'writeSync', (fd, buffer, offset, length, position) => {
    if (buffer && buffer.toString('utf8') === 'full-data') {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    }
    return writeSync(fd, buffer, offset, length, position)
  })

  const partial = analyzer.purge({ analysisId, paths: [okRel, fullRel], digest: job.result.digest })
  assert.equal(partial.pending, undefined)
  assert.deepEqual(partial.moved.map((file) => file.path), [okRel])
  assert.equal(partial.failed[0].path, fullRel)
  assert.equal(partial.failed[0].error, 'no space left on device')
  assert.ok(partial.manifest)
  enospc.mock.restore()

  // Retry succeeds with receipt digest.
  const retried = analyzer.purge({ analysisId, paths: [fullRel], digest: partial.digest })
  assert.equal(retried.pending, undefined)
  assert.deepEqual(retried.moved.map((file) => file.path), [fullRel])

  // Unlink EPERM leaves batch pending and manifest null.
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === path.join(root, stuckRel)) throw Object.assign(new Error('locked'), { code: 'EPERM' })
    return unlinkSync(file)
  })
  const pending = analyzer.purge({ analysisId, paths: [stuckRel], digest: retried.digest })
  assert.equal(pending.pending, true)
  assert.equal(pending.manifest, null)
  assert.deepEqual(pending.moved, [])
  assert.equal(pending.failed[0].path, stuckRel)
  assert.equal(pending.failed[0].error, 'permission denied')
  assert.equal(fs.existsSync(path.join(root, stuckRel)), true)
})

test('4A: collectCandidates resolves cold no-baseline sessions from projection cache, registry path, and persisted header', async () => {
  // 1. Only in session_projcache
  const root1 = workspace()
  const created1 = Date.now() - 120_000
  const file1 = path.join(root1, '_tmp', 'cold-cache.log')
  fs.mkdirSync(path.dirname(file1), { recursive: true })
  fs.writeFileSync(file1, 'from-cache')
  const ctx1 = {
    get(name) {
      if (name === 'storageDomain') {
        return {
          get: (domain) => domain === 'session_projcache'
            ? {
                table: (tableName) => tableName === 'sessions'
                  ? { get: (id) => id === 'cold-cache-1' ? { identity: { cwd: root1, createdAt: created1 } } : undefined }
                  : undefined,
              }
            : undefined,
        }
      }
      return undefined
    },
  }
  const res1 = await collectCandidates(ctx1, { sessionId: 'cold-cache-1' })
  assert.equal(res1.root, path.resolve(root1))
  assert.equal(res1.approximate, true)
  assert.ok(res1.entries.some((entry) => entry.path === '_tmp/cold-cache.log' && entry.approx === true))

  // 2. Only in workspaceRegistry.path (session- prefix mismatch) + sessionPersistence.stat createdAt
  const root2 = workspace()
  const created2 = Date.now() - 120_000
  const file2 = path.join(root2, 'cold-reg.log')
  fs.writeFileSync(file2, 'from-registry')
  const ctx2 = {
    get(name) {
      if (name === 'workspaceRegistry') {
        return { list: () => [{ path: root2, sessionIds: ['session-cold-reg-2'] }] }
      }
      if (name === 'sessionPersistence') {
        return { stat: async (id) => id === 'cold-reg-2' ? { header: { id: 'cold-reg-2', createdAt: created2 } } : null }
      }
      return undefined
    },
  }
  const res2 = await collectCandidates(ctx2, { sessionId: 'cold-reg-2' })
  assert.equal(res2.root, path.resolve(root2))
  assert.equal(res2.approximate, true)
  assert.ok(res2.entries.some((entry) => entry.path === 'cold-reg.log' && entry.approx === true))

  // 3. Blank/whitespace cwd must not fall back to process.cwd()
  const ctx3 = {
    get(name) {
      if (name === 'storageDomain') {
        return { get: () => ({ table: () => ({ get: () => ({ identity: { cwd: '   ', createdAt: Date.now() } }) }) }) }
      }
      if (name === 'workspaceRegistry') {
        return { list: () => [{ path: '   ', dir: '', sessionIds: ['cold-blank-3'] }] }
      }
      return undefined
    },
  }
  await assert.rejects(() => collectCandidates(ctx3, { sessionId: 'cold-blank-3' }), /no known working directory/)
})

test('issue #5: classifyByRule reports temp/log/backup reason and keeps explicit keep precedence', () => {
  const structural = { source: 'structural', keep: [], purge: [] }
  for (const relative of ['foo.tmp', 'foo.TMP', 'foo.temp', 'foo.TeMp', 'notes.log', 'file.bak', 'crash.dmp']) {
    const result = classifyByRule(relative, 10, structural)
    assert.equal(result.verdict, 'purge', relative + ' should be purge')
    assert.equal(result.reason, '临时、日志或备份类文件', relative + ' should carry updated reason')
  }
  const explicit = { source: 'cleanup.json', keep: ['foo.tmp'], purge: [] }
  assert.equal(classifyByRule('foo.tmp', 10, explicit).verdict, 'keep')
})

test('issue #5: scan -> diff -> analysis classifies .tmp/.temp as purge by rule without calling LLM', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-analyze-issue5-'))
  const write = (relative, content) => {
    const target = path.join(root, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
    return target
  }

  write('unchanged.tmp', 'stay')
  write('existing.temp', 'v1')
  const sessionId = 'session-issue5-e2e'
  const session = { id: sessionId, header: { cwd: root, createdAt: Date.now() - 60_000 } }
  await seedBaseline(sessionId, root)

  write('existing.temp', 'v2-modified')
  write('a.tmp', 'new-a')
  write('SubDir/Draft.TMP', 'new-draft')
  write('Mixed/Note.TeMp', 'new-note')
  write('d1/a.swp', 'swap')
  write('d2/b.SWP', 'swap')
  write('d3/c.swo', 'swap')
  write('d4/d.SwO', 'swap')
  write('~$document.docx', 'lock')
  write('sub1/node_modules/ignored.tmp', 'dep')
  write('sub2/NODE_MODULES/ignored.temp', 'dep')
  write('d1/Thumbs.db', 'thumbs')
  write('d2/THUMBS.DB', 'thumbs')

  let prepareCalls = 0
  const analyzer = createAnalyzer(fakeCtx({
    sessions: [session],
    answer: '{"items":[],"note":"should-not-call"}',
    onPrepare: () => { prepareCalls += 1 },
  }))
  const { analysisId } = analyzer.start({ sessionId })
  const job = await settleJob(analyzer, analysisId)
  const result = job.result

  assert.deepEqual(
    result.entries.map((entry) => entry.path),
    ['a.tmp', 'existing.temp', 'Mixed/Note.TeMp', 'SubDir/Draft.TMP'],
  )
  for (const entry of result.entries) {
    assert.equal(entry.verdict, 'purge')
    assert.equal(entry.by, 'rule')
    assert.equal(entry.reason, '临时、日志或备份类文件')
    assert.equal(entry.approx, false)
  }
  assert.equal(prepareCalls, 0, 'rule-classified temp files must not invoke LLM')
  assert.equal(result.degraded, null)
  assert.deepEqual(result.counts, { purge: 4, keep: 0, unsure: 0 })
  assert.match(result.note, /4 条建议清理/)
})

test('issue #5: workspace keep rules and no-baseline window respect .tmp/.temp boundaries', async () => {
  const keepRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-analyze-issue5-keep-'))
  fs.mkdirSync(path.join(keepRoot, '.dsh'), { recursive: true })
  fs.writeFileSync(path.join(keepRoot, '.dsh', 'cleanup.json'), JSON.stringify({ keep: ['keep-me.tmp', 'keep-dir/*.temp'] }))
  const keepSessionId = 'session-issue5-keep'
  const keepSession = { id: keepSessionId, header: { cwd: keepRoot, createdAt: Date.now() - 60_000 } }
  await seedBaseline(keepSessionId, keepRoot)

  fs.writeFileSync(path.join(keepRoot, 'keep-me.tmp'), 'kept')
  fs.mkdirSync(path.join(keepRoot, 'keep-dir'), { recursive: true })
  fs.writeFileSync(path.join(keepRoot, 'keep-dir', 'saved.temp'), 'kept')
  fs.writeFileSync(path.join(keepRoot, 'drop.TMP'), 'drop')

  let keepPrepareCalls = 0
  const keepAnalyzer = createAnalyzer(fakeCtx({
    sessions: [keepSession],
    answer: '{"items":[],"note":"should-not-call"}',
    onPrepare: () => { keepPrepareCalls += 1 },
  }))
  const { analysisId: keepAnalysisId } = keepAnalyzer.start({ sessionId: keepSessionId })
  const keepJob = await settleJob(keepAnalyzer, keepAnalysisId)
  const byPath = new Map(keepJob.result.entries.map((entry) => [entry.path, entry]))
  assert.equal(byPath.get('keep-me.tmp').verdict, 'keep')
  assert.equal(byPath.get('keep-dir/saved.temp').verdict, 'keep')
  assert.equal(byPath.get('drop.TMP').verdict, 'purge')
  assert.equal(byPath.get('drop.TMP').reason, '临时、日志或备份类文件')
  assert.equal(keepPrepareCalls, 0)

  const windowRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-analyze-issue5-window-'))
  const startedAt = Date.now() - 60_000
  const oldTmp = path.join(windowRoot, 'old.tmp')
  const recentTmp = path.join(windowRoot, 'recent.TMP')
  fs.writeFileSync(oldTmp, 'old')
  fs.writeFileSync(recentTmp, 'recent')
  const oldTime = new Date(Date.now() - 10 * 60_000)
  fs.utimesSync(oldTmp, oldTime, oldTime)

  const windowSessionId = 'session-issue5-window'
  const windowSession = { id: windowSessionId, header: { cwd: windowRoot, createdAt: startedAt } }
  let windowPrepareCalls = 0
  const windowAnalyzer = createAnalyzer(fakeCtx({
    sessions: [windowSession],
    answer: '{"items":[],"note":"should-not-call"}',
    onPrepare: () => { windowPrepareCalls += 1 },
  }))
  const { analysisId: windowAnalysisId } = windowAnalyzer.start({ sessionId: windowSessionId })
  const windowJob = await settleJob(windowAnalyzer, windowAnalysisId)
  assert.deepEqual(windowJob.result.entries.map((entry) => entry.path), ['recent.TMP'])
  const [recentEntry] = windowJob.result.entries
  assert.equal(recentEntry.approx, true)
  assert.equal(recentEntry.verdict, 'purge')
  assert.equal(recentEntry.by, 'rule')
  assert.equal(recentEntry.reason, '临时、日志或备份类文件')
  assert.equal(windowPrepareCalls, 0)
})
