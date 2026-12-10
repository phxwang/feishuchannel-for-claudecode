/** codex/exec through the full task service: prepare → start → result → close. */
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { ManualClock } from '../time'
import { fire } from '../core/timers'
import { authorization, ended, makeHarness, prepareArgs, tempRoot, waitPhase, type Harness } from '../test-helpers'
import { CodexExecBackend } from './codex-exec'
import { installFakeCodex } from './codex-exec-fixture'

const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }

const READ_ONLY_FAKE = { webSearch: false, sandbox: 'read-only', hostUserTools: false, outputSchema: true, reportsEffectiveModel: false } as const

let h: Harness | undefined
afterEach(() => { h?.service.stop(); h = undefined })

function execHarness(scenario: string, clock?: ManualClock, opts: { workspace?: boolean } = {}) {
  const dir = tempRoot()
  const fake = installFakeCodex(dir, scenario)
  const workspaceRoot = opts.workspace ? join(dir, 'codex-workspace') : undefined
  const backend = new CodexExecBackend({ bin: fake.bin, codexHome: fake.codexHome, search: true, ignoreUserConfig: true, workspaceRoot, pollMs: 20 })
  h = makeHarness({
    dir, backends: [backend], clock,
    config: { backends: { fake: { enabled: true, models: ['fake-a'] }, codex: { exec: { codexHome: fake.codexHome, ...(workspaceRoot ? { workspaceRoot } : {}) }, maxConcurrentTasks: 2 } } },
  })
  return { h, workspaceRoot, ...fake }
}

function execArgs(harness: Harness, over: Record<string, any> = {}) {
  const base = prepareArgs(harness, { permissionMode: 'backend_policy', ...over })
  const candidate = { kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null }
  return {
    ...base,
    backend: candidate,
    assignment: { ...base.assignment, ...(over.noSchema ? {} : { outputSchema: SCHEMA }) },
    policy: { ...base.policy, fallback: { ...base.policy.fallback, candidates: [candidate] } },
  }
}

async function start(harness: Harness, args: ReturnType<typeof execArgs>) {
  const prepared = await harness.data('router_task_prepare', args)
  const started = await harness.data('router_task_start', {
    taskId: prepared.task.taskId, idempotencyKey: 'start-1', expectedControlVersion: prepared.task.controlVersion,
    authorization: authorization(args as any, harness.clock),
  })
  return started.task
}

