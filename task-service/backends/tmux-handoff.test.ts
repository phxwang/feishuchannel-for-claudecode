/**
 * Planned router restart with a claude/tmux task in flight: real tmux, the
 * router's Claude profile, the fake claude CLI. The "old router" hands off;
 * a "new router" (fresh manager + backend + service on the same state)
 * takes the turn back from the same tmux session.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdtempSync, realpathSync } from 'fs'
import { join } from 'path'
import type { TmuxCliManager } from '../../tmux/manager'
import { authorization, eventTypes, makeHarness, prepareArgs, tempRoot, waitFor, waitPhase, type Harness } from '../test-helpers'
import { SharedTmuxBackend } from './tmux-shared'
import { fakeClaudeManager, singleCandidateFallback } from './tmux-test-fixture'

setDefaultTimeout(60_000)

const root = realpathSync(mkdtempSync('/tmp/rtask-handoff-'))
const cleanup: { m: TmuxCliManager; workdir: string }[] = []
const services: Harness[] = []
afterAll(async () => {
  for (const h of services) h.service.stop()
  for (const { m, workdir } of cleanup) await m.killSession(workdir)
})

const ok = async () => ({ ok: true })
const CONFIG = { backends: { fake: { enabled: false, models: ['x'] }, claude: { models: ['opus'] } } }

/** One "router": a manager, a backend on it, and a task service over `dir`'s state. */
function router(dir?: string) {
  const { m } = fakeClaudeManager(root)
  const h = makeHarness({ dir: dir ?? tempRoot('rtask-ho-'), backends: [new SharedTmuxBackend({ kind: 'claude', manager: m, spawnFor: c => ({ model: c.model }), available: ok })], config: CONFIG })
  services.push(h)
  cleanup.push({ m, workdir: h.workdir })
  return { h, m }
}

async function start(h: Harness, prompt: string, permissionMode: 'broker' | 'backend_policy' = 'backend_policy') {
  const args = prepareArgs(h, { prompt, fallback: singleCandidateFallback, permissionMode })
  const { task } = await h.data('router_task_prepare', args)
  await h.data('router_task_start', { taskId: task.taskId, idempotencyKey: 'st', expectedControlVersion: task.controlVersion, authorization: authorization(args) })
  return task.taskId as string
}

const streamed = (h: Harness, taskId: string) =>
  h.store.readEvents(taskId, 0, 10_000, 1 << 26).filter(e => e.type === 'text.delta').map(e => String(e.data.text)).join('')

describe('planned router restart (real tmux, fake claude)', () => {
  test('a turn still running is taken back: no UNKNOWN, same owner, text streamed exactly once', async () => {
    const { h: h1, m: m1 } = router()
    const taskId = await start(h1, 'slow 3000 alpha')
    await waitFor(() => streamed(h1, taskId).includes('STEP 1: alpha'), 20_000)
    const active = h1.store.getTask(taskId)!

    expect(await h1.service.handoff()).toEqual({ handedOff: [taskId], notHandedOff: [] })
    expect(m1.isBusy(h1.workdir)).toBe(true)  // the old manager's wait is simply abandoned with the process

    const { h: h2, m: m2 } = router(h1.dir)
    await h2.ready
    await waitFor(() => m2.isBusy(h2.workdir), 10_000)  // re-registered: chat can't start a second turn on the pane
    const q = await waitPhase(h2, taskId, 'QUIESCENT', 20_000)
    expect(q.owner).toMatchObject({ executionId: active.owner.executionId, generation: active.owner.generation })
    expect(q.needsAttention).toBe(false)

    const result = await h2.data('router_task_result', { taskId })
    expect(result.turns[0]).toMatchObject({ outcome: 'completed', finalText: 'STEP 1: alpha\n\nSTEP 2: alpha' })
    expect(streamed(h2, taskId)).toBe('STEP 1: alphaSTEP 2: alpha')
    const types = eventTypes(h2, taskId)
    expect(types).not.toContain('task.unknown')
    expect(types).toEqual(expect.arrayContaining(['owner.handoff', 'owner.resumed']))
    expect(m2.isBusy(h2.workdir)).toBe(false)
    expect(existsSync(join(h2.stateDir, 'runs', q.currentExecutionAttemptId!, 'tmux-handoff.json'))).toBe(false)
  })

  test('a turn that finishes while no router is running completes on takeover', async () => {
    const { h: h1 } = router()
    const taskId = await start(h1, 'slow 800 beta')
    await waitFor(() => streamed(h1, taskId).includes('STEP 1: beta'), 20_000)
    await h1.service.handoff()
    await new Promise(r => setTimeout(r, 2_000))

    const { h: h2 } = router(h1.dir)
    await waitPhase(h2, taskId, 'QUIESCENT', 20_000)
    const result = await h2.data('router_task_result', { taskId })
    expect(result.turns[0]).toMatchObject({ outcome: 'completed', finalText: 'STEP 1: beta\n\nSTEP 2: beta' })
    expect(streamed(h2, taskId)).toBe('STEP 1: betaSTEP 2: beta')
  })

  test('a permission prompt pending at the restart is answered on the new router', async () => {
    const { h: h1 } = router()
    const taskId = await start(h1, 'ask gamma', 'broker')
    const w = await waitPhase(h1, taskId, 'WAITING_PERMISSION', 20_000)
    const perm = w.permissions[0]
    await h1.service.handoff()

    const { h: h2 } = router(h1.dir)
    await h2.ready
    const w2 = await waitPhase(h2, taskId, 'WAITING_PERMISSION', 10_000)
    expect(w2.permissions.map(p => [p.permissionRequestId, p.state])).toEqual([[perm.permissionRequestId, 'pending']])
    await h2.data('router_permission_reply', {
      taskId, idempotencyKey: 'pr', expectedControlVersion: w2.controlVersion,
      expectedOwner: { executionId: w2.owner.executionId, generation: w2.owner.generation },
      turnId: w2.currentTurnId, permissionRequestId: perm.permissionRequestId, optionId: 'allow_once', authorizationRevision: 'rev-1',
    })
    await waitPhase(h2, taskId, 'QUIESCENT', 20_000)
    const result = await h2.data('router_task_result', { taskId })
    expect(result.turns[0]).toMatchObject({ outcome: 'completed', finalText: 'ALLOWED: gamma' })
  })
})
