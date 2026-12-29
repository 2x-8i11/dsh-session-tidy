import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { verifyEvidenceManifest, writeEvidenceManifest } from './evidence.ts'
import { REQUIRED_INFRASTRUCTURE_EVIDENCE } from './summarize.ts'

function main(): void {
  const args = new Map<string, string>()
  for (let index = 2; index < process.argv.length; index += 1) {
    const key = process.argv[index]
    if (!key?.startsWith('--')) continue
    const value = process.argv[index + 1]
    if (value === undefined || value.startsWith('--')) throw new Error(`missing value for ${key}`)
    args.set(key.slice(2), value)
    index += 1
  }
  const directory = args.get('dir')
  const kind = args.get('kind')
  if (!directory || kind !== 'infrastructure') {
    throw new Error('usage: finalize-evidence.ts --kind infrastructure --dir <evidence-dir>')
  }
  const target = path.resolve(directory)
  writeEvidenceManifest(target)
  const errors = verifyEvidenceManifest(target, REQUIRED_INFRASTRUCTURE_EVIDENCE)
  if (errors.length > 0) {
    for (const error of errors) console.error('ERROR: ' + error)
    process.exitCode = 1
    return
  }
  console.log('infrastructure evidence manifest finalized')
}

const entered = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entered === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    process.exitCode = 1
  }
}
