import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { IGNORED_DIRS, candidatesInWindow, captureBaseline, diffSnapshots, ignoredEntry, resolveInside } from '../src/ledger.js'

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-ledger-'))
  fs.mkdirSync(path.join(root, 'keep'), { recursive: true })
  fs.writeFileSync(path.join(root, 'keep', 'a.txt'), 'hello')
  fs.writeFileSync(path.join(root, 'root.md'), '# readme')
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true })
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'index.js'), 'module')
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main')
  return root
}

test('the walk records files and skips dependency and VCS directories', async () => {
  const root = tempWorkspace()
  const snapshot = await captureBaseline(root)
  const keys = Object.keys(snapshot.files).sort()
  assert.deepEqual(keys, ['keep/a.txt', 'root.md'])
  assert.equal(snapshot.truncated, false)
})

test('identity scans and ordinary scans round near-half-millisecond mtime identically', async (t) => {
  const root = tempWorkspace()
  const file = path.join(root, 'root.md')
  const lstat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const stat = lstat(target, options)
    if (target !== file) return stat
    if (options?.bigint) stat.mtimeNs = 1_798_416_000_000_499_850n
    else stat.mtimeMs = 1_798_416_000_000 + 0.49985
    return stat
  })
  const baseline = await captureBaseline(root)
  const identities = new Map()
  const scan = await captureBaseline(root, { identities })
  assert.deepEqual(diffSnapshots(baseline, scan).modified, [])
  assert.equal(scan.files['root.md'][1], 1_798_416_000_000)
  assert.equal(identities.get('root.md').mtimeNs, '1798416000000499850')
})

test('the diff reports what appeared, what changed, and what vanished', async () => {
  const root = tempWorkspace()
  const before = await captureBaseline(root)
  fs.writeFileSync(path.join(root, 'keep', 'b.txt'), 'new file')
  fs.writeFileSync(path.join(root, 'root.md'), '# readme, edited and longer')
  fs.unlinkSync(path.join(root, 'keep', 'a.txt'))
  const after = await captureBaseline(root)

  const diff = diffSnapshots(before, after)
  assert.deepEqual(diff.added.map((file) => file.path), ['keep/b.txt'])
  assert.deepEqual(diff.modified.map((file) => file.path), ['root.md'])
  assert.equal(diff.removed, 1)
})

