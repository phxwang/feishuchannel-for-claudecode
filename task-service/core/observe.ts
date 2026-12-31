/**
 * Applies one normalized backend event to the durable ledger (design doc
 * §9.6–9.8). Returns true when observation of this turn is finished.
 */
import { safeSummary } from '../../adapters/opencode/presentation'
import type { BackendCapabilities, BackendEvent } from '../backends/backend'
import { isDialogRequestId } from '../backends/dialog-permission'
import type { ClassifiedFailure } from '../fallback/decide'
import { newId } from '../ids'
import { sha256Hex } from '../jcs'
import type { PermissionRecord, TaskRecord, TurnRecord } from '../model'
import { LIMITS } from '../schema/tools'
import type { NewEvent } from '../store/task-store'
import { attemptEvent } from './commit'
import { recordPermissionResult } from './controls'
import type { Engine } from './engine'
import { interruptedOutcome, requestFinalize } from './finalize'
import { permissionText } from './permission-text'
import type { TextStreams } from './text'

export interface Runtime {
  attemptId: string
  turnId: string
  abort: AbortController
  streams: TextStreams
  activeTools: Set<string>
  /** The turn is waiting on background work it started (see the 'background' event). Not persisted: a re-attached observer reports it again. */
  backgroundWork: boolean
  /** `${toolCallId}:${status}` already recorded for this turn (dedupes replays after re-attach). */
  seenTools: Set<string>
  lastActivityCommitMs: number
  caps: BackendCapabilities | null
  /** Re-attached turn: the run and idle deadlines do not fire before this (see REPLAY_GRACE_MS). 0 = none. */
  replayUntilMs: number
}

/** Keep the last 1 MiB of the per-task event budget for control/terminal facts. */
const EVENT_CAP_BYTES = 256 * 1024 * 1024
const CONTROL_RESERVE_BYTES = 1024 * 1024
const ACTIVITY_COMMIT_INTERVAL_MS = 2000