describe('codex/exec task lifecycle', () => {
  test('capabilities advertise the research tool profile', async () => {
    const { h } = execHarness('complete')
    const caps = await h.data('router_capabilities', {})
    const exec = caps.backends.find((b: any) => b.kind === 'codex' && b.mode === 'exec')
    expect(exec).toMatchObject({ available: true, permissionModes: ['backend_policy'], toolProfile: { webSearch: true, sandbox: 'read-only', hostUserTools: false, outputSchema: true } })
  })

  test('completes with structured text, effective model and search count, then releases on close', async () => {
    const { h, codexHome } = execHarness('complete')
    const args = execArgs(h)
    const task = await start(h, args)
    const q = await waitPhase(h, task.taskId, 'QUIESCENT')
    expect(q.permissionPolicy).toMatchObject({ kind: 'codex', mode: 'exec', sandbox: 'read-only', webSearch: true, userConfig: 'ignored' })

    const result = await h.data('router_task_result', { taskId: task.taskId })
    expect(result.turns[0].finalText).toBe('{"answer":"ok"}')
    expect(result.executionAttempts[0]).toMatchObject({ effectiveModel: 'gpt-6.2-sol', webSearchCount: 1, effectStatus: 'none' })
    const schemaArg = readFileSync(join(codexHome, 'last-args'), 'utf8').split('\n')
    expect(JSON.parse(readFileSync(schemaArg[schemaArg.indexOf('--output-schema') + 1], 'utf8'))).toEqual(SCHEMA)

    const closed = await h.data('router_task_close', { taskId: task.taskId, idempotencyKey: 'close-1', expectedControlVersion: q.controlVersion, expectedOwner: { executionId: q.owner.executionId, generation: q.owner.generation }, reason: 'done' })
    expect(['FINALIZING', 'CLOSED']).toContain(closed.task.phase)
    const c = await waitPhase(h, task.taskId, 'CLOSED')
    expect(c.cleanup.ownerReleased).toBe(true)
    expect(existsSync(join(codexHome, 'sessions', '2026', '12', '07'))).toBe(true)
    expect(readdirCount(join(codexHome, 'sessions', '2026', '12', '07'))).toBe(0)
  })

  test('the run timeout ends a hanging exec task as timed_out (not UNKNOWN) and kills the process', async () => {
    const clock = new ManualClock()
    const { h } = execHarness('hang', clock)
    const task = await start(h, execArgs(h, { runTimeoutSeconds: 10 }))
    await waitPhase(h, task.taskId, 'ACTIVE')
    clock.advance(11_000)
    fire(h.service.engine, task.taskId)
    const c = await waitPhase(h, task.taskId, 'CLOSED', 5000)
    expect(c.terminalReason).toBe('RUN_TIMEOUT')
    expect(c.executionOutcome).toBe('timed_out')
    expect(c.cleanup.ownerReleased).toBe(true)
  })

  test('outputSchema is refused for a backend that cannot honor it', async () => {
    const { h } = execHarness('complete')
    const args = prepareArgs(h)
    const r = await h.call('router_task_prepare', { ...args, assignment: { ...args.assignment, outputSchema: SCHEMA } })
    expect(r.error?.code).toBe('UNSUPPORTED_CAPABILITY')
  })

  test('outputSchema must be an object schema', async () => {
    const { h } = execHarness('complete')
    const args = execArgs(h)
    const r = await h.call('router_task_prepare', { ...args, assignment: { ...args.assignment, outputSchema: { type: 'string' } } })
    expect(r.error?.code).toBe('INVALID_REQUEST')
  })

  test('an expired codex login falls back to the next candidate after authorization', async () => {
    const { h } = execHarness('auth_expired')
    h.fake.script('fake-a', { events: [ended('{"answer":"from fallback"}')] })
    h.fake.toolProfile = READ_ONLY_FAKE
    const codex = { kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null }
    const base = execArgs(h, { noSchema: true })
    const args = {
      ...base,
      policy: {
        ...base.policy,
        fallback: {
          ...base.policy.fallback, enabled: true, maxSwitches: 1,
          candidates: [codex, { kind: 'fake', mode: 'exec', model: 'fake-a', variant: null }],
          triggerOn: [{ code: 'authentication_invalid', stage: 'clean_failure' }],
        },
      },
    }
    const task = await start(h, args)
    const w = await waitPhase(h, task.taskId, 'WAITING_AUTHORIZATION', 5000)
    expect(w.pendingAuthorization).toMatchObject({ action: 'fallback_dispatch', candidateIndex: 1, triggerCode: 'authentication_invalid' })

    const auth = { ...authorization(args as any, h.clock), transitionSha256: w.pendingAuthorization!.transitionSha256 }
    const ok = await h.call('router_task_authorize', {
      taskId: task.taskId, idempotencyKey: 'az1', expectedControlVersion: w.controlVersion, expectedOwner: null,
      transitionRequestId: w.pendingAuthorization!.transitionRequestId, decision: 'allow', authorization: auth,
    })
    expect(ok.ok).toBe(true)
    const q = await waitPhase(h, task.taskId, 'QUIESCENT', 5000)
    expect(q.selectedCandidateIndex).toBe(1)
    const result = await h.data('router_task_result', { taskId: task.taskId })
    expect(result.executionAttempts.map((a: any) => a.outcome)).toEqual(['failed', 'completed'])
    expect(result.turns.at(-1).finalText).toBe('{"answer":"from fallback"}')
  })

  test('a spent codex usage limit falls back on a quota_exhausted rule', async () => {
    const { h } = execHarness('usage_limit')
    h.fake.script('fake-a', { events: [ended('{"answer":"from fallback"}')] })
    h.fake.toolProfile = READ_ONLY_FAKE
    const base = execArgs(h, { noSchema: true })
    const args = {
      ...base,
      policy: {
        ...base.policy,
        fallback: {
          ...base.policy.fallback, enabled: true, maxSwitches: 1,
          candidates: [{ kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null }, { kind: 'fake', mode: 'exec', model: 'fake-a', variant: null }],
          triggerOn: [{ code: 'quota_exhausted', stage: 'clean_failure' }, { code: 'rate_limited', stage: 'clean_failure' }],
        },
      },
    }
    const task = await start(h, args)
    const w = await waitPhase(h, task.taskId, 'WAITING_AUTHORIZATION', 5000)
    expect(w.pendingAuthorization).toMatchObject({ action: 'fallback_dispatch', candidateIndex: 1, triggerCode: 'quota_exhausted' })
  })

  test('a fallback weaker than the read-only primary is refused at prepare', async () => {
    const { h } = execHarness('complete')
    const base = execArgs(h, { noSchema: true })
    const args = { ...base, policy: { ...base.policy, fallback: { ...base.policy.fallback, enabled: true, maxSwitches: 1,
      candidates: [{ kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null }, { kind: 'fake', mode: 'exec', model: 'fake-a', variant: null }],
      triggerOn: [{ code: 'quota_exhausted', stage: 'clean_failure' }] } } }
    const r = await h.call('router_task_prepare', args)
    expect(r.error).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', details: { candidateIndex: 1, sandbox: 'none', primarySandbox: 'read-only' } })
  })

  test('an outputSchema the router cannot compile is refused at prepare', async () => {
    const { h } = execHarness('complete')
    const args = execArgs(h)
    const r = await h.call('router_task_prepare', { ...args, assignment: { ...args.assignment, outputSchema: { type: 'object', properties: { a: { type: 'no-such-type' } } } } })
    expect(r.error?.code).toBe('INVALID_REQUEST')
  })

  test('without an authentication_invalid rule the expired login fails the turn and asks for nothing', async () => {
    const { h } = execHarness('auth_expired')
    const task = await start(h, execArgs(h))
    const q = await waitPhase(h, task.taskId, 'QUIESCENT', 5000)
    expect(q.pendingAuthorization).toBeNull()
    expect(q.fallbackState).toBe('idle')
    const result = await h.data('router_task_result', { taskId: task.taskId })
    expect(result.executionAttempts.map((a: any) => a.outcome)).toEqual(['failed'])
  })

  test('broker permission mode is refused (exec has no interactive approvals)', async () => {
    const { h } = execHarness('complete')
    const r = await h.call('router_task_prepare', execArgs(h, { permissionMode: 'broker' }))
    expect(r.ok).toBe(false)
  })
})

