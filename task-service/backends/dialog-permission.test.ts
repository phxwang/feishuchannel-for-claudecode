import { describe, expect, test } from 'bun:test'
import { parseDialogOptions, type Dialog } from '../../tmux/dialog'
import { describeDialog, dialogRequestId, permissionPair } from './dialog-permission'

const YES_NO = [' ❯ 1. Yes', '   2. No']
const AUTO_MODE = [' ❯ 1. Yes', '   2. Yes, and switch to auto mode · auto mode handles these prompts for you', '   3. No']

function bashPrompt(command: string, options = YES_NO): Dialog {
  const dialog = parseDialogOptions(['─'.repeat(20), ' Bash command', `   ${command}`, ' Do you want to proceed?', ...options, '', ' Esc to cancel'].join('\n'))
  if (!dialog) throw new Error('fixture did not parse as a dialog')
  return dialog
}

describe('describeDialog', () => {
  test('says what needs approval, not only the generic question', () => {
    const text = describeDialog(bashPrompt('rm -rf build'))
    expect(text).toContain('Do you want to proceed?')
    expect(text).toContain('Bash command')
    expect(text).toContain('rm -rf build')
  })

  test('a menu without context is still described by its question and options', () => {
    expect(describeDialog({ kind: 'numbered', question: 'Allow?', options: [{ number: '1', label: 'Yes' }, { number: '2', label: 'No' }] }))
      .toBe('Allow? [1. Yes | 2. No]')
  })
})

describe('dialogRequestId', () => {
  test('differs per command and is stable across redraws', () => {
    expect(dialogRequestId(bashPrompt('ls /tmp'))).not.toBe(dialogRequestId(bashPrompt('rm -rf build')))
    expect(dialogRequestId(bashPrompt('ls /tmp'))).toBe(dialogRequestId(bashPrompt('ls /tmp')))
  })
})

describe('permissionPair', () => {
  test('switching to auto mode is a standing grant, so the plain Yes / No stay answerable', () => {
    const pair = permissionPair(bashPrompt('ls', AUTO_MODE))
    expect(pair?.allow.number).toBe('1')
    expect(pair?.deny.number).toBe('3')
  })

  test('auto mode is never picked as the one-shot allow', () => {
    expect(permissionPair(bashPrompt('ls', [' ❯ 1. Yes, and use auto mode', '   2. No']))).toBeNull()
  })
})
