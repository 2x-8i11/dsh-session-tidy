import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const root = path.resolve(import.meta.dirname, '..')
const config = 'tsconfig.typecheck.json'
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8')
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json')).packages
const tsDir = path.join(root, 'node_modules/typescript')
const manifest = path.join(tsDir, 'package.json')
const ts = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')) : null
const cli = ts?.bin?.tsc && path.resolve(tsDir, ts.bin.tsc)
const installed = Boolean(cli && fs.existsSync(cli))
const configured = fs.existsSync(path.join(root, config))
const prerequisites = { skip: installed && configured ? false : 'Requires local tsc and tsconfig.typecheck.json (TS01/TS03)' }

function compile(cwd: string, ...flags: string[]) {
  const result = spawnSync(process.execPath, [cli, '--project', config, '--pretty', 'false', ...flags], {
    cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error) throw result.error
  assert.equal(result.signal, null)
  assert.notEqual(result.status, null)
  return { status: result.status, output: (result.stdout + result.stderr).replaceAll('\\', '/') }
}

test('TS01 project-local compiler matches the locked development dependency', () => {
  assert.ok(pkg.devDependencies?.typescript, 'missing typescript devDependency')
  assert.equal(lock[''].devDependencies.typescript, pkg.devDependencies.typescript)
  assert.ok(installed, 'local TypeScript CLI is missing')
  assert.equal(ts.version, lock['node_modules/typescript'].version)
})

test('TS02 typecheck runs the dedicated config via local tsc', () => {
  assert.match(pkg.scripts.typecheck ?? '', /^tsc\s+(?:--project|-p)\s+(?:\.\/)?tsconfig\.typecheck\.json(?:\s+--noEmit)?$/)
})

test('TS03 strict client config resolves without changing the JS build', () => {
  assert.ok(configured, 'missing ' + config)
  assert.ok(installed, 'local TypeScript CLI is missing')
  const { status, output } = compile(root, '--showConfig')
  assert.equal(status, 0, output)
  const opts = JSON.parse(output).compilerOptions
  for (const key of ['strict', 'noEmit', 'allowJs', 'isolatedModules', 'allowImportingTsExtensions',
    'verbatimModuleSyntax', 'forceConsistentCasingInFileNames', 'noFallthroughCasesInSwitch']) {
    assert.equal(opts[key], true, key)
  }
  for (const key of ['checkJs', 'skipLibCheck', 'incremental', 'composite', 'noCheck']) {
    assert.notEqual(opts[key], true, key)
  }
  assert.equal(opts.target.toLowerCase(), 'es2022')
  assert.equal(opts.module.toLowerCase(), 'esnext')
  assert.equal(opts.moduleResolution.toLowerCase(), 'bundler')
  assert.deepEqual(opts.types, [])
  for (const lib of ['es2022', 'dom']) assert.ok(opts.lib.map((s: string) => s.toLowerCase()).includes(lib), lib)
})

test('TS04 both existing TS modules are checked successfully', prerequisites, () => {
  // Protect real sources even if a future edit accidentally removes noEmit.
  // TS03 and the isolated fixture runs exercise the unmodified config.
  const { status, output } = compile(root, '--noEmit', '--listFiles')
  assert.equal(status, 0, output.slice(0, 2000))
  for (const name of ['restoreSelection', 'restoreTooltip']) {
    assert.ok(output.split(/\r?\n/).some(line => line.endsWith('/src/client/panel/' + name + '.ts')), name)
  }
})

const errors = [
  ['TS07', 'assignment', 'export const value: number = "text"', 2322],
  ['TS08', 'requiredField', 'interface Row { id: string; size: number }\nexport const row: Row = { id: "x" }', 2741],
  ['TS09', 'implicitAny', 'export function identity(value) { return value }', 7006],
  ['TS10', 'nullable', 'export function size(value: string | null) { return value.length }', 18047],
  ['TS11', 'argument', 'function take(n: number) {}\ntake("x")', 2345],
  ['TS12', 'missingModule', 'export { missing } from "./missing-module.ts"', 2307],
] as const

const digest = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex')

// Batch the negative cases, but require the intended diagnostic in each file.
// The valid run comes first so a failed compilation cannot mask emitted output.
function runFixtures() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-typecheck-'))
  try {
    const client = path.join(dir, 'src/client/nested')
    fs.mkdirSync(client, { recursive: true })
    fs.mkdirSync(path.join(dir, 'dist'))
    const bundle = path.join(dir, 'dist/client.js')
    fs.copyFileSync(path.join(root, config), path.join(dir, config))
    fs.copyFileSync(path.join(root, 'dist/client.js'), bundle)
    fs.copyFileSync(path.join(root, 'src/diagnostics.js'), path.join(dir, 'src/diagnostics.js'))
    const put = (file: string, content: string) => fs.writeFileSync(path.join(client, file), content)
    put('newModule.ts', 'export const bytes: number = new TextEncoder().encode("中文").length')
    put('interop.ts', 'import { displayRelativePath } from "../../diagnostics.js"\nexport const shown: string | null = displayRelativePath("ok.txt")')
    put('legacy.js', '/** @type {number} */\nexport const legacy = "deliberately not a number"')
    put('consumer.ts', 'import { legacy } from "./legacy.js"\nexport const count: number = legacy')
    const before = digest(bundle)
    const valid = compile(dir, '--listFiles')
    for (const [, name, code] of errors) put(name + '.ts', code)
    const invalid = compile(dir)
    const files = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })
    return { valid, invalid, files, before, after: digest(bundle) }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

