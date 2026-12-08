import { describe, expect, test } from 'bun:test'
import { OpenCodeV2TaskBackend, v2TaskSessionId, v2TaskTurnId } from './opencode-v2'
import type { AttemptContext, BackendEvent, BackendHandle } from './backend'

/** A fake `opencode serve` 2.4.x with the shapes observed on 2.4.5 (session create/prompt idempotent per id). */
function server(opts: { promptFailures?: number; promptStatus?: number; promptStatusAfterFailures?: number; promptHtml?: boolean; createStatus?: number; html?: boolean; searchProviders?: string[] } = {}) {
  const sessions = new Map<string, { inbox: any[]; items: any[]; active: boolean; permissions: any[]; body: any }>()
  const calls: { method: string; path: string; body: any }[] = []
  let promptFailures = opts.promptFailures ?? 0
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(String(input)), path = url.pathname, method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ method, path, body })
    if (opts.html) return new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })
    if (path === '/api/info') return Response.json({ version: '2.4.5' })
    if (path === '/api/websearch/provider') return Response.json({ location: {}, data: (opts.searchProviders ?? []).map(id => ({ id, name: id })) })
    if (path === '/api/session/active') return Response.json({ data: Object.fromEntries([...sessions].filter(([, s]) => s.active).map(([id]) => [id, { type: 'running' }])) })
    if (path === '/api/session' && method === 'POST') {
      if (opts.createStatus) return Response.json({ message: 'no' }, { status: opts.createStatus })
      if (!sessions.has(body.id)) sessions.set(body.id, { inbox: [], items: [], active: false, permissions: [], body })
      return Response.json({ data: { id: body.id } })
    }
    const m = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(path)
    const s = m && sessions.get(decodeURIComponent(m[1]))
    if (!s) return Response.json({ _tag: 'SessionNotFoundError' }, { status: 404 })
    const sub = m![2] ?? ''
    if (sub === '/prompt') {
      if (promptFailures-- > 0) throw new TypeError('fetch failed')
      if (opts.promptStatusAfterFailures) return Response.json({ message: 'x' }, { status: opts.promptStatusAfterFailures })
      if (opts.promptStatus) return Response.json({ message: 'x' }, { status: opts.promptStatus })
      if (opts.promptHtml) { s.inbox.push({ id: body.id, type: 'user' }); return new Response('<html>proxy</html>', { status: 200, headers: { 'content-type': 'text/html' } }) }
      if (!s.inbox.some(i => i.id === body.id) && !s.items.some(i => i.id === body.id)) { s.inbox.push({ id: body.id, type: 'user' }); s.active = true }
      return Response.json({ data: { id: body.id, sessionID: m![1], type: 'user' } })
    }
    if (sub === '/inbox') return Response.json({ data: s.inbox })
    if (sub.startsWith('/inbox/') && method === 'DELETE') { s.inbox = s.inbox.filter(i => !sub.endsWith(i.id)); return new Response(null, { status: 204 }) }
    if (sub === '/message') {
      const newest = [...s.items].reverse(), offset = Number(url.searchParams.get('cursor') ?? 0), size = Number(url.searchParams.get('limit'))
      if (url.searchParams.has('cursor') && url.searchParams.has('order')) return Response.json({}, { status: 400 })
      const page = newest.slice(offset, offset + size)
      return Response.json({ data: page, cursor: { next: page.length ? String(offset + page.length) : null } })
    }
    if (sub === '/permission') return Response.json({ data: s.permissions })
    if (sub.startsWith('/permission/') && sub.endsWith('/reply')) { s.permissions = s.permissions.filter(p => !sub.includes(p.id)); return new Response(null, { status: 204 }) }
    if (sub === '/interrupt') { s.active = false; return Response.json({ interrupted: true }) }
    throw new Error(`unexpected ${method} ${path}`)
  }) as typeof fetch
  const sess = (id: string) => sessions.get(id)!
  return {
    fetchImpl, calls, sessions,
    /** The agent picks up the input and starts an assistant step. */
    deliver(sid: string, turn: string, msg = 'msg_a1') {
      const s = sess(sid); s.inbox = s.inbox.filter(i => i.id !== turn)
      s.items.push({ id: turn, type: 'user', text: 'x' }, { id: msg, type: 'assistant', model: { id: 'deepseek-flash', providerID: 'deepseek' }, content: [] })
    },
    part(sid: string, msg: string, part: any) { sess(sid).items.find(i => i.id === msg).content.push(part) },
    end(sid: string, outcome = 'succeeded', error?: string) { const s = sess(sid); s.items.push({ id: `msg_idle${s.items.length}`, type: 'idle', outcome, ...(error ? { error: { type: 'x', message: error } } : {}) }); s.active = false },
  }
}

