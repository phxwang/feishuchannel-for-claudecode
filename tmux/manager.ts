/**
 * Generic "interactive CLI in a detached tmux session per workdir" manager.
 * Extracted from claude-tmux-worker.ts so Claude Code and Antigravity (agy)
 * share one implementation; everything CLI-specific lives in a
 * TmuxCliProfile (tmux/profiles/*). See claude-tmux-worker.ts's header for
 * the original rationale (terminal keystrokes carry no "untrusted channel
 * data" framing).
 *
 * Delivery contract (relied on by router.ts's fallback logic): everything
 * before the message is pasted into the pane either throws (nothing was
 * delivered — safe to hand the task to another backend) or succeeds; once
 * pasted, nothing throws past sendAndAwaitReply — failures while waiting
 * are swallowed and whatever text was collected is returned.
 */
import { goalLeftActive, nextGoalState, type GoalState } from './goal'
import { existsSync, readFileSync, statSync } from 'fs'
import { randomUUID } from 'crypto'
import { runTmux, sessionExists } from './tmux-exec'
import {
  cursorMovesToReach, rightPressesToReach, stripAnsi,
  type Dialog, type DialogOption,
} from './dialog'
import type { ProgressEvent, SpawnOptions, TmuxCliProfile } from './profile'

/** True once `quietMs` have passed since `lastChangeAtMs`. */
export function isQuietDone(lastChangeAtMs: number, nowMs: number, quietMs: number): boolean {
  return nowMs - lastChangeAtMs >= quietMs
}

/**
 * Gap required before the next stuck-pane screenshot, given how many were
 * already sent in the current quiet stretch: base, 2×base, 4×base … capped at
 * `maxMs`. A long-running silent task is reported less and less often.
 */
export function stuckPaneCooldownMs(sentCount: number, baseMs: number, maxMs: number): number {
  if (sentCount <= 0) return 0
  return Math.min(maxMs, baseMs * 2 ** Math.min(sentCount - 1, 30))
}

/**
 * Resolve with the chosen option's number, `DIALOG_ESCAPE_CHOICE` for a
 * caller-side "just press Escape" button, or `DIALOG_TIMED_OUT_CHOICE` if
 * nobody answered. Any other value is an explicit cancellation (e.g. the
 * router's `/esc`/`/restart` already dealt with the session) — which, unlike
 * a timeout, gets no automatic Escape.
 */
export type DialogHandler = (dialog: Dialog) => Promise<number>
export const DIALOG_ESCAPE_CHOICE = 0
export const DIALOG_TIMED_OUT_CHOICE = -1
/** Called (rate-limited) with the raw ANSI pane when the session looks stuck on something that isn't a parseable dialog. Informational only. */
export type StuckPaneHandler = (paneAnsiText: string) => Promise<void>
/** Called with the raw ANSI pane right after a 'tabs' choice's Right presses land, so the caller can show where it actually ended up. */
export type TabSwitchedHandler = (paneAnsiText: string) => Promise<void>
/** Synchronous, fire-and-forget: newly-seen tool calls. Must not throw or block. */
export type ProgressHandler = (events: ProgressEvent[]) => void
/** Synchronous, fire-and-forget: each new reply text block as soon as it's read. Must not throw or block. */
export type TextChunkHandler = (text: string) => void

export interface SendAndAwaitReplyOptions extends SpawnOptions {
  onDialog?: DialogHandler
  onStuckPane?: StuckPaneHandler
  onTabSwitched?: TabSwitchedHandler
  onProgress?: ProgressHandler
  /** Tool calls reported through onProgress (by ProgressEvent.id) whose result has been recorded. */
  onToolsFinished?: (ids: string[]) => void
  /** The pane shows a turn in progress. Repeats with every pane check, so silence in the transcript is not taken for idleness. */
  onWorking?: () => void
  /** The turn stopped with background work still running, so the CLI will continue by itself. Output that follows means it did. */
  onBackgroundWait?: () => void
  onTextChunk?: TextChunkHandler
  /** 'absorb' CLIs only: called before delivery when this message is being folded into an in-flight turn; the call then resolves with that turn's result. */
  onAbsorbed?: () => void
  /** 'queue' CLIs only: called before delivery when this message is queued behind an in-flight turn; the call still resolves with its own turn's text. */
  onQueued?: () => void
  /** 'queue' CLIs only: called when this queued message's own turn becomes the current one. */
  onTurnStarted?: () => void
  /** A turn stopped with an error the CLI reported (e.g. agy quota exhausted), plus its category when known. Fire-and-forget. */
  onStopError?: (error: string, code?: string) => void
  /**
   * Why the reply wait ended, for callers that must tell a real turn end
   * ('stop') from giving up (session killed, timeout, idle, dialog ended…).
   * Called just before the call resolves, with the goal state of the wait.
   * Optional; chat does not use it.
   */
  onWaitEnded?: (reason: WaitEndReason, info?: WaitEndInfo) => void
  /**
   * Head message only: where this wait starts reading, reported right before
   * the message is pasted. resumeAwaitReply() with the same anchor continues
   * the wait in another process (planned router restart). Must not throw.
   */
  onAnchor?: (anchor: ReplyAnchor) => void
}

/** Starting point of a reply wait: everything the CLI writes for the turn lies past it. */
export interface ReplyAnchor {
  sessionId: string | null
  transcriptPath: string | null
  startOffset: number
  signalPath: string | null
  baselineStopMs: number
  beforeSendMs: number
}

export interface WaitEndInfo {
  /** Native `/goal` state at the end of this wait (tmux/goal.ts); 'none' for an ordinary message. */
  goal: GoalState
}

export type WaitEndReason = 'stop' | 'session_killed' | 'session_gone' | 'timeout' | 'background_idle' | 'quiet' | 'local_command' | 'idle_no_turn' | 'dialog_ended' | 'interrupted'

export interface TmuxManagerOptions {
  dbg?: (msg: string) => void
  /** Fixed pane size so the CLI's UI doesn't reflow mid-session. */
  cols?: number
  rows?: number
  /** How long to wait for a fresh session to show its ready marker before typing into it. */
  startupTimeoutMs?: number
  /** Quiet period used only when there's no stop signal to watch. */
  quietMs?: number
  /** Hard cap on waiting for a reply (refreshed after each dialog answer / queued hand-off). */
  replyTimeoutMs?: number
  /** After a stop signal, how long transcript growth must stay quiet before trusting the turn is done. */
  postStopQuietMs?: number
  /** After a stop that left only uncertain background work pending, how long with no transcript growth before giving up on it. */
  backgroundIdleCapMs?: number
  /** How long with no transcript growth before checking the pane for a pending dialog. */
  dialogCheckMs?: number
  /** How long with no transcript growth before treating the pane as stuck (onStuckPane). */
  stuckPaneCheckMs?: number
  /** Gap after the first onStuckPane call; doubles after each further call until the pane changes again. */
  stuckPaneCooldownMs?: number
  /** Upper bound for the doubling stuck-pane gap. */
  stuckPaneMaxCooldownMs?: number
  /** Durable workdir -> session id storage, so a router restart can reattach (and resumable CLIs can resume). */
  persistence?: {
    get(workdir: string): string | undefined
    set(workdir: string, sessionId: string): void
    delete(workdir: string): void
  }
}

