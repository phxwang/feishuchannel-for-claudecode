/** Planned router restart: running tasks are handed off at shutdown and taken back at startup. */
import { afterEach, describe, expect, test } from 'bun:test'
import type { AttemptContext, BackendEvent, BackendHandle } from '../backends/backend'
import { FakeBackend } from '../backends/fake'
import { authorization, ended, eventTypes, makeHarness, prepareArgs, startTask, waitFor, waitPhase, type Harness } from '../test-helpers'

const harnesses: Harness[] = []
const track = (h: Harness) => { harnesses.push(h); return h }
afterEach(() => { for (const h of harnesses.splice(0)) h.service.stop() })

const permissionAsk = (id: string): BackendEvent => ({ type: 'permission.requested', backendRequestId: id, toolCallId: null, toolName: 'Bash', description: 'Allow Bash(ls)?' })

/** A backend that knows how to hand off but refuses (e.g. input not yet delivered). */
class RefusingBackend extends FakeBackend {
  async prepareHandoff(_ctx: AttemptContext, _h: BackendHandle) { return { ok: false as const, detail: 'input not yet delivered' } }
}

describe('planned restart handoff', () => {
  test('a running task is taken back without UNKNOWN: same owner, no resend, full result', async () => {
    const h1 = track(makeHarness())
    h1.fake.script('fake-a', { events: [{ type: 'delivery', status: 'accepted' }], hang: true })
    const { task } = await startTask(h1)
    const active = await waitPhase(h1, task.taskId, 'ACTIVE')

    const report = await h1.service.handoff()
    expect(report).toEqual({ handedOff: [task.taskId], notHandedOff: [] })

    const fake2 = new FakeBackend().script('fake-a', { events: [ended('after restart')] })
    const h2 = track(makeHarness({ dir: h1.dir, fake: fake2 }))
    await h2.ready
    const q = await waitPhase(h2, task.taskId, 'QUIESCENT')
    expect(q.owner.executionId).toBe(active.owner.executionId)
    expect(q.owner.generation).toBe(active.owner.generation)
    expect(q.needsAttention).toBe(false)
    expect(fake2.log.submits).toHaveLength(0)
    const types = eventTypes(h2, task.taskId)
    expect(types).not.toContain('task.unknown')
    expect(types).toContain('owner.handoff')
    expect(types).toContain('owner.resumed')
    expect(h2.store.getAttempt(q.currentExecutionAttemptId!)!.owner.extra.handedOffAtMs).toBeUndefined()
    const result = await h2.data('router_task_result', { taskId: task.taskId })
    expect(result.turns[0].finalText).toBe('after restart')
  })

  test('a backend that refuses the handoff falls back to UNKNOWN for that task only', async () => {
    const refusing = new RefusingBackend()
    refusing.script('fake-a', { events: [{ type: 'delivery', status: 'accepted' }], hang: true })
    const h1 = track(makeHarness({ fake: refusing }))
    const { task } = await startTask(h1)
    await waitPhase(h1, task.taskId, 'ACTIVE')

    const report = await h1.service.handoff()
    expect(report.handedOff).toEqual([])
    expect(report.notHandedOff).toEqual([{ taskId: task.taskId, reason: 'input not yet delivered' }])

    const h2 = track(makeHarness({ dir: h1.dir, fake: new FakeBackend().script('fake-a', { locate: 'unreachable' }) }))
    await h2.ready
    await waitPhase(h2, task.taskId, 'UNKNOWN')
    expect(eventTypes(h2, task.taskId)).toContain('task.unknown')
  })

  test('a pending permission request stays answerable across the restart', async () => {
    const h1 = track(makeHarness())
    h1.fake.script('fake-a', { events: [{ type: 'delivery', status: 'accepted' }, permissionAsk('dlg:1')], hang: true })
    const { task } = await startTask(h1)
    const w = await waitPhase(h1, task.taskId, 'WAITING_PERMISSION')
    const perm = w.permissions[0]
    await h1.service.handoff()

    const fake2 = new FakeBackend().script('fake-a', { events: [permissionAsk('dlg:1'), { delayMs: 300 }, ended('after reply')] })
    const h2 = track(makeHarness({ dir: h1.dir, fake: fake2 }))
    await h2.ready
    const w2 = await waitPhase(h2, task.taskId, 'WAITING_PERMISSION')
    expect(w2.permissions).toHaveLength(1)
    expect(w2.permissions[0]).toMatchObject({ permissionRequestId: perm.permissionRequestId, state: 'pending' })

    const reply = await h2.call('router_permission_reply', {
      taskId: task.taskId, idempotencyKey: 'pr', expectedControlVersion: w2.controlVersion,
      expectedOwner: { executionId: w2.owner.executionId, generation: w2.owner.generation },
      turnId: w2.currentTurnId, permissionRequestId: perm.permissionRequestId, optionId: 'allow_once', authorizationRevision: 'rev-1',
    })
    expect(reply.ok).toBe(true)
    await waitPhase(h2, task.taskId, 'QUIESCENT')
    expect(fake2.log.permissionReplies).toEqual([{ backendRequestId: 'dlg:1', decision: 'allow_once' }])
  })

  test('a decision whose keystroke was never confirmed is re-applied when the prompt shows again', async () => {
    const h1 = track(makeHarness())
    h1.fake.script('fake-a', { events: [{ type: 'delivery', status: 'accepted' }, permissionAsk('dlg:2')], hang: true, permissionReply: 'unknown' })
    const { task, args } = await startTask(h1)
    const w = await waitPhase(h1, task.taskId, 'WAITING_PERMISSION')
    const perm = w.permissions[0]
    await h1.data('router_permission_reply', {
      taskId: task.taskId, idempotencyKey: 'pr', expectedControlVersion: w.controlVersion,
      expectedOwner: { executionId: w.owner.executionId, generation: w.owner.generation },
      turnId: w.currentTurnId, permissionRequestId: perm.permissionRequestId, optionId: 'allow_once', authorizationRevision: authorization(args).revision,
    })
    await waitFor(() => h1.store.getTask(task.taskId)!.permissions[0].state === 'unresolved_unknown' || undefined)
    await h1.service.handoff()

    const fake2 = new FakeBackend().script('fake-a', { events: [permissionAsk('dlg:2'), { delayMs: 300 }, ended('after reapply')] })
    const h2 = track(makeHarness({ dir: h1.dir, fake: fake2 }))
    await h2.ready
    await waitPhase(h2, task.taskId, 'QUIESCENT')
    expect(fake2.log.permissionReplies).toEqual([{ backendRequestId: 'dlg:2', decision: 'allow_once' }])
    expect(h2.store.getTask(task.taskId)!.permissions[0].state).toBe('resolved')
  })

  test('a later identical prompt in the same turn is never answered for the client', async () => {
    const h1 = track(makeHarness())
    h1.fake.script('fake-a', { events: [{ type: 'delivery', status: 'accepted' }, permissionAsk('dlg:3')], hang: true })
    const { task } = await startTask(h1)
    const perm = (await waitPhase(h1, task.taskId, 'WAITING_PERMISSION')).permissions[0]
    await h1.service.handoff()

    // Re-raised after takeover, answered, then the same menu text shows again later in the turn.
    // The keystroke's confirmation is unknown, so the record stays unresolved_unknown when the menu shows again.
    const fake2 = new FakeBackend().script('fake-a', { events: [permissionAsk('dlg:3'), { delayMs: 400 }, permissionAsk('dlg:3'), { delayMs: 300 }, ended('done')], permissionReply: 'unknown' })
    const h2 = track(makeHarness({ dir: h1.dir, fake: fake2 }))
    await h2.ready
    const w2 = await waitPhase(h2, task.taskId, 'WAITING_PERMISSION')
    await h2.data('router_permission_reply', {
      taskId: task.taskId, idempotencyKey: 'pr', expectedControlVersion: w2.controlVersion,
      expectedOwner: { executionId: w2.owner.executionId, generation: w2.owner.generation },
      turnId: w2.currentTurnId, permissionRequestId: perm.permissionRequestId, optionId: 'allow_once', authorizationRevision: 'rev-1',
    })
    await waitPhase(h2, task.taskId, 'QUIESCENT')
    expect(fake2.log.permissionReplies).toEqual([{ backendRequestId: 'dlg:3', decision: 'allow_once' }])
  })

  test('after handoff every mutation is refused as retryable (the client retries on the new router); reads still work', async () => {
    const h1 = track(makeHarness())
    h1.fake.script('fake-a', { events: [{ type: 'delivery', status: 'accepted' }], hang: true })
    const { task } = await startTask(h1)
    const a = await waitPhase(h1, task.taskId, 'ACTIVE')
    await h1.service.handoff()
    const prep = await h1.call('router_task_prepare', prepareArgs(h1, { idempotencyKey: 'late', clientTaskId: 'late' }))
    expect(prep.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true, sideEffects: 'none' })
    const cancel = await h1.call('router_task_cancel', {
      taskId: task.taskId, idempotencyKey: 'c', expectedControlVersion: a.controlVersion,
      expectedOwner: { executionId: a.owner.executionId, generation: a.owner.generation }, reason: 'x', graceSeconds: 1,
    })
    expect(cancel.error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', retryable: true })
    expect((await h1.call('router_task_get', { taskId: task.taskId })).ok).toBe(true)
  })
})
