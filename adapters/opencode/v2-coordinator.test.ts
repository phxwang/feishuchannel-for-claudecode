import { describe, expect, test } from 'bun:test'
import { V2SessionCoordinator, nativeInputId, coordinatorKey } from './v2-coordinator'
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean) { for (let n = 0; n < 400; n++) { if (check()) return; await sleep(5) }; throw new Error('condition timed out') }
const SID = 'ses_test'

/**
 * A fake `opencode serve` 2.4.x shaped after a real 2.4.5 run: global `/api/event` (server.connected first,
 * per-session durable seq), `/inbox`, `/message` (newest-first pages, user/assistant/idle items), idempotent
 * `/prompt`, `/permission`, `/interrupt`. Tests drive the agent: deliver → step → text/tool → end.
 */
function fixture(options: { lostAck?: boolean; denied?: boolean; idleTimeoutMs?: number; sse?: boolean; pageSize?: number } = {}) {
  const items: any[] = [], inbox: any[] = [], permissions: any[] = [], posts: any[] = [], started: string[] = [], settled: any[] = [], emitted: any[] = []
  const auth: string[] = []
  let busy = false, streams = 0, seq = 0
  let sessionModel: any = { id: 'm1', providerID: 'p1', variant: 'default' }
  const modelPosts: any[] = []
  const controllers = new Set<ReadableStreamDefaultController<Uint8Array>>()
  const emit = (type: string, data: any = {}, durable = true) => {
    const event = { id: `evt_${seq + 1}`, type, data: { sessionID: SID, ...data }, ...(durable ? { durable: { aggregateID: SID, seq: ++seq, version: 1 } } : {}) }
    for (const c of controllers) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  }
  const fetcher = (async (input: any, init: any = {}) => {
    const url = new URL(String(input)), path = url.pathname, method = init.method ?? 'GET'
    auth.push(init.headers?.Authorization ?? '')
    if (path === '/api/session/active') return Response.json({ data: busy ? { [SID]: { type: 'running' } } : {} })
    if (path === `/api/session/${SID}` && method === 'GET') return Response.json({ data: { id: SID, model: sessionModel } })
    if (path.endsWith('/model') && method === 'POST') { sessionModel = JSON.parse(init.body).model; modelPosts.push(sessionModel); return new Response(null, { status: 204 }) }
    if (path === '/api/event') {
      streams++
      if (!options.sse) return new Response('', { status: 503 })
      return new Response(new ReadableStream({ start(controller) {
        controllers.add(controller)
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: 'evt_0', type: 'server.connected', data: { stream: 'x' } })}\n\n`))
        init.signal.addEventListener('abort', () => { controllers.delete(controller); controller.close() }, { once: true })
      } }), { headers: { 'content-type': 'text/event-stream' } })
    }
    if (path.endsWith('/inbox')) return Response.json({ data: inbox })
    if (path.endsWith('/message')) {
      if (url.searchParams.has('cursor') && url.searchParams.has('order')) return Response.json({ _tag: 'InvalidCursorError', message: 'Cursor cannot be combined with order' }, { status: 400 })
      const size = Number(url.searchParams.get('limit')), offset = Number(url.searchParams.get('cursor') ?? 0)
      const newestFirst = [...items].reverse(), page = newestFirst.slice(offset, offset + Math.min(size, options.pageSize ?? size))
      const next = page.length ? String(offset + page.length) : null  // like 2.4.5: the end is an empty page
      return Response.json({ data: page, cursor: { next, previous: null } })
    }
    if (path.endsWith('/permission')) return Response.json({ data: permissions })
    if (path.includes('/permission/') && path.endsWith('/reply')) { posts.push(JSON.parse(init.body)); return new Response(null, { status: 204 }) }
    if (path.endsWith('/interrupt')) { posts.push({ interrupt: init.body ?? null }); busy = false; return Response.json({ interrupted: true }) }
    if (path.endsWith('/prompt')) {
      const body = JSON.parse(init.body); posts.push(body)
      if (options.denied) return Response.json({ message: 'conflict' }, { status: 409 })
      const item = { id: body.id, sessionID: SID, type: 'user', payload: { text: body.text }, delivery: body.delivery }
      inbox.push(item); busy = true
      emit('session.inbox.enqueued', { inboxID: body.id, item: { type: 'user', payload: item.payload, delivery: body.delivery } })
      if (options.lostAck) throw new Error('lost acknowledgement')
      return Response.json({ data: item })
    }
    throw new Error(`unexpected ${method} ${path}`)
  }) as typeof fetch
  process.env.V2_TEST_PW = 'pw'
  const coordinator = new V2SessionCoordinator({ baseUrl: 'http://localhost:123', directory: '/tmp', sessionId: SID, passwordEnv: 'V2_TEST_PW',
    requestTimeoutMs: 100, idleTimeoutMs: options.idleTimeoutMs ?? 10000, hardCapMs: 10000, pollMs: 5 }, {
    started: id => { started.push(id) }, event: (id, e) => { emitted.push({ id, ...e }) },
    settled: async (id, texts, outcome) => { settled.push({ id, texts, outcome }) },
  }, fetcher)
  /** The agent takes an input out of the inbox (a user item in /message), then starts an assistant step. */
  const deliver = (id: string, msg: string, type = 'user') => {
    const at = inbox.findIndex(i => i.id === id); const [item] = at >= 0 ? inbox.splice(at, 1) : [{ id }]
    busy = true
    items.push({ id, type, time: { created: 1 }, ...(type === 'user' ? { text: item.payload?.text ?? '' } : {}) })
    emit('session.execution.started'); emit('session.inbox.delivered', { inboxID: id })
    items.push({ id: msg, type: 'assistant', time: { created: 1 }, content: [] })
    emit('session.step.started', { assistantMessageID: msg })
  }
  const text = (msg: string, value: string) => {
    const message = items.find(i => i.id === msg)
    const ordinal = message.content.filter((p: any) => p.type === 'text').length
    message.content.push({ type: 'text', text: value })
    emit('session.text.ended', { assistantMessageID: msg, ordinal, text: value })
  }
  const end = (outcome: 'succeeded' | 'failed' | 'interrupted' = 'succeeded', error?: string) => {
    items.push({ id: `msg_idle${items.length}`, type: 'idle', time: { created: 1 }, outcome, ...(error ? { error: { type: 'x', message: error } } : {}) })
    busy = false; emit(`session.execution.${outcome}`, error ? { error: { type: 'x', message: error } } : {})
  }
  const queuedInput = (id: string) => inbox.push({ id, sessionID: SID, type: 'user', payload: { text: 'x' }, delivery: 'queue' })
  /** The input leaves the inbox and is stored, but no step has been recorded yet, and /active briefly reads idle. */
  const deliverOnly = (id: string) => {
    const at = inbox.findIndex(i => i.id === id); inbox.splice(at, 1)
    items.push({ id, type: 'user', time: { created: 1 }, text: 'x' }); busy = false
  }
  return { coordinator, items, inbox, permissions, posts, started, settled, emitted, auth, emit, deliver, deliverOnly, text, end, queuedInput,
    streams: () => streams, models: () => modelPosts, busy: () => busy }
}
const input = (m: string) => nativeInputId(SID, m)

describe('native v2 (OpenCode 2.4.x) execution groups', () => {
  test('a turn completes at its idle item; every request carries Basic auth', async () => {
    const f = fixture()
    const a = await f.coordinator.submit('chat1', 'A', 'one')
    expect(a).toMatchObject({ joined: false, status: 'admitted' })
    expect(f.posts[0]).toEqual({ id: input('A'), text: 'one', delivery: 'steer', resume: true })
    f.deliver(input('A'), 'ma'); f.text('ma', 'ok')
    await sleep(30)
    expect(f.settled).toEqual([])  // not over before its idle item
    f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0]).toMatchObject({ id: a.groupId, texts: [{ messageId: 'ma', partId: 'text:0', text: 'ok' }], outcome: {} })
    expect(new Set(f.auth)).toEqual(new Set([`Basic ${Buffer.from('opencode:pw').toString('base64')}`]))
  })

  test('per-chat thinking variant is applied to the session before a fresh turn, never mid-execution', async () => {
    const f = fixture()
    await f.coordinator.submit('chat1', 'A', 'one', 'steer', { variant: 'high' })
    expect(f.models()).toEqual([{ id: 'm1', providerID: 'p1', variant: 'high' }])
    await f.coordinator.submit('chat1', 'B', 'two', 'steer', { variant: 'low' })
    expect(f.models()).toHaveLength(1)
    f.deliver(input('A'), 'ma'); f.text('ma', 'done'); f.deliver(input('B'), 'mb'); f.text('mb', 'done'); f.end()
    await until(() => f.settled.length === 1)
    await f.coordinator.submit('chat1', 'C', 'three', 'steer', { model: { id: 'deepseek-flash', providerID: 'deepseek' }, variant: 'max' })
    expect(f.models().at(-1)).toEqual({ id: 'deepseek-flash', providerID: 'deepseek', variant: 'max' })
  })

  test('a fresh turn without a variant keeps the session model untouched', async () => {
    const f = fixture()
    await f.coordinator.submit('chat1', 'A', 'one')
    expect(f.models()).toEqual([])
  })

  test('steer B/C joins busy A: one owner, one stream, every step\'s text in order', async () => {
    const f = fixture({ sse: true })
    const a = await f.coordinator.submit('chat1', 'A', 'start')
    f.deliver(input('A'), 'ma'); f.emit('session.tool.input.started', { assistantMessageID: 'ma', id: 'call1', name: 'bash' })
    f.emit('session.tool.called', { assistantMessageID: 'ma', id: 'call1', input: {}, executed: true })
    await until(() => f.emitted.some(e => e.type === 'tool.started'))
    const b = await f.coordinator.submit('chat1', 'B', 'constraint')
    const c = await f.coordinator.submit('chat1', 'C', 'more')
    expect(b.joined).toBe(true); expect(c.groupId).toBe(a.groupId)
    f.text('ma', 'checking'); f.deliver(input('B'), 'mb'); f.deliver(input('C'), 'mc'); f.text('mc', 'conclusion'); f.end()
    await until(() => f.settled.length === 1)
    expect(f.started.length).toBe(1); expect(f.streams()).toBe(1)
    expect(f.emitted.find(e => e.type === 'tool.started')).toMatchObject({ toolName: 'bash', callId: 'call1', messageId: 'ma' })
    expect(f.settled[0].texts.map((p: any) => p.text)).toEqual(['checking', 'conclusion'])
    expect(f.posts.map(x => x.delivery)).toEqual(['steer', 'steer', 'steer'])
  })

  test('an idle item from before a steered input never closes the group early', async () => {
    const f = fixture(), a = await f.coordinator.submit('chat1', 'A', 'one')
    f.deliver(input('A'), 'ma'); f.text('ma', 'first')
    expect((await f.coordinator.submit('chat1', 'B', 'more')).groupId).toBe(a.groupId)
    f.end()                     // A's execution ends while B is still queued
    f.deliverOnly(input('B'))   // B is stored: [user A, ma, idle, user B]; nothing recorded for B yet
    await sleep(60)
    expect(f.settled).toEqual([])
    f.items.push({ id: 'mb', type: 'assistant', time: { created: 1 }, content: [{ type: 'text', text: 'second' }] }); f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0].texts.map((p: any) => p.text)).toEqual(['first', 'second'])
  })

  test('/stop and foreign input mark the coordinator suspended (the router then binds a fresh session)', async () => {
    const f = fixture(); await f.coordinator.submit('chat', 'A', 'one')
    expect(f.coordinator.isSuspended).toBe(false)
    await f.coordinator.stop('chat')
    expect(f.coordinator.isSuspended).toBe(true)
  })

  test('an input the server never received does not stop other groups from settling', async () => {
    const f = fixture({ pageSize: 2 })
    for (let i = 0; i < 30; i++) f.items.push({ id: `msg_old${i}`, type: 'idle', outcome: 'succeeded' })
    const a = await f.coordinator.submit('chat', 'A', 'one')
    f.deliver(input('A'), 'ma'); f.text('ma', 'done'); f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0]).toMatchObject({ id: a.groupId, texts: [{ text: 'done' }] })
  })

  test('queue stays a separate group, completed only after its own idle item', async () => {
    const f = fixture(), a = await f.coordinator.submit('chat1', 'A', 'one')
    f.deliver(input('A'), 'ma'); f.text('ma', 'one done')
    const q = await f.coordinator.submit('chat1', 'Q', 'two', 'queue')
    expect(q.joined).toBe(false); expect(q.groupId).not.toBe(a.groupId)
    f.end(); await until(() => f.settled.some(x => x.id === a.groupId))
    expect(f.settled.some(x => x.id === q.groupId)).toBe(false)
    f.deliver(input('Q'), 'mq'); f.text('mq', 'queue done'); f.end()
    await until(() => f.settled.length === 2)
    expect(f.settled[1].texts.map((p: any) => p.text)).toEqual(['queue done'])
  })

  test('new input after idle creates a new owner instead of suppressing its reply', async () => {
    const f = fixture(), a = await f.coordinator.submit('chat1', 'A', 'one')
    f.deliver(input('A'), 'ma'); f.text('ma', 'done'); f.end()
    await until(() => f.settled.length === 1)
    const b = await f.coordinator.submit('chat1', 'B', 'new')
    expect(b.joined).toBe(false); expect(b.groupId).not.toBe(a.groupId)
    f.deliver(input('B'), 'mb'); f.text('mb', 'new done'); f.end()
    await until(() => f.settled.length === 2)
    expect(f.settled[1].texts.map((p: any) => p.text)).toEqual(['new done'])
  })

  test('duplicate Feishu input never POSTs twice, and an unknown ack does not fall back', async () => {
    const f = fixture({ lostAck: true }), a = await f.coordinator.submit('chat1', 'A', 'one')
    expect(a.status).toBe('outcome_unknown')
    expect(await f.coordinator.submit('chat1', 'A', 'one')).toEqual(a); expect(f.posts.length).toBe(1)
    f.deliver(input('A'), 'ma'); f.text('ma', 'recovered'); f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0].texts.map((p: any) => p.text)).toEqual(['recovered'])
  })

  test('cross-chat insertion refused; a foreign user input never leaks its assistant text', async () => {
    const f = fixture(); await f.coordinator.submit('chat1', 'A', 'one')
    await expect(f.coordinator.submit('chat2', 'B', 'foreign')).rejects.toThrow('another chat')
    f.deliver(input('A'), 'ma'); f.deliver('msg_external', 'foreign'); f.text('foreign', 'SECRET'); f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0].texts).toEqual([]); expect(f.settled[0].outcome.reason).toBe('external_input_detected')
  })

  test('the agent\'s own synthetic inbox items are not foreign input', async () => {
    const f = fixture({ sse: true }); await f.coordinator.submit('chat1', 'A', 'one')
    f.deliver(input('A'), 'ma')
    f.emit('session.inbox.enqueued', { inboxID: 'msg_compaction', item: { type: 'compaction' } })
    f.emit('session.inbox.delivered', { inboxID: 'msg_compaction' })
    f.text('ma', 'fine'); f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0]).toMatchObject({ texts: [{ text: 'fine' }], outcome: {} })
  })

  test('HTTP conflict is not retried; stable IDs scope sessions', async () => {
    const f = fixture({ denied: true })
    await expect(f.coordinator.submit('chat1', 'A', 'one')).rejects.toThrow('409')
    expect(f.posts.length).toBe(1)
    expect(nativeInputId('s1', 'm')).not.toBe(nativeInputId('s2', 'm'))
    expect(coordinatorKey('http://host/', '/tmp', 's')).not.toBe(coordinatorKey('http://host/', '/tmp', 'other'))
  })

  test('permission is owned by its assistant source; reply uses {decision}; stop interrupts without a body', async () => {
    const f = fixture(); await f.coordinator.submit('chat', 'A', 'one')
    f.deliver(input('A'), 'ma')
    f.permissions.push({ id: 'per_foreign', sessionID: SID, action: 'bash', resources: [], source: { type: 'tool', messageID: 'foreign', id: 'c0' } },
      { id: 'per_owned', sessionID: SID, action: 'bash', resources: [], source: { type: 'tool', messageID: 'ma', id: 'c1' } })
    await until(() => f.emitted.some(e => e.type === 'permission.requested'))
    expect(f.emitted.filter(e => e.type === 'permission.requested').map(e => e.requestId)).toEqual(['per_owned'])
    await f.coordinator.respondPermission('per_owned', false)
    expect(f.posts.at(-1)).toEqual({ decision: 'reject' })
    await f.coordinator.stop('chat')
    expect(f.posts.at(-1)).toEqual({ interrupt: null })
    await expect(f.coordinator.submit('chat', 'B', 'new')).rejects.toThrow('待处理输入未删除')
    expect(f.settled[0].outcome.reason).toBe('interrupted')
  })

  test('with the live stream down, ownership, permissions and the final reply come from /message', async () => {
    const f = fixture({ sse: false }); await f.coordinator.submit('chat', 'A', 'one')
    f.deliver(input('A'), 'ma')
    f.permissions.push({ id: 'per_1', sessionID: SID, action: 'edit', resources: [], source: { type: 'tool', messageID: 'ma', id: 'c1' } })
    await until(() => f.emitted.some(e => e.type === 'permission.requested'))
    f.permissions.length = 0
    f.text('ma', 'from projection'); f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0].texts.map((p: any) => p.text)).toEqual(['from projection'])
  })

  test('a failed execution closes with its error, keeping the text it produced', async () => {
    const f = fixture(); await f.coordinator.submit('chat', 'A', 'one')
    f.deliver(input('A'), 'ma'); f.text('ma', 'partial'); f.end('failed', 'provider rejected the key')
    await until(() => f.settled.length === 1)
    expect(f.settled[0].outcome).toEqual({ reason: 'execution_failed', detail: 'provider rejected the key' })
    expect(f.settled[0].texts.map((p: any) => p.text)).toEqual(['partial'])
  })

  test('a long session pages back only as far as the open input', async () => {
    const f = fixture({ pageSize: 3 })
    for (let i = 0; i < 20; i++) f.items.push({ id: `msg_old${i}`, type: i % 3 === 2 ? 'idle' : i % 3 ? 'assistant' : 'user', outcome: 'succeeded', content: [{ type: 'text', text: 'OLD' }] })
    await f.coordinator.submit('chat', 'A', 'one')
    f.deliver(input('A'), 'ma'); f.text('ma', 'a1'); f.text('ma', 'a2'); f.end()
    await until(() => f.settled.length === 1)
    expect(f.settled[0].texts).toEqual([{ messageId: 'ma', partId: 'text:0', text: 'a1' }, { messageId: 'ma', partId: 'text:1', text: 'a2' }])
  })

  test('completed tool files are delivered as attachments', async () => {
    const f = fixture(); await f.coordinator.submit('chat', 'A', 'one')
    f.deliver(input('A'), 'ma')
    f.items.find(i => i.id === 'ma').content.push({ type: 'tool', id: 'c', name: 'screenshot', state: { status: 'completed', input: {}, content: [{ type: 'file', uri: 'data:image/png;base64,AA==', mime: 'image/png', name: 'shot.png' }] }, time: { created: 1 } })
    f.end()
    await until(() => f.settled.length === 1)
    expect(f.emitted.filter(e => e.type === 'attachment.completed')).toEqual([expect.objectContaining({ mime: 'image/png', dataUrl: 'data:image/png;base64,AA==', filename: 'shot.png' })])
  })

  test('configured idle timeout closes display without claiming remote cancellation, keeps confirmed partial text', async () => {
    const f = fixture({ idleTimeoutMs: 50, sse: true }); await f.coordinator.submit('chat', 'A', 'one')
    f.deliver(input('A'), 'ma'); f.text('ma', 'partial')
    await until(() => f.settled.length === 1)
    expect(f.settled[0].outcome.reason).toBe('task_timeout')
    expect(f.settled[0].outcome.detail).toContain('0.05秒')
    expect(f.settled[0].texts[0].text).toBe('partial')
  })

  test('a reused session with queued input is refused before any new prompt can wake it', async () => {
    const f = fixture()
    f.queuedInput('msg_previous_pending')
    await expect(f.coordinator.submit('chat', 'A', 'one')).rejects.toThrow('未消费输入')
    expect(f.posts).toEqual([]); expect(f.started).toEqual([])
  })

  test('a server that answers with HTML is reported as a protocol mismatch, not parsed', async () => {
    const coordinator = new V2SessionCoordinator({ baseUrl: 'http://localhost:1', directory: '/tmp', sessionId: SID, requestTimeoutMs: 100, idleTimeoutMs: 1000, hardCapMs: 1000 },
      { started() {}, event() {}, async settled() {} },
      (async () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })) as unknown as typeof fetch)
    await expect(coordinator.submit('chat', 'A', 'x')).rejects.toThrow('non-JSON')
  })
})