interface TurnOwner {
  text: string
  opts: SendAndAwaitReplyOptions
  collected: string[]
  resolve: (text: string) => void
  reject: (error: unknown) => void
  /** onTurnStarted already fired (queued owners only). */
  started?: boolean
}

function newOwner(text: string, opts: SendAndAwaitReplyOptions): { owner: TurnOwner; done: Promise<string> } {
  let owner!: TurnOwner
  const done = new Promise<string>((resolve, reject) => { owner = { text, opts, collected: [], resolve, reject } })
  return { owner, done }
}

const normalizeInput = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * Index of the queued owner whose input the CLI just finished, by exact
 * (whitespace-normalized) match against the stop's reported
 * `lastUserInput`; 0 (the head) when nothing matches. Exact only — a
 * substring match would let a short message like "继续" settle a queued
 * "继续做X" too early. Picks the *last* exact match so a repeated message
 * settles every earlier identical owner.
 */
export function matchStoppedOwner(ownerTexts: string[], lastUserInput: string | undefined): number {
  if (!lastUserInput) return 0
  const reported = normalizeInput(lastUserInput)
  if (!reported) return 0
  let found = -1
  ownerTexts.forEach((t, i) => { if (normalizeInput(t) === reported) found = i })
  return found === -1 ? 0 : found
}

/** How long to wait, without any turn ever starting and with the CLI idle, before giving up on a non-slash message (e.g. the hook plugin isn't installed, so no stop signal will ever come). */
const NO_TURN_IDLE_MS = 20_000
/** Transcript quiet time after a local slash command's recorded result before its wait ends (see TmuxCliProfile.isLocalCommandResult). */
const LOCAL_COMMAND_QUIET_MS = 3_000
/** How often a pending dialog answer re-checks that its session still exists. */
const DIALOG_ABANDON_POLL_MS = 1_000
/** How often a reply wait checks that its tmux session still exists. */
const SESSION_CHECK_MS = 2_000
/** Consecutive failed checks before the session counts as gone (one can be a tmux hiccup). */
const SESSION_GONE_CHECKS = 2
/** Pause between the pieces of a long slash command, so the CLI reads them as separate pastes. */
const COMMAND_PIECE_DELAY_MS = 300
/** Internal: the dialog's session was killed before anyone answered. */
const DIALOG_ABANDONED = Symbol('dialog-abandoned')

/**
 * Resolves with the caller's answer, or with DIALOG_ABANDONED once
 * `abandoned()` turns true: an unanswered menu must not keep a wait alive
 * after its session is gone (the idle reaper, /restart …).
 */
async function answerUnlessAbandoned(answer: Promise<number>, abandoned: () => boolean): Promise<number | typeof DIALOG_ABANDONED> {
  let timer: ReturnType<typeof setInterval> | undefined
  const watch = new Promise<typeof DIALOG_ABANDONED>(resolve => {
    timer = setInterval(() => { if (abandoned()) resolve(DIALOG_ABANDONED) }, DIALOG_ABANDON_POLL_MS)
  })
  try { return await Promise.race([answer, watch]) } finally { clearInterval(timer) }
}

export class TmuxCliManager {
  readonly profile: TmuxCliProfile
  private readonly dbg: (msg: string) => void
  private readonly cols: number
  private readonly rows: number
  private readonly startupTimeoutMs: number
  private readonly quietMs: number
  private readonly replyTimeoutMs: number
  private readonly postStopQuietMs: number
  private readonly backgroundIdleCapMs: number
  private readonly dialogCheckMs: number
  private readonly stuckPaneCheckMs: number
  private readonly stuckPaneCooldownMs: number
  private readonly stuckPaneMaxCooldownMs: number
  private readonly persistence: TmuxManagerOptions['persistence']
  /** Workdirs with a confirmed live tmux session, to skip a has-session round-trip per message. */
  private knownAlive = new Set<string>()
  /** tmux session -> settles when the input being typed into it is complete. */
  private inputLocks = new Map<string, Promise<void>>()
  /** workdir -> live CLI session id (spawn-time for Claude, discovered from hook signals for agy). */
  private sessionIds = new Map<string, string>()
  /** workdir -> the in-flight reply wait, so a second message joins it instead of racing a second collect loop on the same pane. */
  private queues = new Map<string, Promise<string>>()
  /** workdir -> settles once the in-flight head message has been pasted (rejects if it never was). Later messages wait on it so they can't overtake the head. */
  private headDelivered = new Map<string, Promise<void>>()
  /** workdir -> FIFO of callers waiting on turns of the in-flight wait (length 1 unless the profile queues mid-turn messages). */
  private owners = new Map<string, TurnOwner[]>()
  /** workdir -> last time a message was sent to it, for killIdleSessions(). */
  private lastUsedAt = new Map<string, number>()
  /** workdir -> session epoch, bumped by killSession so an in-flight collect for the killed session stops. */
  private epochs = new Map<string, number>()

  constructor(profile: TmuxCliProfile, opts: TmuxManagerOptions = {}) {
    this.profile = profile
    this.dbg = opts.dbg ?? (() => {})
    this.cols = opts.cols ?? 220
    this.rows = opts.rows ?? 50
    this.startupTimeoutMs = opts.startupTimeoutMs ?? profile.startupTimeoutMs ?? 20_000
    this.quietMs = opts.quietMs ?? 2_500
    // A chain of self-continued turns can legitimately run for hours — this
    // is a last-resort ceiling against a genuinely stuck session.
    this.replyTimeoutMs = opts.replyTimeoutMs ?? 8 * 60 * 60 * 1000
    this.postStopQuietMs = opts.postStopQuietMs ?? 800
    this.backgroundIdleCapMs = opts.backgroundIdleCapMs ?? 2 * 60 * 60 * 1000
    this.dialogCheckMs = opts.dialogCheckMs ?? 1_500
    this.stuckPaneCheckMs = opts.stuckPaneCheckMs ?? 90_000
    this.stuckPaneCooldownMs = opts.stuckPaneCooldownMs ?? 5 * 60_000
    this.stuckPaneMaxCooldownMs = opts.stuckPaneMaxCooldownMs ?? 60 * 60_000
    this.persistence = opts.persistence
  }

  private tag(): string { return `tmux[${this.profile.kind}]` }

  private async hasSession(name: string): Promise<boolean> {
    return sessionExists(name)
  }

  /** `-e` keeps SGR escape codes for the stuck-pane screenshot; parsers strip them via stripAnsi(). */
  private async capturePane(name: string): Promise<string> {
    const r = await runTmux(['capture-pane', '-e', '-p', '-t', name])
    return r.ok ? r.stdout : ''
  }

