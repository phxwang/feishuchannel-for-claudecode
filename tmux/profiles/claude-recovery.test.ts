import { describe, expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { findClaudePrompt } from './claude-recovery'

const dir = mkdtempSync(join(tmpdir(), 'claude-recovery-'))
const T0 = Date.parse('2026-12-28T09:25:34.850Z')
const at = (s: number) => new Date(T0 + s * 1000).toISOString()
const user = (content: unknown, s: number) => ({ type: 'user', timestamp: at(s), message: { role: 'user', content } })
let n = 0
function transcript(...records: object[]) {
  const path = join(dir, `${n++}.jsonl`)
  const lines = records.map(r => JSON.stringify(r) + '\n')
  writeFileSync(path, lines.join(''))
  return { path, offsetOf: (i: number) => Buffer.byteLength(lines.slice(0, i).join('')) }
}

describe('findClaudePrompt', () => {
  test('a /goal is found at its goal record, which Claude writes before the command record', () => {
    const t = transcript({ type: 'mode', note: '中文' }, { type: 'attachment', timestamp: at(7), attachment: { type: 'goal_status', met: false, sentinel: true, condition: 'ship it' } },
      user('<command-name>/goal</command-name>\n<command-args>ship it</command-args>', 7))
    expect(findClaudePrompt(t.path, '/goal ship it', T0)).toEqual({ offset: t.offsetOf(1), atMs: T0 + 7000 })
  })
  test('plain, block and collapsed-paste prompts are found', () => {
    for (const content of ['do the thing', [{ type: 'text', text: 'do the thing' }], '\n\n<pasted_content id="fce2">\ndo the thing\n</pasted_content id="fce2">']) {
      const t = transcript({ type: 'mode' }, user(content, 1))
      expect(findClaudePrompt(t.path, 'do the thing', T0)?.offset).toBe(t.offsetOf(1))
    }
  })
  test('an identical prompt from before this attempt does not count; the later one does', () => {
    const t = transcript(user('again', -3600), user('again', 2))
    expect(findClaudePrompt(t.path, 'again', T0)?.offset).toBe(t.offsetOf(1))
  })
  test('no evidence: other prompts, quotes of the prompt, undated or malformed records', () => {
    const t = transcript(user('something else', 1), user('you said: do the thing', 1), { type: 'assistant', timestamp: at(1), message: { content: 'do the thing' } }, { type: 'user', message: { content: 'do the thing' } })
    expect(findClaudePrompt(t.path, 'do the thing', T0)).toBeNull()
    expect(findClaudePrompt(join(dir, 'absent.jsonl'), 'x', T0)).toBeNull()
  })
})
