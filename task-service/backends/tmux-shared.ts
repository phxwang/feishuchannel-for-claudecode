/**
 * Task backend over the router's EXISTING tmux CLI managers (Claude Code,
 * Antigravity, Codex). It drives the same `TmuxCliManager.sendAndAwaitReply`
 * the Feishu path uses (tmux-route.ts), on the same per-workdir session: a
 * task on a workdir that already has a session reuses it; a new (e.g.
 * temporary) workdir gets its own session. Only the presentation differs:
 * events go to the task ledger instead of Feishu cards.
 *
 * Contract inherited from the manager: sendAndAwaitReply throwing means the
 * message never reached the CLI (pre-delivery, safe to fall back).
 */
import { DIALOG_ESCAPE_CHOICE, type ReplyAnchor, type SendAndAwaitReplyOptions, type TmuxCliManager, type WaitEndReason } from '../../tmux/manager'
import type { GoalState } from '../../tmux/goal'
import { stripAnsi, type Dialog } from '../../tmux/dialog'
import { runTmux, sessionExists } from '../../tmux/tmux-exec'
import type { SpawnOptions } from '../../tmux/profile'
import type { Candidate } from '../schema/primitives'
import {
  notSent, type AttemptContext, type BackendCapabilities, type BackendEvent, type BackendHandle, type HandoffResult,
  type LocateResult, type NotSent, type OpenResult, type ReleaseResult, type SubmitResult, type TaskBackend,
} from './backend'
import type { AuthCheck } from './claude-auth'
import { describeDialog, dialogRequestId, findDenyOption, permissionPair } from './dialog-permission'
import { readHandoff, removeHandoff, writeHandoff } from './tmux-handoff'

export type TmuxTaskKind = 'claude' | 'agy' | 'codex'

export interface SharedTmuxBackendOptions {
  kind: TmuxTaskKind
  /** The router's own manager instance for this CLI (shared with chat). */
  manager: TmuxCliManager
  /** Spawn flags for a fresh session; reuses the router's resolution (e.g. resolveAgySpawnOptions). */
  spawnFor: (candidate: Candidate, workdir: string) => SpawnOptions
  /** Binary/plugin availability check. */
  available: () => Promise<{ ok: boolean; reason?: string }>
  /** Router-side "temporarily unavailable" state (e.g. agy quota cooldown); null = fine. */
  unavailableReason?: (workdir: string) => string | null
  /**
   * Credential probe run in preflight (Claude: `claude auth status`). Only a
   * positive "invalid" result is reported as `authentication_invalid`.
   */
  authCheck?: AuthCheck
  /** Router-side handling of a CLI-reported stop error (e.g. mark agy degraded). */
  onStopError?: (workdir: string, error: string) => void
}

interface PendingDialog { requestId: string; dialog: Dialog; resolve: (choice: number) => void }

interface Run {
  workdir: string
  /** The assignment text, as pasted (the manager matches stops against it). */
  prompt: string
  /** Where the reply wait started reading; known right before the paste. Needed for a handoff. */
  anchor: ReplyAnchor | null
  /** The wait rejected: the input provably never reached the CLI. */
  notDelivered: boolean
  /** The wait never resumed (session busy): keep the handoff record for the next try. */
  resumeRejected: boolean
  /** Handed to the next router: this process must leave the handoff record alone from now on. */
  handedOff: boolean
  /** Continues a turn an earlier router started: text is re-read from the turn's start and emitted as `cumulative`. */
  resumed: boolean
  /** Reply text so far (a resumed run emits it as `cumulative`, so a re-read never duplicates). */
  text: string
  queue: BackendEvent[]
  wake: (() => void) | null
  done: boolean
  delivered: boolean
  interrupted: boolean
  stopError: string | null
  /** The CLI's category for stopError, when it gives one. */
  stopCode: string | null
  endReason: WaitEndReason | null
  /** native_goal input: completion requires the goal to be achieved, not just a turn to stop. */
  goalInput: boolean
  goal: GoalState
  /** `/goal clear` already typed for this run. */
  goalCleared: boolean
  toolSeq: number
  /** Separate from toolSeq so tool ids re-read from the transcript after a restart match the originals. */
  dialogSeq: number
  /** Tools not yet reported as completed; `cliId` is the CLI's own id, when it has one. */
  openTools: { id: string; cliId?: string }[]
  /** Last 'background' event sent: the turn stopped but work it started is still running. */
  background: boolean
  pending: Map<string, PendingDialog>
  finished: Promise<void>
}

