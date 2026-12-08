/**
 * Planned router restart (handoff). At shutdown the old router persists, per
 * running attempt, what the next router needs to keep observing the turn,
 * and marks the attempt as handed off. At startup the new router takes those
 * attempts back as the SAME owner (same executionId and generation): no
 * UNKNOWN phase, pending permission requests stay answerable, input is never
 * resent. A task that could not be handed off takes the ordinary restart
 * path (UNKNOWN + reconcile).
 */
import type { AttemptRecord, TaskRecord } from '../model'
import { attemptEvent } from './commit'
import type { Engine } from './engine'

/** Attempt owner fact marking a planned handoff (cleared on takeover). */
export const HANDED_OFF_KEY = 'handedOffAtMs'

/** Phases in which an attempt owns a running turn. */
export const OWNER_PHASES: ReadonlySet<string> = new Set(['STARTING', 'ACTIVE', 'WAITING_PERMISSION', 'WAITING_INPUT'])

export interface HandoffReport {
  handedOff: string[]
  notHandedOff: { taskId: string; reason: string }[]
}

/** Hand off every running attempt. The engine must already be stopped (no observer is committing). */
export async function handOffAll(engine: Engine, deadlineMs: number): Promise<HandoffReport> {
  const report: HandoffReport = { handedOff: [], notHandedOff: [] }
  for (const task of engine.deps.store.listNonClosed()) {
    if (!OWNER_PHASES.has(task.phase)) continue
    const remaining = deadlineMs - Date.now()
    const reason = remaining > 0
      ? await withTimeout(handOffOne(engine, task), remaining, 'handoff deadline reached').catch(e => errorText(e))
      : 'handoff deadline reached'
    if (reason === null) report.handedOff.push(task.taskId)
    else report.notHandedOff.push({ taskId: task.taskId, reason })
  }
  return report
}

/** Null when handed off, otherwise why not. */
async function handOffOne(engine: Engine, task: TaskRecord): Promise<string | null> {
  const attempt = engine.currentAttempt(task)
  const turn = engine.currentTurn(task)
  if (!attempt || !turn) return 'no current attempt'
  if (attempt.delivery === 'not_sent') return 'input not sent yet'
  const backend = engine.backendFor(attempt)
  if (backend.prepareHandoff) {
    const r = await backend.prepareHandoff(engine.attemptContext(task, attempt, turn.turnId), engine.handleOf(attempt, turn))
    if (!r.ok) return r.detail
  } else {
    const caps = await backend.capabilities()
    if (!caps.features.recoverAcceptedTurn) return `${attempt.backend.kind}/${attempt.backend.mode} cannot resume a turn`
  }
  const now = engine.deps.clock.now()
  const marked = engine.commitForAttempt(task.taskId, attempt.executionAttemptId, (t, a) => {
    if (!OWNER_PHASES.has(t.phase)) return null
    const next: AttemptRecord = { ...a, owner: { ...a.owner, extra: { ...a.owner.extra, [HANDED_OFF_KEY]: now } } }
    return { task: t, attempts: [next], events: [attemptEvent('owner.handoff', next, t.currentTurnId, { reason: 'planned router restart' })] }
  })
  return marked ? null : 'task changed during handoff'
}

export function isHandedOff(a: AttemptRecord): boolean {
  return typeof a.owner.extra[HANDED_OFF_KEY] === 'number'
}

/**
 * Startup: take a handed-off attempt back as the same owner. Permission
 * requests keep their state (the prompt is still on screen; the backend
 * re-raises it under the same id). Returns false when there is nothing to
 * take back (the caller then uses the ordinary restart path).
 */
export function takeBack(engine: Engine, task: TaskRecord): boolean {
  const attempt = engine.currentAttempt(task)
  if (!attempt || !isHandedOff(attempt)) return false
  const handedOffAtMs = attempt.owner.extra[HANDED_OFF_KEY] as number
  // Prompts still open at the handoff. Answered or not, each is re-raised by the backend once it
  // re-detects the menu; a decision not yet confirmed by then is sent again (observe.ts).
  const unconfirmed = task.permissions
    .filter(p => p.turnId === task.currentTurnId && (p.state === 'pending' || p.state === 'decided' || p.state === 'unresolved_unknown'))
    .map(p => p.permissionRequestId)
  const res = engine.commitForAttempt(task.taskId, attempt.executionAttemptId, (t, a) => {
    if (!OWNER_PHASES.has(t.phase)) return null
    const { [HANDED_OFF_KEY]: _marker, ...extra } = a.owner.extra
    const next: AttemptRecord = { ...a, owner: { ...a.owner, extra } }
    return {
      task: { ...t, owner: { ...t.owner, state: 'live' }, budgets: { ...t.budgets, lastActivityAtMs: engine.deps.clock.now() } },
      // Not a control change: same owner, same generation, so a client's expectedControlVersion stays valid.
      attempts: [next],
      events: [attemptEvent('owner.resumed', next, t.currentTurnId, { generation: t.owner.generation, handedOffAt: new Date(handedOffAtMs).toISOString() })],
    }
  })
  if (res && unconfirmed.length) engine.unconfirmedAtTakeover.set(task.taskId, new Set(unconfirmed))
  return res !== null
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer))
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
