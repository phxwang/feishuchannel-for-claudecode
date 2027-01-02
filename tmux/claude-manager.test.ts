/**
 * Integration tests: the real TmuxCliManager + Claude profile driving a fake
 * claude CLI (tmux/test-fixtures/fake-claude.ts) inside a real tmux session.
 */
import { afterAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Dialog } from './dialog'
import { DIALOG_ESCAPE_CHOICE, TmuxCliManager } from './manager'
import { runTmux } from './tmux-exec'
import { claudeProfile, isClaudeWorking, isInterruptLine, isLocalCommandResultLine, parseAssistantTextLines } from './profiles/claude'
import type { TmuxCliProfile } from './profile'

const FAKE = join(import.meta.dir, 'test-fixtures', 'fake-claude.ts')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-mgr-')))
const managers: { m: TmuxCliManager; workdir: string }[] = []

/** The real Claude profile, with the binary and file locations pointed at the fake. */
function setup(env: Record<string, string> = {}, afterStop: TmuxCliProfile['afterStop'] = () => ({ wait: 'done' })) {
  const workdir = realpathSync(mkdtempSync(join(root, 'w-')))
  const transcript = join(root, `${workdir.split('/').pop()}.jsonl`)
  const stopSignal = join(root, `${workdir.split('/').pop()}.stop`)
  const profile: TmuxCliProfile = {
    ...claudeProfile,
    sessionName: (w: string) => `${claudeProfile.sessionName(w)}-test`,
    prepareSpawn: () => {},
    planSpawn: () => ({ argv: [process.execPath, FAKE, transcript, stopSignal], env, sessionId: 'test-session' }),
    transcriptPath: () => transcript,
    findLatestTranscript: () => transcript,
    stopSignalPath: () => stopSignal,
    afterStop,
  }
  const m = new TmuxCliManager(profile, { postStopQuietMs: 200, dialogCheckMs: 300, startupTimeoutMs: 8_000, replyTimeoutMs: 60_000 })
  managers.push({ m, workdir })
  return { m, workdir, transcript }
}

afterAll(async () => {
  for (const { m, workdir } of managers) await m.killSession(workdir)
})