/**
 * Wait-end reasons that mean the CLI really finished: the agent AND all its
 * subtasks have stopped. 'background_idle' is excluded — the manager gave up
 * waiting on background work it never saw end, so completion is unproven
 * (chat still shows that reply; a task must not report it as completed).
 */
const COMPLETED_REASONS: ReadonlySet<WaitEndReason> = new Set<WaitEndReason>(['stop', 'local_command', 'quiet'])

/** Let the CLI settle the Esc before typing `/goal clear` into its prompt. */
const GOAL_CLEAR_DELAY_MS = 300

const TRIGGERS: BackendCapabilities['fallback']['supportedFallbackTriggers'] = [
  { code: 'backend_unavailable', stage: 'before_delivery' },
  { code: 'startup_failed', stage: 'before_delivery' },
]
/** With a credential probe (Claude): auth failure before delivery (`auth status`) and as a turn's first-request API error. */
const AUTH_TRIGGERS = [
  { code: 'authentication_invalid', stage: 'before_delivery' },
  { code: 'authentication_invalid', stage: 'clean_failure' },
] as const

/**
 * CLI error categories that mean "auth failed" although the CLI is logged in
 * (Claude: account verification required via the Verification Portal, or
 * rejected credentials). Everything else (rate_limit, server_error …) stays
 * execution_failed and is never an auth fallback.
 */
const AUTH_ERROR_CODES: ReadonlySet<string> = new Set(['verification_required', 'authentication_failed'])

export class SharedTmuxBackend implements TaskBackend {
  readonly kind: TmuxTaskKind
  readonly mode = 'tmux' as const
  private runs = new Map<string, Run>()

  constructor(private readonly o: SharedTmuxBackendOptions) {
    this.kind = o.kind
  }

  async capabilities(): Promise<BackendCapabilities> {
    const a = await this.o.available().catch(e => ({ ok: false, reason: String(e) }))
    return {
      kind: this.kind, mode: this.mode, available: a.ok, availabilityReason: a.ok ? null : (a.reason ?? 'unavailable'),
      // Sessions are per workdir and shared with chat; a turn in flight lives only in router memory.
      features: { isolatedSession: false, samePrimaryTurns: false, recoverAcceptedTurn: false, permissionReply: true, cancel: true, eventReplay: true },
      permissionModes: ['broker', 'backend_policy'],
      fallback: { orderedFallback: true, supportedFallbackTriggers: this.o.authCheck ? [...TRIGGERS, ...AUTH_TRIGGERS] : TRIGGERS,
        // Clean-failure classification exists only for the auth case; its effects evidence is "no tool ran".
        cleanFailureFallback: Boolean(this.o.authCheck), checkpointHandoff: false, sameOwnerResetRecovery: false, nativeGoal: this.supportsGoals() },
    }
  }

  /** Native goals need a profile that can read the CLI's goal verdicts (tmux/goal.ts). */
  private supportsGoals(): boolean {
    return typeof this.o.manager.profile.parseGoalSignal === 'function'
  }

  async preflight(ctx: AttemptContext): Promise<{ kind: 'ok' } | NotSent> {
    const a = await this.o.available().catch(e => ({ ok: false, reason: String(e) }))
    if (!a.ok) return notSent('backend_unavailable', a.reason ?? `${this.kind} is unavailable`)
    // Positive proof of bad credentials only; an unreadable status lets the attempt proceed (never a fallback trigger).
    if (this.o.authCheck) {
      const auth = await this.o.authCheck().catch(e => ({ state: 'unknown' as const, detail: String(e) }))
      if (auth.state === 'invalid') return notSent('authentication_invalid', auth.detail)
    }
    const workdir = ctx.workdir.canonicalPath
    const degraded = this.o.unavailableReason?.(workdir)
    if (degraded) return notSent('backend_unavailable', degraded)
    // A busy shared session would absorb or queue the input into someone else's turn.
    if (this.o.manager.isBusy(workdir)) return notSent('backend_unavailable', `the ${this.kind} session for this workdir is busy`)
    return { kind: 'ok' }
  }

