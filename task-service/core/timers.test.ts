import { afterEach, describe, expect, test } from 'bun:test'
import type { TaskRecord } from '../model'
import { ended, makeHarness, startTask, waitFor, waitPhase, type Harness } from '../test-helpers'
import type { Engine } from './engine'
import { deadlines } from './timers'

const NOW = 1_000_000
const task = {
  taskId: 't', phase: 'ACTIVE', permissions: [], policy: { idleTimeoutSeconds: 60 },
  budgets: { lastActivityAtMs: NOW - 600_000, runDeadlineAtMs: NOW + 600_000 },
} as unknown as TaskRecord
const idleAt = (rt?: object) => {
  const runtimes = new Map(rt ? [['t', { activeTools: new Set(), backgroundWork: false, replayUntilMs: 0, ...rt }]] : [])
  return deadlines({ runtimes } as unknown as Engine, task, NOW).find(d => d.kind === 'idle')?.at
}

describe('idle deadline', () => {
  test('counts from the last activity when nothing is running', () => {
    expect(idleAt({})).toBe(NOW - 540_000)
  })
  test('is held while a tool or background work is running', () => {
    expect(idleAt({ activeTools: new Set(['t1']) })).toBeUndefined()
    expect(idleAt({ backgroundWork: true })).toBeUndefined()
  })
  test('waits for a re-attached turn to be re-read first', () => {
    expect(idleAt({ replayUntilMs: NOW + 15_000 })).toBe(NOW + 15_000)
  })
})

describe('background events', () => {
  let h: Harness
  afterEach(() => { h?.service.stop() })

  test('reach the running turn and count as activity', async () => {
    h = makeHarness()
    h.fake.script('fake-a', { events: [{ type: 'delivery', status: 'accepted' }, { delayMs: 100 }, { type: 'background', running: true }, { delayMs: 400 }, { type: 'background', running: false }, { delayMs: 400 }, ended('ok')] })
    const { task: t } = await startTask(h)
    const flag = () => h.service.engine.runtimes.get(t.taskId)?.backgroundWork
    await waitFor(() => flag() === true || undefined)
    await waitFor(() => flag() === false || undefined)
    await waitPhase(h, t.taskId, 'QUIESCENT')
  })
})