export function applyBackendEvent(engine: Engine, taskId: string, rt: Runtime, ev: BackendEvent): boolean {
  const { clock, store } = engine.deps
  const now = clock.now()
  switch (ev.type) {
    case 'delivery':
      if (ev.status === 'accepted') { engine.markAccepted(taskId, rt.attemptId); return false }
      if (ev.status === 'not_sent') {
        engine.commitForAttempt(taskId, rt.attemptId, (t, a) => ({
          // A grant never survives a restart: what follows needs a fresh authorization.
          task: ev.afterRestart ? t : { ...t, grant: t.grant ? { ...t.grant, state: 'valid' as const } : null }, attempts: [{ ...a, delivery: 'not_sent' as const }],
        }))
        engine.failNotSent(taskId, rt.attemptId, ev.failure)
        return true
      }
      engine.commitForAttempt(taskId, rt.attemptId, (t, a) => ({
        task: t, attempts: [{ ...a, delivery: 'unknown' as const }],
        events: [attemptEvent('backend.diagnostic', a, rt.turnId, { detail: safeSummary(ev.detail) })],
      }))
      return false

    case 'handle':
      engine.updateHandle(taskId, rt.attemptId, ev.handle)
      return false

    case 'text': {
      const ops = rt.streams.apply(ev.streamId, ev.text, ev.mode)
      if (rt.streams.bytes() > LIMITS.maxTurnTextBytes) {
        requestFinalize(engine, taskId, { kind: 'terminate', reason: 'OUTPUT_LIMIT_EXCEEDED', graceSeconds: null })
        return true
      }
      engine.commitForAttempt(taskId, rt.attemptId, (t, a) => {
        if (t.eventBytes > EVENT_CAP_BYTES - CONTROL_RESERVE_BYTES) return null
        const events: NewEvent[] = ops.map(op => op.kind === 'reset'
          ? attemptEvent('text.reset', a, rt.turnId, { streamId: op.streamId })
          : attemptEvent('text.delta', a, rt.turnId, { streamId: op.streamId, text: op.text }))
        return { task: touch(t, now), events }
      })
      if ((store.getTask(taskId)?.eventBytes ?? 0) > EVENT_CAP_BYTES - CONTROL_RESERVE_BYTES) {
        requestFinalize(engine, taskId, { kind: 'terminate', reason: 'EVENT_LIMIT_EXCEEDED', graceSeconds: null })
        return true
      }
      return false
    }

    case 'tool': {
      const key = `${ev.toolCallId}:${ev.status}`
      if (rt.seenTools.has(key)) return false
      rt.seenTools.add(key)
      if (ev.status === 'started') rt.activeTools.add(ev.toolCallId)
      else rt.activeTools.delete(ev.toolCallId)
      engine.commitForAttempt(taskId, rt.attemptId, (t, a) => ({
        task: touch(t, now),
        attempts: [{ ...a, effectStatus: a.effectStatus === 'none' ? 'unknown' as const : a.effectStatus }],
        events: [attemptEvent(`tool.${ev.status}`, a, rt.turnId, {
          toolCallId: ev.toolCallId, name: ev.name, status: ev.status, ...(ev.detail ? { detail: ev.name === 'permission' ? permissionText(ev.detail) : safeSummary(ev.detail) } : {}),
        })],
      }))
      return false
    }

    case 'background':
      rt.backgroundWork = ev.running
      // The commit re-arms the deadline timer with the new state.
      engine.commitForAttempt(taskId, rt.attemptId, t => ({ task: touch(t, now) }))
      return false

    case 'permission.requested':
      onPermissionRequested(engine, taskId, rt, ev, now)
      return false

    case 'permission.cleared':
      engine.commitForAttempt(taskId, rt.attemptId, (t, a) => {
        const p = t.permissions.find(x => x.backendRequestId === ev.backendRequestId && x.turnId === rt.turnId && x.state !== 'resolved')
        if (!p) return null
        const permissions = t.permissions.map(x => x === p ? { ...x, state: 'resolved' as const } : x)
        const stillPending = permissions.some(x => x.turnId === rt.turnId && (x.state === 'pending' || x.state === 'decided' || x.state === 'unresolved_unknown'))
        return {
          task: { ...touch(t, now), permissions, phase: t.phase === 'WAITING_PERMISSION' && !stillPending ? 'ACTIVE' as const : t.phase },
          events: [attemptEvent('permission.resolved', a, rt.turnId, {
            permissionRequestId: p.permissionRequestId, decision: p.decision, backendConfirmed: p.backendConfirmed, cleared: true,
          })],
        }
      })
      return false

    case 'interaction.required':
      engine.commitForAttempt(taskId, rt.attemptId, (t, a) => ({
        task: { ...t, phase: t.phase === 'ACTIVE' || t.phase === 'STARTING' ? 'WAITING_INPUT' as const : t.phase },
        events: [attemptEvent('interaction.required', a, rt.turnId, { detail: permissionText(ev.detail) })],
      }))
      return false

    case 'activity':
      if (now - rt.lastActivityCommitMs >= ACTIVITY_COMMIT_INTERVAL_MS) {
        rt.lastActivityCommitMs = now
        engine.commitForAttempt(taskId, rt.attemptId, t => ({ task: touch(t, now) }))
      }
      return false

    case 'diagnostic':
      engine.commitForAttempt(taskId, rt.attemptId, (t, a) => ({
        task: t, events: [attemptEvent('backend.diagnostic', a, rt.turnId, { detail: safeSummary(ev.detail) })],
      }))
      return false

    case 'turn.ended':
      onTurnEnded(engine, taskId, rt, ev, now)
      return true

    case 'lost':
      engine.markUnknown(taskId, rt.attemptId, ev.detail)
      return true
  }
}

function touch(t: TaskRecord, now: number): TaskRecord {
  return { ...t, budgets: { ...t.budgets, lastActivityAtMs: now } }
}

