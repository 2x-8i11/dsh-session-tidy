import { assertCommitSha } from './environment.ts'

try {
  const value = assertCommitSha(process.env.PLUGIN_SHA, 'workflow_dispatch plugin_sha')
  console.log('plugin_sha validated: ' + value)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
