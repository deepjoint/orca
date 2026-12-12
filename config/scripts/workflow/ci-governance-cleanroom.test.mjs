import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows')
const ACTIONS_DIR = join(REPO_ROOT, '.github/actions')

const BANNED_UPSTREAM_WORKFLOWS = [
  'pullfrog.yml',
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

describe('CI supply-chain hardening & private repo quota governance', () => {
  it('removes upstream secret-exposure, release-publication, and cache-warmup cron workflows (A-06, A-09)', () => {
    const present = BANNED_UPSTREAM_WORKFLOWS.filter((file) =>
      existsSync(join(WORKFLOWS_DIR, file))
    )
    expect(present).toEqual([])
    expect(existsSync(join(ACTIONS_DIR, 'install-signpath-module'))).toBe(false)
    expect(existsSync(join(ACTIONS_DIR, 'wait-for-run-artifact'))).toBe(false)
  })

  it('forbids pull_request_target, schedule crons, and private upstream runner labels in all workflows (A-06, A-09)', () => {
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
      if (triggers.includes('schedule')) {
        violations.push(`${file}: retains scheduled cron trigger`)
      }
      if (/\b(?:blacksmith-[A-Za-z0-9_.-]+|xcode-\d+)\b/.test(raw)) {
        violations.push(`${file}: references unavailable upstream private runner`)
      }
    }
    expect(violations).toEqual([])
  })

  it('pins every external GitHub Action to an immutable 40-char commit SHA across workflows and composite actions (A-17)', () => {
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

  it('enforces explicit least-privilege top-level permissions: contents: read on every workflow (A-17, A-45)', () => {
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

  it('prevents dependency-security audits from silently succeeding on failure and eliminates unverified curl|sh (A-07, A-17)', () => {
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
  })

  it('wires push-gate into main push test workflows and restores Windows ASAR integrity (A-17, A-38)', () => {
    expect(existsSync(join(WORKFLOWS_DIR, 'push-gate.yml'))).toBe(true)
    expect(existsSync(join(REPO_ROOT, 'config/scripts/ci/push-gate/verify_pr_merge.py'))).toBe(true)
    for (const file of [
      'cloud-verify.yml',
      'dependency-security.yml',
      'mobile.yml',
      'rust-native.yml'
    ]) {
      const doc = parse(readFileSync(join(WORKFLOWS_DIR, file), 'utf8'))
      expect(doc.jobs?.['push-gate']?.uses, `${file} must call push-gate`).toBe(
        './.github/workflows/push-gate.yml'
      )
    }

    const electronBuilderConfig = readFileSync(
      join(REPO_ROOT, 'config/electron-builder.config.cjs'),
      'utf8'
    )
    expect(electronBuilderConfig).not.toContain('disableAsarIntegrity')
  })
})
