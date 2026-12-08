/**
 * Opt-in: router-task MCP tasks on OpenCode 2.4.x, end to end through the task
 * engine (prepare → start → events → permission reply → result) against a real
 * local `opencode serve` with a password and a real model. Run with:
 *
 *   OPENCODE_LIVE=1 [OPENCODE_LIVE_MODEL=deepseek/deepseek-flash] bun test task-service/backends/opencode-v2.live.test.ts
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'child_process'
import { rmSync } from 'fs'
import { v2Request } from '../../adapters/opencode/v2-coordinator'
import { authorization, eventTypes, makeHarness, prepareArgs, tempRoot, waitPhase, type Harness } from '../test-helpers'
import { OpenCodeV2TaskBackend, type OpenCodeV2TaskBackendOptions } from './opencode-v2'

const LIVE = process.env.OPENCODE_LIVE === '1'
const MODEL = process.env.OPENCODE_LIVE_MODEL ?? 'deepseek/deepseek-flash'
const PASSWORD_ENV = 'OPENCODE_TASK_LIVE_PASSWORD'

describe.skipIf(!LIVE)('router-task MCP on a real OpenCode 2.4.x', () => {
  let server: ChildProcess
  const port = 4800 + Math.floor(Math.random() * 90)
  const base: OpenCodeV2TaskBackendOptions = { baseUrl: `http://127.0.0.1:${port}`, requestTimeoutMs: 10_000, passwordEnv: PASSWORD_ENV, pollMs: 300 }
  const harnesses: Harness[] = []

  beforeAll(async () => {
    process.env[PASSWORD_ENV] = `live-${crypto.randomUUID()}`
    server = spawn('opencode', ['serve', '--port', String(port), '--hostname', '127.0.0.1'], {
      env: { ...process.env, OPENCODE_SERVER_PASSWORD: process.env[PASSWORD_ENV] }, stdio: 'ignore' })
    for (let i = 0; i < 80; i++) {
      try { await v2Request(base, '/api/info'); return } catch { await new Promise(r => setTimeout(r, 250)) }
    }
    throw new Error('opencode serve did not become ready')
  }, 30_000)
  afterEach(() => { for (const h of harnesses.splice(0)) { h.service.stop(); h.store.close() } })
  afterAll(() => { server?.kill(); delete process.env[PASSWORD_ENV] })

  function harness(dir: string | undefined, extra: Partial<OpenCodeV2TaskBackendOptions> = {}) {
    const h = makeHarness({
      dir, releaseGraceMs: 5000,
      backends: [new OpenCodeV2TaskBackend({ ...base, ...extra })],
      config: { backends: { fake: { enabled: true, models: ['fake-a'] }, opencode: { models: [MODEL] } } },
    })
    harnesses.push(h)
    return h
  }
  const fallback = { enabled: false, candidates: [{ kind: 'opencode', mode: 'http_sse', model: MODEL, variant: null }], triggerOn: [], maxSwitches: 0,
    startupRetriesPerCandidate: 0, retryDelaySeconds: 0, maxRecoverySeconds: 60, onExhausted: 'fail', sameOwnerReset: { enabled: false, maxWaitSeconds: 0, maxResumeActions: 0 } }
  async function start(h: Harness, prompt: string, clientTaskId: string, permissionMode: 'broker' | 'backend_policy' = 'broker') {
    const args = prepareArgs(h, { prompt, fallback, clientTaskId, permissionMode, idempotencyKey: `prep-${clientTaskId}`, scopeKey: `scope-${clientTaskId}` })
    const prepared = await h.data('router_task_prepare', args)
    const started = await h.data('router_task_start', { taskId: prepared.task.taskId, idempotencyKey: `${clientTaskId}-start`,
      expectedControlVersion: prepared.task.controlVersion, authorization: authorization(args, h.clock) })
    return started.task
  }
  const finalText = async (h: Harness, taskId: string) => (await h.data('router_task_result', { taskId })).turns[0].finalText as string

  test('a task runs to QUIESCENT with the model\'s reply', async () => {
    const h = harness(undefined)
    const task = await start(h, 'Reply with exactly TASK_V2_OK and nothing else. Do not use tools.', 'plain')
    await waitPhase(h, task.taskId, 'QUIESCENT', 120_000)
    expect(await finalText(h, task.taskId)).toContain('TASK_V2_OK')
    expect(eventTypes(h, task.taskId)).not.toContain('task.unknown')
  }, 150_000)

  test('broker mode: the shell command waits for router_permission_reply', async () => {
    const h = harness(undefined)   // broker (the default mode): shell/edit ask
    const task = await start(h, 'Use your shell tool to run: echo TASK_V2_PERM . Then reply with the command output.', 'perm')
    const w = await waitPhase(h, task.taskId, 'WAITING_PERMISSION', 120_000)
    const perm = w.permissions[0]
    expect(perm.toolName).toBe('shell')
    await h.data('router_permission_reply', { taskId: task.taskId, turnId: perm.turnId, permissionRequestId: perm.permissionRequestId,
      authorizationRevision: 'r1', expectedControlVersion: w.controlVersion, idempotencyKey: 'perm-allow', optionId: 'allow_once',
      expectedOwner: { executionId: w.owner.executionId, generation: w.owner.generation } })
    await waitPhase(h, task.taskId, 'QUIESCENT', 120_000)
    expect(await finalText(h, task.taskId)).toContain('TASK_V2_PERM')
  }, 180_000)

  test('a turn still running when the router stops is completed after it starts again', async () => {
    const dir = tempRoot()
    try {
      const h1 = harness(dir)
      const task = await start(h1, 'Use your shell tool to run: sleep 8 && echo TASK_V2_RESTART . Then reply with the command output.', 'restart', 'backend_policy')
      await waitPhase(h1, task.taskId, 'ACTIVE', 60_000)
      await new Promise(r => setTimeout(r, 3000))
      harnesses.splice(harnesses.indexOf(h1), 1); h1.service.stop(); h1.store.close()   // router gone mid-turn

      const h2 = harness(dir)
      await h2.ready
      const types = await waitFor(() => { const t = h2.store.getTask(task.taskId); return t?.phase === 'QUIESCENT' || t?.phase === 'CLOSED' ? eventTypes(h2, task.taskId) : undefined }, 120_000)
      console.log(`restart path: ${types.filter(t => /unknown|reconcil|owner\./.test(t)).join(', ') || '(none)'}`)
      expect(await finalText(h2, task.taskId)).toContain('TASK_V2_RESTART')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, 180_000)
})

async function waitFor<T>(fn: () => T | undefined, timeoutMs: number): Promise<T> {
  for (const end = Date.now() + timeoutMs; Date.now() < end;) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 250)) }
  throw new Error('timed out')
}