describe('codex/exec with a shared workspace, through the task API', () => {
  test('artifacts are reported per attempt and kept after the task closes', async () => {
    const { h, workspaceRoot } = execHarness('write_artifact', undefined, { workspace: true })
    const caps = await h.data('router_capabilities', {})
    expect(caps.backends.find((b: any) => b.kind === 'codex' && b.mode === 'exec').toolProfile).toMatchObject({ sandbox: 'workspace-write', network: 'unrestricted' })
    const task = await start(h, execArgs(h))
    const q = await waitPhase(h, task.taskId, 'QUIESCENT')
    expect(q.permissionPolicy).toMatchObject({ kind: 'codex', mode: 'exec', sandbox: 'workspace-write', network: 'unrestricted', workspaceRoot })
    const result = await h.data('router_task_result', { taskId: task.taskId })
    const attempt = result.executionAttempts[0]
    expect(attempt.artifactDir).toBe(join(workspaceRoot!, 'runs', task.taskId, attempt.executionAttemptId))
    expect(attempt).toMatchObject({ effectiveModel: 'gpt-6.2-sol', effectStatus: 'unknown' })
    expect(result.turns[0].finalText).toBe('{"answer":"saved"}')

    await h.data('router_task_close', { taskId: task.taskId, idempotencyKey: 'close-1', expectedControlVersion: q.controlVersion, expectedOwner: { executionId: q.owner.executionId, generation: q.owner.generation }, reason: 'done' })
    const c = await waitPhase(h, task.taskId, 'CLOSED')
    expect(c.cleanup.ownerReleased).toBe(true)
    expect(existsSync(join(attempt.artifactDir, 'out.txt'))).toBe(true)
  })

  test('a quota failure after a command ran is not handed to the fallback as side-effect-free', async () => {
    const { h } = execHarness('command_then_usage_limit', undefined, { workspace: true })
    h.fake.script('fake-a', { events: [ended('{"answer":"from fallback"}')] })
    h.fake.toolProfile = { ...READ_ONLY_FAKE }
    const base = execArgs(h, { noSchema: true })
    const args = { ...base, policy: { ...base.policy, fallback: { ...base.policy.fallback, enabled: true, maxSwitches: 1,
      candidates: [{ kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null }, { kind: 'fake', mode: 'exec', model: 'fake-a', variant: null }],
      triggerOn: [{ code: 'quota_exhausted', stage: 'clean_failure' }] } } }
    const task = await start(h, args)
    const c = await waitPhase(h, task.taskId, 'CLOSED', 5000)
    expect(c.pendingAuthorization).toBeNull()
    expect(c.fallbackState).toBe('blocked')
    expect(c.selectedCandidateIndex).toBe(0)
    const result = await h.data('router_task_result', { taskId: task.taskId })
    expect(result.executionAttempts).toHaveLength(1)
    expect(result.executionAttempts[0]).toMatchObject({ outcome: 'failed', effectStatus: 'unknown' })
  })
})

function readdirCount(dir: string): number {
  return require('fs').readdirSync(dir).length
}
