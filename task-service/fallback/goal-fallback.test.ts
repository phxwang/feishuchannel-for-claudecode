/** assignment.nativeGoalFallback: a native /goal primary with fallbacks that only take text. */
import { afterEach, describe, expect, test } from 'bun:test'
import type { SendAndAwaitReplyOptions, TmuxCliManager } from '../../tmux/manager'
import { SharedTmuxBackend } from '../backends/tmux-shared'
import { sha256Hex } from '../jcs'
import { makeHarness, prepareArgs, tempRoot, waitPhase, type Harness } from '../test-helpers'
import { formatTimestamp } from '../time'

const opus = { kind: 'claude', mode: 'tmux', model: 'opus', variant: null } as const
const sonnet = { kind: 'claude', mode: 'tmux', model: 'sonnet', variant: null } as const
const textOnly = { kind: 'fake', mode: 'exec', model: 'fake-a', variant: null } as const
const GOAL = '/goal all tests pass'
const TEXT = 'all tests pass'
const sha = (s: string) => sha256Hex(Buffer.from(s, 'utf8'))

const policy = (candidates: readonly unknown[]) => ({
  enabled: candidates.length > 1, candidates,
  triggerOn: candidates.length > 1
    ? ['before_delivery', 'clean_failure'].map(stage => ({ code: 'authentication_invalid', stage, fromCandidateIndexes: candidates.slice(0, -1).map((_, i) => i) }))
    : [],
  maxSwitches: candidates.length - 1, startupRetriesPerCandidate: 0, retryDelaySeconds: 0, maxRecoverySeconds: 60, onExhausted: 'fail',
  sameOwnerReset: { enabled: false, maxWaitSeconds: 0, maxResumeActions: 0 },
})

/** A goal-capable Claude whose login is bad, or whose first request is refused. */
function goalClaude(auth: 'valid' | 'invalid', sent: string[]): SharedTmuxBackend {
  const manager = {
    profile: { sessionName: () => 'claude-test', parseGoalSignal: () => null },
    isBusy: () => false, sendEscape: async () => {}, sendLine: async () => true,
    sendAndAwaitReply: async (_w: string, text: string, opts: SendAndAwaitReplyOptions) => {
      sent.push(text)
      opts.onStopError?.('refused', 'authentication_failed')
      opts.onWaitEnded?.('stop')
      return ''
    },
  } as unknown as TmuxCliManager
  return new SharedTmuxBackend({ kind: 'claude', manager, spawnFor: () => ({}), available: async () => ({ ok: true }), authCheck: async () => ({ state: auth, detail: auth }) })
}

describe('native_goal with text fallback', () => {
  let h: Harness
  let sent: string[]
  afterEach(() => { h?.service.stop() })

  function setup(auth: 'valid' | 'invalid' = 'invalid'): void {
    sent = []
    h = makeHarness({
      dir: tempRoot('rtask-goalfb-'), backends: [goalClaude(auth, sent)],
      config: { backends: { fake: { enabled: true, models: ['fake-a'] }, claude: {} } },
    })
  }
  function args(candidates: readonly unknown[], assignment: Record<string, unknown> = {}): any {
    const base = prepareArgs(h, { prompt: GOAL, fallback: policy(candidates) })
    return { ...base, assignment: { ...base.assignment, inputKind: 'native_goal', nativeGoalFallback: 'text', ...assignment } }
  }
  const grant = (t: any) => ({
    revision: 'rev-1', expiresAt: formatTimestamp(h.clock.now() + 30_000),
    promptSha256: t.assignment.promptSha256, contractSha256: t.assignment.contractSha256, fallbackPlanSha256: t.fallbackPlanSha256,
  })
  async function start(a: any): Promise<any> {
    const { task } = await h.data('router_task_prepare', a)
    await h.data('router_task_start', { taskId: task.taskId, idempotencyKey: 'start', expectedControlVersion: task.controlVersion, authorization: grant(task) })
    return task
  }

  test('without the opt-in a text-only fallback is still refused', async () => {
    setup()
    const r = await h.call('router_task_prepare', args([opus, textOnly], { nativeGoalFallback: undefined }))
    expect(r.error).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', details: { candidateIndex: 1 } })
  })

  test('the primary itself must support native goals', async () => {
    setup()
    const r = await h.call('router_task_prepare', args([textOnly]))
    expect(r.error).toMatchObject({ code: 'UNSUPPORTED_CAPABILITY', details: { candidateIndex: 0 } })
  })

  test('the opt-in is refused on a text task and when the stripped text is itself a /goal command', async () => {
    setup()
    const onText = await h.call('router_task_prepare', args([opus, textOnly], { inputKind: 'text', prompt: 'hi' }))
    expect(onText.error).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('applies only to') })
    const nested = await h.call('router_task_prepare', { ...args([opus, textOnly], { prompt: '/goal  /goal x' }), idempotencyKey: 'nested' })
    expect(nested.error).toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('must not itself be') })
  })

  test('a pre-delivery switch sends the goal to goal-capable candidates and plain text to the rest', async () => {
    setup()
    const task = await start(args([opus, sonnet, textOnly]))
    expect(task.assignment).toMatchObject({ inputKind: 'native_goal', nativeGoalFallback: 'text', promptSha256: sha(GOAL) })
    await waitPhase(h, task.taskId, 'QUIESCENT')
    expect(sent).toEqual([])
    expect(h.fake.log.submits).toMatchObject([{ inputKind: 'text', prompt: TEXT }])
    const { executionAttempts } = await h.data('router_task_result', { taskId: task.taskId })
    expect(executionAttempts.map((a: any) => [a.inputKind, a.inputSha256])).toEqual([
      ['native_goal', sha(GOAL)], ['native_goal', sha(GOAL)], ['text', sha(TEXT)],
    ])
    const { events } = await h.data('router_events_read', { taskId: task.taskId, afterSeq: 0 })
    const started = events.filter((e: any) => e.type === 'execution_attempt.started').map((e: any) => e.data.inputKind)
    expect(started).toEqual(['native_goal', 'native_goal', 'text'])
  })

  test('a clean-failure switch binds the text digest into the transition request', async () => {
    setup('valid')
    const task = await start(args([opus, textOnly]))
    const w = await waitPhase(h, task.taskId, 'WAITING_AUTHORIZATION')
    const pending = w.pendingAuthorization!
    expect(sent).toEqual([GOAL])
    expect(pending.effectiveInputSha256).toBe(sha(TEXT))
    await h.data('router_task_authorize', {
      taskId: task.taskId, idempotencyKey: 'az', expectedControlVersion: w.controlVersion, expectedOwner: null,
      transitionRequestId: pending.transitionRequestId, decision: 'allow', authorization: { ...grant(w), transitionSha256: pending.transitionSha256 },
    })
    await waitPhase(h, task.taskId, 'QUIESCENT')
    expect(h.fake.log.submits).toMatchObject([{ inputKind: 'text', prompt: TEXT }])
  })
})
