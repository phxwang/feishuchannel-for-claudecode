/**
 * Opt-in: drives V2SessionCoordinator against a real local `opencode serve` (2.4.x) with a password,
 * through a real model. Costs a few model calls. Run with:
 *
 *   OPENCODE_LIVE=1 [OPENCODE_LIVE_MODEL=deepseek/deepseek-flash] bun test adapters/opencode/v2-coordinator.live.test.ts
 *
 * Needs `opencode` on PATH with a credential for the model's provider.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { spawn, type ChildProcess } from 'child_process'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { V2SessionCoordinator, v2Request } from './v2-coordinator'
import type { TextPartSnapshot } from './presentation'

const LIVE = process.env.OPENCODE_LIVE === '1'
const [providerID, modelId] = (process.env.OPENCODE_LIVE_MODEL ?? 'deepseek/deepseek-flash').split('/')
const PASSWORD_ENV = 'OPENCODE_LIVE_TEST_PASSWORD'

describe.skipIf(!LIVE)('native v2 against a real opencode serve', () => {
  let server: ChildProcess
  let dir: string
  const port = 4900 + Math.floor(Math.random() * 90)
  const baseUrl = `http://127.0.0.1:${port}`
  const http = { baseUrl, requestTimeoutMs: 10_000, passwordEnv: PASSWORD_ENV }

  beforeAll(async () => {
    process.env[PASSWORD_ENV] = `live-${crypto.randomUUID()}`
    dir = mkdtempSync(join(tmpdir(), 'oc-live-'))
    server = spawn('opencode', ['serve', '--port', String(port), '--hostname', '127.0.0.1'], {
      cwd: dir, env: { ...process.env, OPENCODE_SERVER_PASSWORD: process.env[PASSWORD_ENV] }, stdio: 'ignore' })
    for (let i = 0; i < 80; i++) {
      try { await v2Request(http, '/api/info'); return } catch { await new Promise(r => setTimeout(r, 250)) }
    }
    throw new Error('opencode serve did not become ready')
  }, 30_000)
  afterAll(() => { server?.kill(); rmSync(dir, { recursive: true, force: true }); delete process.env[PASSWORD_ENV] })

  async function session() {
    const created = await v2Request(http, '/api/session', { location: { directory: dir }, model: { id: modelId, providerID } })
    return String(created.data.id)
  }
  function coordinator(sessionId: string, pageSize?: number) {
    const settled: { texts: TextPartSnapshot[]; outcome: { reason?: string; detail?: string } }[] = []
    const events: any[] = []
    const c = new V2SessionCoordinator({ ...http, directory: dir, sessionId, idleTimeoutMs: 120_000, hardCapMs: 180_000, pollMs: 250, pageSize }, {
      started() {}, event: (_g, e) => { events.push(e) }, settled: async (_g, texts, outcome) => { settled.push({ texts, outcome }) },
    })
    return { c, settled, events }
  }
  const until = async (check: () => boolean, ms = 120_000) => {
    for (const end = Date.now() + ms; Date.now() < end;) { if (check()) return; await new Promise(r => setTimeout(r, 200)) }
    throw new Error('timed out')
  }

  test('Bearer is refused and Basic accepted', async () => {
    const bearer = await fetch(`${baseUrl}/api/info`, { headers: { Authorization: `Bearer ${process.env[PASSWORD_ENV]}` } })
    expect(bearer.status).toBe(401)
    expect((await v2Request(http, '/api/info')).id ?? 'ok').toBeTruthy()
  })

  test('a plain reply settles once with the model text', async () => {
    const { c, settled } = coordinator(await session())
    expect((await c.submit('chat', 'live-1', 'Reply with exactly LIVE_PLAIN_OK and nothing else. Do not use tools.')).status).toBe('admitted')
    await until(() => settled.length === 1)
    expect(settled[0].outcome.reason).toBeUndefined()
    expect(settled[0].texts.map(t => t.text).join('')).toContain('LIVE_PLAIN_OK')
  }, 150_000)

  test('a turn with a tool: tool events stream, final text keys match the live ones', async () => {
    const { c, settled, events } = coordinator(await session())
    await c.submit('chat', 'live-2', 'First say "BEFORE". Then use your bash tool to run: echo LIVE_TOOL_OUTPUT . Then say "AFTER" followed by the command output.')
    await until(() => settled.length === 1)
    expect(settled[0].outcome.reason).toBeUndefined()
    expect(events.some(e => e.type === 'tool.started')).toBe(true)
    const live = new Map(events.filter(e => e.type === 'text.snapshot').map(e => [JSON.stringify([e.messageId, e.partId]), e.text]))
    // Every final part was also seen live under the same key (so streamed text is never sent twice).
    expect(settled[0].texts.length).toBeGreaterThan(1)
    for (const t of settled[0].texts) expect(live.get(JSON.stringify([t.messageId, t.partId]))).toBe(t.text)
    expect(settled[0].texts.map(t => t.text).join('\n')).toContain('LIVE_TOOL_OUTPUT')
  }, 150_000)

  test('a second turn on the same session pages back only to its own input (2-item pages: cursor keeps newest-first)', async () => {
    const sessionId = await session()
    const first = coordinator(sessionId, 2)
    await first.c.submit('chat', 'live-3a', 'Reply with exactly ONE. No tools.')
    await until(() => first.settled.length === 1)
    await first.c.submit('chat', 'live-3b', 'Reply with exactly TWO. No tools.')
    await until(() => first.settled.length === 2)
    expect(first.settled[1].texts.map(t => t.text).join('')).toContain('TWO')
    expect(first.settled[1].texts.map(t => t.text).join('')).not.toContain('ONE')
    await first.c.submit('chat', 'live-3c', 'Reply with exactly THREE. No tools.')
    await until(() => first.settled.length === 3)
    expect(first.settled[2].texts.map(t => t.text).join('')).toBe('THREE')
  }, 150_000)

  test('stop interrupts a running turn', async () => {
    const { c, settled } = coordinator(await session())
    await c.submit('chat', 'live-4', 'Use your bash tool to run: sleep 30 ; then reply DONE.')
    await new Promise(r => setTimeout(r, 4000))
    await c.stop('chat')
    await until(() => settled.length === 1, 10_000)
    expect(settled[0].outcome.reason).toBe('interrupted')
  }, 60_000)
})
