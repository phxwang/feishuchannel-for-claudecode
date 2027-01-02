/**
 * Minimal test double for the interactive `claude` CLI, run inside a real
 * tmux pane by tmux/claude-manager.test.ts. Mimics only what the router's
 * Claude profile relies on: the `❯` input prompt, a JSONL transcript, and the
 * Stop hook touching a signal file at the end of a real turn.
 *
 * Prompt commands:
 *   /model     a local command: records "Kept model as X" (no assistant turn,
 *              no Stop hook), exactly like Claude Code
 *   /effort    a local command that opens the effort slider (Left/Right move,
 *              Enter saves, Escape cancels). FAKE_CLAUDE_DROP_ARROWS=N ignores
 *              the first N arrow presses
 *   /goal turns=N <condition>
 *              a native goal: "Goal set" (a local-command record), then N
 *              self-continued turns. Each turn Stops, and its goal verdict
 *              (unmet…, finally met) lands AFTER the stop signal, the way
 *              Claude's goal-evaluating Stop hook does. The first turn starts
 *              after 3.5 s so a wait must not mistake "Goal set" for a
 *              finished local command.
 *   /goal hold <condition>
 *              a goal that stays active: one unmet turn, then idle
 *   /goal fail <condition>
 *              a goal Claude gives up on: one turn, then a goal_status with
 *              met:false, failed:true
 *   /goal pause <condition>
 *              a goal Claude pauses after too many blocked stops: one unmet
 *              turn, then an informational "Goal paused" notice; still armed
 *   /goal vanish <condition>
 *              a goal that ends after one turn without recording a verdict
 *   /goal clear  clears an active goal (goal_status met+sentinel, like Claude);
 *              with none active it only answers "No goal set"
 *   slow <ms> <text>
 *              a turn that streams "STEP 1: <text>", then after <ms> ms
 *              "STEP 2: <text>" and Stops
 *   think <ms> <text>
 *              a turn that writes nothing for <ms> ms, showing only the busy
 *              footer ("esc to interrupt"), then "THOUGHT: <text>" and Stop
 *   tool <ms> <text>
 *              a turn that runs one tool for <ms> ms (tool_use, then its
 *              tool_result), replies "DONE: <text>" and Stops
 *   ask <text>   a turn that shows a numbered permission menu at the bottom
 *              of the pane and waits: "1" + Enter → "ALLOWED: <text>",
 *              "2" + Enter → "DENIED: <text>", then Stop
 *   hang <text>  a turn that streams "WORKING: <text>" and never finishes on
 *              its own. Escape interrupts it the way Claude Code does: a
 *              "[Request interrupted by user]" record and NO Stop hook
 *   die <text>   a turn that streams "WORKING: <text>", then the CLI exits (its
 *              tmux session goes with it) with no Stop
 *   anything else  an assistant turn replying "ECHO: <text>", then Stop
 *
 * Like Claude Code, one bracketed paste over 800 characters is collapsed and
 * recorded inside a <pasted_content> tag, so a slash command in it never runs.
 * With FAKE_CLAUDE_TRUST=1 it starts on the "Trust this folder?" prompt, where
 * Enter picks "No, exit".
 *
 * stdin is raw (when it's a TTY) so a lone Escape keypress arrives at once.
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'fs'
import { dirname } from 'path'

const [transcript, stopSignal] = process.argv.slice(2)
mkdirSync(dirname(transcript), { recursive: true })
mkdirSync(dirname(stopSignal), { recursive: true })

const record = (line: object) => appendFileSync(transcript, `${JSON.stringify({ timestamp: new Date().toISOString(), ...line })}\n`)
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const goalStatus = (fields: Record<string, unknown>) => record({ type: 'attachment', attachment: { type: 'goal_status', condition: 'c', ...fields } })
let goalActive = false

type GoalEnding = 'met' | 'hold' | 'fail' | 'vanish' | 'pause'

async function goalTurns(turns: number, ending: GoalEnding) {
  await sleep(3_500)
  for (let i = 1; i <= turns && goalActive; i++) {
    record({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `WORK ${i}` }] } })
    writeFileSync(stopSignal, String(Date.now()))
    await sleep(700)
    if (!goalActive) return
    const last = i === turns
    if (last && ending === 'vanish') { goalActive = false; return }
    const met = last && ending === 'met'
    const failed = last && ending === 'fail'
    goalStatus(met ? { met: true, reason: 'done' } : failed ? { met: false, failed: true, reason: 'impossible' } : { met: false })
    if (met || failed) goalActive = false
    if (last && ending === 'pause') record({ type: 'system', subtype: 'informational', content: 'Goal paused · goal checks kept finding it unmet this turn · send a message to continue' })
  }
}

function startGoal(text: string) {
  record({ type: 'user', message: { role: 'user', content: `<command-name>/goal</command-name><command-args>${text.slice(6)}</command-args>` } })
  goalStatus({ met: false, sentinel: true })
  record({ type: 'user', message: { role: 'user', content: `<local-command-stdout>Goal set: ${text.slice(6)}</local-command-stdout>` } })
  goalActive = true
  const turns = /^\/goal turns=(\d+)/.exec(text)
  const ending = /^\/goal (fail|vanish|pause) /.exec(text)?.[1] as GoalEnding | undefined
  void goalTurns(turns ? Number(turns[1]) : 1, turns ? 'met' : ending ?? 'hold')
}

let hanging = false
/** Text of the `ask` turn whose permission menu is showing. */
let asking: string | null = null
const ESC = '\x1b'