let cached: ReturnType<typeof runFixtures> | undefined
const fixture = () => cached ??= runFixtures()

test('TS05 newly added nested TS modules are automatically included', prerequisites, () => {
  assert.match(fixture().valid.output, /\/src\/client\/nested\/newModule\.ts\b/)
})
test('TS06 valid client code including DOM types compiles', prerequisites, () => {
  const { valid } = fixture()
  assert.equal(valid.status, 0, valid.output.slice(0, 1500))
})
for (const [id, name, , code] of errors) {
  test(id + ' rejects ' + name + ' with TS' + code, prerequisites, () => {
    const { invalid } = fixture()
    assert.notEqual(invalid.status, 0)
    assert.ok(invalid.output.split(/\r?\n/).some(line => line.includes(name + '.ts(') && line.includes('TS' + code + ':')), invalid.output)
  })
}
test('TS13 TS can import the existing JS diagnostics module', prerequisites, () => {
  const { valid } = fixture()
  assert.equal(valid.status, 0, valid.output.slice(0, 1500))
  assert.match(valid.output, /\/src\/diagnostics\.js\b/)
  assert.match(valid.output, /\/nested\/interop\.ts\b/)
})
test('TS14 imported legacy JS is not subject to strict JS checking', prerequisites, () => {
  const { valid } = fixture()
  assert.equal(valid.status, 0, valid.output.slice(0, 1500))
  assert.match(valid.output, /\/nested\/legacy\.js\b/)
})
test('TS15 no new JS files are emitted', prerequisites, () => {
  assert.deepEqual(fixture().files.filter(f => f.endsWith('.js')).map(f => path.basename(f)).sort(),
    ['client.js', 'diagnostics.js', 'legacy.js'])
})
test('TS16 no declarations are emitted', prerequisites, () => {
  assert.deepEqual(fixture().files.filter(f => f.endsWith('.d.ts')), [])
})
test('TS17 no build info cache is emitted', prerequisites, () => {
  assert.deepEqual(fixture().files.filter(f => f.endsWith('.tsbuildinfo')), [])
})
test('TS18 type checking leaves the client bundle unchanged', prerequisites, () => {
  const { before, after } = fixture()
  assert.equal(after, before)
  assert.equal(digest(path.join(root, 'dist/client.js')), before)
})

test('TS19 TypeScript stays development-only', () => {
  for (const key of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(pkg[key]?.typescript, undefined, key)
  }
  assert.equal(lock['node_modules/typescript']?.dev, true, 'expected dev-only lock entry')
})

