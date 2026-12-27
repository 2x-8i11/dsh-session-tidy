import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  compareSemver,
  evaluatePackument,
  formatSummaryMarkdown,
  isEntrypoint,
  main,
  parseSemver,
  satisfiesRange,
} from '../scripts/check-dsh-node-engine.mjs'

const scriptPath = fileURLToPath(new URL('../scripts/check-dsh-node-engine.mjs', import.meta.url))
const scriptUrl = new URL('../scripts/check-dsh-node-engine.mjs', import.meta.url).href

function withTempFixture(pkgObj, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-node-engine-'))
  const pkgPath = path.join(dir, 'package.json')
  const summaryPath = path.join(dir, 'summary.md')
  fs.writeFileSync(pkgPath, JSON.stringify(pkgObj, null, 2) + '\n', 'utf8')
  return Promise.resolve()
    .then(() => fn({ dir, pkgPath, summaryPath }))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }))
}

test('parseSemver and compareSemver follow SemVer 2.0.0 ordering', () => {
  assert.deepEqual(parseSemver('0.3.0-rc.1'), { major: 0, minor: 3, patch: 0, prerelease: ['rc', 1] })
  assert.deepEqual(parseSemver('v1.2.3+build.7'), { major: 1, minor: 2, patch: 3, prerelease: [] })
  assert.equal(parseSemver('not-a-version'), null)
  assert.equal(parseSemver(123), null)

  assert.ok(compareSemver(parseSemver('0.3.0-alpha.1'), parseSemver('0.3.0-rc.1')) < 0)
  assert.ok(compareSemver(parseSemver('0.3.0-rc.1'), parseSemver('0.3.0-rc.2')) < 0)
  assert.ok(compareSemver(parseSemver('0.3.0-rc.9'), parseSemver('0.3.0-rc.10')) < 0)
  assert.ok(compareSemver(parseSemver('0.3.0-rc.10'), parseSemver('0.3.0')) < 0)
  assert.ok(compareSemver(parseSemver('0.3.0-1'), parseSemver('0.3.0-alpha')) < 0)
  assert.equal(compareSemver(parseSemver('0.3.0'), parseSemver('0.3.0')), 0)
})

test('satisfiesRange enforces prerelease isolation and common operators', () => {
  const range = '>=0.3.0-rc.1 <0.4.0'
  assert.equal(satisfiesRange('0.3.0-alpha.1', range), false)
  assert.equal(satisfiesRange('0.3.0-rc.1', range), true)
  assert.equal(satisfiesRange('0.3.0-rc.5', range), true)
  assert.equal(satisfiesRange('0.3.0', range), true)
  assert.equal(satisfiesRange('0.3.1', range), true)
  assert.equal(satisfiesRange('0.3.1-rc.1', range), false)
  assert.equal(satisfiesRange('0.4.0-alpha.2', range), false)
  assert.equal(satisfiesRange('0.4.0', range), false)

  const range04 = '>=0.4.0-rc.1 <0.5.0'
  assert.equal(satisfiesRange('0.3.0-rc.5', range04), false)
  assert.equal(satisfiesRange('0.4.0-alpha.3', range04), false)
  assert.equal(satisfiesRange('0.4.0-rc.1', range04), true)
  assert.equal(satisfiesRange('0.4.0', range04), true)
  assert.equal(satisfiesRange('0.4.1', range04), true)
  assert.equal(satisfiesRange('0.5.0-alpha.1', range04), false)
  assert.equal(satisfiesRange('0.5.0', range04), false)

  assert.equal(satisfiesRange('0.3.0', '^0.3.0'), true)
  assert.equal(satisfiesRange('0.4.0', '^0.3.0'), false)
  assert.equal(satisfiesRange('0.3.5', '~0.3.0'), true)
  assert.equal(satisfiesRange('0.4.0', '~0.3.0'), false)
  assert.equal(satisfiesRange('24.22.3', '^24.22.3 || >=26.13.1'), true)
  assert.equal(satisfiesRange('25.0.0', '^24.22.3 || >=26.13.1'), false)
  assert.equal(satisfiesRange('26.13.1', '^24.22.3 || >=26.13.1'), true)

  assert.throws(() => satisfiesRange('0.3.0', '>=invalid'), /SemVer/)
})