  async open(ctx: AttemptContext): Promise<OpenResult> {
    const workdir = ctx.workdir.canonicalPath
    return {
      kind: 'opened',
      handle: {
        backendSessionId: this.o.manager.profile.sessionName(workdir), backendTurnId: `tmux:${ctx.executionAttemptId}`,
        pid: null, pgid: null, processStartIdentity: null, extra: { workdir },
      },
    }
  }

  async submit(ctx: AttemptContext, _h: BackendHandle, input: { inputKind: 'text' | 'native_goal'; prompt: string }): Promise<SubmitResult> {
    const goalInput = input.inputKind === 'native_goal'
    if (goalInput && !this.supportsGoals()) return notSent('capability_unavailable', `${this.kind} has no native goal support`)
    const workdir = ctx.workdir.canonicalPath
    if (this.o.manager.isBusy(workdir)) return notSent('backend_unavailable', `the ${this.kind} session for this workdir is busy`)
    const run = newRun(workdir, input.prompt, goalInput)
    this.runs.set(ctx.executionAttemptId, run)
    this.follow(ctx, run, opts => this.o.manager.sendAndAwaitReply(workdir, input.prompt, opts), err => {
      // By the manager's contract a throw means the input never reached the CLI.
      run.notDelivered = true
      return { type: 'delivery', status: 'not_sent', failure: notSent('startup_failed', errorText(err), true) }
    })
    return { kind: 'pending' }
  }

  /**
   * Run one reply wait for `run` and translate it into backend events. The
   * same callbacks serve the original wait and a wait resumed after a
   * planned router restart, so both produce identical events.
   */
  private follow(ctx: AttemptContext, run: Run, wait: (opts: SendAndAwaitReplyOptions) => Promise<string>, onReject: (err: unknown) => BackendEvent): void {
    const workdir = run.workdir
    const push = (e: BackendEvent) => { run.queue.push(e); run.wake?.() }
    const delivered = () => { if (!run.delivered) { run.delivered = true; push({ type: 'delivery', status: 'accepted' }) } }
    const background = (running: boolean) => { if (run.background !== running) { run.background = running; push({ type: 'background', running }) } }
    const completed = (tools: Run['openTools']) => { for (const t of tools) push({ type: 'tool', toolCallId: t.id, name: 'tool', status: 'completed' }) }
    run.finished = wait({
      ...this.o.spawnFor(ctx.candidate, workdir),
      onAnchor: anchor => { run.anchor = anchor },
      onTextChunk: text => {
        delivered()
        background(false)
        run.text += text
        if (!run.resumed) { push({ type: 'text', streamId: 'reply', text, mode: 'append' }); return }
        // Re-read from the turn's start: the full text so far, one queued event at a time (keeps it linear).
        const last = run.queue[run.queue.length - 1]
        if (last?.type === 'text') run.queue[run.queue.length - 1] = { ...last, text: run.text }
        else push({ type: 'text', streamId: 'reply', text: run.text, mode: 'cumulative' })
      },
      onProgress: events => {
        delivered()
        background(false)
        for (const ev of events) {
          const id = `t${++run.toolSeq}`
          run.openTools.push({ id, cliId: ev.id })
          push({ type: 'tool', toolCallId: id, name: ev.tool, status: 'started', detail: ev.summary })
        }
      },
      onToolsFinished: ids => {
        const isFinished = (t: Run['openTools'][number]) => t.cliId !== undefined && ids.includes(t.cliId)
        const finished = run.openTools.filter(isFinished)
        run.openTools = run.openTools.filter(t => !isFinished(t))
        completed(finished)
      },
      onWorking: () => push({ type: 'activity', label: 'working' }),
      onBackgroundWait: () => background(true),
      onDialog: dialog => { delivered(); return this.onDialog(ctx, run, dialog, push) },
      onAbsorbed: () => { delivered(); push({ type: 'diagnostic', detail: 'input was folded into a turn already in flight on this session' }) },
      onStopError: (error, code) => { run.stopError = error; run.stopCode = code ?? null; this.o.onStopError?.(workdir, error) },
      onWaitEnded: (reason, info) => { run.endReason = reason; run.goal = info?.goal ?? 'none' },
    }).then(reply => {
      delivered()
      completed(run.openTools)
      run.openTools = []
      push(turnEnded(run, reply))
    }, err => { push(onReject(err)) }).finally(() => {
      run.done = true
      // A handoff record is only needed while the turn runs; a later planned restart writes a fresh one.
      // Never by a run already handed off: the next router still needs it, however this process's wait ends.
      if (!run.handedOff && !run.resumeRejected) removeHandoff(ctx.runDir)
      run.wake?.()
    })
  }