test('the window helper selects by mtime, not by whether a snapshot saw the file', async () => {
  const root = tempWorkspace()
  const old = path.join(root, 'keep', 'a.txt')
  fs.utimesSync(old, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'))
  const snapshot = await captureBaseline(root)
  const midnight = Date.parse('2026-06-01T00:00:00Z')
  const picked = candidatesInWindow(snapshot, midnight, Number.POSITIVE_INFINITY)
  assert.deepEqual(picked.map((file) => file.path), ['root.md'], 'only the file touched after the start counts')
  assert.equal(candidatesInWindow(snapshot, midnight, Date.parse('2026-01-02T00:00:00Z')).length, 0, 'a window that ends before the write excludes it')
  const skipped = candidatesInWindow(snapshot, midnight, Number.POSITIVE_INFINITY, new Set(['root.md']))
  assert.equal(skipped.length, 0, 'entries the diff already reported are not repeated')
})

test('paths outside the workspace are refused', async () => {
  const root = tempWorkspace()
  assert.throws(() => resolveInside(root, '../escape.txt'), /leaves the workspace/)
  assert.throws(() => resolveInside(root, 'C:/Windows/win.ini'), /relative to the workspace/)
  assert.throws(() => resolveInside(root, ''), /relative to the workspace/)
  assert.equal(resolveInside(root, 'keep/a.txt'), path.join(root, 'keep', 'a.txt'))
})

test('a parent that is a link is refused', async (t) => {
  const root = tempWorkspace()
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-link-'))
  try {
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction')
  } catch (error) {
    t.skip('this account cannot create links: ' + String(error && error.message))
    return
  }
  assert.throws(() => resolveInside(root, 'linked/payload.txt'), /parent folder is a symbolic link|resolves outside the workspace/)

  // The walk must not follow it either, or a purge could list a foreign tree.
  fs.writeFileSync(path.join(outside, 'foreign.txt'), 'not mine')
  const snapshot = await captureBaseline(root)
  assert.equal(Object.keys(snapshot.files).some((key) => key.startsWith('linked/')), false)
})

test('P2-7: resolveInside rethrows non-ENOENT lstat errors', (t) => {
  const root = tempWorkspace()
  const lstat = fs.lstatSync
  t.mock.method(fs, 'lstatSync', (target, options) => {
    if (path.basename(target) === 'keep') {
      throw Object.assign(new Error('denied'), { code: 'EACCES' })
    }
    return lstat(target, options)
  })
  assert.throws(() => resolveInside(root, 'keep/a.txt'), /denied/)
})

test('issue #5: ignoredEntry matches built-in rules case-insensitively and allows .tmp/.temp', () => {
  for (const name of ['foo.swp', 'foo.SWP', 'foo.swo', 'foo.SwO']) {
    assert.equal(ignoredEntry(name, false), true, name + ' must remain ignored')
  }
  for (const name of ['foo.tmp', 'foo.TMP', 'foo.temp', 'foo.TeMp']) {
    assert.equal(ignoredEntry(name, false), false, name + ' must enter scanning')
  }
  for (const name of ['~$document.docx', '~$DOC.DOCX']) {
    assert.equal(ignoredEntry(name, false), true, name + ' must remain ignored')
  }
  for (const name of ['.DS_Store', '.ds_store', 'Thumbs.db', 'THUMBS.DB', 'desktop.ini', 'DESKTOP.INI']) {
    assert.equal(ignoredEntry(name, false), true, name + ' must be ignored case-insensitively')
  }
  for (const name of [
    'node_modules',
    'NODE_MODULES',
    '$RECYCLE.BIN',
    '$recycle.bin',
    'System Volume Information',
    'system volume information',
    '__pycache__',
    '__PYCACHE__',
  ]) {
    assert.equal(ignoredEntry(name, true), true, name + ' directory must be ignored case-insensitively')
  }
  assert.equal(IGNORED_DIRS.has('$RECYCLE.BIN'), true, 'exported IGNORED_DIRS preserves original casing')
  assert.equal(IGNORED_DIRS.has('System Volume Information'), true, 'exported IGNORED_DIRS preserves original casing')
})

test('issue #5: captureBaseline, diffSnapshots and candidatesInWindow handle temp files and case-insensitive ignores', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-ledger-issue5-'))
  const write = (relative, content) => {
    const target = path.join(root, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
    return target
  }

  // Distinct subdirectories/basenames prevent Windows NTFS from overwriting case variants.
  write('d1/a.swp', 'swap')
  write('d2/b.SWP', 'swap')
  write('d3/c.swo', 'swap')
  write('d4/d.SwO', 'swap')
  write('~$document.docx', 'lock')
  write('d1/Thumbs.db', 'thumbs')
  write('d2/THUMBS.DB', 'thumbs')
  write('d1/.DS_Store', 'ds')
  write('d2/.ds_store', 'ds')
  write('sub1/node_modules/a.tmp', 'dep-tmp')
  write('sub2/NODE_MODULES/b.temp', 'dep-temp')
  write('sub3/$recycle.bin/x.txt', 'bin')
  write('sub4/system volume information/y.txt', 'sys')

  write('existing.tmp', 'before')
  write('existing.temp', 'stay')
  write('SubDir/Draft.TMP', 'draft')
  write('Mixed/Note.TeMp', 'note')

  const before = await captureBaseline(root)
  assert.deepEqual(
    Object.keys(before.files).sort(),
    ['Mixed/Note.TeMp', 'SubDir/Draft.TMP', 'existing.temp', 'existing.tmp'],
  )

  write('existing.tmp', 'after-modified')
  write('added.TMP', 'new-tmp')
  write('nested/added.TeMp', 'new-temp')
  const after = await captureBaseline(root)
  const diff = diffSnapshots(before, after)
  assert.deepEqual(diff.added.map((file) => file.path), ['added.TMP', 'nested/added.TeMp'])
  assert.deepEqual(diff.modified.map((file) => file.path), ['existing.tmp'])

  const windowRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-tidy-ledger-window-'))
  const oldTmp = path.join(windowRoot, 'old.tmp')
  const oldTemp = path.join(windowRoot, 'old.temp')
  const freshTmp = path.join(windowRoot, 'fresh.TMP')
  fs.writeFileSync(oldTmp, 'old')
  fs.writeFileSync(oldTemp, 'old')
  fs.writeFileSync(freshTmp, 'fresh')
  const oldDate = new Date('2026-01-01T00:00:00Z')
  fs.utimesSync(oldTmp, oldDate, oldDate)
  fs.utimesSync(oldTemp, oldDate, oldDate)
  const sinceMs = Date.parse('2026-06-01T00:00:00Z')
  fs.utimesSync(freshTmp, new Date('2026-06-02T00:00:00Z'), new Date('2026-06-02T00:00:00Z'))

  const windowSnapshot = await captureBaseline(windowRoot)
  const picked = candidatesInWindow(windowSnapshot, sinceMs, Number.POSITIVE_INFINITY)
  assert.deepEqual(picked.map((file) => file.path), ['fresh.TMP'])
})
