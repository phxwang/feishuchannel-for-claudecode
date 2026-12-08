import { describe, expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CodexExecEventMapper, failureCodeOf, findRollout, readEffectiveModel } from './codex-exec-events'

const line = (o: unknown) => JSON.stringify(o)

describe('CodexExecEventMapper', () => {
  test('captures thread id, final message, search count and completion', () => {
    const m = new CodexExecEventMapper()
    const out = [
      line({ type: 'thread.started', thread_id: 'th-1' }),
      line({ type: 'turn.started' }),
      line({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'checking' } }),
      line({ type: 'item.started', item: { id: 'item_1', type: 'web_search', query: '' } }),
      line({ type: 'item.completed', item: { id: 'item_1', type: 'web_search', query: 'AAPL news' } }),
      line({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: '{"answer":"x"}' } }),
      line({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } }),
    ].flatMap(l => m.map(l))

    expect(m.threadId).toBe('th-1')
    expect(m.finalText).toBe('{"answer":"x"}')
    expect(m.webSearchCount).toBe(1)
    expect(m.terminal).toEqual({ kind: 'completed' })
    expect(out.filter(e => e.type === 'tool')).toEqual([
      { type: 'tool', toolCallId: 'item_1', name: 'web_search', status: 'started' },
      { type: 'tool', toolCallId: 'item_1', name: 'web_search', status: 'completed' },
    ])
    expect(out.filter(e => e.type === 'text').map(e => e.type === 'text' && e.text)).toEqual(['checking', '{"answer":"x"}'])
  })

  test('a failed command or mcp call is reported as a failed tool', () => {
    const m = new CodexExecEventMapper()
    const out = [
      line({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', exit_code: 1, status: 'failed' } }),
      line({ type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', server: 's', tool: 't', status: 'completed' } }),
    ].flatMap(l => m.map(l))
    expect(out).toEqual([
      { type: 'tool', toolCallId: 'c1', name: 'command_execution', status: 'failed' },
      { type: 'tool', toolCallId: 'm1', name: 's.t', status: 'completed' },
    ])
  })

  test('turn.failed is terminal; an error event is only remembered (codex reports reconnects this way)', () => {
    const a = new CodexExecEventMapper()
    a.map(line({ type: 'turn.failed', error: { message: 'model not found' } }))
    expect(a.terminal).toEqual({ kind: 'failed', detail: 'model not found' })

    const b = new CodexExecEventMapper()
    expect(b.map(line({ type: 'error', message: 'Reconnecting... 1/5' }))).toEqual([{ type: 'diagnostic', detail: 'Reconnecting... 1/5' }])
    expect(b.terminal).toBeNull()
    expect(b.lastError).toBe('Reconnecting... 1/5')
    b.map(line({ type: 'turn.completed' }))
    expect(b.terminal).toEqual({ kind: 'completed' })
  })

  test('ignores blank and malformed lines and does not move off a terminal state', () => {
    const m = new CodexExecEventMapper()
    expect(m.map('')).toEqual([])
    expect(m.map('not json')).toEqual([{ type: 'diagnostic', detail: 'unparseable codex event line' }])
    m.map(line({ type: 'turn.completed' }))
    m.map(line({ type: 'turn.failed', error: { message: 'late' } }))
    expect(m.terminal).toEqual({ kind: 'completed' })
  })
})

describe('failureCodeOf', () => {
  test('codex login failures are authentication_invalid (messages recorded from codex-cli 0.169.1)', () => {
    expect(failureCodeOf('Your access token could not be refreshed. Please log out and sign in again.')).toBe('authentication_invalid')
    expect(failureCodeOf('Your access token could not be refreshed because you have since logged out or signed in to another account. Please sign in again.')).toBe('authentication_invalid')
    expect(failureCodeOf('unexpected status 401 Unauthorized: Incorrect API key provided: sk-x. url: https://api.openai.com/v1/responses, auth error: 401, auth error code: invalid_api_key')).toBe('authentication_invalid')
    expect(failureCodeOf('Reconnecting... 5/5 (unexpected status 401 Unauthorized: token expired)')).toBe('authentication_invalid')
  })

  test('plan and credit exhaustion is quota_exhausted; a 429 after codex gave up retrying is rate_limited (codex-cli 0.169.1 texts)', () => {
    expect(failureCodeOf("You've hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:05 PM.")).toBe('quota_exhausted')
    expect(failureCodeOf("You've hit your usage limit. To get more access now, send a request to your admin")).toBe('quota_exhausted')
    expect(failureCodeOf('Quota exceeded. Check your plan and billing details.')).toBe('quota_exhausted')
    expect(failureCodeOf('exceeded retry limit, last status: 429 Too Many Requests, request id: abc')).toBe('rate_limited')
    expect(failureCodeOf('exceeded retry limit, last status: 500 Internal Server Error')).toBe('execution_failed')
    expect(failureCodeOf('Reconnecting... 2/5 (unexpected status 429 Too Many Requests)')).toBe('execution_failed')
  })

  test('anything else, or no message, is execution_failed', () => {
    expect(failureCodeOf('model is not supported')).toBe('execution_failed')
    expect(failureCodeOf('unexpected status 500 Internal Server Error')).toBe('execution_failed')
    expect(failureCodeOf('the answer mentions 401 Unauthorized as an HTTP status')).toBe('execution_failed')
    expect(failureCodeOf(null)).toBe('execution_failed')
  })
})

describe('rollout model', () => {
  function home(): string {
    const h = mkdtempSync(join(tmpdir(), 'codex-home-'))
    mkdirSync(join(h, 'sessions', '2026', '12', '07'), { recursive: true })
    return h
  }

  test('reads turn_context.model from the rollout of the given thread', () => {
    const h = home()
    const p = join(h, 'sessions', '2026', '12', '07', 'rollout-2026-12-07T08-00-00-th-9.jsonl')
    writeFileSync(p, [
      line({ type: 'session_meta', payload: { id: 'th-9' } }),
      line({ type: 'turn_context', payload: { model: 'gpt-6.2-sol', cwd: '/x' } }),
    ].join('\n') + '\n')
    expect(findRollout(h, 'th-9')).toBe(p)
    expect(readEffectiveModel(p)).toBe('gpt-6.2-sol')
  })

  test('returns null when there is no rollout or no turn_context', () => {
    const h = home()
    expect(findRollout(h, 'nope')).toBeNull()
    const p = join(h, 'sessions', '2026', '12', '07', 'rollout-a-th-2.jsonl')
    writeFileSync(p, line({ type: 'session_meta', payload: {} }) + '\n')
    expect(readEffectiveModel(p)).toBeNull()
  })

  test('rejects thread ids that could escape the sessions tree', () => {
    expect(findRollout(home(), '../etc')).toBeNull()
  })
})