describe('isLocalCommandResultLine', () => {
  test('matches both recorded shapes of a local command result', () => {
    expect(isLocalCommandResultLine(JSON.stringify({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Kept model as `Opus`</local-command-stdout>' }))).toBe(true)
    expect(isLocalCommandResultLine(JSON.stringify({ type: 'user', message: { content: '<local-command-stderr>nope</local-command-stderr>' } }))).toBe(true)
  })
  test('ignores the command-name record, assistant text quoting the tag, and malformed lines', () => {
    expect(isLocalCommandResultLine(JSON.stringify({ type: 'system', subtype: 'local_command', content: '<command-name>/model</command-name>' }))).toBe(false)
    expect(isLocalCommandResultLine(JSON.stringify({ type: 'assistant', message: { content: '<local-command-stdout>x</local-command-stdout>' } }))).toBe(false)
    expect(isLocalCommandResultLine('{"type":"system","subtype":"local_command","content":"<local-command-stdout>')).toBe(false)
  })
  test('matches the record Claude Code writes when it rejects an unknown slash command', () => {
    const unknown = { type: 'system', subtype: 'informational', level: 'warning', content: 'Unknown command: /think' }
    expect(isLocalCommandResultLine(JSON.stringify(unknown))).toBe(true)
  })
  test('ignores other informational records and prose that mentions an unknown command', () => {
    expect(isLocalCommandResultLine(JSON.stringify({ type: 'system', subtype: 'informational', content: 'Compacted conversation' }))).toBe(false)
    expect(isLocalCommandResultLine(JSON.stringify({ type: 'assistant', message: { content: 'Unknown command: /think' } }))).toBe(false)
  })
})

describe('parseAssistantTextLines unknown command', () => {
  test('surfaces the rejection text so the caller sees why no turn ran', () => {
    const line = JSON.stringify({ type: 'system', subtype: 'informational', level: 'warning', content: 'Unknown command: /think' })
    expect(parseAssistantTextLines([line])).toEqual(['Unknown command: /think'])
  })
})

describe('isClaudeWorking', () => {
  test('reads the footer only, not text that quotes it', () => {
    expect(isClaudeWorking('✻ Marinating…\n────\n❯ \n────\n  ⏸ manual mode on · esc to interrupt · ← 2 agents\n\n')).toBe(true)
    expect(isClaudeWorking('it says "esc to interrupt"\n────\n❯ \n────\n  ⏸ manual mode on · 1 shell · ← 2 agents\n')).toBe(false)
    expect(isClaudeWorking('')).toBe(false)
  })
})

describe('isInterruptLine', () => {
  const user = (content: unknown) => JSON.stringify({ type: 'user', message: { role: 'user', content } })
  test('matches the record Claude Code writes when a turn is interrupted', () => {
    expect(isInterruptLine(user([{ type: 'text', text: '[Request interrupted by user]' }]))).toBe(true)
    expect(isInterruptLine(user([{ type: 'text', text: '[Request interrupted by user for tool use]' }]))).toBe(true)
    expect(isInterruptLine(user('[Request interrupted by user]'))).toBe(true)
  })
  test('ignores assistant text or user prose that merely mentions it, and malformed lines', () => {
    expect(isInterruptLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }))).toBe(false)
    expect(isInterruptLine(user('why did I see [Request interrupted by user] earlier?'))).toBe(false)
    expect(isInterruptLine('{"type":"user","message":{"content":"[Request interrupted by user]')).toBe(false)
  })
})

describe('TmuxCliManager + Claude profile (fake claude in real tmux)', () => {
  test('an interrupted turn (Escape, no Stop hook) ends the reply wait instead of holding the session', async () => {
    const { m, workdir } = setup()
    const ends: string[] = []
    const done = m.sendAndAwaitReply(workdir, 'hang build', { onWaitEnded: reason => { ends.push(reason) } })
    await new Promise(r => setTimeout(r, 1_500))
    expect(m.isBusy(workdir)).toBe(true)
    const escapedAt = Date.now()
    await m.sendEscape(workdir)
    expect(await done).toBe('WORKING: build')
    expect(Date.now() - escapedAt).toBeLessThan(5_000)
    expect(ends).toEqual(['interrupted'])
    expect(m.isBusy(workdir)).toBe(false)
    expect(await m.sendAndAwaitReply(workdir, 'after')).toBe('ECHO: after')
  }, 30_000)

  test('a local slash command (no Stop hook) finishes instead of blocking the session', async () => {
    const { m, workdir } = setup()
    const startedAt = Date.now()
    expect(await m.sendAndAwaitReply(workdir, '/model')).toBe('Kept model as `Opus`')
    expect(Date.now() - startedAt).toBeLessThan(15_000)
    expect(m.isBusy(workdir)).toBe(false)
    // The next message goes through normally.
    expect(await m.sendAndAwaitReply(workdir, 'hello')).toBe('ECHO: hello')
  }, 30_000)

  test('a dialog nobody answers does not outlive its session: killing it ends the wait', async () => {
    const { m, workdir } = setup()
    const ends: string[] = []
    let asked!: () => void
    const dialogShown = new Promise<void>(r => { asked = r })
    const reply = m.sendAndAwaitReply(workdir, 'ask ls', {
      onDialog: () => { asked(); return new Promise<number>(() => {}) },  // never answered
      onWaitEnded: reason => { ends.push(reason) },
    }).catch(() => '')
    await dialogShown
    const killedAt = Date.now()
    await m.killSession(workdir)
    await reply
    expect(Date.now() - killedAt).toBeLessThan(5_000)
    expect(ends).toEqual(['session_killed'])
  }, 30_000)

  test('/effort opens a slider: the chosen stop is reached in either direction and saved', async () => {
    const { m, workdir } = setup()
    const seen: (string | undefined)[] = []
    const choose = (n: number) => ({ onDialog: async (d: Dialog) => { seen.push(d.currentNumber); return n } })
    expect(await m.sendAndAwaitReply(workdir, '/effort', choose(5))).toBe('Set effort level to max')
    expect(await m.sendAndAwaitReply(workdir, '/effort', choose(1))).toBe('Set effort level to low')
    expect(await m.sendAndAwaitReply(workdir, '/effort', choose(DIALOG_ESCAPE_CHOICE))).toBe('Cancelled')
    expect(seen).toEqual(['3', '5', '1'])
    expect(m.isBusy(workdir)).toBe(false)
  }, 40_000)

  test('a slider that did not land on the chosen stop is offered again, never confirmed', async () => {
    const { m, workdir } = setup({ FAKE_CLAUDE_DROP_ARROWS: '1' })
    const seen: (string | undefined)[] = []
    const onDialog = async (d: Dialog) => { seen.push(d.currentNumber); return 5 }
    expect(await m.sendAndAwaitReply(workdir, '/effort', { onDialog })).toBe('Set effort level to max')
    expect(seen).toEqual(['3', '4'])
  }, 40_000)

  test('a message sent while the slider is moving cannot confirm a stop on the way', async () => {
    const { m, workdir } = setup()
    let second: Promise<string> | undefined
    const onDialog = async () => {
      setTimeout(() => { second = m.sendAndAwaitReply(workdir, 'hello') }, 50)
      return 5
    }
    expect(await m.sendAndAwaitReply(workdir, '/effort', { onDialog })).toContain('Set effort level to max')
    await second
  }, 40_000)

  test('an unknown slash command reports the rejection instead of hanging the wait', async () => {
    const { m, workdir } = setup()
    const startedAt = Date.now()
    expect(await m.sendAndAwaitReply(workdir, '/think')).toBe('Unknown command: /think')
    expect(Date.now() - startedAt).toBeLessThan(15_000)
    expect(m.isBusy(workdir)).toBe(false)
    expect(await m.sendAndAwaitReply(workdir, 'hello')).toBe('ECHO: hello')
  }, 30_000)

  test('a native /goal is followed through its self-continued turns until achieved, not cut at the first Stop', async () => {
    const { m, workdir } = setup()
    const ends: { reason: string; goal?: string }[] = []
    const reply = await m.sendAndAwaitReply(workdir, '/goal turns=3 finish', { onWaitEnded: (reason, info) => { ends.push({ reason, goal: info?.goal }) } })
    expect(reply).toBe('Goal set: turns=3 finish\n\nWORK 1\n\nWORK 2\n\nWORK 3')
    expect(ends).toEqual([{ reason: 'stop', goal: 'achieved' }])
    expect(m.isBusy(workdir)).toBe(false)
  }, 40_000)

  test('an active goal that will not finish keeps the wait open until it is cleared', async () => {
    const { m, workdir } = setup()
    const ends: { reason: string; goal?: string }[] = []
    const done = m.sendAndAwaitReply(workdir, '/goal hold never', { onWaitEnded: (reason, info) => { ends.push({ reason, goal: info?.goal }) } })
    await new Promise(r => setTimeout(r, 6_000))
    expect(ends).toEqual([])
    expect(m.isBusy(workdir)).toBe(true)
    expect(await m.sendLine(workdir, '/goal clear')).toBe(true)
    expect(await done).toBe('Goal set: hold never\n\nWORK 1\n\nGoal cleared: c')
    expect(ends).toEqual([{ reason: 'stop', goal: 'cleared' }])
  }, 40_000)

  test('a goal Claude gives up on ends the wait as failed instead of hanging it', async () => {
    const { m, workdir } = setup()
    const ends: { reason: string; goal?: string }[] = []
    const reply = await m.sendAndAwaitReply(workdir, '/goal fail impossible', { onWaitEnded: (reason, info) => { ends.push({ reason, goal: info?.goal }) } })
    expect(reply).toBe('Goal set: fail impossible\n\nWORK 1')
    expect(ends).toEqual([{ reason: 'stop', goal: 'failed' }])
    expect(m.isBusy(workdir)).toBe(false)
  }, 20_000)

  test('a goal Claude pauses (too many blocked stops) ends the wait instead of hanging it', async () => {
    const { m, workdir } = setup()
    const ends: { reason: string; goal?: string }[] = []
    const reply = await m.sendAndAwaitReply(workdir, '/goal pause x', { onWaitEnded: (reason, info) => { ends.push({ reason, goal: info?.goal }) } })
    expect(reply).toBe('Goal set: pause x\n\nWORK 1')
    expect(ends).toEqual([{ reason: 'stop', goal: 'paused' }])
    expect(m.isBusy(workdir)).toBe(false)
  }, 20_000)

  test('a turn that writes nothing while the CLI shows itself busy is reported as working; an idle one is not', async () => {
    const { m, workdir } = setup()
    let working = 0
    const opts = { onDialog: async () => 1, onWorking: () => { working++ } }
    expect(await m.sendAndAwaitReply(workdir, 'think 3000 hard', opts)).toBe('THOUGHT: hard')
    expect(working).toBeGreaterThan(2)
    working = 0
    await m.sendAndAwaitReply(workdir, 'slow 2000 quiet', opts)
    expect(working).toBe(0)
  }, 20_000)

  test('a tool is reported when it starts and again, by the same id, when its result is recorded', async () => {
    const { m, workdir } = setup()
    const seen: string[] = []
    await m.sendAndAwaitReply(workdir, 'tool 1000 build', {
      onProgress: evs => { for (const e of evs) seen.push(`start ${e.id}`) },
      onToolsFinished: ids => { for (const id of ids) seen.push(`end ${id}`) },
      onTextChunk: t => { seen.push(t) },
    })
    expect(seen).toEqual(['start toolu_fake', 'end toolu_fake', 'DONE: build'])
  }, 20_000)

  test('a stop that leaves background work running is reported, for a goal turn too', async () => {
    for (const text of ['hello', '/goal turns=2 x']) {
      const waits = [{ wait: 'wait' as const }]
      const { m, workdir } = setup({}, () => waits.shift() ?? { wait: 'done' })
      let reported = 0
      const done = m.sendAndAwaitReply(workdir, text, { onBackgroundWait: () => { reported++ } })
      await new Promise(r => setTimeout(r, 7_000))
      expect(reported).toBe(1)
      if (text === 'hello') await m.killSession(workdir)
      await done
    }
  }, 40_000)

  test('clearing a goal that already ended unnoticed ("No goal set") still ends the wait', async () => {
    const { m, workdir } = setup()
    const ends: { reason: string; goal?: string }[] = []
    const done = m.sendAndAwaitReply(workdir, '/goal vanish x', { onWaitEnded: (reason, info) => { ends.push({ reason, goal: info?.goal }) } })
    await new Promise(r => setTimeout(r, 6_000))
    expect(ends).toEqual([])
    expect(await m.sendLine(workdir, '/goal clear')).toBe(true)
    await done
    expect(ends).toEqual([{ reason: 'stop', goal: 'cleared' }])
  }, 20_000)

  test('a message longer than tmux\'s command-length limit is still delivered intact', async () => {
    // tmux rejects a set-buffer argument past ~16 KB with "command too long";
    // long task bodies must reach the pane via stdin instead.
    const { m, workdir } = setup()
    const long = `body ${'x'.repeat(40_000)} end`
    expect(await m.sendAndAwaitReply(workdir, long)).toBe(`ECHO: ${long}`)
  }, 30_000)

  test('an ordinary message reports no goal', async () => {
    const { m, workdir } = setup()
    const ends: { reason: string; goal?: string }[] = []
    expect(await m.sendAndAwaitReply(workdir, 'hi', { onWaitEnded: (reason, info) => { ends.push({ reason, goal: info?.goal }) } })).toBe('ECHO: hi')
    expect(ends).toEqual([{ reason: 'stop', goal: 'none' }])
  }, 30_000)

  test('a folder-trust prompt fails the send with a clear reason instead of swallowing the message', async () => {
    const { m, workdir, transcript } = setup({ FAKE_CLAUDE_TRUST: '1' })
    await expect(m.sendAndAwaitReply(workdir, 'hello')).rejects.toThrow(/trust.*folder/i)
    expect(existsSync(transcript)).toBe(false)
    expect(m.isBusy(workdir)).toBe(false)
    expect((await runTmux(['has-session', '-t', `${claudeProfile.sessionName(workdir)}-test`])).ok).toBe(false)
  }, 20_000)

  test('a /goal longer than the paste-collapse limit is still run as a command', async () => {
    const { m, workdir } = setup()
    const ends: { reason: string; goal?: string }[] = []
    const condition = `finish ${'x'.repeat(870)}`
    await m.sendAndAwaitReply(workdir, `/goal turns=1 ${condition}`, { onWaitEnded: (reason, info) => { ends.push({ reason, goal: info?.goal }) } })
    expect(ends).toEqual([{ reason: 'stop', goal: 'achieved' }])
  }, 30_000)

  test('a message sent while a long command is being pasted does not land inside it', async () => {
    const { m, workdir, transcript } = setup()
    const condition = `finish ${'x'.repeat(1500)}`
    await m.ensureSession(workdir)
    const goal = m.sendAndAwaitReply(workdir, `/goal turns=1 ${condition}`)
    await new Promise(r => setTimeout(r, 450))
    await m.sendLine(workdir, 'second')
    await goal
    const log = readFileSync(transcript, 'utf8')
    expect(log).toContain(`<command-args>turns=1 ${condition}</command-args>`)
    expect(log).toContain('ECHO: second')
  }, 30_000)

  test('a resumable session that fails to start keeps its conversation id', async () => {
    const workdir = realpathSync(mkdtempSync(join(root, 'r-')))
    const ids = new Map([[workdir, 'keep-me']])
    const profile: TmuxCliProfile = { ...claudeProfile, resumable: true, sessionName: (w: string) => `${claudeProfile.sessionName(w)}-test`, prepareSpawn: () => {}, planSpawn: () => ({ argv: ['false'], env: {} }) }
    const m = new TmuxCliManager(profile, { startupTimeoutMs: 5_000, persistence: { get: w => ids.get(w), set: (w, v) => { ids.set(w, v) }, delete: w => { ids.delete(w) } } })
    await expect(m.sendAndAwaitReply(workdir, 'hi')).rejects.toThrow()
    expect(ids.get(workdir)).toBe('keep-me')
  }, 20_000)

  test('a session that disappears mid-turn ends the wait with the text so far', async () => {
    const { m, workdir } = setup()
    const ends: string[] = []
    expect(await m.sendAndAwaitReply(workdir, 'die early', { onWaitEnded: reason => { ends.push(reason) } })).toBe('WORKING: early')
    expect(ends).toEqual(['session_gone'])
    expect(m.isBusy(workdir)).toBe(false)
  }, 20_000)
})

describe('claudeProfile startup screens', () => {
  const TRUST = [' Trust this folder?', ' /Volumes/x', ' Files here can run code without asking. Learn more', ' ❯ No, exit', '   Yes, I trust this folder', ' enter to confirm · esc to cancel', ''].join('\n')
  test('the trust prompt is a blocker, not a ready input box', () => {
    expect(claudeProfile.isReady(TRUST)).toBe(false)
    expect(claudeProfile.startupBlocker!(TRUST)).toMatch(/trust/i)
  })
  test('a conversation that merely shows that text above the input box is ready', () => {
    const pane = `${TRUST}\n────\n❯ \n────\n  ⏸ manual mode on · ? for shortcuts\n`
    expect(claudeProfile.isReady(pane)).toBe(true)
    expect(claudeProfile.startupBlocker!(pane)).toBeNull()
  })
})