  private onDialog(ctx: AttemptContext, run: Run, dialog: Dialog, push: (e: BackendEvent) => void): Promise<number> {
    // Handed off: the next router answers this menu. Never answer it from here too (no settle: the wait just stops).
    if (run.handedOff) return new Promise<number>(() => {})
    // Interrupted (cancel, permission timeout …): nobody will answer a menu
    // opened from now on — the task is sealed and interrupt() already ran its
    // one pass over the pending menus. Leaving it open would block the reply
    // wait forever, so release() could never confirm the turn ended.
    if (run.interrupted) {
      const deny = findDenyOption(dialog)
      push({ type: 'tool', toolCallId: `dlg${++run.dialogSeq}`, name: 'permission', status: 'failed', detail: `dismissed after interrupt: ${describeDialog(dialog)}` })
      return Promise.resolve(deny ? Number(deny.number) : DIALOG_ESCAPE_CHOICE)
    }
    if (ctx.permissionMode !== 'broker') {
      const deny = findDenyOption(dialog)
      push({ type: 'tool', toolCallId: `dlg${++run.dialogSeq}`, name: 'permission', status: 'failed', detail: `denied by backend_policy: ${describeDialog(dialog)}` })
      return Promise.resolve(deny ? Number(deny.number) : DIALOG_ESCAPE_CHOICE)
    }
    const requestId = dialogRequestId(dialog)
    const pair = permissionPair(dialog)
    if (pair) push({ type: 'permission.requested', backendRequestId: requestId, toolCallId: null, toolName: 'permission', description: describeDialog(dialog) })
    else push({ type: 'interaction.required', detail: describeDialog(dialog) })
    return new Promise<number>(resolve => {
      run.pending.set(requestId, { requestId, dialog, resolve: choice => { run.pending.delete(requestId); resolve(choice) } })
    })
  }

