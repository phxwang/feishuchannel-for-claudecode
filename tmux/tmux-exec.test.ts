import { describe, expect, test } from 'bun:test'
import { runCommand, sessionExists } from './tmux-exec'

describe('runCommand', () => {
  test('returns output and exit status', async () => {
    expect(await runCommand(['sh', '-c', 'echo out; echo err >&2'])).toEqual({ ok: true, stdout: 'out\n', stderr: 'err\n', timedOut: false })
    expect((await runCommand(['sh', '-c', 'exit 3'])).ok).toBe(false)
    expect((await runCommand(['cat'], { stdin: 'hi' })).stdout).toBe('hi')
  })

  test('a command that never exits resolves as timed out instead of hanging the caller', async () => {
    const startedAt = Date.now()
    const r = await runCommand(['sleep', '20'], { timeoutMs: 200 })
    expect(r).toMatchObject({ ok: false, timedOut: true })
    expect(r.stderr).toContain('timed out')
    expect(Date.now() - startedAt).toBeLessThan(3_000)
  })

  test('so does one that exited but left its output pipe open', async () => {
    const startedAt = Date.now()
    const r = await runCommand(['sh', '-c', 'sleep 5 & echo hi'], { timeoutMs: 200 })
    expect(r).toMatchObject({ ok: false, timedOut: true })
    expect(Date.now() - startedAt).toBeLessThan(3_000)
  })
})

describe('sessionExists', () => {
  const answer = (over: object) => async () => ({ ok: false, stdout: '', stderr: '', timedOut: false, ...over })
  test('only a real "no" from tmux means the session is gone; no answer does not', async () => {
    expect(await sessionExists('s', answer({ ok: true }))).toBe(true)
    expect(await sessionExists('s', answer({}))).toBe(false)
    expect(await sessionExists('s', answer({ timedOut: true }))).toBe(true)
  })
})