const say = (text: string) => record({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } })
const stop = () => writeFileSync(stopSignal, String(Date.now()))

async function slowTurn(ms: number, text: string) {
  say(`STEP 1: ${text}`)
  await sleep(ms)
  say(`STEP 2: ${text}`)
  stop()
  record({ type: 'system', subtype: 'turn_duration', durationMs: ms })
  process.stdout.write('\n❯ ')
}

async function thinkTurn(ms: number, text: string) {
  process.stdout.write('\x1b[2J\x1b[H❯ \n  manual mode on · esc to interrupt · 2 agents')
  await sleep(ms)
  say(`THOUGHT: ${text}`)
  stop()
  process.stdout.write('\x1b[2J\x1b[H❯ ')
}

async function toolTurn(ms: number, text: string) {
  record({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_fake', name: 'Bash', input: { command: text } }] } })
  await sleep(ms)
  record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_fake', content: 'ok' }] } })
  await sleep(ms)
  say(`DONE: ${text}`)
  stop()
  process.stdout.write('\n❯ ')
}

function answerMenu(choice: string) {
  const text = asking!
  asking = null
  say(`${choice === '1' ? 'ALLOWED' : 'DENIED'}: ${text}`)
  stop()
  process.stdout.write('\x1b[2J\x1b[H❯ ')
}

function interruptTurn() {
  if (!hanging) return
  hanging = false
  // Claude Code records the interrupt but does not run Stop hooks for it.
  record({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
  process.stdout.write('\n  ⎿  Interrupted · What should Claude do instead?\n❯ ')
}

const EFFORTS = [['low', 1], ['medium', 10], ['high', 20], ['xhigh', 30], ['max', 40]] as const
let effortIdx = 2
let sliding = false
let arrowsToDrop = Number(process.env.FAKE_CLAUDE_DROP_ARROWS ?? 0)

function drawSlider() {
  const [level, offset] = EFFORTS[effortIdx]
  const footer = level === 'max' ? 'enter to use this session only' : 's to use this session only · enter to save'
  process.stdout.write(`\x1b[2J\x1b[H❯ /effort\n\n${'─'.repeat(60)}\n  Effort\n\n  Faster                             Smarter\n  ${'─'.repeat(offset)}▲${'─'.repeat(41 - offset)}      Ultracode  off\n  low     medium     high     xhigh      max      tab to toggle\n\n  ←/→ to adjust · ${footer} · esc to cancel\n`)
}

function closeSlider(result: string) {
  sliding = false
  record({ type: 'user', message: { role: 'user', content: `<local-command-stdout>${result}</local-command-stdout>` } })
  process.stdout.write('\x1b[2J\x1b[H❯ ')
}

function slideKeys(chunk: string) {
  for (const [key] of chunk.matchAll(/\x1b[[O][CD]|\x1b|[\r\n]/g)) {
    if (key === ESC) return closeSlider('Cancelled')
    if (key === '\r' || key === '\n') return closeSlider(`Set effort level to ${EFFORTS[effortIdx][0]}`)
    if (arrowsToDrop > 0) { arrowsToDrop--; continue }
    effortIdx = Math.min(EFFORTS.length - 1, Math.max(0, effortIdx + (key.endsWith('C') ? 1 : -1)))
    drawSlider()
  }
}

const PASTE_START = '\x1b[200~'
const PASTE_END = '\x1b[201~'
const PASTE_COLLAPSE_CHARS = 800
let trusting = process.env.FAKE_CLAUDE_TRUST === '1'
process.stdout.write(trusting
  ? `Trust this folder?\n ${process.cwd()}\n Files here can run code without asking. Learn more\n ❯ No, exit\n   Yes, I trust this folder\n enter to confirm · esc to cancel\n`
  : '\x1b[?2004h❯ ')
let collapsed = false
let pasteCarry = ''
/** Drop the bracketed-paste markers, noting a paste long enough to be collapsed. */
function unwrapPastes(chunk: string): string {
  let rest = pasteCarry + chunk
  pasteCarry = ''
  let out = ''
  let start: number
  while ((start = rest.indexOf(PASTE_START)) !== -1) {
    const end = rest.indexOf(PASTE_END, start)
    if (end === -1) { pasteCarry = rest.slice(start); return out + rest.slice(0, start) }
    const body = rest.slice(start + PASTE_START.length, end)
    if (body.length > PASTE_COLLAPSE_CHARS) collapsed = true
    out += rest.slice(0, start) + body
    rest = rest.slice(end + PASTE_END.length)
  }
  return out + rest
}
let buffer = ''
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk: string) => {
  if (trusting) { if (/[\r\n]/.test(chunk)) process.exit(0); return }
  if (sliding) { slideKeys(chunk); return }
  chunk = unwrapPastes(chunk)
  if (chunk.includes(ESC)) {
    interruptTurn()
    chunk = chunk.split(ESC).join('')
  }
  buffer += chunk
  let nl: number
  while ((nl = buffer.search(/[\r\n]/)) !== -1) {
    const text = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (!text) continue
    if (collapsed) {
      collapsed = false
      record({ type: 'user', message: { role: 'user', content: `\n\n<pasted_content id="ab12">\n${text}\n</pasted_content id="ab12">` } })
      say(`ECHO: ${text}`)
      stop()
      process.stdout.write('\n❯ ')
      continue
    }
    if (asking !== null) {
      if (text === '1' || text === '2') answerMenu(text)
      continue
    }
    const slow = /^slow (\d+) (.+)$/.exec(text)
    if (slow) {
      record({ type: 'user', message: { role: 'user', content: text } })
      void slowTurn(Number(slow[1]), slow[2])
      continue
    }
    const think = /^think (\d+) (.+)$/.exec(text)
    if (think) {
      record({ type: 'user', message: { role: 'user', content: text } })
      void thinkTurn(Number(think[1]), think[2])
      continue
    }
    const tool = /^tool (\d+) (.+)$/.exec(text)
    if (tool) {
      record({ type: 'user', message: { role: 'user', content: text } })
      void toolTurn(Number(tool[1]), tool[2])
      continue
    }
    if (text.startsWith('die ')) {
      record({ type: 'user', message: { role: 'user', content: text } })
      say(`WORKING: ${text.slice(4)}`)
      setTimeout(() => process.exit(1), 500)
      continue
    }
    if (text.startsWith('ask ')) {
      record({ type: 'user', message: { role: 'user', content: text } })
      asking = text.slice(4)
      process.stdout.write('\x1b[2J\x1b[HAllow Bash(ls)?\n❯ 1. Yes\n  2. No\n')
      continue
    }
    if (text === '/effort') {
      sliding = true
      drawSlider()
      continue
    }
    if (text === '/goal clear') {
      if (goalActive) goalStatus({ met: true, sentinel: true })
      record({ type: 'system', subtype: 'local_command', content: `<local-command-stdout>${goalActive ? 'Goal cleared: c' : 'No goal set'}</local-command-stdout>` })
      goalActive = false
    } else if (text.startsWith('/goal ')) {
      startGoal(text)
    } else if (text.startsWith('hang ')) {
      record({ type: 'user', message: { role: 'user', content: text } })
      record({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `WORKING: ${text.slice(5)}` }] } })
      hanging = true
      continue
    } else if (text === '/model') {
      record({ type: 'system', subtype: 'local_command', content: '<command-name>/model</command-name>' })
      record({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Kept model as `Opus`</local-command-stdout>' })
    } else if (text === '/think') {
      // Real Claude Code: an unknown slash command starts no turn and runs no Stop hook.
      record({ type: 'system', subtype: 'informational', level: 'warning', content: 'Unknown command: /think' })
    } else {
      record({ type: 'user', message: { role: 'user', content: text } })
      record({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `ECHO: ${text}` }] } })
      writeFileSync(stopSignal, String(Date.now()))
    }
    process.stdout.write('\n❯ ')
  }
})
