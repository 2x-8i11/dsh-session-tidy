/**
 * Single authoritative catalog for infrastructure regression tests.
 *
 * This module is intentionally pure: it imports nothing and has no side
 * effects. Both the node:test runner and the workflow summary consume it, so
 * package/summary jobs do not need the integration tool dependencies.
 */

export interface InfraCaseDefinition {
  readonly id: string
  readonly name: string
  readonly scenarioGroup?: boolean
}

export interface InfraScenarioDefinition {
  readonly id: string
  readonly group: string
  readonly name: string
}

export const INFRA_CASES = [
  { id: 'T01', name: 'candidate commit SHA validator accepts only a full lowercase commit id' },
  { id: 'T02', name: 'invalid commit parameters and path inputs are rejected' },
  { id: 'T03', name: 'validator rejects the wrong plugin package name' },
  { id: 'T04', name: 'validator rejects a candidate version mismatch' },
  { id: 'T05', name: 'candidate validation reports a missing host entry' },
  { id: 'T06', name: 'candidate validation reports a missing client bundle' },
  { id: 'T07', name: 'candidate validation reports a missing cordis patch' },
  { id: 'T08', name: 'candidate validation rejects development files in the release package' },
  { id: 'T09', name: 'candidate SHA-256 verification succeeds for the correct digest' },
  { id: 'T10', name: 'candidate SHA-256 verification rejects a mismatch' },
  { id: 'T11', name: 'isolation guard rejects real DSH_HOME and non-temp roots' },
  { id: 'T12', name: 'subprocess abnormal exit fails with the real exit code' },
  { id: 'T13', name: 'startup timeout terminates and cleans up the spawned process' },
  { id: 'T14', name: 'HTTP 404, 500 and invalid JSON are never accepted as success' },
  { id: 'T15', name: 'HTTP HTML login page is never accepted as success' },
  { id: 'T16', name: 'HTTP authentication failures are reported explicitly' },
  { id: 'T17', name: 'browser plugin runtime exceptions are detected and unrelated warnings ignored' },
  { id: 'T18', name: 'a failed integration case still produces a results report' },
  { id: 'T19', name: 'summary fails when a required test result is missing' },
  { id: 'T20', name: 'summary fails when any platform case is FAIL, BLOCKED, SKIP or NOT_APPLICABLE' },
  { id: 'T21', name: 'summary fails when the two platform candidate hashes differ' },
  { id: 'T22', name: 'summary fails when the two platform DSH versions differ' },
  { id: 'T23', name: 'integration workflow is manual-only with minimal permissions and required matrix' },
  { id: 'T24', name: 'integration workflow forbids publication, unsafe refs and swallowed failures' },
  { id: 'T25', name: 'evidence sanitizer removes tokens, cookies and credentials' },
  { id: 'T26', name: 'process cleanup only terminates PIDs registered by its own instance' },
  { id: 'T27', name: 'summary provenance and evidence integrity reject cross-platform and incomplete artifacts', scenarioGroup: true },
  { id: 'T28', name: 'credential sanitization and upload allowlist protect unknown secrets and files', scenarioGroup: true },
  { id: 'T29', name: 'cold-start preconditions and cleanup failures block unsafe handoff', scenarioGroup: true },
  { id: 'T30', name: 'environment isolation and path safety reject custom-home overlap and links', scenarioGroup: true },
  { id: 'T31', name: 'delayed initialization logs and automatic sweep diagnostics are verified', scenarioGroup: true },
  { id: 'T32', name: 'infrastructure case catalog is the single source of truth and detects drift' },
  { id: 'T33', name: 'cross-platform Node upload entry and environment metadata remain compatible', scenarioGroup: true },
  { id: 'T34', name: 'structured JSON staging and nested credential redaction preserve evidence integrity', scenarioGroup: true },
  { id: 'T35', name: 'complete evidence pipeline accepts valid artifacts and rejects semantic corruption', scenarioGroup: true },
  { id: 'T36', name: 'test registration names come only from the shared catalog', scenarioGroup: true },
  { id: 'T37', name: 'infrastructure CLI tests isolate workflow inputs, output channels and portable evidence', scenarioGroup: true },
  { id: 'T38', name: 'DSH integration target version and compatibility evidence remain consistent', scenarioGroup: true },
] as const satisfies readonly InfraCaseDefinition[]