  async *observe(ctx: AttemptContext, _h: BackendHandle, signal: AbortSignal): AsyncIterable<BackendEvent> {
    const run = this.runs.get(ctx.executionAttemptId) ?? this.resume(ctx) ?? await this.rebuild(ctx)
    if (!run) { yield { type: 'lost', detail: 'the router restarted while this turn was in flight, and neither a handoff nor the CLI transcript shows what became of it' }; return }
    while (!signal.aborted) {
      const next = run.queue.shift()
      if (next) {
        // Before the yield: the consumer stops iterating on 'lost'. A kept run would be re-observed at once, forever.
        if (next.type === 'lost') this.runs.delete(ctx.executionAttemptId)
        yield next
        if (next.type === 'delivery' && next.status === 'not_sent') { this.runs.delete(ctx.executionAttemptId); return }
        if (next.type === 'turn.ended') return
        continue
      }
      if (run.done) return
      await new Promise<void>(resolve => {
        run.wake = () => { run.wake = null; resolve() }
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    }
  }

  async replyPermission(ctx: AttemptContext, _h: BackendHandle, backendRequestId: string, decision: 'allow_once' | 'deny_once'): Promise<'confirmed' | 'unknown'> {
    const run = this.runs.get(ctx.executionAttemptId)
    const p = run?.pending.get(backendRequestId)
    // Handed off: the next router answers the menu; a key pressed from here too could land twice.
    if (!run || !p || run.handedOff) return 'unknown'
    const pair = permissionPair(p.dialog)
    const option = decision === 'allow_once' ? pair?.allow : (pair?.deny ?? findDenyOption(p.dialog))
    p.resolve(option ? Number(option.number) : DIALOG_ESCAPE_CHOICE)
    run.queue.push({ type: 'permission.cleared', backendRequestId })
    run.wake?.()
    return 'confirmed'
  }

  async interrupt(ctx: AttemptContext, _h?: BackendHandle): Promise<void> {
    const run = this.runs.get(ctx.executionAttemptId)
    // One Escape per run: finalize and release both interrupt, and reconcile
    // retries repeat that. A second Esc at Claude's idle prompt opens its
    // Rewind menu, which then sits over the shared session.
    if (!run || run.done || run.interrupted) return
    run.interrupted = true
    for (const p of [...run.pending.values()]) p.resolve(DIALOG_ESCAPE_CHOICE)
    await this.o.manager.sendEscape(run.workdir)
    // Esc stops the turn but leaves the goal armed: its Stop hook would keep
    // driving the shared session. Clearing it also ends the reply wait. Only
    // while this run's wait still owns the session — once it has ended, the
    // session may already be running someone else's message (release() then
    // clears it only if the session is free).
    if (run.goalInput) {
      await new Promise(r => setTimeout(r, GOAL_CLEAR_DELAY_MS))
      if (!run.done && !run.goalCleared) {
        run.goalCleared = true
        await this.o.manager.sendLine(run.workdir, '/goal clear')
      }
    }
  }

  /**
   * After a goal run ended with its goal neither achieved, failed nor cleared (timeout,
   * dropped dialog, denied tool, Esc …), the goal is still armed in the CLI
   * and would keep driving turns on the shared session. Disarm it: Escape,
   * then `/goal clear` — unless another caller is already using the session.
   */
  private async disarmGoal(run: Run): Promise<string> {
    if (!run.goalInput || run.goalCleared || DISARMED_GOALS.has(run.goal)) return ''
    if (this.o.manager.isBusy(run.workdir)) return '; goal may still be armed: the session is busy with another caller'
    run.goalCleared = true
    try {
      // An interrupted run already got its one Escape and is back at the prompt;
      // a second Esc there would open Claude's Rewind menu and swallow the clear.
      if (!run.interrupted) {
        await this.o.manager.sendEscape(run.workdir)
        await new Promise(r => setTimeout(r, GOAL_CLEAR_DELAY_MS))
      }
      return (await this.o.manager.sendLine(run.workdir, '/goal clear')) ? '; unfinished goal cleared' : '; session gone, goal cleared with it'
    } catch (e) {
      return `; clearing the unfinished goal failed: ${e instanceof Error ? e.message : String(e)}`
    }
  }

  /**
   * The session is shared per workdir and is never killed; release = this
   * task's turn has ended. A Claude interrupt ends the reply wait through the
   * transcript's interrupt record (TmuxCliProfile.isInterrupt), since no
   * Stop hook fires for it.
   */
  async release(ctx: AttemptContext, h: BackendHandle, graceMs: number): Promise<ReleaseResult> {
    const run = this.runs.get(ctx.executionAttemptId)
    if (!run) {
      const orphan = await this.releaseOrphan(ctx, h, graceMs)
      if (orphan.released === true) removeHandoff(ctx.runDir)
      return orphan
    }
    if (!run.done) {
      await this.interrupt(ctx)
      const settled = await Promise.race([run.finished.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), graceMs))])
      if (!settled) return { released: false, backgroundWorkSettled: false, detail: `turn still running after ${graceMs} ms` }
    }
    const goalNote = await this.disarmGoal(run)
    this.runs.delete(ctx.executionAttemptId)
    removeHandoff(ctx.runDir)
    return { released: true, backgroundWorkSettled: true, detail: `turn ended; shared ${this.kind} session for the workdir kept${goalNote}` }
  }

  /**
   * After a router restart the turn is no longer tracked in memory. The session
   * name is the exact identity: gone → nothing is left running; present → press
   * Escape (as /esc does) and require the CLI's ready prompt before reporting release.
   */
  private async releaseOrphan(ctx: AttemptContext, h: BackendHandle, graceMs: number): Promise<ReleaseResult> {
    const name = h.backendSessionId ?? this.o.manager.profile.sessionName(ctx.workdir.canonicalPath)
    const alive = () => sessionExists(name)
    const ready = async () => {
      const pane = await runTmux(['capture-pane', '-p', '-t', name])
      return pane.ok && this.o.manager.profile.isReady(stripAnsi(pane.stdout))
    }
    try {
      if (!(await alive())) return { released: true, backgroundWorkSettled: true, detail: `session ${name} no longer exists` }
      if (await ready()) return { released: true, backgroundWorkSettled: null, detail: `session ${name} is idle at its prompt` }
      await this.o.manager.sendEscape(ctx.workdir.canonicalPath)
      const end = Date.now() + graceMs
      while (Date.now() < end) {
        if (!(await alive()) || await ready()) return { released: true, backgroundWorkSettled: null, detail: `interrupted the orphaned turn in ${name}` }
        await new Promise(r => setTimeout(r, 250))
      }
      return { released: false, backgroundWorkSettled: false, detail: `session ${name} did not return to its prompt after Escape` }
    } catch (e) {
      return { released: null, backgroundWorkSettled: null, detail: `could not inspect session ${name}: ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  async locate(ctx: AttemptContext, h?: BackendHandle): Promise<LocateResult> {
    const run = this.runs.get(ctx.executionAttemptId)
    if (run) return run.done ? 'ended' : 'running'
    // Handed off by the previous router: observe() resumes from the handoff (and finds a turn that already ended).
    // Another caller holds this session's wait: nothing can be resumed now, so let the timer retry.
    if (this.o.manager.isBusy(ctx.workdir.canonicalPath)) return 'unreachable'
    const alive = await this.sessionAlive(ctx, h)
    const known = readHandoff(ctx.runDir) !== null || (await this.recoverable(ctx, alive)) !== null
    // Session gone with the turn on record: over, and observe() reads how it ended.
    return known ? (alive ? 'running' : 'ended') : 'unreachable'
  }

  private async sessionAlive(ctx: AttemptContext, h?: BackendHandle): Promise<boolean> {
    const name = h?.backendSessionId ?? this.o.manager.profile.sessionName(ctx.workdir.canonicalPath)
    return sessionExists(name)
  }

  /**
   * What the CLI's transcript proves about a turn whose router died without a
   * handoff (crash, kill, reboot): where it started, or that no input ever
   * arrived. A live session without a transcript proves nothing yet.
   */
  private async recoverable(ctx: AttemptContext, alive: boolean): Promise<ReplyAnchor | 'no_transcript' | null> {
    if (!ctx.submission) return null
    const found = this.o.manager.rebuildAnchor(ctx.workdir.canonicalPath, ctx.submission.prompt, ctx.submission.startedAtMs)
    return found === 'no_transcript' && (alive || ctx.submission.accepted) ? null : found
  }

  /** Follow such a turn again from its transcript (no input is sent). Null without proof. */
  private async rebuild(ctx: AttemptContext): Promise<Run | null> {
    const found = await this.recoverable(ctx, await this.sessionAlive(ctx))
    if (!found || !ctx.submission) return null
    const { prompt, inputKind } = ctx.submission
    const workdir = ctx.workdir.canonicalPath
    const run: Run = { ...newRun(workdir, prompt, inputKind === 'native_goal'), resumed: true }
    this.runs.set(ctx.executionAttemptId, run)
    if (found === 'no_transcript') {
      run.notDelivered = true
      run.done = true
      run.queue.push({ type: 'delivery', status: 'not_sent', failure: notSent('startup_failed', 'the session ended before the input reached the CLI', true), afterRestart: true })
      return run
    }
    run.anchor = found
    this.followResumed(ctx, run, found)
    return run
  }

  private followResumed(ctx: AttemptContext, run: Run, anchor: ReplyAnchor): void {
    this.follow(ctx, run, opts => this.o.manager.resumeAwaitReply(run.workdir, run.prompt, anchor, opts),
      err => { run.resumeRejected = true; return { type: 'lost', detail: `could not resume the turn: ${errorText(err)}` } })
  }

  /**
   * Planned router restart: persist the reply wait's anchor so the next
   * router's observe() can continue it. Only once the input is (about to be)
   * pasted; before that the anchor is unknown and the ordinary restart path
   * applies.
   */
  async prepareHandoff(ctx: AttemptContext): Promise<HandoffResult> {
    const run = this.runs.get(ctx.executionAttemptId)
    if (!run) return { ok: false, detail: 'this router is not following the turn' }
    if (run.notDelivered) return { ok: false, detail: 'the input never reached the CLI' }
    if (!run.anchor) return { ok: false, detail: 'the input has not been sent to the CLI yet' }
    writeHandoff(ctx.runDir, {
      workdir: run.workdir, prompt: run.prompt, goalInput: run.goalInput, goalCleared: run.goalCleared,
      interrupted: run.interrupted, anchor: run.anchor,
      // Already ended here: hand over exactly what the engine has not consumed yet. Re-reading from the
      // anchor could pick up a later turn on the shared session.
      ...(run.done ? { ended: run.queue.slice() } : {}),
    })
    run.handedOff = true
    return { ok: true }
  }

  /** Rebuild a handed-off run and continue its reply wait (no input is sent). Null without a handoff. */
  private resume(ctx: AttemptContext): Run | null {
    const saved = readHandoff(ctx.runDir)
    if (!saved || saved.workdir !== ctx.workdir.canonicalPath) return null
    const run = { ...newRun(saved.workdir, saved.prompt, saved.goalInput), anchor: saved.anchor, goalCleared: saved.goalCleared, interrupted: saved.interrupted, resumed: true }
    this.runs.set(ctx.executionAttemptId, run)
    if (saved.ended) {
      // The turn ended before the handoff: replay what the previous router had not recorded yet.
      run.queue.push(...saved.ended)
      run.delivered = true
      run.done = true
      removeHandoff(ctx.runDir)
      return run
    }
    this.followResumed(ctx, run, saved.anchor)
    return run
  }
}

function newRun(workdir: string, prompt: string, goalInput: boolean): Run {
  return {
    workdir, prompt, anchor: null, notDelivered: false, handedOff: false, resumeRejected: false, resumed: false, text: '', queue: [], wake: null, done: false, delivered: false,
    interrupted: false, stopError: null, stopCode: null, endReason: null, goalInput, goal: 'none', goalCleared: false,
    toolSeq: 0, dialogSeq: 0, openTools: [], background: false, pending: new Map(), finished: Promise.resolve(),
  }
}

/** Goal states in which the CLI has no goal armed any more, so there is nothing to clear. */
const DISARMED_GOALS: ReadonlySet<GoalState> = new Set(['achieved', 'failed', 'cleared'])

/** The turn's end, from how the reply wait ended. */
function turnEnded(run: Run, reply: string): BackendEvent {
  // Only a real end of turn is a completion; giving up (session killed by /restart, timeout, idle, dropped dialog) is not.
  // A /goal task is complete only once its goal is achieved (failed, paused, cleared, interrupted or never set is not).
  const turnStopped = run.endReason !== null && COMPLETED_REASONS.has(run.endReason)
  const goalMissed = run.goalInput && run.goal !== 'achieved'
  const finishedTurn = turnStopped && !goalMissed
  const outcome = run.interrupted ? 'cancelled' : run.stopError || !finishedTurn ? 'failed' : 'completed'
  const authFailed = run.stopCode !== null && AUTH_ERROR_CODES.has(run.stopCode)
  const unfinishedReason = !turnStopped ? `reply wait ended: ${run.endReason ?? 'unknown'}` : `goal ${run.goal}, not achieved`
  return {
    type: 'turn.ended', outcome, finalText: reply || null,
    protocol: {
      backendFinished: finishedTurn, activeToolCount: 0,
      stopReason: run.stopError ?? (run.interrupted ? 'interrupted' : finishedTurn ? null : unfinishedReason),
    },
    process: { exitCode: null, signal: null, controlledShutdown: run.interrupted },
    ...(outcome === 'failed' ? { failureCode: authFailed ? 'authentication_invalid' as const : 'execution_failed' as const } : {}),
    // An auth rejection with no tool call means nothing ran: the request itself was refused.
    effects: run.toolSeq + run.dialogSeq === 0 && (!run.stopError || authFailed) ? 'none' : 'unknown',
  }
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