// Check the existing single-job workflows without executing publication.
for (const [id, name] of [['TS20', 'ci'], ['TS21', 'publish']]) {
  test(id + ' ' + name + ' gates verification on typecheck after npm ci', () => {
    const steps = read('.github/workflows/' + name + '.yml').split(/^      - /m).slice(1)
    const index = (cmd: string) => steps.findIndex(step => step.split(/\r?\n/).some(line => line.trim() === 'run: ' + cmd))
    const ci = index('npm ci')
    const gate = index('npm run typecheck')
    assert.ok(ci >= 0 && gate > ci, 'expected a dedicated typecheck step after npm ci')
    assert.doesNotMatch(steps[gate], /^\s*(?:continue-on-error|if):/m)
    for (const cmd of ['npm run check', 'npm run build:check', 'npm test']) {
      assert.ok(index(cmd) > gate, 'typecheck must precede ' + cmd)
    }
    if (name === 'publish') assert.ok(steps.findIndex(step => step.includes("['stage', 'publish',")) > gate)
  })
}

const publishChecks: ReadonlyArray<{ name: string; check: (raw: string, code: string, steps: string[]) => void }> = [
  {
    name: 'staged-publish-command',
    check: (_raw, _code, steps) => {
      const stageIdx = steps.findIndex(step => step.includes("['stage', 'publish', '--provenance', '--access', 'public']"))
      assert.equal(stageIdx, steps.length - 1, 'stage publish must be the final step')
      for (const cmd of ['npm ci', 'npm run typecheck', 'npm run check', 'npm run build:check', 'npm test']) {
        const idx = steps.findIndex(step => step.split(/\r?\n/).some(line => line.trim() === 'run: ' + cmd))
        assert.ok(idx >= 0 && stageIdx > idx, 'stage publish must follow ' + cmd)
      }
      const cleanIdx = steps.findIndex(step => step.includes('Ensure working tree is clean'))
      assert.ok(cleanIdx >= 0 && stageIdx > cleanIdx, 'stage publish must follow clean working tree check')
    },
  },
  {
    name: 'no-direct-publish-or-auto-approve',
    check: (_raw, code) => {
      assert.doesNotMatch(code, /\['publish',/)
      assert.doesNotMatch(code, /\bnpm\s+publish\b/)
      assert.doesNotMatch(code, /\bnpm\s+stage\s+approve\b/)
      assert.doesNotMatch(code, /'approve'/)
      assert.doesNotMatch(code, /stage approve/)
    },
  },
  {
    name: 'oidc-trusted-publishing-only',
    check: (_raw, code) => {
      assert.match(code, /^\s+id-token:\s*write$/m)
      assert.match(code, /^\s+name:\s*npm-publish$/m)
      assert.doesNotMatch(code, /\bNPM_TOKEN\b/)
      assert.doesNotMatch(code, /\bNODE_AUTH_TOKEN\b/)
      assert.doesNotMatch(code, /\bregistry-url:/)
    },
  },
  {
    name: 'prerelease-tag-and-staged-wording',
    check: (raw, _code, steps) => {
      const stageStep = steps[steps.length - 1]
      assert.match(stageStep, /IS_PRERELEASE.*includes\('-'\)/)
      assert.match(stageStep, /args\.push\('--tag',\s*'next'\)/)
      assert.doesNotMatch(raw, /^name:\s*Publish to npm$/m)
      assert.doesNotMatch(raw, /^\s+name:\s*Verify and publish$/m)
      assert.doesNotMatch(raw, /^\s+- name:\s*Publish to npm$/m)
      assert.match(stageStep, /NOT publicly published yet/)
      assert.match(stageStep, /manual npm approval/)
    },
  },
]

for (const { name, check } of publishChecks) {
  test('publish.yml ' + name, () => {
    const raw = read('.github/workflows/publish.yml')
    const code = raw.split(/\r?\n/).filter(line => !line.trim().startsWith('#')).join('\n')
    const steps = raw.split(/^      - /m).slice(1)
    check(raw, code, steps)
  })
}

test('TS22 npm test keeps the existing suites and runs the typecheck regression suite', () => {
  const commands = pkg.scripts.test.split(/\s*&&\s*/)
  for (const file of ['ledger', 'trash', 'preferences', 'analyze', 'plugin', 'client', 'check-dsh-node-engine']) {
    assert.ok(commands.includes('node test/' + file + '.test.js'), file)
  }
  assert.ok(commands.includes('node test/typecheck.test.ts'), 'missing typecheck regression suite')
  for (const key of ['build', 'build:check', 'check']) assert.ok(pkg.scripts[key], key)
})
