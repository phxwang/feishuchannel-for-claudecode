import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AttemptContext, BackendEvent } from './backend'
import { CodexExecBackend } from './codex-exec'
import { installFakeCodex } from './codex-exec-fixture'
import { buildExecArgs, execEnv } from './codex-exec-process'


const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function setup(scenario: string) {
  const root = mkdtempSync(join(tmpdir(), 'codex-exec-'))
  dirs.push(root)
  const { bin, codexHome } = installFakeCodex(root, scenario)
  const runDir = join(root, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  const backend = new CodexExecBackend({ bin, codexHome, search: true, ignoreUserConfig: true, pollMs: 20 })
  const ctx: AttemptContext = {
    taskId: 'task_1', executionAttemptId: 'att_1', executionId: 'exe_1', turnId: 'turn_1',
    candidate: { kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null },
    workdir: { canonicalPath: root, dev: 0, ino: 0 }, permissionMode: 'backend_policy', runDir,
    outputSchema: { type: 'object', properties: { answer: { type: 'string' } } },
  }
  return { root, codexHome, runDir, backend, ctx }
}

async function run(scenario: string, opts: { stopAfter?: (e: BackendEvent) => boolean } = {}) {
  const s = setup(scenario)
  const signal = new AbortController().signal
  expect(await s.backend.preflight(s.ctx, signal)).toEqual({ kind: 'ok' })
  const opened = await s.backend.open(s.ctx, signal)
  if (opened.kind !== 'opened') throw new Error('open failed')
  const submitted = await s.backend.submit(s.ctx, opened.handle, { inputKind: 'text', prompt: 'research AAPL' }, signal)
  if (submitted.kind !== 'accepted' || !submitted.handle) throw new Error(`submit: ${JSON.stringify(submitted)}`)
  const handle = submitted.handle
  const events: BackendEvent[] = []
  for await (const e of s.backend.observe(s.ctx, handle, signal)) {
    events.push(e)
    if (opts.stopAfter?.(e)) break
  }
  return { ...s, handle, events }
}

describe('codex/exec arguments and environment', () => {
  test('forces read-only, stdin prompt, search, schema and model', () => {
    expect(buildExecArgs({ workDir: '/w', model: 'gpt-6.2-sol', outputSchemaPath: '/s.json', search: true, ignoreUserConfig: true })).toEqual([
      '--search', 'exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '--ignore-user-config',
      '--cd', '/w', '--model', 'gpt-6.2-sol', '--output-schema', '/s.json', '-',
    ])
    expect(buildExecArgs({ workDir: '/w', model: undefined, outputSchemaPath: null, search: false, ignoreUserConfig: false }))
      .toEqual(['exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only', '--cd', '/w', '-'])
  })

  test('passes only allowlisted variables plus CODEX_HOME', () => {
    const env = execEnv('/ch', '/run/home', { PATH: '/bin', HOME: '/Users/me', FEISHU_APP_SECRET: 's', OPENAI_API_KEY: 'k', HTTPS_PROXY: 'p' })
    expect(env).toEqual({ PATH: '/bin', HTTPS_PROXY: 'p', HOME: '/run/home', CODEX_HOME: '/ch', NO_COLOR: '1' })
  })
})

describe('CodexExecBackend', () => {
  test('capabilities declare the research tool profile and backend_policy only', async () => {
    const { backend } = setup('complete')
    const caps = await backend.capabilities()
    expect(caps).toMatchObject({ kind: 'codex', mode: 'exec', available: true, permissionModes: ['backend_policy'] })
    expect(caps.toolProfile).toEqual({ webSearch: true, sandbox: 'read-only', hostUserTools: false, outputSchema: true, reportsEffectiveModel: true })
  })

  test('unavailable when the dedicated CODEX_HOME has no login', async () => {
    const { backend, codexHome } = setup('complete')
    rmSync(join(codexHome, 'auth.json'))
    expect((await backend.capabilities()).availabilityReason).toContain('auth.json')
  })

  test('a completed run reports final text, effective model, search count and no effects', async () => {
    const r = await run('complete')
    const ended = r.events.find(e => e.type === 'turn.ended')
    expect(ended).toMatchObject({
      type: 'turn.ended', outcome: 'completed', finalText: '{"answer":"ok"}', effects: 'none',
      observations: { effectiveModel: 'gpt-6.2-sol', webSearchCount: 1 },
      process: { exitCode: 0 },
    })
    expect(r.events.find(e => e.type === 'handle')).toMatchObject({ handle: { backendSessionId: expect.stringMatching(/^th-/) } })
    expect(readFileSync(join(r.codexHome, 'last-prompt'), 'utf8')).toBe('research AAPL')
    const args = readFileSync(join(r.codexHome, 'last-args'), 'utf8').trim().split('\n')
    expect(args).toContain('--output-schema')
    expect(JSON.parse(readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'))).toEqual(r.ctx.outputSchema!)
    expect(readFileSync(join(r.codexHome, 'last-env'), 'utf8')).not.toContain('FEISHU')
  })

  test('the scratch workdir is private, empty, and removed with the rollout on release', async () => {
    const r = await run('complete')
    const args = readFileSync(join(r.codexHome, 'last-args'), 'utf8').trim().split('\n')
    const work = args[args.indexOf('--cd') + 1]
    expect(work.startsWith(r.runDir)).toBe(true)
    const threadId = (r.events.find(e => e.type === 'handle') as Extract<BackendEvent, { type: 'handle' }>).handle.backendSessionId!
    const handle = { ...r.handle, backendSessionId: threadId }
    const rel = await r.backend.release(r.ctx, handle, 500)
    expect(rel).toMatchObject({ released: true, backgroundWorkSettled: true })
    expect(existsSync(work)).toBe(false)
    expect(existsSync(join(r.codexHome, 'sessions', '2026', '12', '07', `rollout-2026-12-07T00-00-00-${threadId}.jsonl`))).toBe(false)
  })

  test('a failed turn ends as failed with the codex message', async () => {
    const r = await run('fail')
    expect(r.events.find(e => e.type === 'turn.ended')).toMatchObject({
      outcome: 'failed', failureCode: 'execution_failed', protocol: { stopReason: 'model is not supported' },
      observations: { effectiveModel: 'gpt-6.2-sol', webSearchCount: 0 },
    })
  })

  test('a process that exits without a turn end fails with its exit code', async () => {
    const r = await run('crash')
    expect(r.events.find(e => e.type === 'turn.ended')).toMatchObject({
      outcome: 'failed', process: { exitCode: 3 }, observations: { effectiveModel: null },
    })
  })

  test('release stops a hanging run and verifies the process group is gone', async () => {
    const r = await run('hang', { stopAfter: e => e.type === 'handle' })
    expect(await r.backend.locate(r.ctx, r.handle)).toBe('running')
    const rel = await r.backend.release(r.ctx, r.handle, 300)
    expect(rel.released).toBe(true)
    expect(await r.backend.locate(r.ctx, r.handle)).not.toBe('running')
  })

  test('observe re-attaches from the persisted event file (router restart)', async () => {
    const r = await run('complete')
    const fresh = new CodexExecBackend({ bin: '/nonexistent', codexHome: r.codexHome, search: true, ignoreUserConfig: true, pollMs: 20 })
    const replay: BackendEvent[] = []
    for await (const e of fresh.observe(r.ctx, r.handle, new AbortController().signal)) replay.push(e)
    expect(replay.find(e => e.type === 'turn.ended')).toMatchObject({ outcome: 'completed', finalText: '{"answer":"ok"}', process: { exitCode: null } })
    expect(await fresh.locate(r.ctx, r.handle)).toBe('ended')
  })

  test('multi-byte text split across writes is decoded intact', async () => {
    const r = await run('cjk')
    expect(r.events.find(e => e.type === 'turn.ended')).toMatchObject({ outcome: 'completed', finalText: '苹果公司🍎新闻' })
  })

  test('a recoverable error event followed by turn.completed still completes', async () => {
    const r = await run('reconnect')
    expect(r.events.find(e => e.type === 'turn.ended')).toMatchObject({ outcome: 'completed', finalText: 'after retry' })
  })

  test('a final line without a trailing newline is still read', async () => {
    const r = await run('nonewline')
    expect(r.events.find(e => e.type === 'turn.ended')).toMatchObject({ outcome: 'completed' })
  })

  test('release finds the process from the pidfile when the engine never stored a pid', async () => {
    const r = await run('hang', { stopAfter: e => e.type === 'handle' })
    const fresh = new CodexExecBackend({ bin: '/nonexistent', codexHome: r.codexHome, search: true, ignoreUserConfig: true, pollMs: 20 })
    const bare = { ...r.handle, pid: null, pgid: null, processStartIdentity: null }
    expect(await fresh.locate(r.ctx, bare)).toBe('running')
    expect((await fresh.release(r.ctx, bare, 300)).released).toBe(true)
    expect(await fresh.locate(r.ctx, bare)).not.toBe('running')
  })

  test('never signals a pid whose start time does not match (pid reuse)', async () => {
    const r = await run('hang', { stopAfter: e => e.type === 'handle' })
    const forged = { ...r.handle, processStartIdentity: 'Thu Jan  1 00:00:00 1970' }
    const fresh = new CodexExecBackend({ bin: '/nonexistent', codexHome: r.codexHome, search: true, ignoreUserConfig: true, pollMs: 20 })
    await fresh.release(r.ctx, forged, 100)
    expect(await r.backend.locate(r.ctx, r.handle)).toBe('running')
    await r.backend.release(r.ctx, r.handle, 300)
  })

  test('rejects native_goal input without starting a process', async () => {
    const s = setup('complete')
    const signal = new AbortController().signal
    const opened = await s.backend.open(s.ctx, signal)
    if (opened.kind !== 'opened') throw new Error('open failed')
    expect(await s.backend.submit(s.ctx, opened.handle, { inputKind: 'native_goal', prompt: '/goal x' }, signal))
      .toMatchObject({ kind: 'not_sent', code: 'capability_unavailable' })
    expect(existsSync(join(s.codexHome, 'last-args'))).toBe(false)
  })
})