const ctx = (over: Partial<AttemptContext> = {}): AttemptContext => ({
  taskId: 'task_1', executionAttemptId: 'xatt_1', executionId: 'exec_1', turnId: 'turn_1',
  candidate: { kind: 'opencode', mode: 'http_sse', model: 'deepseek/deepseek-flash' } as any,
  workdir: { canonicalPath: '/work/dir' } as any, permissionMode: 'broker', runDir: '/tmp/x', outputSchema: null, ...over,
})
const backend = (f: ReturnType<typeof server>, extra: object = {}) =>
  new OpenCodeV2TaskBackend({ baseUrl: 'http://oc.test', requestTimeoutMs: 1000, pollMs: 5, releasePollMs: 5, absentTimeoutMs: 50, fetchImpl: f.fetchImpl, ...extra })

async function openSubmit(b: OpenCodeV2TaskBackend, c = ctx()): Promise<BackendHandle> {
  const opened = await b.open(c, new AbortController().signal)
  if (opened.kind !== 'opened') throw new Error(JSON.stringify(opened))
  expect(await b.submit(c, opened.handle, { inputKind: 'text', prompt: 'do it' }, new AbortController().signal)).toEqual({ kind: 'accepted' })
  return opened.handle
}
async function collect(b: OpenCodeV2TaskBackend, h: BackendHandle, driver: () => Promise<void> | void, c = ctx()): Promise<BackendEvent[]> {
  const out: BackendEvent[] = []
  const done = (async () => { for await (const e of b.observe(c, h, new AbortController().signal)) out.push(e) })()
  await driver()
  await done
  return out
}
const tick = () => new Promise(r => setTimeout(r, 20))

