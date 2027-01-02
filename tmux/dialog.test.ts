import { describe, expect, test } from 'bun:test'
import { cursorMovesToReach, parseCursorList, parseDialogOptions, parseSlider } from './dialog'
import { claudeProfile } from './profiles/claude'

describe('parseCursorList', () => {
  const TRUST_PANE = `Accessing workspace:
/private/tmp/agytmux
Do you trust the contents of this project?
Antigravity CLI requires permission to read, edit, and execute files here.
> Yes, I trust this folder
  No, exit
  ↑/↓ Navigate · enter Confirm
                                                     auto · Gemini 3.8 Flash · high`

  test('detects the workspace-trust picker', () => {
    const d = parseCursorList(TRUST_PANE)!
    expect(d.kind).toBe('cursor')
    expect(d.options.map(o => o.label)).toEqual(['Yes, I trust this folder', 'No, exit'])
    expect(d.currentNumber).toBe('1')
    expect(d.question).toBe('Antigravity CLI requires permission to read, edit, and execute files here.')
  })

  test('reads the cursor position when it is not on the first row', () => {
    const pane = `Pick one
  Alpha
> Beta
  Gamma
↑/↓ Navigate · enter Select`
    const d = parseCursorList(pane)!
    expect(d.currentNumber).toBe('2')
    expect(cursorMovesToReach(d.currentNumber!, '1')).toBe(-1)
    expect(cursorMovesToReach(d.currentNumber!, '3')).toBe(1)
  })

  test('requires the picker footer near the bottom — a quoted line in reply text never matches', () => {
    expect(parseCursorList(`Here is a quote:\n> something wise\n  continued\n\n? for shortcuts`)).toBeNull()
    expect(parseCursorList(`> a\n  b\n↑/↓ Navigate · enter Select\nmore\nlines\nbelow\nhere`)).toBeNull()
  })

  test('needs at least two rows', () => {
    expect(parseCursorList(`> only\n↑/↓ Navigate · enter Select`)).toBeNull()
  })
})

describe('parseDialogOptions — default (Claude) behavior is unchanged', () => {
  const pane = `Run this command?\n> 1. Yes\n  2. No\n\nesc to cancel`
  test('a ">" cursor is not accepted unless the profile asks for it', () => {
    expect(parseDialogOptions(pane)).toBeNull()
  })
  test('with cursorChars ">" the same menu parses', () => {
    const d = parseDialogOptions(pane, { cursorChars: '>❯', fallbackQuestion: 'x' })!
    expect(d.options.map(o => o.label)).toEqual(['Yes', 'No'])
    expect(d.question).toBe('Run this command?')
  })
})

describe('parseSlider', () => {
  const SAVE_FOOTER = '  ←/→ to adjust · s to use this session only · enter to save · esc to cancel'
  /** Claude Code 2.1.358's `/effort` panel with the marker `offset` columns into the 42-column track. */
  const effortPane = (offset: number, footer = SAVE_FOOTER, extra = '') => `❯ /model
  ⎿  Set model to Fable 5.2

❯ /effort

${'─'.repeat(80)}
  Effort

         Faster                             Smarter
         ${'─'.repeat(offset)}▲${'─'.repeat(41 - offset)}      Ultracode  off
         low     medium     high     xhigh      max      tab to toggle
${extra}

${footer}

`

  test('reads the title, the stops and the current stop', () => {
    const d = parseSlider(effortPane(20))!
    expect(d.kind).toBe('slider')
    expect(d.question).toBe('Effort')
    expect(d.options).toEqual(['low', 'medium', 'high', 'xhigh', 'max'].map((label, i) => ({ number: String(i + 1), label })))
    expect(d.currentNumber).toBe('3')
  })

  test('reads the marker at either end, including the different footer and warning shown at max', () => {
    expect(parseSlider(effortPane(1))!.currentNumber).toBe('1')
    const max = effortPane(40, '  ←/→ to adjust · enter to use this session only · esc to cancel', '     May use excessive tokens.')
    expect(parseSlider(max)!.currentNumber).toBe('5')
  })

  test('the Claude profile offers it as a dialog', () => {
    expect(claudeProfile.parseDialog(effortPane(20))?.kind).toBe('slider')
  })

  test('ignores a slider that is not the bottom of the pane, and a footer without a track', () => {
    expect(parseSlider(`${effortPane(20)}\n❯ \n  ? for shortcuts`)).toBeNull()
    expect(parseSlider(`some text\n${SAVE_FOOTER}`)).toBeNull()
  })
})