export const INFRA_SCENARIOS = [
  { id: 'S01', group: 'T27', name: 'Linux report carrying Windows environment evidence is rejected' },
  { id: 'S02', group: 'T27', name: 'Run ID mismatch across required evidence is rejected' },
  { id: 'S03', group: 'T27', name: 'artifact attempt and partial-rerun ambiguity are rejected' },
  { id: 'S04', group: 'T27', name: 'workflow, candidate source and candidate package SHA bindings are enforced' },
  { id: 'S05', group: 'T27', name: 'empty, disguised, truncated and malformed PNG screenshots are rejected' },
  { id: 'S06', group: 'T27', name: 'missing infrastructure raw logs and weak evidence-only reports are rejected' },
  { id: 'S07', group: 'T27', name: 'missing trusted package job outputs produce a failing summary' },
  { id: 'S08', group: 'T28', name: 'JSON Authorization values are fully redacted without secrets input' },
  { id: 'S09', group: 'T28', name: 'multi-field JSON and HTTP Cookie values are fully redacted' },
  { id: 'S10', group: 'T28', name: 'unknown credentials and non-allowlisted files are blocked from upload' },
  { id: 'S11', group: 'T29', name: 'first host process still alive blocks fixture mutation and cold start' },
  { id: 'S12', group: 'T29', name: 'first port still occupied blocks cold start without killing an unknown process' },
  { id: 'S13', group: 'T29', name: 'browser close failure keeps other cleanup running and reports failure' },
  { id: 'S14', group: 'T30', name: 'custom DSH_HOME equality and directory overlap are rejected' },
  { id: 'S15', group: 'T30', name: 'link escape, post-check target changes and F02 observable facts are enforced' },
  { id: 'S16', group: 'T31', name: 'full retention sweep protocol rejects abnormal and unavailable states' },
  { id: 'S17', group: 'T31', name: 'delayed host diagnostics remain in logs and block passing when abnormal' },
  { id: 'S18', group: 'T33', name: 'Windows/Linux shared upload steps run through a single-line Node.js entry' },
  { id: 'S19', group: 'T33', name: 'missing, invalid and conflicting environment/CLI inputs are rejected' },
  { id: 'S20', group: 'T33', name: 'generated environment metadata uses canonical Node architecture and passes real summary' },
  { id: 'S21', group: 'T33', name: 'invalid architecture and wrong platform are still rejected' },
  { id: 'S22', group: 'T34', name: 'real Windows results.json remains parseable after staging' },
  { id: 'S23', group: 'T34', name: 'real-shaped isolation-facts.json retains structure and boolean fields after staging' },
  { id: 'S24', group: 'T34', name: 'credentialKeysPassed true/false values and safe count types survive generation and staging' },
  { id: 'S25', group: 'T34', name: 'repeated structured and text sanitization remains valid and idempotent' },
  { id: 'S26', group: 'T34', name: 'nested Cookie and Set-Cookie values are fully redacted' },
  { id: 'S27', group: 'T34', name: 'nested Authorization, Proxy-Authorization and unknown credentials are fully redacted' },
  { id: 'S28', group: 'T34', name: 'invalid JSON and unsafe content are rejected from upload with safe diagnostics' },
  { id: 'S29', group: 'T35', name: 'valid raw-to-staging-to-summary-to-staging pipeline passes' },
  { id: 'S30', group: 'T35', name: 'staged semantic corruption is rejected even with regenerated manifests' },
  { id: 'S31', group: 'T36', name: 'registration sites no longer maintain a second test name' },
  { id: 'S32', group: 'T37', name: 'CI parent inputs cannot satisfy dependency-free CLI boundaries or overwrite evidence' },
  { id: 'S33', group: 'T37', name: 'fixture CLI processes preserve all parent Actions file command channels' },
  { id: 'S34', group: 'T37', name: 'test sources and workflow use portable evidence without personal historical paths' },
  { id: 'S35', group: 'T38', name: 'workflow, pinned dependency, lockfile and installed DSH match the integration target' },
  { id: 'S36', group: 'T38', name: 'rc.2 evidence passes staging and the real dual-platform summary' },
  { id: 'S37', group: 'T38', name: 'version drift is rejected even with consistent provenance and valid evidence manifests' },
  { id: 'S38', group: 'T38', name: 'rc.1 minimum compatibility and release isolation are preserved' },
] as const satisfies readonly InfraScenarioDefinition[]

export type InfraCaseId = typeof INFRA_CASES[number]['id']
export type InfraScenarioId = typeof INFRA_SCENARIOS[number]['id']

export const REQUIRED_INFRA_CASES: readonly InfraCaseId[] = INFRA_CASES.map((item) => item.id)
export const REQUIRED_SCENARIO_CASES: readonly InfraScenarioId[] = INFRA_SCENARIOS.map((item) => item.id)

function duplicateIds(items: readonly { id: string }[]): string[] {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const item of items) {
    if (seen.has(item.id)) duplicates.add(item.id)
    seen.add(item.id)
  }
  return [...duplicates].sort()
}

