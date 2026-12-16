import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows')
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions')

const BANNED_WORKFLOWS = [
  'pullfrog.yml',
  'push-gate.yml',
  'hourly-mac-build.yml',
  'adhoc-mac-build.yml',
  'dev-channel-linux-build.yml',
  'dev-channel-linux-publish.yml',
  'dev-channel-win-build.yml',
  'dev-channel-win-publish.yml',
  'release-cut.yml',
  'release-mac-build.yml',
  'release-javascript.yml',
  'release-mirror-r2.yml',
  'release-policy.yml',
  'homebrew-bump.yml',
  'windows-signing-rehearsal.yml',
  'agent-state-rules-publish.yml',
  'mobile-android-release.yml',
  'mobile-ios-release.yml',
  'readme-downloads-badge.yml',
  'ci-cache-warmup.yml',
  'ci-cache-warmup-platforms.yml',
  'ci-cache-warmup-platform-jobs.yml',
  'ci-xterm-cache.yml',
  'ci-branch-cache-sweep.yml',
  'ci-runner-demand.yml',
  'bot-app-catalog-smoke.yml',
  'node-next-compat.yml',
  'computer-task-benchmark.yml'
]

const ALLOWED_WEEKLY_SECURITY_SCHEDULES = new Set(['codeql.yml', 'scorecard.yml'])
const ALLOWED_JOB_WRITE_PERMISSIONS = new Map([
  ['codeql.yml:analyze', new Set(['security-events'])],
  ['scorecard.yml:analysis', new Set(['security-events', 'id-token'])],
  ['issue-os-labeler.yaml:apply-os-label', new Set(['issues'])],
  ['mobile-android-dependency-submission.yml:submit-gradle-dependencies', new Set(['contents'])]
])

function listWorkflowFiles() {
  return readdirSync(WORKFLOWS_DIR)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
}

function listActionFiles() {
  return readdirSync(ACTIONS_DIR)
    .sort()
    .flatMap((dir) =>
      ['action.yml', 'action.yaml']
        .map((file) => ({
          name: `actions/${dir}/${file}`,
          path: join(ACTIONS_DIR, dir, file)
        }))
        .filter((entry) => existsSync(entry.path))
    )
}

function collectExternalUses(doc) {
  const refs = []
  for (const job of Object.values(doc.jobs ?? {})) {
    if (typeof job?.uses === 'string' && !job.uses.startsWith('./')) {
      refs.push(job.uses)
    }
    for (const step of job?.steps ?? []) {
      if (typeof step?.uses === 'string' && !step.uses.startsWith('./')) {
        refs.push(step.uses)
      }
    }
  }
  for (const step of doc.runs?.steps ?? []) {
    if (typeof step?.uses === 'string' && !step.uses.startsWith('./')) {
      refs.push(step.uses)
    }
  }
  return refs
}

function collectStepRuns(doc) {
  const runs = []
  for (const job of Object.values(doc.jobs ?? {})) {
    for (const step of job?.steps ?? []) {
      if (typeof step?.run === 'string') {
        runs.push(step.run)
      }
    }
  }
  for (const step of doc.runs?.steps ?? []) {
    if (typeof step?.run === 'string') {
      runs.push(step.run)
    }
  }
  return runs
}