  /**
   * Capture until `requiredStableReads` consecutive captures match (and, when
   * `baseline` is given, differ from it) — a fixed delay wasn't enough for a
   * tab whose content loads asynchronously. Gives up after maxWaitMs.
   */
  private async captureStablePane(name: string, baseline?: string, pollMs = 250, maxWaitMs = 4_000, requiredStableReads = 2): Promise<string> {
    const deadline = Date.now() + maxWaitMs
    let previous = await this.capturePane(name)
    let stableStreak = 0
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, pollMs))
      const current = await this.capturePane(name)
      if (current === previous && (baseline === undefined || current !== baseline)) {
        stableStreak++
        if (stableStreak >= requiredStableReads) return current
      } else {
        stableStreak = 0
      }
      previous = current
    }
    return previous
  }

  /** Bare Escape keypress to the workdir's session (dismisses a modal). No-op without a live session. */
  async sendEscape(workdir: string): Promise<void> {
    const name = this.profile.sessionName(workdir)
    if (!(await this.hasSession(name))) return
    await this.withInputLock(name, () => runTmux(['send-keys', '-t', name, 'Escape']))
  }

  /**
   * Type one line into the workdir's session without starting a reply wait
   * (e.g. `/goal clear` after Esc, to disarm a goal an in-flight wait is
   * following). False if there's no live session.
   */
  async sendLine(workdir: string, text: string): Promise<boolean> {
    const name = this.profile.sessionName(workdir)
    if (!(await this.hasSession(name))) return false
    await this.sendKeys(name, text)
    return true
  }

  /** Manual `/select <n>`: answer a numbered menu no card was sent for. False if there's no live session. */
  async selectOption(workdir: string, number: string): Promise<boolean> {
    const name = this.profile.sessionName(workdir)
    if (!(await this.hasSession(name))) return false
    await this.sendOptionKeys(name, { number, label: '' })
    return true
  }

  /**
   * Kill and respawn. `fresh: true` (default) forgets the session id so the
   * CLI starts a new conversation; `fresh: false` on a resumable profile
   * reattaches the same conversation (agy `--conversation`).
   */
  async restartSession(workdir: string, spawn: SpawnOptions = {}, fresh = true): Promise<string> {
    await this.killSession(workdir, { forget: fresh })
    return this.ensureSession(workdir, spawn)
  }

  private async sendOptionKeys(name: string, option: DialogOption): Promise<void> {
    for (const keys of this.profile.optionKeys(option)) await runTmux(['send-keys', '-t', name, ...keys])
  }

  private rememberSessionId(workdir: string, sessionId: string) {
    if (this.sessionIds.get(workdir) === sessionId) return
    this.sessionIds.set(workdir, sessionId)
    this.persistence?.set(workdir, sessionId)
  }

  /**
   * Ensure a live tmux session running the CLI exists for this workdir;
   * spawns one if missing. Spawn options only apply to a fresh spawn.
   */
  async ensureSession(workdir: string, spawn: SpawnOptions = {}): Promise<string> {
    const name = this.profile.sessionName(workdir)
    if (this.knownAlive.has(workdir) && await this.hasSession(name)) return name

    if (await this.hasSession(name) && !(await this.closeIfBlocked(name))) {
      this.knownAlive.add(workdir)
      // Reattaching after a router restart: recover the session id so
      // transcript tailing targets the exact file.
      if (!this.sessionIds.has(workdir)) {
        const persisted = this.persistence?.get(workdir)
        if (persisted) {
          this.dbg(`${this.tag()}: reattached to ${workdir}'s live session, recovered session-id ${persisted}`)
          this.sessionIds.set(workdir, persisted)
        }
      }
      return name
    }

    const resumeId = this.profile.resumable ? this.persistence?.get(workdir) : undefined
    this.dbg(`${this.tag()}: no live session for ${workdir}, spawning ${name}${spawn.model ? ` (model: ${spawn.model})` : ''}${resumeId ? ` (resuming ${resumeId})` : ''}`)
    this.profile.prepareSpawn?.(workdir)
    const spawnStartMs = Date.now()
    const plan = this.profile.planSpawn(workdir, spawn, resumeId)
    const envArgs = Object.entries(plan.env).flatMap(([k, v]) => ['-e', `${k}=${v}`])
    const r = await runTmux([
      'new-session', '-d', '-s', name, '-c', workdir, '-x', String(this.cols), '-y', String(this.rows),
      ...envArgs, ...plan.argv,
    ])
    if (!r.ok) throw new Error(`tmux new-session failed: ${r.stderr || r.stdout}`)
    const sessionId = plan.sessionId ?? resumeId
    if (sessionId) this.rememberSessionId(workdir, sessionId)
    else { this.sessionIds.delete(workdir); this.persistence?.delete(workdir) }

    try {
      await this.waitForStartup(name, spawnStartMs)
    } catch (e) {
      // Nothing was ever sent to a brand-new session: don't leave its id behind.
      // A resumed conversation is still there, so its id is kept.
      if (!resumeId) {
        this.sessionIds.delete(workdir)
        this.persistence?.delete(workdir)
      }
      throw e
    }
    this.knownAlive.add(workdir)
    return name
  }

  /**
   * Close a session stuck on a startup prompt only the user can answer (no
   * conversation exists yet, so nothing is lost). Returns the reason, or null.
   */
  private async closeIfBlocked(name: string, plainPane?: string): Promise<string | null> {
    if (!this.profile.startupBlocker) return null
    const reason = this.profile.startupBlocker(plainPane ?? stripAnsi(await this.capturePane(name)))
    if (reason) {
      this.dbg(`${this.tag()}: closing session ${name}, blocked at startup: ${reason}`)
      await runTmux(['kill-session', '-t', name])
    }
    return reason
  }

  /**
   * Poll the pane for the profile's ready marker. Throws if the tmux session
   * died during boot (e.g. binary not found) — that's still pre-delivery,
   * so the caller may fall back. A slow-but-alive boot just proceeds.
   */
  private async waitForStartup(name: string, spawnStartMs: number): Promise<void> {
    const deadline = spawnStartMs + this.startupTimeoutMs
    while (Date.now() < deadline) {
      const r = await runTmux(['capture-pane', '-p', '-t', name])
      if (!r.ok && !(await this.hasSession(name))) throw new Error(`${this.profile.label} exited during startup (tmux session ${name} is gone)`)
      if (r.ok && this.profile.isReady(r.stdout)) return
      const blocked = r.ok ? await this.closeIfBlocked(name, r.stdout) : null
      if (blocked) throw new Error(blocked)
      await new Promise(res => setTimeout(res, 200))
    }
    this.dbg(`${this.tag()}: startup wait timed out for session ${name}, proceeding anyway`)
  }

  /**
   * Deliver `text` as one bracketed paste, then a separate Enter — a plain
   * `send-keys -l` would submit at the first embedded newline.
   */
  private sendKeys(name: string, text: string): Promise<void> {
    return this.withInputLock(name, () => this.typeAndSubmit(name, text))
  }

  /** One input at a time per session: a long command is pasted in pieces, and nothing may land between them. */
  private async withInputLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.inputLocks.get(name) ?? Promise.resolve()).then(fn)
    const settled = run.then(() => {}, () => {})
    this.inputLocks.set(name, settled)
    try {
      return await run
    } finally {
      if (this.inputLocks.get(name) === settled) this.inputLocks.delete(name)
    }
  }

  private async typeAndSubmit(name: string, text: string): Promise<void> {
    const pieces = splitCommand(text, this.profile.commandPasteChars)
    for (const [i, piece] of pieces.entries()) {
      if (i > 0) await new Promise(r => setTimeout(r, COMMAND_PIECE_DELAY_MS))
      await this.paste(name, piece)
    }
    const enter = await runTmux(['send-keys', '-t', name, 'Enter'])
    // No answer: the text is in the prompt and Enter may well have landed. Failing here would tell the
    // caller nothing was sent, and it would send the same input elsewhere.
    if (enter.timedOut) { this.dbg(`${this.tag()}: ${enter.stderr} while submitting to ${name}; treating the input as sent`); return }
    if (!enter.ok) throw new Error(`tmux send-keys (Enter) failed: ${enter.stderr || enter.stdout}`)
  }

  private async paste(name: string, text: string): Promise<void> {
    // A private named buffer, deleted on paste (-d): the default buffer is
    // shared by every session on the tmux server, so two workdirs sending at
    // once could otherwise paste each other's text.
    // The text goes in via stdin (`load-buffer -`), not as a `set-buffer`
    // argument: tmux rejects commands past ~16 KB ("command too long"), which
    // long task bodies easily exceed.
    const buffer = `feishu-${randomUUID()}`
    const load = await runTmux(['load-buffer', '-b', buffer, '-'], { stdin: text })
    if (!load.ok) throw new Error(`tmux load-buffer failed: ${load.stderr || load.stdout}`)
    const paste = await runTmux(['paste-buffer', '-b', buffer, '-d', '-t', name, '-p'])
    // No answer: tmux runs commands in order, so the paste normally still lands, ahead of the Enter that follows.
    // Failing here would leave it in the prompt while the caller sends the same input elsewhere.
    if (paste.timedOut) { this.dbg(`${this.tag()}: ${paste.stderr} while pasting to ${name}; carrying on as if it landed`); return }
    if (!paste.ok) throw new Error(`tmux paste-buffer failed: ${paste.stderr || paste.stdout}`)
  }

  /**
   * True if a reply wait for this workdir is in flight (a call now would be
   * absorbed or queued). Advisory only — sendAndAwaitReply re-checks.
   */
  isBusy(workdir: string): boolean {
    return this.queues.has(workdir)
  }

  /**
   * Deliver a message to the workdir's session and wait for its reply.
   *
   * While a reply is already in flight: an 'absorb' profile (Claude Code)
   * folds the new message into the running turn — it's pasted now and the
   * call resolves with the in-flight result. A 'queue' profile (agy) runs it
   * as its own next turn — it's pasted now (the CLI queues it natively),
   * and the call resolves with the text of that later turn only.
   */
  async sendAndAwaitReply(workdir: string, text: string, opts: SendAndAwaitReplyOptions = {}): Promise<string> {
    const inFlight = this.queues.get(workdir)
    if (inFlight) {
      const name = this.profile.sessionName(workdir)
      // Never overtake the head: if it's still spawning/pasting, a message
      // pasted now would run first. If the head never got delivered, this
      // one isn't pasted either and rejects (the caller may fall back).
      const headDelivered = this.headDelivered.get(workdir)
      if (this.profile.midTurn === 'absorb') {
        await headDelivered
        await this.sendKeys(name, text)
        opts.onAbsorbed?.()
        // Pasted: from here on this call must never reject (see the delivery
        // contract), even if the in-flight wait it joined fails.
        return inFlight.catch(() => '')
      }
      // Registered synchronously before any await, so the in-flight collect
      // loop can never decide "nothing queued, done" in between and strand
      // this owner.
      const list = this.owners.get(workdir)!
      const { owner, done } = newOwner(text, opts)
      list.push(owner)
      try {
        await headDelivered
        await this.sendKeys(name, text)
      } catch (e) {
        const idx = list.indexOf(owner)
        if (idx !== -1) list.splice(idx, 1)
        throw e
      }
      opts.onQueued?.()
      return done
    }
    return this.beginWait(workdir, text, opts, (owners, markDelivered) => this.doSendAndAwaitReply(workdir, owners, markDelivered))
  }

  /**
   * Continue a reply wait another process started (planned router restart):
   * the message was already pasted, so nothing is sent. Reads the transcript
   * from the anchor, so text and a stop written in between are picked up.
   * Registers as the workdir's in-flight wait, exactly like the original, so
   * later messages are absorbed/queued instead of racing a second wait.
   * If the session is gone, what the transcript recorded still decides the
   * outcome (achieved goal, stop, or 'session_gone').
   * Throws (nothing changed) if a wait is already in flight.
   */
  async resumeAwaitReply(workdir: string, text: string, anchor: ReplyAnchor, opts: SendAndAwaitReplyOptions = {}): Promise<string> {
    const name = this.profile.sessionName(workdir)
    const alive = await this.hasSession(name)
    if (this.queues.has(workdir)) throw new Error(`a reply wait is already in flight for ${workdir}`)
    if (alive) this.knownAlive.add(workdir)
    if (anchor.sessionId) this.rememberSessionId(workdir, anchor.sessionId)
    this.dbg(`${this.tag()}: resuming the reply wait for ${workdir} from offset ${anchor.startOffset}`)
    return this.beginWait(workdir, text, opts, async (owners, markDelivered) => {
      markDelivered()
      this.lastUsedAt.set(workdir, Date.now())
      try {
        await this.collectReply(workdir, owners, anchor.beforeSendMs, anchor.transcriptPath, anchor.startOffset, anchor.signalPath, anchor.baselineStopMs)
      } catch (e) {
        this.dbg(`${this.tag()}: error while waiting for ${workdir}'s resumed reply: ${e}`)
      }
    })
  }

  /**
   * Rebuild a turn's anchor from the CLI's own transcript, for a turn whose
   * router died without handing it off. 'no_transcript' = the session's
   * transcript was never created, so the CLI never received any input.
   * Null = no proof either way.
   */
  rebuildAnchor(workdir: string, prompt: string, sinceMs: number): ReplyAnchor | 'no_transcript' | null {
    if (!this.profile.findPrompt) return null
    const sessionId = this.sessionIds.get(workdir) ?? this.persistence?.get(workdir)
    if (!sessionId) return null
    const transcriptPath = this.profile.transcriptPath(workdir, sessionId)
    if (!existsSync(transcriptPath)) return 'no_transcript'
    const found = this.profile.findPrompt(transcriptPath, prompt, sinceMs)
    if (!found) return null
    return {
      sessionId, transcriptPath, startOffset: found.offset, signalPath: this.profile.stopSignalPath(workdir, sessionId),
      // Any stop signalled after the prompt was recorded belongs to this turn.
      baselineStopMs: found.atMs, beforeSendMs: found.atMs,
    }
  }

  /** Register `text` as the workdir's in-flight head and run `body` as its wait. */
  private beginWait(
    workdir: string, text: string, opts: SendAndAwaitReplyOptions,
    body: (owners: TurnOwner[], markDelivered: () => void) => Promise<void>,
  ): Promise<string> {
    const { owner: head, done: headDone } = newOwner(text, opts)
    const owners: TurnOwner[] = [head]
    this.owners.set(workdir, owners)
    let markDelivered!: () => void
    let markNotDelivered!: (e: unknown) => void
    const delivered = new Promise<void>((res, rej) => { markDelivered = res; markNotDelivered = rej })
    delivered.catch(() => {})  // observed by later callers only
    this.headDelivered.set(workdir, delivered)
    const task = body(owners, markDelivered)
    task.catch(e => markNotDelivered(e))
    this.queues.set(workdir, headDone)
    const cleanup = () => {
      if (this.queues.get(workdir) === headDone) this.queues.delete(workdir)
      if (this.owners.get(workdir) === owners) this.owners.delete(workdir)
      if (this.headDelivered.get(workdir) === delivered) this.headDelivered.delete(workdir)
    }
    task.then(
      () => { cleanup(); this.settleRemaining(workdir, owners) },
      (e) => { cleanup(); this.settleRemaining(workdir, owners, e) },
    )
    // headDone can settle before the whole wait ends (a queue-mode hand-off
    // to the next queued message), and rejects on a pre-delivery failure.
    return headDone
  }

  /**
   * Settle every owner the collect loop didn't get to (session killed,
   * deadline). With `preDeliveryError`, the head never reached the CLI, so
   * it rejects — the caller may fall back; queued owners were already pasted
   * into a live pane, so they resolve with what they have instead.
   */
  private settleRemaining(workdir: string, owners: TurnOwner[], preDeliveryError?: unknown) {
    if (owners.length > 1) this.dbg(`${this.tag()}: ${workdir} reply wait ended with ${owners.length - 1} queued message(s) unanswered`)
    owners.splice(0).forEach((o, i) => {
      if (preDeliveryError !== undefined && i === 0) o.reject(preDeliveryError)
      else o.resolve(o.collected.join('\n\n'))
    })
  }

  private markTurnStarted(owner: TurnOwner | undefined) {
    if (!owner || owner.started) return
    owner.started = true
    try { owner.opts.onTurnStarted?.() } catch (e) { this.dbg(`${this.tag()}: onTurnStarted threw: ${e}`) }
  }

  private async doSendAndAwaitReply(workdir: string, owners: TurnOwner[], onDelivered: () => void): Promise<void> {
    const head = owners[0]
    this.lastUsedAt.set(workdir, Date.now())
    const name = await this.ensureSession(workdir, head.opts)
    // Resolve the session id *before* measuring the transcript offset: a
    // reattached session whose id wasn't persisted would otherwise be read
    // from byte 0 once its id is discovered, replaying old conversation.
    let sessionId = this.sessionIds.get(workdir)
    if (!sessionId && this.profile.discoverSessionId) {
      sessionId = this.profile.discoverSessionId(workdir)
      if (sessionId) this.rememberSessionId(workdir, sessionId)
    }
    const beforeSendMs = Date.now()
    const transcriptBefore = sessionId ? this.profile.transcriptPath(workdir, sessionId) : this.profile.findLatestTranscript(workdir)
    const startOffset = transcriptBefore && existsSync(transcriptBefore) ? statSync(transcriptBefore).size : 0
    const signalPath = this.profile.stopSignalPath(workdir, sessionId)
    const baselineStopMs = signalPath && existsSync(signalPath) ? statSync(signalPath).mtimeMs : 0
    try {
      head.opts.onAnchor?.({ sessionId: sessionId ?? null, transcriptPath: transcriptBefore ?? null, startOffset, signalPath, baselineStopMs, beforeSendMs })
    } catch (e) { this.dbg(`${this.tag()}: onAnchor for ${workdir} threw: ${e}`) }

    await this.sendKeys(name, head.text)
    onDelivered()
    // Delivered — nothing below may throw (see the header's delivery contract).
    try {
      await this.collectReply(workdir, owners, beforeSendMs, transcriptBefore, startOffset, signalPath, baselineStopMs)
    } catch (e) {
      this.dbg(`${this.tag()}: error while waiting for ${workdir}'s reply (message was already delivered, not retryable): ${e}`)
    }
  }

  private async collectReply(
    workdir: string, owners: TurnOwner[], beforeSendMs: number,
    transcriptBefore: string | null, startOffset: number, signalPath: string | null, baselineStopMs: number,
  ): Promise<void> {
    const profile = this.profile
    const name = profile.sessionName(workdir)
    // From now, not from the send: a turn resumed long after it was sent must still be read.
    let deadline = Date.now() + this.replyTimeoutMs
    const epoch = this.epochs.get(workdir) ?? 0
    const sessionKilled = () => (this.epochs.get(workdir) ?? 0) !== epoch
    let lastChangeMs = Date.now()
    let lastDialogCheckMs = Date.now()
    let lastSessionCheckMs = Date.now()
    let sessionMisses = 0
    /** The transcript's last activity is a normally finished turn (not yet acted on). */
    let finishedRecord = false
    let lastStuckNotifyMs = 0
    /** Stuck-pane screenshots sent since the transcript last changed (drives the backoff). */
    let stuckNotifyCount = 0
    let lastSize = startOffset
    let transcriptPath = transcriptBefore
    let waitCappedSinceStop = false
    let anyCollected = false
    const current = () => owners[0]
    /** Owner receiving transcript text — can run ahead of owners[0] when the next queued turn starts before the previous stop is handled. */
    let textOwner: TurnOwner | undefined = owners[0]
    let seenTurnStart = false
    let sawLocalCommandResult = false
    /** Native goal driven by this message (tmux/goal.ts). Only records read after the send count. */
    // `as`: assigned only inside readGrowth, so TS would otherwise narrow it to 'none' here.
    let goal = 'none' as GoalState
    const advanceTextOwner = () => {
      const idx = textOwner ? owners.indexOf(textOwner) : -1
      const next = owners[idx + 1]
      if (next) { textOwner = next; this.markTurnStarted(next) }
    }
    const deliver = (lines: string[]) => {
      if (!lines.length) return
      const owner = textOwner && owners.includes(textOwner) ? textOwner : current()
      if (!owner) return
      const newTexts = profile.parseText(lines)
      owner.collected.push(...newTexts)
      for (const text of newTexts) {
        anyCollected = true
        try { owner.opts.onTextChunk?.(text) } catch (e) { this.dbg(`${this.tag()}: onTextChunk for ${workdir} threw: ${e}`) }
      }
      const events = profile.parseProgress(lines)
      if (events.length) { try { owner.opts.onProgress?.(events) } catch (e) { this.dbg(`${this.tag()}: onProgress for ${workdir} threw: ${e}`) } }
      const finished = profile.parseFinishedTools?.(lines) ?? []
      if (finished.length) { try { owner.opts.onToolsFinished?.(finished) } catch (e) { this.dbg(`${this.tag()}: onToolsFinished for ${workdir} threw: ${e}`) } }
    }

    const resolveTranscript = (): string | null => {
      let sid = this.sessionIds.get(workdir)
      if (!sid && profile.discoverSessionId) {
        sid = profile.discoverSessionId(workdir)
        if (sid) { this.dbg(`${this.tag()}: ${workdir} session id is ${sid}`); this.rememberSessionId(workdir, sid) }
      }
      if (!signalPath) signalPath = profile.stopSignalPath(workdir, sid)
      return sid ? profile.transcriptPath(workdir, sid) : profile.findLatestTranscript(workdir, beforeSendMs)
    }

    // Byte-offset reads, consuming only up to the last newline so a
    // half-written trailing JSONL line is re-read once complete.
    const readGrowth = (): boolean => {
      if (!transcriptPath) transcriptPath = resolveTranscript()
      if (!transcriptPath || !existsSync(transcriptPath)) return false
      const buf = readFileSync(transcriptPath)
      if (buf.length <= lastSize) return false
      const newBytes = buf.subarray(lastSize)
      const lastNewline = newBytes.lastIndexOf(0x0a)
      if (lastNewline === -1) return false
      const completeChunk = newBytes.subarray(0, lastNewline + 1)
      const newLines = completeChunk.toString('utf8').split('\n')
      // Split at user-turn boundaries: the head's own turn start is the
      // first one seen; every later one moves text to the next queued owner.
      let segment: string[] = []
      for (const line of newLines) {
        if (profile.isLocalCommandResult?.(line)) sawLocalCommandResult = true
        if (profile.isTurnEnd?.(line)) sawTurnEnd = true
        if (profile.isInterrupt?.(line)) sawInterrupt = true
        if (profile.isTurnFinishedRecord?.(line)) finishedRecord = true
        else if (profile.parseText([line]).length || profile.parseProgress([line]).length) finishedRecord = false
        const goalSignal = profile.parseGoalSignal?.(line)
        if (goalSignal) {
          const before = goal
          goal = nextGoalState(goal, goalSignal)
          // The verdict lands after that turn's Stop already fired: leaving the
          // goal (achieved, failed, paused, cleared, Esc) ends the turn just like a stop.
          if (goalLeftActive(before, goal)) sawTurnEnd = true
        }
        if (profile.isUserTurnStart?.(line)) {
          deliver(segment)
          segment = []
          if (seenTurnStart) advanceTextOwner()
          seenTurnStart = true
          continue
        }
        segment.push(line)
      }
      deliver(segment)
      lastSize += completeChunk.length
      lastChangeMs = Date.now()
      return true
    }

    /** A transcript record ended the turn (TmuxCliProfile.isTurnEnd) — counts like the stop signal firing. */
    let sawTurnEnd = false
    /** The turn was interrupted (TmuxCliProfile.isInterrupt): no Stop hook will follow. */
    let sawInterrupt = false
    const stopFired = () => sawTurnEnd || (!!signalPath && existsSync(signalPath) && statSync(signalPath).mtimeMs > baselineStopMs)
    // A local-only slash command (see TmuxCliProfile.slashCommandIdleMs) ends
    // when the pane has been idle for a while and no turn ever started.
    const slashIdleMs = profile.slashCommandIdleMs
    /**
     * How long the pane must sit idle, with no turn ever started, before the
     * wait ends on its own: short for a local slash command (no turn is
     * expected), long otherwise (the stop signal never came — typically the
     * hook plugin isn't installed). Only for profiles that opt in.
     */
    const noTurnIdleLimit = (): number | null => {
      if (!slashIdleMs || owners.length !== 1 || seenTurnStart) return null
      return owners[0].text.trim().startsWith('/') ? slashIdleMs : NO_TURN_IDLE_MS
    }
    let idleSinceMs = 0
    const ended = (reason: WaitEndReason) => {
      for (const o of owners) { try { o.opts.onWaitEnded?.(reason, { goal }) } catch (e) { this.dbg(`${this.tag()}: onWaitEnded threw: ${e}`) } }
    }

    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 400))
      if (!owners.length) return  // every caller already settled (e.g. a queued paste failed after a hand-off)
      if (sessionKilled()) {
        this.dbg(`${this.tag()}: ${workdir}'s session was killed/restarted — ending its in-flight reply wait`)
        ended('session_killed')
        return
      }
      // Refreshed every tick so a long active wait isn't reaped as idle.
      this.lastUsedAt.set(workdir, Date.now())
      if (readGrowth()) { waitCappedSinceStop = false; continue }
      if (sawInterrupt) {
        // Interrupted on purpose (Esc): Claude Code runs no Stop hook for this,
        // and background work is not waited on — the caller stopped the turn.
        this.dbg(`${this.tag()}: ${workdir} turn was interrupted — ending the reply wait`)
        ended('interrupted')
        return
      }
      if (stopFired()) {
        // The stop signal can land before the last transcript lines are
        // flushed — keep reading until growth goes quiet for a beat.
        let lastGrowthMs = Date.now()
        while (Date.now() < deadline && !sessionKilled()) {
          await new Promise(r => setTimeout(r, 300))
          if (readGrowth()) { lastGrowthMs = Date.now(); continue }
          if (isQuietDone(lastGrowthMs, Date.now(), this.postStopQuietMs)) break
        }
        sawTurnEnd = false
        if (signalPath && existsSync(signalPath)) baselineStopMs = statSync(signalPath).mtimeMs
        const outcome = profile.afterStop({ workdir, sessionName: name, transcriptPath, plainPane: stripAnsi(await this.capturePane(name)) })
        // A /reset or /restart may have landed during that await — don't
        // write this dead session's state back over the new one.
        if (sessionKilled()) { ended('session_killed'); return }
        if (outcome.conversationId && outcome.conversationId !== this.sessionIds.get(workdir)) {
          this.dbg(`${this.tag()}: ${workdir} now on conversation ${outcome.conversationId}`)
          this.rememberSessionId(workdir, outcome.conversationId)
          // Follow the new conversation's transcript: from its start if it
          // was created during this wait, otherwise from its current end.
          const next = profile.transcriptPath(workdir, outcome.conversationId)
          if (next !== transcriptPath) {
            transcriptPath = next
            lastSize = existsSync(next) && statSync(next).birthtimeMs < beforeSendMs ? statSync(next).size : 0
          }
        }
        if (outcome.error) {
          this.dbg(`${this.tag()}: ${workdir} turn stopped with error: ${outcome.error}`)
          const errorOwner = owners[matchStoppedOwner(owners.map(o => o.text), outcome.lastUserInput)] ?? current()
          try { errorOwner?.opts.onStopError?.(outcome.error, outcome.errorCode) } catch (e) { this.dbg(`${this.tag()}: onStopError threw: ${e}`) }
        }
        // Queue-mode hand-off: settle every owner up to the one whose turn
        // just ended; if more are queued, the next one owns what follows.
        const stoppedIdx = matchStoppedOwner(owners.map(o => o.text), outcome.lastUserInput)
        if (stoppedIdx < owners.length - 1) {
          for (const o of owners.splice(0, stoppedIdx + 1)) o.resolve(o.collected.join('\n\n'))
          this.dbg(`${this.tag()}: ${workdir} turn ended, handing over to the next queued message (${owners.length} left)`)
          if (!textOwner || !owners.includes(textOwner)) textOwner = current()
          this.markTurnStarted(current())
          deadline = Date.now() + this.replyTimeoutMs
          waitCappedSinceStop = false
          lastChangeMs = Date.now()
          continue
        }
        if (stoppedIdx > 0) {
          for (const o of owners.splice(0, stoppedIdx)) o.resolve(o.collected.join('\n\n'))
          if (!textOwner || !owners.includes(textOwner)) textOwner = current()
        }
        if (outcome.wait !== 'done') {
          try { current()?.opts.onBackgroundWait?.() } catch (e) { this.dbg(`${this.tag()}: onBackgroundWait threw: ${e}`) }
        }
        if (goal === 'active') {
          // A goal's Stop is one step of its loop: the CLI continues by itself
          // until the verdict. Capped like background work in case it never comes.
          this.dbg(`${this.tag()}: ${workdir} stopped with its /goal still active — waiting for the goal verdict`)
          waitCappedSinceStop = true
          continue
        }
        if (outcome.wait !== 'done') {
          this.dbg(`${this.tag()}: ${workdir} stopped with background work still running — waiting for its next turn`)
          waitCappedSinceStop = outcome.wait === 'wait-capped'
          continue
        }
        ended('stop')
        return
      }
      if (isQuietDone(lastSessionCheckMs, Date.now(), SESSION_CHECK_MS)) {
        lastSessionCheckMs = Date.now()
        sessionMisses = await this.hasSession(name) ? 0 : sessionMisses + 1
        if (sessionMisses >= SESSION_GONE_CHECKS) {
          if (readGrowth() || stopFired()) continue  // written just before it went away
          if (finishedRecord) {
            // The turn finished but its stop signal file is lost (reboot): handle it as that stop, once.
            finishedRecord = false
            sawTurnEnd = true
            continue
          }
          this.dbg(`${this.tag()}: ${workdir}'s session no longer exists — ending its reply wait`)
          this.knownAlive.delete(workdir)
          // Background work died with the session; an achieved goal stands.
          ended(goal === 'achieved' ? 'stop' : 'session_gone')
          return
        }
      }
      if (waitCappedSinceStop && isQuietDone(lastChangeMs, Date.now(), this.backgroundIdleCapMs)) {
        this.dbg(`${this.tag()}: ${workdir} — no activity for ${this.backgroundIdleCapMs}ms while waiting on background tasks, treating the reply as finished`)
        ended('background_idle')
        return
      }
      // Quiet-period fallback only when there's no stop signal at all.
      if (!signalPath && !profile.isTurnEnd && anyCollected && isQuietDone(lastChangeMs, Date.now(), this.quietMs)) { ended('quiet'); return }

      // A local slash command recorded its result and nothing followed: no
      // Stop hook will come for it (Claude's /model, /cost …).
      // "Goal set:" is itself a local-command record, but it starts a turn.
      if (
        sawLocalCommandResult && goal !== 'active' && owners.length === 1 && owners[0].text.trim().startsWith('/') &&
        isQuietDone(lastChangeMs, Date.now(), LOCAL_COMMAND_QUIET_MS)
      ) {
        this.dbg(`${this.tag()}: ${workdir} — "${owners[0].text.trim()}" recorded its local result with no turn, treating it as done`)
        ended('local_command')
        return
      }

      const idleLimit = noTurnIdleLimit()
      if (idleLimit !== null && !stopFired()) {
        if (profile.isReady(stripAnsi(await this.capturePane(name)))) {
          idleSinceMs ||= Date.now()
          if (isQuietDone(idleSinceMs, Date.now(), idleLimit)) {
            const owner = owners[0]
            if (idleLimit === slashIdleMs) {
              this.dbg(`${this.tag()}: ${workdir} — "${owner.text.trim()}" ran without starting a turn, treating it as done`)
            } else {
              const hint = this.sessionIds.get(workdir) ? '' : '（未收到插件信号，请确认已安装：agy plugin install ./agy-plugin）'
              this.dbg(`${this.tag()}: ${workdir} — idle ${idleLimit}ms with no turn and no stop signal, ending the wait${hint}`)
              try { owner?.opts.onStopError?.(`${profile.label} 已空闲但未收到回合结束信号${hint}`) } catch (e) { this.dbg(`${this.tag()}: onStopError threw: ${e}`) }
            }
            ended(idleLimit === slashIdleMs ? 'local_command' : 'idle_no_turn')
            return
          }
        } else {
          idleSinceMs = 0
        }
      }

      const owner = current()
      const onDialog = owner?.opts.onDialog
      const onStuckPane = owner?.opts.onStuckPane
      if ((onDialog || onStuckPane) && isQuietDone(lastDialogCheckMs, Date.now(), this.dialogCheckMs)) {
        lastDialogCheckMs = Date.now()
        const rawPane = await this.capturePane(name)
        const plainPane = stripAnsi(rawPane)
        if (profile.isWorking?.(plainPane)) { try { owner.opts.onWorking?.() } catch (e) { this.dbg(`${this.tag()}: onWorking threw: ${e}`) } }
        const dialog = onDialog ? profile.parseDialog(plainPane) : null
        if (dialog && onDialog) {
          const keepWaiting = await this.handleDialog(workdir, name, dialog, onDialog, owner.opts.onTabSwitched, sessionKilled)
          if (!keepWaiting) { ended(sessionKilled() ? 'session_killed' : 'dialog_ended'); return }
          // The click can take any amount of time — give the chosen action a
          // fresh window to run.
          deadline = Date.now() + this.replyTimeoutMs
          lastChangeMs = Date.now()
        } else if (onStuckPane && isQuietDone(lastChangeMs, Date.now(), this.stuckPaneCheckMs)) {
          // Activity since the last screenshot starts a fresh quiet stretch: reset the backoff.
          if (lastChangeMs > lastStuckNotifyMs) stuckNotifyCount = 0
          const cooldown = stuckPaneCooldownMs(stuckNotifyCount, this.stuckPaneCooldownMs, this.stuckPaneMaxCooldownMs)
          if (!isQuietDone(lastStuckNotifyMs, Date.now(), cooldown)) continue
          lastStuckNotifyMs = Date.now()
          stuckNotifyCount += 1
          this.dbg(`${this.tag()}: ${workdir} stuck-pane screenshot #${stuckNotifyCount}, next one no sooner than ${stuckPaneCooldownMs(stuckNotifyCount, this.stuckPaneCooldownMs, this.stuckPaneMaxCooldownMs) / 60_000} min`)
          try { await onStuckPane(rawPane) } catch (e) { this.dbg(`${this.tag()}: onStuckPane failed for ${workdir}: ${e}`) }
        }
      }
    }
    ended('timeout')
  }

  /**
   * Ask the caller for a choice and send the matching keystrokes. Returns
   * false when the whole reply wait should end (timeout, cancellation, or
   * the session vanished), true to keep collecting.
   */
  private async handleDialog(workdir: string, name: string, dialog: Dialog, onDialog: DialogHandler, onTabSwitched?: TabSwitchedHandler, abandoned: () => boolean = () => false): Promise<boolean> {
    let currentDialog = dialog
    while (true) {
      this.dbg(`${this.tag()}: ${workdir} is showing a dialog ("${currentDialog.question}"), asking caller for a choice`)
      // Paced by a human — keep the session from being reaped as idle.
      this.lastUsedAt.set(workdir, Date.now())
      const chosenNumber = await answerUnlessAbandoned(onDialog(currentDialog), abandoned)
      if (chosenNumber === DIALOG_ABANDONED) {
        this.dbg(`${this.tag()}: ${workdir}'s session was killed while its dialog waited for an answer — ending the wait`)
        return false
      }
      this.lastUsedAt.set(workdir, Date.now())
      if (chosenNumber === DIALOG_ESCAPE_CHOICE) {
        if (await this.hasSession(name)) await runTmux(['send-keys', '-t', name, 'Escape'])
        return true
      }
      if (chosenNumber === DIALOG_TIMED_OUT_CHOICE) {
        // Nobody answered — close the menu so the next message isn't typed into it.
        this.dbg(`${this.tag()}: dialog for ${workdir} timed out with no answer — sending Escape to close it`)
        if (await this.hasSession(name)) await runTmux(['send-keys', '-t', name, 'Escape'])
        return false
      }
      const option = currentDialog.options.find(o => Number(o.number) === chosenNumber)
      if (!option) {
        // Explicit cancellation (/esc, /restart already handled the session).
        this.dbg(`${this.tag()}: dialog choice for ${workdir} didn't resolve to a real option (cancelled) — not sending a keystroke`)
        return false
      }
      if (!(await this.hasSession(name))) {
        this.dbg(`${this.tag()}: ${workdir}'s session is gone by the time a dialog choice came back — not sending a keystroke`)
        return false
      }
      if (currentDialog.kind === 'numbered') {
        await this.sendOptionKeys(name, option)
        return true
      }
      if (currentDialog.kind === 'cursor') {
        const moves = cursorMovesToReach(currentDialog.currentNumber ?? '1', option.number)
        const key = moves >= 0 ? 'Down' : 'Up'
        for (let i = 0; i < Math.abs(moves); i++) await runTmux(['send-keys', '-t', name, key])
        await runTmux(['send-keys', '-t', name, 'Enter'])
        return true
      }
      if (currentDialog.kind === 'slider') {
        // Locked, so a message pasted meanwhile can't press Enter mid-move.
        await this.withInputLock(name, () => this.chooseSliderStop(workdir, name, currentDialog, option))
        return true
      }
      // 'tabs': Right presses from the known current tab, then re-offer the
      // same card (re-detection of a freshly focused tab isn't reliable).
      const rightPresses = rightPressesToReach(currentDialog.currentNumber ?? '1', option.number, currentDialog.options.length)
      const beforeSwitch = onTabSwitched && rightPresses > 0 ? await this.capturePane(name) : undefined
      for (let i = 0; i < rightPresses; i++) {
        if (!(await this.hasSession(name))) {
          this.dbg(`${this.tag()}: ${workdir}'s session disappeared mid tab-navigation — stopping`)
          return true
        }
        await runTmux(['send-keys', '-t', name, 'Right'])
      }
      if (onTabSwitched) {
        const rawPane = await this.captureStablePane(name, beforeSwitch)
        try { await onTabSwitched(rawPane) } catch (e) { this.dbg(`${this.tag()}: onTabSwitched for ${workdir} threw: ${e}`) }
      }
      currentDialog = {
        ...currentDialog,
        question: `切换到哪个标签页？（当前在第 ${option.number} 个「${option.label}」）`,
        currentNumber: option.number,
      }
    }
  }

  /**
   * Move a slider's marker to `option` and press Enter — only once the pane
   * shows the marker there, since Enter may save the value as a default.
   * Otherwise nothing is confirmed and the next dialog check offers the
   * slider again from wherever it is.
   */
  private async chooseSliderStop(workdir: string, name: string, dialog: Dialog, option: DialogOption): Promise<void> {
    const moves = cursorMovesToReach(dialog.currentNumber ?? '1', option.number)
    if (moves !== 0) {
      const before = await this.capturePane(name)
      const key = moves > 0 ? 'Right' : 'Left'
      for (let i = 0; i < Math.abs(moves); i++) await runTmux(['send-keys', '-t', name, key])
      await this.captureStablePane(name, before)
    }
    const landed = this.profile.parseDialog(stripAnsi(await this.capturePane(name)))
    if (landed?.kind !== 'slider' || landed.currentNumber !== option.number) {
      this.dbg(`${this.tag()}: ${workdir} slider is not on "${option.label}" after ${moves} move(s) — not confirming`)
      return
    }
    await runTmux(['send-keys', '-t', name, 'Enter'])
  }

  /**
   * Kill the workdir's tmux session and end any in-flight wait on it.
   * `forget: false` keeps the persisted session id so a resumable profile
   * can pick the same conversation back up on the next spawn.
   */
  async killSession(workdir: string, opts: { forget?: boolean } = {}): Promise<void> {
    const forget = opts.forget ?? true
    const name = this.profile.sessionName(workdir)
    // Bump the epoch so the old collect loop stops, and free the queue slot
    // so the next message starts its own wait (found live: after /restart
    // the old wait kept screenshotting the new session).
    this.epochs.set(workdir, (this.epochs.get(workdir) ?? 0) + 1)
    this.queues.delete(workdir)
    this.knownAlive.delete(workdir)
    this.sessionIds.delete(workdir)
    this.lastUsedAt.delete(workdir)
    if (forget) this.persistence?.delete(workdir)
    await runTmux(['kill-session', '-t', name])
  }

  /** Kill sessions idle for at least `idleMs` — run on an interval. Resumable profiles keep their conversation id. */
  async killIdleSessions(idleMs: number): Promise<void> {
    const now = Date.now()
    for (const [workdir, lastUsed] of this.lastUsedAt) {
      if (now - lastUsed >= idleMs) {
        this.dbg(`${this.tag()}: ${workdir} idle for ${Math.round((now - lastUsed) / 1000)}s, killing session`)
        await this.killSession(workdir, { forget: !this.profile.resumable })
      }
    }
  }
}

/** Pieces to paste `text` in: more than one only for a slash command over the CLI's paste limit. */
export function splitCommand(text: string, maxChars: number | undefined): string[] {
  if (!maxChars || !text.trimStart().startsWith('/')) return [text]
  const chars = Array.from(text)  // by code point, so an emoji is never cut in half
  if (chars.length <= maxChars) return [text]
  return Array.from({ length: Math.ceil(chars.length / maxChars) }, (_, i) => chars.slice(i * maxChars, (i + 1) * maxChars).join(''))
}
