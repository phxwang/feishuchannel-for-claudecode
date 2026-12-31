/**
 * UNPLANNED router restart (crash, kill -9, reboot) with a claude/tmux task in
 * flight: no handoff record exists, so the next router must work out the
 * task's real state from the CLI's own transcript. Real tmux, fake claude.
 */
import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { join } from 'path'
import type { TmuxCliManager } from '../../tmux/manager'
import { authorization, makeHarness, prepareArgs, tempRoot, waitFor, waitPhase, type Harness } from '../test-helpers'
import { SharedTmuxBackend } from './tmux-shared'
import { fakeClaudeManager, singleCandidateFallback } from './tmux-test-fixture'

setDefaultTimeout(60_000)
const root = realpathSync(mkdtempSync('/tmp/rtask-crash-'))
const cleanup: { m: TmuxCliManager; workdir: string }[] = []
const services: Harness[] = []
afterAll(async () => {
  for (const h of services) h.service.stop()
  for (const { m, workdir } of cleanup) await m.killSession(workdir)
})
const CONFIG = { backends: { fake: { enabled: false, models: ['x'] }, claude: { models: ['opus'] } } }

/** `sessions` stands in for router.db: the workdir → session id map that survives a crash. */
function router(sessions: Map<string, string>, dir?: string) {
  const { m } = fakeClaudeManager(root, sessions)
  const h = makeHarness({ dir: dir ?? tempRoot('rtask-cr-'), backends: [new SharedTmuxBackend({ kind: 'claude', manager: m, spawnFor: c => ({ model: c.model }), available: async () => ({ ok: true }) })], config: CONFIG })
  services.push(h)
  cleanup.push({ m, workdir: h.workdir })
  return { h, m }
}
async function start(h: Harness, prompt: string, extra: Record<string, unknown> = {}) {
  const args = prepareArgs(h, { prompt, fallback: singleCandidateFallback, permissionMode: 'backend_policy', ...extra })
  const { task } = await h.data('router_task_prepare', args)
  await h.data('router_task_start', { taskId: task.taskId, idempotencyKey: 'st', expectedControlVersion: task.controlVersion, authorization: authorization(args) })
  return task.taskId as string
}
const streamed = (h: Harness, id: string) => h.store.readEvents(id, 0, 10_000, 1 << 26).filter(e => e.type === 'text.delta').map(e => String(e.data.text)).join('')
const result = async (h: Harness, taskId: string) => (await h.data('router_task_result', { taskId })).turns[0]