describe('CI supply-chain hardening & public cleanroom repo governance', () => {
  it('removes upstream secret-exposure, release-publication, cache-warmup, and private-only skip-gate workflows', () => {
    const present = BANNED_WORKFLOWS.filter((file) => existsSync(join(WORKFLOWS_DIR, file)))
    expect(present).toEqual([])
    expect(existsSync(join(ACTIONS_DIR, 'install-signpath-module'))).toBe(false)
    expect(existsSync(join(ACTIONS_DIR, 'wait-for-run-artifact'))).toBe(false)
  })

  it('ships public-repo security and hygiene workflows with ready_for_review triggers and prominent upstream attribution', () => {
    for (const requiredWorkflow of [
      'codeql.yml',
      'scorecard.yml',
      'secret-scan.yml',
      'hygiene-limits.yml'
    ]) {
      expect(existsSync(join(WORKFLOWS_DIR, requiredWorkflow)), requiredWorkflow).toBe(true)
    }
    for (const prGateWorkflow of ['codeql.yml', 'secret-scan.yml', 'hygiene-limits.yml']) {
      const doc = parse(readFileSync(join(WORKFLOWS_DIR, prGateWorkflow), 'utf8'))
      expect(doc.on?.pull_request?.types, `${prGateWorkflow} pull_request.types`).toContain(
        'ready_for_review'
      )
    }
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    expect(readme).toContain('Upstream Attribution & Cleanroom Derivative Notice')
    expect(readme).toContain('https://github.com/stablyai/orca')
    expect(readme).toContain('Copyright (c) 2026 Lovecast Inc.')
    expect(readme).toContain('com.deepjoint.orca')
    expect(readme).not.toContain('com.deepjoint.orca.desktop')
  })

  it('forbids pull_request_target, non-security schedule crons, and unavailable upstream private runners', () => {
    const violations = []
    for (const file of listWorkflowFiles()) {
      const doc = parse(readFileSync(join(WORKFLOWS_DIR, file), 'utf8'))
      const triggers =
        typeof doc.on === 'string'
          ? [doc.on]
          : Array.isArray(doc.on)
            ? doc.on
            : Object.keys(doc.on ?? {})
      if (triggers.includes('pull_request_target')) {
        violations.push(`${file}: uses dangerous pull_request_target`)
      }
      if (triggers.includes('schedule') && !ALLOWED_WEEKLY_SECURITY_SCHEDULES.has(file)) {
        violations.push(`${file}: retains scheduled cron trigger outside weekly security scans`)
      }
      for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
        const runsOnText = JSON.stringify(job?.['runs-on'] ?? '')
        if (/\b(?:blacksmith-[A-Za-z0-9_.-]+|xcode-\d+)\b/.test(runsOnText)) {
          violations.push(`${file}:${jobName}: references unavailable upstream private runner`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('pins every external GitHub Action to an immutable 40-char commit SHA across workflows and composite actions', () => {
    const unpinned = []
    const immutableActionPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/
    for (const file of listWorkflowFiles()) {
      const doc = parse(readFileSync(join(WORKFLOWS_DIR, file), 'utf8'))
      for (const ref of collectExternalUses(doc)) {
        if (!immutableActionPattern.test(ref)) {
          unpinned.push(`.github/workflows/${file}: ${ref}`)
        }
      }
    }
    for (const action of listActionFiles()) {
      const doc = parse(readFileSync(action.path, 'utf8'))
      for (const ref of collectExternalUses(doc)) {
        if (!immutableActionPattern.test(ref)) {
          unpinned.push(`.github/${action.name}: ${ref}`)
        }
      }
    }
    expect(unpinned).toEqual([])
  })

  it('enforces explicit least-privilege top-level and job-level permissions on every workflow', () => {
    const badPermissions = []
    for (const file of listWorkflowFiles()) {
      const doc = parse(readFileSync(join(WORKFLOWS_DIR, file), 'utf8'))
      if (!doc.permissions || typeof doc.permissions !== 'object') {
        badPermissions.push(`${file}: missing top-level permissions`)
        continue
      }
      const entries = Object.entries(doc.permissions)
      if (entries.length !== 1 || entries[0][0] !== 'contents' || entries[0][1] !== 'read') {
        badPermissions.push(
          `${file}: expected top-level { contents: read }, got ${JSON.stringify(doc.permissions)}`
        )
      }
      for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
        if (!job?.permissions) {
          continue
        }
        if (typeof job.permissions !== 'object') {
          badPermissions.push(`${file}:${jobName}: non-object job permissions ${job.permissions}`)
          continue
        }
        const allowedWrites = ALLOWED_JOB_WRITE_PERMISSIONS.get(`${file}:${jobName}`) ?? new Set()
        for (const [scope, level] of Object.entries(job.permissions)) {
          if (level !== 'read' && level !== 'none' && !allowedWrites.has(scope)) {
            badPermissions.push(`${file}:${jobName}: unauthorized ${scope}: ${level}`)
          }
        }
      }
    }
    expect(badPermissions).toEqual([])
  })

  it('enforces dependency-security failures, eliminates curl|sh across workflows and actions, groups Dependabot Actions, and keeps Windows ASAR integrity', () => {
    const depSec = parse(readFileSync(join(WORKFLOWS_DIR, 'dependency-security.yml'), 'utf8'))
    for (const lane of ['javascript', 'rust']) {
      const steps = depSec.jobs?.[lane]?.steps ?? []
      const auditStep = steps.find((step) => step?.id === 'audit')
      const enforceStep = steps.find(
        (step) =>
          step?.['continue-on-error'] !== true &&
          typeof step?.if === 'string' &&
          step.if.includes("steps.audit.outcome != 'success'") &&
          typeof step?.run === 'string' &&
          step.run.includes('exit 1')
      )
      const failsClosed = auditStep?.['continue-on-error'] !== true || Boolean(enforceStep)
      expect(failsClosed, `missing audit failure enforcement in ${lane}`).toBe(true)
    }

    const pipeToShell = []
    const pipeRegex = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b/
    for (const file of listWorkflowFiles()) {
      const doc = parse(readFileSync(join(WORKFLOWS_DIR, file), 'utf8'))
      if (collectStepRuns(doc).some((script) => pipeRegex.test(script))) {
        pipeToShell.push(`.github/workflows/${file}`)
      }
    }
    for (const action of listActionFiles()) {
      const doc = parse(readFileSync(action.path, 'utf8'))
      if (collectStepRuns(doc).some((script) => pipeRegex.test(script))) {
        pipeToShell.push(`.github/${action.name}`)
      }
    }
    expect(pipeToShell).toEqual([])

    const dependabot = parse(readFileSync(join(REPO_ROOT, '.github/dependabot.yml'), 'utf8'))
    const ghActionsRule = dependabot.updates?.find(
      (entry) => entry['package-ecosystem'] === 'github-actions'
    )
    expect(ghActionsRule?.['open-pull-requests-limit']).toBe(1)
    expect(ghActionsRule?.directories).toEqual(['/', '/.github/actions/*'])
    expect(ghActionsRule?.groups?.['github-actions']?.patterns).toEqual(['*'])

    const electronBuilderConfig = readFileSync(
      join(REPO_ROOT, 'config/electron-builder.config.cjs'),
      'utf8'
    )
    expect(electronBuilderConfig).not.toContain('disableAsarIntegrity')
  })
})
