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

function listWorkflowFiles() {
  return readdirSync(WORKFLOWS_DIR)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
}

function listActionFiles() {
  return readdirSync(ACTIONS_DIR)
    .sort()
    .map((dir) => ({
      name: `actions/${dir}/action.yml`,
      path: join(ACTIONS_DIR, dir, 'action.yml')
    }))
    .filter((entry) => existsSync(entry.path))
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

describe('CI supply-chain hardening & public cleanroom repo governance', () => {
  it('removes upstream secret-exposure, release-publication, cache-warmup, and private-only skip-gate workflows', () => {
    const present = BANNED_WORKFLOWS.filter((file) => existsSync(join(WORKFLOWS_DIR, file)))
    expect(present).toEqual([])
    expect(existsSync(join(ACTIONS_DIR, 'install-signpath-module'))).toBe(false)
    expect(existsSync(join(ACTIONS_DIR, 'wait-for-run-artifact'))).toBe(false)
  })

  it('ships public-repo security and hygiene workflows and prominent upstream attribution', () => {
    for (const requiredWorkflow of [
      'codeql.yml',
      'scorecard.yml',
      'secret-scan.yml',
      'hygiene-limits.yml'
    ]) {
      expect(existsSync(join(WORKFLOWS_DIR, requiredWorkflow)), requiredWorkflow).toBe(true)
    }
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
    expect(readme).toContain('Upstream Attribution & Cleanroom Derivative Notice')
    expect(readme).toContain('https://github.com/stablyai/orca')
    expect(readme).toContain('Copyright (c) 2026 Lovecast Inc.')
  })

  it('forbids pull_request_target, non-security schedule crons, and unavailable upstream private runners', () => {
    const violations = []
    for (const file of listWorkflowFiles()) {
      const raw = readFileSync(join(WORKFLOWS_DIR, file), 'utf8')
      const doc = parse(raw)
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
      if (/\b(?:blacksmith-[A-Za-z0-9_.-]+|xcode-\d+)\b/.test(raw)) {
        violations.push(`${file}: references unavailable upstream private runner`)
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

  it('enforces explicit least-privilege top-level permissions: contents: read on every workflow', () => {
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
    }
    expect(badPermissions).toEqual([])
  })

  it('enforces dependency-security failures, eliminates curl|sh, groups Dependabot Actions, and keeps Windows ASAR integrity', () => {
    const depSec = parse(readFileSync(join(WORKFLOWS_DIR, 'dependency-security.yml'), 'utf8'))
    for (const lane of ['javascript', 'rust']) {
      const steps = depSec.jobs?.[lane]?.steps ?? []
      const enforceStep = steps.find(
        (step) =>
          typeof step?.if === 'string' &&
          step.if.includes("steps.audit.outcome != 'success'") &&
          typeof step?.run === 'string' &&
          step.run.includes('exit 1')
      )
      expect(enforceStep, `missing audit failure enforcement in ${lane}`).toBeDefined()
    }

    const pipeToShell = []
    for (const file of listWorkflowFiles()) {
      const raw = readFileSync(join(WORKFLOWS_DIR, file), 'utf8')
      if (/\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba)?sh\b/.test(raw)) {
        pipeToShell.push(file)
      }
    }
    expect(pipeToShell).toEqual([])

    const dependabot = parse(readFileSync(join(REPO_ROOT, '.github/dependabot.yml'), 'utf8'))
    const ghActionsRule = dependabot.updates?.find(
      (entry) => entry['package-ecosystem'] === 'github-actions'
    )
    expect(ghActionsRule?.['open-pull-requests-limit']).toBe(1)
    expect(ghActionsRule?.groups?.['github-actions']?.patterns).toEqual(['*'])

    const electronBuilderConfig = readFileSync(
      join(REPO_ROOT, 'config/electron-builder.config.cjs'),
      'utf8'
    )
    expect(electronBuilderConfig).not.toContain('disableAsarIntegrity')
  })
})