describe('unplanned router restart (real tmux, fake claude)', () => {
  test('a turn still running is picked up again and its text is not duplicated', async () => {
    const sessions = new Map<string, string>()
    const { h: h1 } = router(sessions)
    const id = await start(h1, 'slow 3000 alpha')
    await waitFor(() => streamed(h1, id).includes('STEP 1: alpha'), 20_000)
    h1.service.stop()
    const { h: h2 } = router(sessions, h1.dir)
    const q = await waitPhase(h2, id, 'QUIESCENT', 20_000)
    expect(q.needsAttention).toBe(false)
    expect(await result(h2, id)).toMatchObject({ outcome: 'completed', finalText: 'STEP 1: alpha\n\nSTEP 2: alpha' })
    expect(streamed(h2, id)).toBe('STEP 1: alphaSTEP 2: alpha')
  })

  test('a goal achieved while no router ran is completed, even past its run deadline and with the session gone', async () => {
    const sessions = new Map<string, string>()
    const { h: h1, m: m1 } = router(sessions)
    const id = await start(h1, '/goal turns=1 finish', { inputKind: 'native_goal', runTimeoutSeconds: 10 })
    await waitPhase(h1, id, 'ACTIVE', 20_000)
    h1.service.stop()
    await new Promise(r => setTimeout(r, 11_000))
    const saved = sessions.get(h1.workdir)!
    await m1.killSession(h1.workdir)
    sessions.set(h1.workdir, saved)  // a reboot kills the session but not router.db
    const { h: h2 } = router(sessions, h1.dir)
    await waitPhase(h2, id, 'QUIESCENT', 20_000)
    expect(await result(h2, id)).toMatchObject({ outcome: 'completed' })
  })

  test('a turn cut off with its session is reported failed, not left UNKNOWN', async () => {
    const sessions = new Map<string, string>()
    const { h: h1, m: m1 } = router(sessions)
    const id = await start(h1, 'hang beta')
    await waitFor(() => streamed(h1, id).includes('WORKING: beta'), 20_000)
    h1.service.stop()
    const saved = sessions.get(h1.workdir)!
    await m1.killSession(h1.workdir)
    sessions.set(h1.workdir, saved)
    const { h: h2 } = router(sessions, h1.dir)
    await waitPhase(h2, id, 'QUIESCENT', 20_000)
    const r = await result(h2, id)
    expect(r).toMatchObject({ outcome: 'failed', finalText: 'WORKING: beta' })
    expect(r.protocol.stopReason).toContain('session_gone')
  })

  test('without proof that the prompt arrived the task stays UNKNOWN', async () => {
    const sessions = new Map<string, string>()
    const { h: h1 } = router(sessions)
    const id = await start(h1, 'hang gamma')
    await waitFor(() => streamed(h1, id).includes('WORKING: gamma'), 20_000)
    h1.service.stop()
    rmSync(join(root, `${h1.workdir.split('/').pop()}.jsonl`))
    const { h: h2 } = router(sessions, h1.dir)
    await h2.ready
    await new Promise(r => setTimeout(r, 1_500))
    expect(h2.store.getTask(id)!.phase).toBe('UNKNOWN')
  })

  test('while a chat message holds the session, the task waits instead of spinning, then recovers', async () => {
    const sessions = new Map<string, string>()
    const { h: h1 } = router(sessions)
    const id = await start(h1, 'slow 500 delta')
    await waitFor(() => streamed(h1, id).includes('STEP 2: delta'), 20_000)
    h1.service.stop()
    const { m: m2 } = fakeClaudeManager(root, sessions)
    const chat = m2.sendAndAwaitReply(h1.workdir, 'slow 3000 chat')
    const h2 = makeHarness({ dir: h1.dir, backends: [new SharedTmuxBackend({ kind: 'claude', manager: m2, spawnFor: c => ({ model: c.model }), available: async () => ({ ok: true }) })], config: CONFIG })
    services.push(h2)
    await h2.ready
    await new Promise(r => setTimeout(r, 1_500))
    expect(h2.store.getTask(id)!.phase).toBe('UNKNOWN')
    expect(h2.store.readEvents(id, 0, 10_000, 1 << 26).filter(e => e.type === 'owner.reconciled').length).toBeLessThan(3)
    await chat
    await waitPhase(h2, id, 'QUIESCENT', 20_000)
  })

  test('a turn that finished before a reboot is completed although its stop signal file is lost', async () => {
    const sessions = new Map<string, string>()
    const { h: h1, m: m1 } = router(sessions)
    const id = await start(h1, 'slow 1000 omega')
    await waitFor(() => streamed(h1, id).includes('STEP 1: omega'), 20_000)
    h1.service.stop()
    await new Promise(r => setTimeout(r, 2_000))
    const saved = sessions.get(h1.workdir)!
    await m1.killSession(h1.workdir)
    sessions.set(h1.workdir, saved)
    rmSync(join(root, `${h1.workdir.split('/').pop()}.jsonl.stop`))
    const { h: h2 } = router(sessions, h1.dir)
    await waitPhase(h2, id, 'QUIESCENT', 20_000)
    expect(await result(h2, id)).toMatchObject({ outcome: 'completed', finalText: 'STEP 1: omega\n\nSTEP 2: omega' })
  })
})