describe('OpenCodeV2TaskBackend (OpenCode 2.4.x)', () => {
  test('declares a tool profile: router-checked outputSchema, reported model, web search only with a provider', async () => {
    const none = await backend(server()).capabilities()
    expect(none.toolProfile).toEqual({ webSearch: false, sandbox: 'read-only', hostUserTools: true, outputSchema: true, reportsEffectiveModel: true })
    expect((await backend(server({ searchProviders: ['exa'] })).capabilities()).toolProfile?.webSearch).toBe(true)
  })

  describe('outputSchema (checked by the router: OpenCode has no structured output)', () => {
    const schema = { type: 'object', additionalProperties: false, required: ['answer'], properties: { answer: { type: 'string' } } }
    const run = async (reply: string) => {
      const c = ctx({ outputSchema: schema }), f = server(), b = backend(f), h = await openSubmit(b, c), sid = h.backendSessionId!
      const events = await collect(b, h, () => { f.deliver(sid, h.backendTurnId); f.part(sid, 'msg_a1', { type: 'text', text: reply }); f.end(sid) }, c)
      return { f, end: events.at(-1) as any }
    }

    test('the schema rides in the prompt', async () => {
      const { f } = await run('{"answer":"x"}')
      const text = f.calls.find(c => c.path.endsWith('/prompt'))!.body.text
      expect(text.startsWith('do it\n\n')).toBe(true)
      expect(text).toContain(JSON.stringify(schema))
    })

    test('a matching answer completes as compact JSON (a ```json fence is tolerated)', async () => {
      expect((await run('```json\n{ "answer": "x" }\n```')).end).toMatchObject({ type: 'turn.ended', outcome: 'completed', finalText: '{"answer":"x"}' })
    })

    test('a non-matching answer fails the turn cleanly instead of reaching the client', async () => {
      const { end } = await run('{"answer": 3}')
      expect(end).toMatchObject({ type: 'turn.ended', outcome: 'failed', finalText: null, failureCode: 'execution_failed', effects: 'unknown' })
      expect(end.protocol.stopReason).toContain('/answer')
      const prose = (await run('Sure! The answer is x.')).end.protocol.stopReason
      expect(prose).toContain('not JSON')
      expect(prose).toContain('Sure! The answer is x.')   // kept for diagnosis
    })
  })

  test('webSearchCount counts the websearch calls that returned, not cancelled ones', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    const events = await collect(b, h, () => {
      f.deliver(sid, h.backendTurnId)
      f.part(sid, 'msg_a1', { type: 'tool', id: 'c1', name: 'websearch', state: { status: 'completed', content: [] } })
      f.part(sid, 'msg_a1', { type: 'tool', id: 'c2', name: 'websearch', state: { status: 'error', error: { message: 'Web search cancelled' } } })
      f.part(sid, 'msg_a1', { type: 'tool', id: 'c3', name: 'websearch', state: { status: 'completed', content: [] } })
      f.part(sid, 'msg_a1', { type: 'tool', id: 'c4', name: 'read', state: { status: 'completed', content: [] } })
      f.part(sid, 'msg_a1', { type: 'text', text: 'done' }); f.end(sid)
    })
    expect((events.at(-1) as any).observations).toEqual({ effectiveModel: 'deepseek/deepseek-flash', webSearchCount: 2 })
  })

  test('open creates one deterministic session per attempt with the candidate model, retry-safe', async () => {
    const f = server(), b = backend(f)
    const h = await openSubmit(b)
    expect(h.backendSessionId).toBe(v2TaskSessionId('xatt_1'))
    expect(h.backendTurnId).toBe(v2TaskTurnId('xatt_1', 'turn_1'))
    expect(h.backendTurnId).toMatch(/^msg_/)
    expect(f.calls.find(c => c.path === '/api/session')!.body).toEqual({ id: h.backendSessionId, location: { directory: '/work/dir' }, model: { id: 'deepseek-flash', providerID: 'deepseek' },
      permissions: [{ action: 'shell', resource: '*', effect: 'ask' }, { action: 'edit', resource: '*', effect: 'ask' }] })
    expect(f.calls.find(c => c.path.endsWith('/prompt'))!.body).toEqual({ id: h.backendTurnId, text: 'do it', delivery: 'steer', resume: true })
    expect(await b.open(ctx(), new AbortController().signal)).toMatchObject({ kind: 'opened', handle: { backendSessionId: h.backendSessionId } })
    expect(f.sessions.size).toBe(1)
  })

  test('backend_policy sessions are read-only: every command and file change is denied', async () => {
    const f = server()
    await backend(f).open(ctx({ executionAttemptId: 'xatt_policy', permissionMode: 'backend_policy' }), new AbortController().signal)
    expect(f.calls.find(c => c.path === '/api/session')!.body.permissions).toEqual([{ action: 'shell', resource: '*', effect: 'deny' }, { action: 'edit', resource: '*', effect: 'deny' }])
  })

  test('open rejections map to not_sent codes', async () => {
    expect(await backend(server({ createStatus: 429 })).open(ctx(), new AbortController().signal)).toMatchObject({ kind: 'not_sent', code: 'rate_limited' })
    expect(await backend(server({ createStatus: 401 })).open(ctx(), new AbortController().signal)).toMatchObject({ kind: 'not_sent', code: 'authentication_invalid' })
    expect(await backend(server({ html: true })).open(ctx(), new AbortController().signal)).toMatchObject({ kind: 'not_sent', code: 'backend_unavailable' })
    expect(await backend(server()).open(ctx({ candidate: { kind: 'opencode', mode: 'http_sse', model: 'no-slash' } as any }), new AbortController().signal)).toMatchObject({ kind: 'not_sent', code: 'model_unavailable' })
  })

  test('a lost prompt acknowledgement is re-sent with the same id: accepted, one input', async () => {
    const f = server({ promptFailures: 2 }), b = backend(f)
    const h = await openSubmit(b)
    expect(f.calls.filter(c => c.path.endsWith('/prompt')).map(c => c.body.id)).toEqual([h.backendTurnId, h.backendTurnId, h.backendTurnId])
    expect(f.sessions.get(h.backendSessionId!)!.inbox).toHaveLength(1)
  })

  test('submit rejections: 429 rate_limited, native goal unsupported, persistent transport failure unknown', async () => {
    const c = ctx(), s = new AbortController().signal
    const rl = backend(server({ promptStatus: 429 })); const h1 = (await rl.open(c, s) as any).handle
    expect(await rl.submit(c, h1, { inputKind: 'text', prompt: 'x' }, s)).toMatchObject({ kind: 'not_sent', code: 'rate_limited' })
    expect(await rl.submit(c, h1, { inputKind: 'native_goal', prompt: 'x' }, s)).toMatchObject({ kind: 'not_sent', code: 'capability_unavailable' })
    const down = backend(server({ promptFailures: 9 })); const h2 = (await down.open(c, s) as any).handle
    expect(await down.submit(c, h2, { inputKind: 'text', prompt: 'x' }, s)).toMatchObject({ kind: 'unknown' })
  })

  test('never claims not-sent without proof: an unreadable 2xx, or a 4xx after an ambiguous attempt, is unknown', async () => {
    const c = ctx(), s = new AbortController().signal
    const html = backend(server({ promptHtml: true })); const h1 = (await html.open(c, s) as any).handle
    expect(await html.submit(c, h1, { inputKind: 'text', prompt: 'x' }, s)).toMatchObject({ kind: 'unknown' })
    const late = backend(server({ promptFailures: 1, promptStatusAfterFailures: 409 })); const h2 = (await late.open(c, s) as any).handle
    expect(await late.submit(c, h2, { inputKind: 'text', prompt: 'x' }, s)).toMatchObject({ kind: 'unknown' })
  })

  test('observe: delivery, text snapshots, tools, then completion with the last message\'s text', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    const events = await collect(b, h, async () => {
      await tick(); f.deliver(sid, h.backendTurnId)
      f.part(sid, 'msg_a1', { type: 'text', text: 'checking' })
      f.part(sid, 'msg_a1', { type: 'tool', id: 'call_1', name: 'shell', state: { status: 'running', input: {} } })
      await tick()
      f.part(sid, 'msg_a1', { type: 'text', text: '' })
      f.sessions.get(sid)!.items.find(i => i.id === 'msg_a1').content[1].state = { status: 'completed', input: {}, content: [{ type: 'text', text: 'ok' }] }
      f.sessions.get(sid)!.items.push({ id: 'msg_a2', type: 'assistant', model: { id: 'deepseek-flash', providerID: 'deepseek' }, content: [{ type: 'text', text: 'done: ' }, { type: 'text', text: 'ALL GOOD' }] })
      f.end(sid)
    })
    expect(events[0]).toEqual({ type: 'delivery', status: 'accepted' })
    expect(events.filter(e => e.type === 'tool')).toEqual([
      { type: 'tool', toolCallId: 'call_1', name: 'shell', status: 'started' },
      { type: 'tool', toolCallId: 'call_1', name: 'shell', status: 'completed' },
    ])
    expect(events.filter(e => e.type === 'text').map(e => (e as any).streamId)).toEqual(['msg_a1:text:0', 'msg_a2:text:0', 'msg_a2:text:1'])
    expect(events.at(-1)).toMatchObject({ type: 'turn.ended', outcome: 'completed', finalText: 'done: ALL GOOD', effects: 'unknown', observations: { effectiveModel: 'deepseek/deepseek-flash' } })
  })

  test('a tool-free completion proves no effects', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    const events = await collect(b, h, async () => { f.deliver(sid, h.backendTurnId); f.part(sid, 'msg_a1', { type: 'text', text: 'hi' }); f.end(sid) })
    expect(events.at(-1)).toMatchObject({ outcome: 'completed', finalText: 'hi', effects: 'none' })
  })

  test('permission: requested with the tool call, reply sends {decision}, cleared once answered', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    const events = await collect(b, h, async () => {
      f.deliver(sid, h.backendTurnId)
      f.sessions.get(sid)!.permissions.push({ id: 'per_1', sessionID: sid, action: 'shell', resources: ['echo hi'], source: { type: 'tool', messageID: 'msg_a1', id: 'call_9' } })
      await tick()
      expect(await b.replyPermission(ctx(), h, 'per_1', 'allow_once')).toBe('confirmed')
      await tick(); f.part(sid, 'msg_a1', { type: 'text', text: 'hi' }); f.end(sid)
    })
    expect(events.filter(e => e.type.startsWith('permission'))).toEqual([
      { type: 'permission.requested', backendRequestId: 'per_1', toolCallId: 'call_9', toolName: 'shell', description: 'shell: echo hi' },
      { type: 'permission.cleared', backendRequestId: 'per_1' },
    ])
    expect(f.calls.find(c => c.path.endsWith('/reply'))!.body).toEqual({ decision: 'once' })
  })

  test('a permission answered just before the turn ends is still cleared', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    const events = await collect(b, h, async () => {
      f.deliver(sid, h.backendTurnId)
      f.sessions.get(sid)!.permissions.push({ id: 'per_2', sessionID: sid, action: 'edit', resources: ['a.txt'], source: { type: 'tool', messageID: 'msg_a1', id: 'c' } })
      await tick()
      f.sessions.get(sid)!.permissions = []; f.end(sid)   // answered and finished between two polls
    })
    expect(events.filter(e => e.type.startsWith('permission')).map(e => e.type)).toEqual(['permission.requested', 'permission.cleared'])
    expect(events.at(-1)?.type).toBe('turn.ended')
  })

  test('failed and interrupted executions end the turn accordingly', async () => {
    for (const [outcome, expected] of [['failed', 'failed'], ['interrupted', 'cancelled']] as const) {
      const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
      const events = await collect(b, h, () => { f.deliver(sid, h.backendTurnId); f.end(sid, outcome, outcome === 'failed' ? 'provider said no' : undefined) })
      expect(events.at(-1)).toMatchObject({ type: 'turn.ended', outcome: expected, finalText: null, ...(outcome === 'failed' ? { failureCode: 'execution_failed', protocol: { stopReason: 'provider said no' } } : {}) })
    }
  })

  test('after a router restart a new backend instance re-derives the whole turn from the session', async () => {
    const f = server(), h = await openSubmit(backend(f)), sid = h.backendSessionId!
    f.deliver(sid, h.backendTurnId); f.part(sid, 'msg_a1', { type: 'text', text: 'written while down' }); f.end(sid)
    const events = await collect(backend(f), h, () => {})
    expect(events.map(e => e.type)).toEqual(['delivery', 'text', 'turn.ended'])
    expect(events.at(-1)).toMatchObject({ outcome: 'completed', finalText: 'written while down' })
  })

  test('foreign input, a vanished session and a never-arriving prompt end observation as lost', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    const foreign = await collect(b, h, () => { f.deliver(sid, h.backendTurnId); f.sessions.get(sid)!.items.push({ id: 'msg_other', type: 'user' }) })
    expect(foreign.at(-1)).toMatchObject({ type: 'lost', detail: expect.stringContaining('another client') })
    const gone = await collect(b, { ...h, backendSessionId: 'ses_missing' }, () => {})
    expect(gone).toEqual([{ type: 'lost', detail: 'OpenCode session disappeared during the turn' }])
    const f2 = server(), b2 = backend(f2), opened = (await b2.open(ctx(), new AbortController().signal) as any).handle
    const never = await collect(b2, opened, () => {})
    expect(never.at(-1)).toMatchObject({ type: 'lost', detail: expect.stringContaining('neither queued nor stored') })
  })

  test('locate: running while queued or in progress, ended at idle, absent, missing', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    expect(await b.locate(ctx(), h)).toBe('running')
    f.deliver(sid, h.backendTurnId); expect(await b.locate(ctx(), h)).toBe('running')
    f.end(sid); expect(await b.locate(ctx(), h)).toBe('ended')
    expect(await b.locate(ctx(), { ...h, backendTurnId: 'msg_other' })).toBe('absent')
    expect(await b.locate(ctx(), { ...h, backendSessionId: 'ses_missing' })).toBe('missing')
  })

  test('release interrupts a running session, refuses while a tool still runs, accepts a vanished session', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    f.deliver(sid, h.backendTurnId)
    expect(await b.release(ctx(), h, 100)).toMatchObject({ released: true })
    expect(f.calls.some(c => c.path.endsWith('/interrupt') && c.body === null)).toBe(true)
    f.part(sid, 'msg_a1', { type: 'tool', id: 'c', name: 'shell', state: { status: 'running', input: {} } })
    expect(await b.release(ctx(), h, 100)).toMatchObject({ released: false, detail: expect.stringContaining('tool part') })
    expect(await b.release(ctx(), { ...h, backendSessionId: 'ses_missing' }, 100)).toMatchObject({ released: true })
  })

  test('release withdraws our own still-queued prompt before calling the owner settled', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    f.sessions.get(sid)!.active = false   // acknowledged, queued, not yet running
    expect(await b.release(ctx(), h, 50)).toMatchObject({ released: true })
    expect(f.calls.some(c => c.method === 'DELETE' && c.path.endsWith(`/inbox/${h.backendTurnId}`))).toBe(true)
    expect(f.sessions.get(sid)!.inbox).toEqual([])
  })

  test('an ended turn wins over a later foreign input', async () => {
    const f = server(), b = backend(f), h = await openSubmit(b), sid = h.backendSessionId!
    f.deliver(sid, h.backendTurnId); f.part(sid, 'msg_a1', { type: 'text', text: 'mine' }); f.end(sid)
    f.sessions.get(sid)!.items.push({ id: 'msg_later', type: 'user' })
    expect((await collect(b, h, () => {})).at(-1)).toMatchObject({ type: 'turn.ended', finalText: 'mine' })
  })

  test('capabilities: available on a JSON /api/info, unavailable when the server answers HTML', async () => {
    expect(await backend(server()).capabilities()).toMatchObject({ available: true, features: { isolatedSession: true, recoverAcceptedTurn: true } })
    expect(await backend(server({ html: true })).capabilities()).toMatchObject({ available: false, availabilityReason: expect.stringContaining('non-JSON') })
  })

  test('requests carry Basic auth when a password is configured', async () => {
    process.env.OC_V2_TASK_PW = 'pw'
    try {
      const seen: string[] = []
      const f = server(); const wrapped = (async (u: any, i: any = {}) => { seen.push(i.headers?.Authorization ?? ''); return f.fetchImpl(u, i) }) as typeof fetch
      await new OpenCodeV2TaskBackend({ baseUrl: 'http://oc.test', requestTimeoutMs: 1000, passwordEnv: 'OC_V2_TASK_PW', fetchImpl: wrapped }).capabilities()
      expect(seen.length).toBeGreaterThan(0)
      expect(new Set(seen)).toEqual(new Set([`Basic ${Buffer.from('opencode:pw').toString('base64')}`]))
    } finally { delete process.env.OC_V2_TASK_PW }
  })
})