function onPermissionRequested(engine: Engine, taskId: string, rt: Runtime, ev: Extract<BackendEvent, { type: 'permission.requested' }>, now: number) {
  const task = engine.deps.store.getTask(taskId)
  if (!task) return
  if (task.policy.permissionMode !== 'broker') {
    // backend_policy: nobody may approve. Deny the exact request and record it.
    const attempt = engine.deps.store.getAttempt(rt.attemptId)
    if (attempt) {
      const backend = engine.backendFor(attempt)
      const ctx = engine.attemptContext(task, attempt, rt.turnId)
      void backend.replyPermission(ctx, engine.handleOf(attempt, engine.currentTurn(task)), ev.backendRequestId, 'deny_once').catch(() => 'unknown')
    }
    engine.commitForAttempt(taskId, rt.attemptId, (t, a) => ({
      task: t, events: [attemptEvent('tool.failed', a, rt.turnId, { toolCallId: ev.toolCallId, name: ev.toolName, status: 'failed', detail: 'denied by backend_policy' })],
    }))
    return
  }
  const known = task.permissions.findLast(p => p.backendRequestId === ev.backendRequestId && p.turnId === rt.turnId && p.state !== 'expired')
  // First re-raise after a planned restart of a prompt that was open at the handoff (consumed either way):
  // re-send a decision the client made that was never confirmed as applied. Only once — an identical
  // prompt later in the turn shares the id (it hashes the menu text) and is never answered for the client.
  const reraised = known ? engine.unconfirmedAtTakeover.get(taskId)?.delete(known.permissionRequestId) === true : false
  if (known && reraised && known.decision && (known.state === 'decided' || known.state === 'unresolved_unknown')) {
    reapplyDecision(engine, taskId, rt, known)
    return
  }
  engine.commitForAttempt(taskId, rt.attemptId, (t, a) => {
    // A menu id hashes the menu text, so once answered the same id can be a new, identical menu.
    const isMenu = isDialogRequestId(ev.backendRequestId)
    const alreadyRaised = (p: PermissionRecord) => p.backendRequestId === ev.backendRequestId && p.turnId === rt.turnId
      && (isMenu ? p.state === 'pending' || p.state === 'decided' : p.state !== 'expired')
    if (t.permissions.some(alreadyRaised)) return null
    // Any other menu still open in the ledger is gone from the pane; left open, it would time the task out.
    const isStale = (p: PermissionRecord) => isMenu && isDialogRequestId(p.backendRequestId) && p.turnId === rt.turnId
      && (p.state === 'pending' || p.state === 'decided' || p.state === 'unresolved_unknown')
    const stale = t.permissions.filter(isStale)
    const rec: PermissionRecord = {
      permissionRequestId: newId('perm'),
      backendRequestId: ev.backendRequestId,
      turnId: rt.turnId,
      executionAttemptId: a.executionAttemptId,
      executionId: a.executionId,
      generation: t.owner.generation,
      toolCallId: ev.toolCallId,
      toolName: safeSummary(ev.toolName),
      description: permissionText(ev.description),
      options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'deny_once', kind: 'deny_once' }],
      expiresAtMs: now + t.policy.permissionTimeoutSeconds * 1000,
      state: 'pending',
      decision: null,
      backendConfirmed: false,
    }
    const phase = t.phase === 'ACTIVE' || t.phase === 'STARTING' ? 'WAITING_PERMISSION' as const : t.phase
    return {
      task: { ...touch(t, now), phase, permissions: [...t.permissions.map(p => (isStale(p) ? { ...p, state: 'expired' as const } : p)), rec] },
      control: true,
      events: [...stale.map(p => attemptEvent('permission.resolved', a, rt.turnId, {
        permissionRequestId: p.permissionRequestId, decision: p.decision, backendConfirmed: p.backendConfirmed, cleared: true,
      })), attemptEvent('permission.requested', a, rt.turnId, {
        permissionRequestId: rec.permissionRequestId, toolCallId: rec.toolCallId, toolName: rec.toolName,
        description: rec.description, options: rec.options, expiresAt: new Date(rec.expiresAtMs).toISOString(),
      })],
    }
  })
}

/**
 * The backend shows a prompt again that the client already answered, but
 * whose answer was never confirmed as applied (e.g. the router restarted
 * before the keystroke went out). Send the recorded decision again.
 */
function reapplyDecision(engine: Engine, taskId: string, rt: Runtime, p: PermissionRecord) {
  const decision = p.decision!
  engine.commitForAttempt(taskId, rt.attemptId, t => (p.state === 'decided' ? null : {
    task: { ...t, permissions: t.permissions.map(x => x.permissionRequestId === p.permissionRequestId ? { ...x, state: 'decided' as const } : x) },
  }))
  const task = engine.deps.store.getTask(taskId)
  const attempt = engine.deps.store.getAttempt(rt.attemptId)
  if (!task || !attempt) return
  const backend = engine.backendFor(attempt)
  const ctx = engine.attemptContext(task, attempt, rt.turnId)
  void backend.replyPermission(ctx, engine.handleOf(attempt, engine.currentTurn(task)), p.backendRequestId, decision)
    .catch(() => 'unknown' as const)
    .then(result => recordPermissionResult(engine, taskId, attempt, p.permissionRequestId, decision, 'reapplied', result))
    .catch(e => engine.deps.log(`task-service: re-applying permission decision for ${taskId} failed: ${e instanceof Error ? e.message : String(e)}`))
}

