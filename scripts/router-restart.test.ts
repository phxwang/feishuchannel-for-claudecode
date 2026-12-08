import { describe, expect, test } from 'bun:test'
import { takeoverState } from './router-restart'

describe('router:restart takeover report', () => {
  test('owner.resumed means the new router took the task back', () => {
    expect(takeoverState(['owner.handoff', 'owner.resumed', 'text.delta'])).toBe('resumed')
  })

  test('task.unknown wins: the task took the ordinary restart path', () => {
    expect(takeoverState(['task.unknown', 'owner.reconciled'])).toBe('unknown')
  })

  test('only a handoff so far is still pending', () => {
    expect(takeoverState(['owner.handoff'])).toBe('pending')
    expect(takeoverState([])).toBe('pending')
  })
})