/** Validate the catalog itself; used by maintainability regression tests. */
export function validateInfraCatalog(
  cases: readonly InfraCaseDefinition[] = INFRA_CASES,
  scenarios: readonly InfraScenarioDefinition[] = INFRA_SCENARIOS,
): string[] {
  const failures: string[] = []
  for (const id of duplicateIds(cases)) failures.push(`duplicate infrastructure case id: ${id}`)
  for (const id of duplicateIds(scenarios)) failures.push(`duplicate scenario id: ${id}`)
  const caseIds = new Set(cases.map((item) => item.id))
  const scenarioIds = new Set(scenarios.map((item) => item.id))
  for (const item of cases) {
    if (!/^T\d{2,}$/.test(item.id)) failures.push(`invalid infrastructure case id: ${item.id}`)
    if (item.name.trim() === '') failures.push(`infrastructure case ${item.id} has an empty name`)
  }
  for (const item of scenarios) {
    if (!/^S\d{2,}$/.test(item.id)) failures.push(`invalid scenario id: ${item.id}`)
    if (item.name.trim() === '') failures.push(`scenario ${item.id} has an empty name`)
    if (!caseIds.has(item.group)) failures.push(`scenario ${item.id} references unknown group ${item.group}`)
  }
  const grouped = new Map<string, number>()
  for (const item of scenarios) grouped.set(item.group, (grouped.get(item.group) ?? 0) + 1)
  for (const item of cases) {
    if (item.scenarioGroup && !grouped.has(item.id)) failures.push(`scenario group ${item.id} declares no scenarios`)
    if (!item.scenarioGroup && grouped.has(item.id)) failures.push(`case ${item.id} is not declared as a scenario group`)
  }
  for (const id of scenarioIds) {
    if (!caseIds.has(id) && id.startsWith('T')) failures.push(`scenario id collides with case id: ${id}`)
  }
  return failures
}

/**
 * Build the runtime plan from declarations plus the implementation object.
 * Missing, duplicate or undeclared implementations are rejected before tests
 * are registered, so a declared case can never silently go unbound.
 */
export function buildInfraExecutionPlan<T>(
  definitions: readonly InfraCaseDefinition[],
  implementations: Readonly<Record<string, T>>,
): { plan: Array<{ definition: InfraCaseDefinition; implementation: T }>; failures: string[] } {
  const failures: string[] = []
  for (const id of duplicateIds(definitions)) failures.push(`duplicate infrastructure case definition: ${id}`)
  const declared = new Map<string, InfraCaseDefinition>()
  for (const definition of definitions) {
    if (!declared.has(definition.id)) declared.set(definition.id, definition)
  }
  const implementationIds = Object.keys(implementations)
  for (const id of duplicateIds(implementationIds.map((value) => ({ id: value })))) {
    failures.push(`duplicate infrastructure implementation: ${id}`)
  }
  for (const id of declared.keys()) {
    if (!Object.hasOwn(implementations, id)) failures.push(`declared infrastructure case has no implementation: ${id}`)
  }
  for (const id of implementationIds) {
    if (!declared.has(id)) failures.push(`registered infrastructure case is not declared: ${id}`)
  }
  const plan = [...declared.values()]
    .filter((definition) => Object.hasOwn(implementations, definition.id))
    .map((definition) => ({ definition, implementation: implementations[definition.id] as T }))
  return { plan, failures }
}

/** Verify executed results match the declared catalog exactly once each. */
export function validateExecutedResults(
  definitions: readonly InfraCaseDefinition[],
  results: readonly { id: string; status: string }[],
): string[] {
  const failures: string[] = []
  for (const id of duplicateIds(results)) failures.push(`duplicate executed infrastructure result: ${id}`)
  const declared = new Set(definitions.map((item) => item.id))
  const seen = new Set(results.map((item) => item.id))
  for (const id of declared) {
    if (!seen.has(id)) failures.push(`declared infrastructure case did not produce a result: ${id}`)
  }
  for (const id of seen) {
    if (!declared.has(id)) failures.push(`executed infrastructure case was not declared: ${id}`)
  }
  for (const item of results) {
    if (item.status !== 'PASS') failures.push(`infrastructure case ${item.id} is ${item.status}`)
  }
  return failures
}

export function validateScenarioResults(
  results: readonly { id: string; status: string }[],
  scenarios: readonly InfraScenarioDefinition[] = INFRA_SCENARIOS,
): string[] {
  const failures: string[] = []
  for (const id of duplicateIds(results)) failures.push(`duplicate scenario result: ${id}`)
  const declared = new Set(scenarios.map((item) => item.id))
  const seen = new Set(results.map((item) => item.id))
  for (const id of declared) {
    if (!seen.has(id)) failures.push(`declared scenario did not produce a result: ${id}`)
  }
  for (const id of seen) {
    if (!declared.has(id)) failures.push(`executed scenario was not declared: ${id}`)
  }
  for (const item of results) {
    if (item.status !== 'PASS') failures.push(`scenario ${item.id} is ${item.status}`)
  }
  return failures
}