function onTurnEnded(engine: Engine, taskId: string, rt: Runtime, ev: Extract<BackendEvent, { type: 'turn.ended' }>, now: number) {
  const { store } = engine.deps
  const full = ev.finalText
  let stored: { bytes: number; sha: string; complete: boolean } | null = null
  if (full !== null) {
    const buf = Buffer.from(full, 'utf8')
    let text = full
    let complete = true
    if (buf.byteLength > LIMITS.maxTurnTextBytes) {
      let end = LIMITS.maxTurnTextBytes
      while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
      text = buf.subarray(0, end).toString('utf8')
      complete = false
    }
    const sha = sha256Hex(text)
    store.putTurnText(rt.turnId, text, sha)
    stored = { bytes: Buffer.byteLength(text, 'utf8'), sha, complete }
  }

  const caps = rt.caps
  const failure: ClassifiedFailure | null = ev.outcome === 'completed' ? null : {
    code: ev.failureCode && ev.failureCode !== 'execution_failed' ? ev.failureCode : 'execution_failed',
    stage: caps?.fallback.cleanFailureFallback ? 'clean_failure' : (caps?.fallback.checkpointHandoff ? 'checkpoint_handoff' : null),
    uncertain: false,
    ownerSettled: false,
    effectStatus: ev.effects ?? 'unknown',
    detail: ev.protocol.stopReason ?? ev.outcome,
  }

  const res = engine.commitForAttempt(taskId, rt.attemptId, (t, a) => {
    const tu = store.getTurn(rt.turnId)
    if (!tu) return null
    // A non-completed end while we are terminating is the interruption we asked for.
    const outcome = t.phase === 'FINALIZING' && ev.outcome !== 'completed' ? interruptedOutcome(t.intent) : ev.outcome
    const turn: TurnRecord = {
      ...tu,
      state: 'ended',
      outcome,
      delivery: tu.delivery === 'not_sent' || tu.delivery === 'unknown' ? 'accepted' : tu.delivery,
      startedAtMs: tu.startedAtMs ?? now,
      endedAtMs: now,
      finalTextSha256: stored?.sha ?? null,
      finalTextBytes: stored?.bytes ?? null,
      finalTextComplete: stored?.complete ?? false,
      protocol: { ...ev.protocol, activeToolCount: ev.protocol.activeToolCount ?? rt.activeTools.size },
      process: ev.process,
    }
    const attempt = {
      ...a, delivery: 'accepted' as const, ...(ev.observations ? { observations: ev.observations } : {}), effectStatus: ev.effects ?? (a.effectStatus === 'none' && rt.activeTools.size === 0 ? a.effectStatus : 'unknown' as const),
    }
    const events = [attemptEvent('turn.ended', a, rt.turnId, {
      outcome, delivery: 'accepted', finalTextSha256: turn.finalTextSha256, finalTextBytes: turn.finalTextBytes,
      ...(ev.observations ? { effectiveModel: ev.observations.effectiveModel, webSearchCount: ev.observations.webSearchCount } : {}),
    })]
    if (ev.outcome === 'completed') {
      const ended = { ...attempt, state: 'ended' as const, outcome: 'completed' as const, endedAtMs: now }
      const phase = t.phase === 'FINALIZING' || t.phase === 'UNKNOWN' ? t.phase : 'QUIESCENT' as const
      return {
        task: { ...t, phase, budgets: { ...t.budgets, quiescentDeadlineAtMs: now + t.policy.quiescentTimeoutSeconds * 1000 } },
        attempts: [ended], turns: [turn], events,
      }
    }
    return { task: t, attempts: [attempt], turns: [turn], events }
  })
  if (res && failure) {
    engine.endAttemptWithFailure(taskId, rt.attemptId, failure, ev.outcome === 'timed_out' ? 'timed_out' : ev.outcome === 'cancelled' ? 'cancelled' : 'failed')
  }
}
