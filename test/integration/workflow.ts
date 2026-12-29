import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDocument } from 'yaml'

interface ValidationResult {
  errors: string[]
  doc?: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate the security and behavior invariants of the manual DSH integration
 * workflow. The raw-text checks also catch commented or unreachable release
 * commands, while the parsed checks cover triggers, permissions and topology.
 */
export function validateIntegrationWorkflowText(text: string): ValidationResult {
  const errors: string[] = []
  const document = parseDocument(text, { strict: true, uniqueKeys: true, prettyErrors: true })
  for (const error of document.errors) errors.push(`YAML: ${error.message}`)
  if (errors.length > 0) return { errors }

  let doc: unknown
  try {
    doc = document.toJS({ maxAliasCount: 100 })
  } catch (error) {
    errors.push(`YAML conversion failed: ${error instanceof Error ? error.message : String(error)}`)
    return { errors }
  }
  if (!isRecord(doc)) return { errors: ['workflow root must be a mapping'] }

  const on = doc.on
  if (!isRecord(on) || Object.keys(on).length !== 1 || !Object.hasOwn(on, 'workflow_dispatch')) {
    errors.push('workflow trigger must be workflow_dispatch only')
  } else {
    const dispatch = on.workflow_dispatch
    const inputs = isRecord(dispatch) ? dispatch.inputs : undefined
    const pluginSha = isRecord(inputs) ? inputs.plugin_sha : undefined
    if (!isRecord(pluginSha)) {
      errors.push('workflow_dispatch must declare the plugin_sha input')
    } else {
      if (pluginSha.required !== true) errors.push('plugin_sha input must be required')
      if (pluginSha.type !== 'string') errors.push('plugin_sha input must be a string')
      if (typeof pluginSha.default !== 'string' || !/^[0-9a-f]{40}$/.test(pluginSha.default)) {
        errors.push('plugin_sha input default must be a complete lowercase Git commit SHA')
      }
    }
  }

  const permissions = doc.permissions
  if (!isRecord(permissions) || Object.keys(permissions).length !== 1 || permissions.contents !== 'read') {
    errors.push('top-level permissions must grant only contents: read')
  }
  if (/\bid-token\s*:\s*write\b/i.test(text)) errors.push('workflow must not request id-token: write')
  if (/\b(?:npm\s+publish|git\s+push|gh\s+release|actions\/create-release|softprops\/action-gh-release)\b/i.test(text)) {
    errors.push('workflow must not publish, release or push')
  }
  if (/\bsecrets\./i.test(text)) errors.push('workflow must not consume repository secrets')
  if (/\bcontinue-on-error\s*:/i.test(text)) errors.push('workflow must not swallow failures with continue-on-error')
  if (/\buname\s+-m\b/.test(text)) errors.push('workflow must not use uname -m; use canonical Node.js environment-record.ts')

  const semverRe = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
  const docEnv = isRecord(doc.env) ? doc.env : {}
  for (const key of ['EXPECTED_VERSION', 'EXPECTED_DSH_VERSION'] as const) {
    const value = docEnv[key]
    if (typeof value !== 'string' || !semverRe.test(value)) {
      errors.push(`top-level env.${key} must be a semantic version string`)
    }
  }

  const jobs = doc.jobs
  if (!isRecord(jobs)) return { errors: [...errors, 'workflow jobs must be a mapping'] }
  const expectedJobs = ['infrastructure-test', 'package', 'integration', 'summary']
  for (const name of expectedJobs) {
    if (!isRecord(jobs[name])) errors.push(`required job is missing: ${name}`)
  }

  const needsOf = (job: Record<string, unknown>): string[] => {
    const value = job.needs
    if (typeof value === 'string') return [value]
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  }

  const effectiveEnvOf = (job: Record<string, unknown>, step: Record<string, unknown>): Record<string, unknown> => {
    const jobEnv = isRecord(job.env) ? job.env : {}
    const stepEnv = isRecord(step.env) ? step.env : {}
    return { ...docEnv, ...jobEnv, ...stepEnv }
  }

  const isNonEmptyEnvString = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''

  if (isRecord(jobs['infrastructure-test']) && needsOf(jobs['infrastructure-test']).length > 0) {
    errors.push('infrastructure-test must be the first job without needs')
  }
  if (isRecord(jobs.package) && !needsOf(jobs.package).includes('infrastructure-test')) {
    errors.push('package job must depend on infrastructure-test')
  }
  if (isRecord(jobs.integration) && !needsOf(jobs.integration).includes('package')) {
    errors.push('integration job must depend on package')
  }
  if (isRecord(jobs.summary)) {
    for (const name of ['infrastructure-test', 'package', 'integration']) {
      if (!needsOf(jobs.summary).includes(name)) errors.push(`summary job must depend on ${name}`)
    }
    if (!/\balways\s*\(\s*\)/.test(String(jobs.summary.if ?? ''))) errors.push('summary job must run with if: always()')
  }

  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job)) {
      errors.push(`job ${name} must be a mapping`)
      continue
    }
    if (typeof job['timeout-minutes'] !== 'number' || !Number.isFinite(job['timeout-minutes']) || job['timeout-minutes'] <= 0) {
      errors.push(`job ${name} must set a positive timeout-minutes`)
    }
    if (job.permissions !== undefined) {
      if (!isRecord(job.permissions) || Object.keys(job.permissions).length !== 1 || job.permissions.contents !== 'read') {
        errors.push(`job ${name} must not broaden permissions`)
      }
    }
    const steps = job.steps
    if (!Array.isArray(steps) || steps.length === 0) {
      errors.push(`job ${name} must have steps`)
      continue
    }
    for (const step of steps) {
      if (!isRecord(step)) continue
      if (typeof step.uses === 'string') {
        if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/.test(step.uses)) {
          errors.push(`action reference must be pinned to a full commit SHA: ${step.uses}`)
        }
        if (step.uses.startsWith('actions/checkout@')) {
          const withBlock = isRecord(step.with) ? step.with : {}
          if (withBlock['persist-credentials'] !== false) errors.push('every checkout must set persist-credentials: false')
        }
        if (step.uses.startsWith('actions/upload-artifact@')) {
          if (!/\balways\s*\(\s*\)/.test(String(step.if ?? ''))) errors.push('evidence uploads must run with if: always()')
          if (step.with === undefined || !isRecord(step.with) || step.with['retention-days'] !== 30) errors.push('evidence uploads must retain artifacts for 30 days')
          const uploadPath = isRecord(step.with) ? step.with.path : undefined
          if (typeof uploadPath !== 'string' || !/(?:-upload-staging|\/upload-staging)(?:\/)?$/.test(uploadPath)) {
            errors.push('every evidence upload must use an allowlisted upload-staging directory, not a raw evidence directory')
          }
          const uploadName = isRecord(step.with) ? step.with.name : undefined
          if (typeof uploadName !== 'string' || !uploadName.includes('github.run_id') || !uploadName.includes('github.run_attempt')) {
            errors.push('every evidence artifact name must bind github.run_id and github.run_attempt')
          }
        }
        if (step.uses.startsWith('actions/download-artifact@')) {
          const downloadWith = isRecord(step.with) ? step.with : {}
          if (typeof downloadWith.name !== 'string' || !downloadWith.name.includes('github.run_id') || !downloadWith.name.includes('github.run_attempt')) {
            errors.push('every artifact download must name one exact artifact bound to github.run_id and github.run_attempt')
          }
          if (downloadWith.pattern !== undefined) errors.push('artifact download must not use an ambiguous prefix pattern')
          if (typeof downloadWith.path !== 'string' || !(downloadWith.path.includes('/downloaded/') || downloadWith.path.endsWith('/candidate-package'))) {
            errors.push('artifact download must target an explicit per-artifact directory under the downloaded root')
          }
        }
      }
    }
  }

  const stagingExpectations: ReadonlyArray<{ jobName: string; kind: string }> = [
    { jobName: 'infrastructure-test', kind: 'infrastructure' },
    { jobName: 'package', kind: 'package' },
    { jobName: 'integration', kind: 'platform' },
    { jobName: 'summary', kind: 'summary' },
  ]
  for (const { jobName, kind } of stagingExpectations) {
    const job = jobs[jobName]
    if (!isRecord(job) || !Array.isArray(job.steps)) continue
    const steps = job.steps.filter(isRecord)
    const uploadPaths = steps
      .filter((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/upload-artifact@'))
      .map((step) => (isRecord(step.with) && typeof step.with.path === 'string' ? step.with.path : ''))
    const matching = steps.filter((step) => typeof step.run === 'string' && step.run.includes('prepare-upload.ts'))
    if (matching.length !== 1) {
      errors.push(`workflow job ${jobName} must have exactly one prepare-upload.ts staging step for kind ${kind}`)
      continue
    }
    const step = matching[0]
    if (!step) continue
    if (!/\balways\s*\(\s*\)/.test(String(step.if ?? ''))) {
      errors.push(`workflow job ${jobName} staging step for kind ${kind} must run with if: always()`)
    }
    if (step.run !== 'node test/integration/prepare-upload.ts') {
      errors.push(`workflow job ${jobName} staging step for kind ${kind} must use exact single-line Node invocation`)
    }
    if (step.shell !== undefined) {
      errors.push(`workflow job ${jobName} staging step for kind ${kind} must not override shell`)
    }
    const stepEnv = isRecord(step.env) ? step.env : {}
    if (stepEnv.ARTIFACT_KIND !== kind) {
      errors.push(`workflow job ${jobName} staging step must set ARTIFACT_KIND=${kind}`)
    }
    if (typeof stepEnv.EVIDENCE_DIR !== 'string' || !stepEnv.EVIDENCE_DIR.includes('${{ runner.temp }}')) {
      errors.push(`workflow job ${jobName} staging step must set EVIDENCE_DIR under runner.temp`)
    }
    if (typeof stepEnv.UPLOAD_STAGING_DIR !== 'string' || !/(?:-upload-staging|\/upload-staging)(?:\/)?$/.test(stepEnv.UPLOAD_STAGING_DIR)) {
      errors.push(`workflow job ${jobName} staging step must set UPLOAD_STAGING_DIR ending in -upload-staging`)
    } else if (uploadPaths.length > 0 && !uploadPaths.includes(stepEnv.UPLOAD_STAGING_DIR)) {
      errors.push(`workflow job ${jobName} upload-artifact path must match UPLOAD_STAGING_DIR`)
    }
    const effective = effectiveEnvOf(job, step)
    if (!isNonEmptyEnvString(effective.EXPECTED_VERSION)) {
      errors.push(`workflow job ${jobName} staging step must resolve a non-empty EXPECTED_VERSION`)
    }
    if (typeof stepEnv.EXPECTED_VERSION === 'string' && stepEnv.EXPECTED_VERSION.includes('env.EXPECTED_VERSION')) {
      errors.push(`workflow job ${jobName} staging step must not self-override EXPECTED_VERSION via env.EXPECTED_VERSION`)
    }
  }

  const infraJob = jobs['infrastructure-test']
  if (isRecord(infraJob) && Array.isArray(infraJob.steps)) {
    const envSteps = infraJob.steps.filter(isRecord).filter((step) => typeof step.run === 'string' && step.run.includes('environment-record.ts'))
    if (envSteps.length !== 1) {
      errors.push('infrastructure-test must record environment metadata via environment-record.ts')
    } else {
      const envStep = envSteps[0]
      if (envStep) {
        if (envStep.run !== 'node test/integration/environment-record.ts') {
          errors.push('environment-record step must use exact single-line Node invocation')
        }
        if (envStep.shell !== undefined) {
          errors.push('environment-record step must not override shell')
        }
        const envStepVars = isRecord(envStep.env) ? envStep.env : {}
        for (const requiredKey of ['EVIDENCE_DIR', 'PLUGIN_SHA', 'WORKFLOW_SHA', 'RUN_ID', 'RUN_ATTEMPT'] as const) {
          if (!isNonEmptyEnvString(envStepVars[requiredKey])) {
            errors.push(`environment-record step must set ${requiredKey}`)
          }
        }
        const effective = effectiveEnvOf(infraJob, envStep)
        for (const requiredKey of ['EXPECTED_VERSION', 'EXPECTED_DSH_VERSION'] as const) {
          if (!isNonEmptyEnvString(effective[requiredKey])) {
            errors.push(`environment-record step must resolve a non-empty ${requiredKey}`)
          }
        }
      }
    }
  }

  if (!text.includes('finalize-evidence.ts --kind infrastructure')) {
    errors.push('infrastructure evidence manifest must be finalized by finalize-evidence.ts')
  }
  if (!text.includes('PACKAGE_OUTPUT_CANDIDATE_SHA256: ${{ needs.package.outputs.candidate_sha256 }}')
    || !text.includes('PACKAGE_OUTPUT_SOURCE_SHA: ${{ needs.package.outputs.source_sha }}')) {
    errors.push('summary must receive trusted package job outputs for candidate_sha256 and source_sha')
  }

  const integration = jobs.integration
  if (isRecord(integration)) {
    const integrationSteps = Array.isArray(integration.steps) ? integration.steps.filter(isRecord) : []
    for (const step of integrationSteps) {
      if (typeof step.run !== 'string') continue
      if (typeof step.if === 'string' && step.if.includes('runner.os')) continue
      const label = typeof step.name === 'string' ? step.name : step.run
      if (/[\r\n]/.test(step.run)) errors.push(`shared integration step must be single-line: ${label}`)
      if (/(^|[^\\])\\\s*$/.test(step.run)) errors.push(`shared integration step must not use Bash line continuation: ${label}`)
      if (step.shell !== undefined) errors.push(`shared integration step must not override shell: ${label}`)
      if (/\$|%[A-Za-z_][A-Za-z0-9_]*%|&&|\|\||[;|`<>]/.test(step.run)) {
        errors.push(`shared integration step must not use shell-specific syntax: ${label}`)
      }
    }
    const strategy = integration.strategy
    const matrix = isRecord(strategy) ? strategy.matrix : undefined
    if (!isRecord(strategy) || strategy['fail-fast'] !== false) errors.push('integration matrix must set fail-fast: false')
    if (!isRecord(matrix)) {
      errors.push('integration job must declare a matrix')
    } else {
      const include = matrix.include
      if (!Array.isArray(include) || include.length !== 2) {
        errors.push('integration matrix must include exactly Windows and Linux entries')
      } else {
        const entries = include.filter(isRecord)
        if (!entries.some((item) => item.os === 'windows-latest' && item.platform === 'windows' && item.node === '24.x')) {
          errors.push('integration matrix must include windows-latest with platform windows and Node 24.x')
        }
        if (!entries.some((item) => item.os === 'ubuntu-latest' && item.platform === 'linux' && item.node === '24.x')) {
          errors.push('integration matrix must include ubuntu-latest with platform linux and Node 24.x')
        }
      }
    }
  }

  return errors.length > 0 ? { errors } : { errors, doc }
}

function main(): void {
  const file = process.argv[2]
  if (!file) {
    console.error('usage: node workflow.ts <workflow.yml>')
    process.exitCode = 2
    return
  }
  const result = validateIntegrationWorkflowText(fs.readFileSync(path.resolve(file), 'utf8'))
  if (result.errors.length > 0) {
    for (const error of result.errors) console.error('ERROR: ' + error)
    process.exitCode = 1
    return
  }
  console.log('workflow validation ok')
}

const entered = process.argv[1] ? path.resolve(process.argv[1]) : ''
if (entered === fileURLToPath(import.meta.url)) main()