test('evaluatePackument ignores out-of-range previews and reports changes or missing data', () => {
  const dshRange = '>=0.3.0-rc.1 <0.4.0'
  const nodeRange = '^24.22.3 || >=26.13.1'
  const base = {
    'dist-tags': { latest: '0.3.0-rc.5', next: '0.4.0-alpha.2' },
    versions: {
      '0.3.0-alpha.1': { engines: { node: nodeRange } },
      '0.3.0-rc.1': { engines: { node: nodeRange } },
      '0.3.0-rc.5': { engines: { node: nodeRange } },
      '0.4.0-alpha.2': { engines: { node: '>=28.0.0' } },
    },
  }

  const ok = evaluatePackument(base, { dshRange, nodeRange })
  assert.equal(ok.status, 'ok')
  assert.equal(ok.compatibleCount, 2)
  assert.equal(ok.latestCompatible.version, '0.3.0-rc.5')
  assert.equal(ok.latestOverall.version, '0.4.0-alpha.2')

  const changed = evaluatePackument(
    {
      ...base,
      versions: {
        ...base.versions,
        '0.3.0': { engines: { node: '^24.25.0 || >=26.14.0' } },
      },
    },
    { dshRange, nodeRange },
  )
  assert.equal(changed.status, 'changed')
  assert.equal(changed.latestCompatible.version, '0.3.0')
  assert.match(changed.reason, /24\.25\.0/)

  const md = formatSummaryMarkdown(changed)
  for (const name of ['package.json', 'package-lock.json', 'docs/DEVELOPMENT.md', '.github/workflows/ci.yml']) {
    assert.ok(md.includes(name), `summary should mention ${name}`)
  }
  assert.match(md, /未自动修改任何文件/)

  const missingEngine = evaluatePackument({ versions: { '0.3.0-rc.1': { engines: {} } } }, { dshRange, nodeRange })
  assert.equal(missingEngine.status, 'changed')
  assert.match(missingEngine.reason, /未声明/)

  const noCompatible = evaluatePackument({ versions: { '0.4.0-alpha.1': { engines: { node: '>=28.0.0' } } } }, { dshRange, nodeRange })
  assert.equal(noCompatible.status, 'error')

  const ok04 = evaluatePackument(
    {
      'dist-tags': { latest: '0.3.0-rc.5', next: '0.4.0-rc.1', alpha: '0.5.0-alpha.1' },
      versions: {
        '0.3.0-rc.5': { engines: { node: nodeRange } },
        '0.4.0-alpha.3': { engines: { node: nodeRange } },
        '0.4.0-rc.1': { engines: { node: nodeRange } },
        '0.5.0-alpha.1': { engines: { node: '>=28.0.0' } },
      },
    },
    { dshRange: '>=0.4.0-rc.1 <0.5.0', nodeRange },
  )
  assert.equal(ok04.status, 'ok')
  assert.equal(ok04.compatibleCount, 1)
  assert.equal(ok04.latestCompatible.version, '0.4.0-rc.1')
  assert.equal(ok04.latestOverall.version, '0.5.0-alpha.1')

  const badPackument = evaluatePackument({}, { dshRange, nodeRange })
  assert.equal(badPackument.status, 'error')
})

test('isEntrypoint matches the current script path and handles empty or mismatched paths', () => {
  assert.equal(isEntrypoint(scriptPath, scriptUrl), true)
  assert.equal(isEntrypoint('', scriptUrl), false)
  assert.equal(isEntrypoint(undefined, scriptUrl), false)
  assert.equal(isEntrypoint(path.join(path.dirname(scriptPath), 'other.mjs'), scriptUrl), false)
  if (process.platform === 'win32') {
    assert.equal(isEntrypoint(scriptPath.toUpperCase(), scriptUrl), true)
    assert.equal(isEntrypoint(scriptPath.toLowerCase(), scriptUrl), true)
  }
})

test('main returns 0 when unchanged, 2 when changed without touching package.json, and 1 on fetch failure', async () => {
  const pkgObj = {
    name: 'fixture',
    engines: {
      dsh: '>=0.3.0-rc.1 <0.4.0',
      node: '^24.22.3 || >=26.13.1',
    },
  }

  await withTempFixture(pkgObj, async ({ pkgPath, summaryPath }) => {
    const logs = []
    const errs = []
    const code = await main({
      pkgPath,
      env: { GITHUB_STEP_SUMMARY: summaryPath },
      log: (msg) => logs.push(msg),
      error: (msg) => errs.push(msg),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          'dist-tags': { latest: '0.3.0-rc.5' },
          versions: {
            '0.3.0-rc.5': { engines: { node: '^24.22.3 || >=26.13.1' } },
            '0.4.0-alpha.2': { engines: { node: '>=28.0.0' } },
          },
        }),
      }),
    })
    assert.equal(code, 0)
    assert.equal(errs.length, 0)
    assert.ok(logs.some((line) => line.includes('无变化')))
    assert.match(fs.readFileSync(summaryPath, 'utf8'), /无变化/)
  })

  await withTempFixture(pkgObj, async ({ pkgPath, summaryPath }) => {
    const before = fs.readFileSync(pkgPath, 'utf8')
    const logs = []
    const code = await main({
      pkgPath,
      env: { GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summaryPath },
      log: (msg) => logs.push(msg),
      error: () => {},
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          versions: {
            '0.3.0': { engines: { node: '^24.25.0 || >=26.14.0' } },
          },
        }),
      }),
    })
    assert.equal(code, 2)
    assert.equal(fs.readFileSync(pkgPath, 'utf8'), before, 'script must never modify package.json')
    assert.ok(logs.some((line) => line.startsWith('::warning ')))
    assert.match(fs.readFileSync(summaryPath, 'utf8'), /检测到变化/)
  })

  await withTempFixture(pkgObj, async ({ pkgPath, summaryPath }) => {
    const errs = []
    const code = await main({
      pkgPath,
      env: { GITHUB_STEP_SUMMARY: summaryPath },
      log: () => {},
      error: (msg) => errs.push(msg),
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
      }),
    })
    assert.equal(code, 1)
    assert.ok(errs.some((line) => line.includes('503')))
    assert.match(fs.readFileSync(summaryPath, 'utf8'), /检测执行失败/)
  })

  await withTempFixture(pkgObj, async ({ pkgPath, summaryPath }) => {
    const errs = []
    const code = await main({
      pkgPath,
      env: { GITHUB_STEP_SUMMARY: summaryPath },
      log: () => {},
      error: (msg) => errs.push(msg),
      fetchImpl: async () => {
        throw new Error('network down')
      },
    })
    assert.equal(code, 1)
    assert.ok(errs.some((line) => line.includes('network down')))
    assert.match(fs.readFileSync(summaryPath, 'utf8'), /检测执行失败/)
  })
})
