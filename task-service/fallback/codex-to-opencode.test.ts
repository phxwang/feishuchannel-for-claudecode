/**
 * The research-card shape end to end: a strict outputSchema, codex/exec primary,
 * OpenCode 2.4.x fallback. Prepare must accept the pair, a spent codex usage
 * limit must hand over, and OpenCode's answer is held to the same schema.
 */
import { afterEach, expect, test } from 'bun:test'
import { authorization, makeHarness, prepareArgs, tempRoot, waitPhase, type Harness } from '../test-helpers'
import { CodexExecBackend } from '../backends/codex-exec'
import { installFakeCodex } from '../backends/codex-exec-fixture'
import { OpenCodeV2TaskBackend } from '../backends/opencode-v2'

const SCHEMA = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'], additionalProperties: false }
const CODEX = { kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null }
const OPENCODE = { kind: 'opencode', mode: 'http_sse', model: 'deepseek/deepseek-flash', variant: null }

let h: Harness | undefined
afterEach(() => { h?.service.stop(); h = undefined })

/** An `opencode serve` 2.4.x stand-in that answers every prompt at once with `reply` after one search. */
function answeringOpenCode(reply: string): typeof fetch {
  const sessions = new Map<string, any[]>()
  return (async (input: any, init: any = {}) => {
    const path = new URL(String(input)).pathname, body = init.body ? JSON.parse(init.body) : null
    if (path === '/api/info') return Response.json({ version: '2.4.5' })
    if (path === '/api/websearch/provider') return Response.json({ data: [{ id: 'exa', name: 'Exa' }] })
    if (path === '/api/session/active') return Response.json({ data: {} })
    if (path === '/api/session') { sessions.set(body.id, sessions.get(body.id) ?? []); return Response.json({ data: { id: body.id } }) }
    const [, sid, sub] = /^\/api\/session\/([^/]+)(\/.*)$/.exec(path)!
    const items = sessions.get(sid)!
    if (sub === '/prompt') {
      if (!items.length) items.push({ id: body.id, type: 'user', text: body.text },
        { id: 'msg_a1', type: 'assistant', model: { id: 'deepseek-flash', providerID: 'deepseek' }, content: [
          { type: 'tool', id: 'c1', name: 'websearch', state: { status: 'completed', content: [] } }, { type: 'text', text: reply }] },
        { id: 'msg_idle', type: 'idle', outcome: 'succeeded' })
      return Response.json({ data: { id: body.id } })
    }
    if (sub === '/inbox' || sub === '/permission') return Response.json({ data: [] })
    if (sub === '/message') return Response.json({ data: [...items].reverse(), cursor: { next: null } })
    throw new Error(`unexpected ${path}`)
  }) as typeof fetch
}

async function run(reply: string) {
  const dir = tempRoot()
  const fake = installFakeCodex(dir, 'usage_limit')
  h = makeHarness({
    dir,
    backends: [
      new CodexExecBackend({ bin: fake.bin, codexHome: fake.codexHome, search: true, ignoreUserConfig: true, pollMs: 20 }),
      new OpenCodeV2TaskBackend({ baseUrl: 'http://oc.test', requestTimeoutMs: 1000, pollMs: 10, fetchImpl: answeringOpenCode(reply) }),
    ],
    config: { backends: { codex: { exec: { codexHome: fake.codexHome } }, opencode: { models: [OPENCODE.model] } } },
  })
  const base = prepareArgs(h, { permissionMode: 'backend_policy' })
  const args = {
    ...base, backend: CODEX,
    assignment: { ...base.assignment, outputSchema: SCHEMA },
    policy: { ...base.policy, fallback: { ...base.policy.fallback, enabled: true, maxSwitches: 1, candidates: [CODEX, OPENCODE],
      triggerOn: [{ code: 'quota_exhausted', stage: 'clean_failure' }, { code: 'rate_limited', stage: 'clean_failure' }] } },
  }
  const prepared = await h.call('router_task_prepare', args)
  expect(prepared.error).toBeNull()   // was UNSUPPORTED_CAPABILITY: opencode did not accept outputSchema
  const preparedTask = (prepared.data as any).task
  const task = (await h.data('router_task_start', { taskId: preparedTask.taskId, idempotencyKey: 'start-1',
    expectedControlVersion: preparedTask.controlVersion, authorization: authorization(args as any, h.clock) })).task
  const w = await waitPhase(h, task.taskId, 'WAITING_AUTHORIZATION', 5000)
  expect(w.pendingAuthorization).toMatchObject({ action: 'fallback_dispatch', candidateIndex: 1, triggerCode: 'quota_exhausted' })
  await h.data('router_task_authorize', {
    taskId: task.taskId, idempotencyKey: 'az1', expectedControlVersion: w.controlVersion, expectedOwner: null,
    transitionRequestId: w.pendingAuthorization!.transitionRequestId, decision: 'allow',
    authorization: { ...authorization(args as any, h.clock), transitionSha256: w.pendingAuthorization!.transitionSha256 },
  })
  await waitPhase(h, task.taskId, 'QUIESCENT', 5000)
  return h.data('router_task_result', { taskId: task.taskId })
}

test('codex out of quota → OpenCode answers in the required format, with model and searches reported', async () => {
  const result = await run('{"answer": "from deepseek"}')
  expect(result.executionAttempts.map((a: any) => a.outcome)).toEqual(['failed', 'completed'])
  expect(result.executionAttempts[1]).toMatchObject({ effectiveModel: 'deepseek/deepseek-flash', webSearchCount: 1 })
  expect(result.turns.at(-1).finalText).toBe('{"answer":"from deepseek"}')
})

test('an OpenCode answer outside the format fails the task instead of reaching the client', async () => {
  const result = await run('Sure, the answer is: from deepseek')
  expect(result.executionAttempts.map((a: any) => a.outcome)).toEqual(['failed', 'failed'])
  expect(result.turns.at(-1).finalText ?? null).toBeNull()
})
