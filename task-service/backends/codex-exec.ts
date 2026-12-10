/**
 * Codex task backend in exec mode (`codex` / `exec`). Every execution attempt
 * is one fresh `codex exec --json` process:
 *
 * - prompt on stdin, model via `--model` (no session reuse, so the requested
 *   model always takes effect);
 * - a dedicated CODEX_HOME (auth only) and `--ignore-user-config`, so no user
 *   MCP servers or plugins are loaded; HOME is a private per-attempt dir;
 * - without `workspaceRoot`: read-only sandbox, a private empty scratch dir
 *   under the attempt's runDir as `--cd`;
 * - with `workspaceRoot`: the `web_workspace` permission profile (workspace
 *   writes, unrestricted network), `--cd <workspaceRoot>`, and an artifact dir
 *   `runs/<taskId>/<attemptId>/` that is kept after release;
 * - optional live web search and `--output-schema`.
 *
 * stdout is written to `<runDir>/events.jsonl` and the pid to `<runDir>/pid.json`
 * right after spawn, so observe()/locate()/release() can re-attach after a
 * router restart, even one that happened before the engine persisted the pid.
 * The observed model is read from the thread's rollout (`turn_context.model`);
 * release() deletes that rollout and the private scratch/HOME directories,
 * never anything in the shared workspace.
 */
import { spawn } from 'child_process'
import { accessSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'fs'
import { join } from 'path'
import { explicitModel } from '../schema/primitives'
import type {
  AttemptContext, BackendCapabilities, BackendEvent, BackendHandle, LocateResult, NotSent, OpenResult,
  ReleaseResult, SubmitResult, TaskBackend, ToolProfile, TurnProcess,
} from './backend'
import { notSent } from './backend'
import { CodexExecEventMapper, failureCodeOf, findRollout, readEffectiveModel } from './codex-exec-events'
import { artifactDirFor, buildExecArgs, execEnv, isAlive, ownsGroup, settledIdentity, signalOwnedGroup, waitFor } from './codex-exec-process'

export interface CodexExecOptions {
  bin: string
  codexHome: string
  search: boolean
  ignoreUserConfig: boolean
  /** Shared writable workspace (canonical, absolute). Unset = read-only scratch mode. */
  workspaceRoot?: string
  /** Event file poll interval. Default 200 ms. */
  pollMs?: number
  /** How long to wait for the process to exit after codex reported the turn end. Default 5 s. */
  exitWaitMs?: number
  log?: (msg: string) => void
}

const EVENTS_FILE = 'events.jsonl'
const STDERR_FILE = 'stderr.log'
const SCHEMA_FILE = 'output-schema.json'
const PID_FILE = 'pid.json'
const WORK_DIR = 'work'
const HOME_DIR = 'home'
const READ_CHUNK = 64 * 1024
const STDERR_TAIL_BYTES = 1024
const KILL_WAIT_MS = 2000
const NO_PROCESS: TurnProcess = { exitCode: null, signal: null, controlledShutdown: null }

const TRIGGERS: BackendCapabilities['fallback']['supportedFallbackTriggers'] = [
  { code: 'backend_unavailable', stage: 'before_delivery' },
  { code: 'authentication_invalid', stage: 'before_delivery' },
  { code: 'startup_failed', stage: 'before_delivery' },
  // An expired or rejected login, a spent usage limit, or a 429 codex stopped retrying is only discovered
  // after the prompt is sent. Handed over only when turn.ended reports effects 'none' (decide() blocks the rest):
  // always in read-only mode, and in workspace mode only when no tool ran.
  { code: 'authentication_invalid', stage: 'clean_failure' },
  { code: 'quota_exhausted', stage: 'clean_failure' },
  { code: 'rate_limited', stage: 'clean_failure' },
]

interface LiveProcess { exit: TurnProcess | null }
interface ProcessRef { pid: number | null; identity: string | null }

export class CodexExecBackend implements TaskBackend {
  readonly kind = 'codex' as const
  readonly mode = 'exec' as const
  /** Processes spawned by this router instance, by attempt id (exit status comes from here). */
  private readonly live = new Map<string, LiveProcess>()
  private readonly pollMs: number
  private readonly exitWaitMs: number

  constructor(private readonly opts: CodexExecOptions) {
    this.pollMs = opts.pollMs ?? 200
    this.exitWaitMs = opts.exitWaitMs ?? 5000
  }

  private toolProfile(): ToolProfile {
    const writable = !!this.opts.workspaceRoot
    return {
      webSearch: this.opts.search,
      sandbox: writable ? 'workspace-write' : 'read-only',
      network: writable ? 'unrestricted' : 'disabled',
      hostUserTools: !this.opts.ignoreUserConfig, outputSchema: true, reportsEffectiveModel: true,
    }
  }

  /** The shared workspace root exists (created if needed) and the router user can write to it. */
  private workspaceProblem(): NotSent | null {
    const root = this.opts.workspaceRoot
    if (!root) return null
    try {
      mkdirSync(root, { recursive: true })
      accessSync(root, constants.W_OK | constants.X_OK)
      if (!statSync(root).isDirectory()) throw new Error('not a directory')
      return null
    } catch (e) {
      return notSent('startup_failed', `codex exec workspace ${root} is not a writable directory: ${errorText(e)}`)
    }
  }

  private unavailable(): NotSent | null {
    const bin = this.opts.bin
    const resolved = bin.includes('/') ? (existsSync(bin) ? bin : null) : Bun.which(bin)
    if (!resolved) return notSent('backend_unavailable', `${bin} not found`)
    if (!existsSync(join(this.opts.codexHome, 'auth.json'))) {
      return notSent('authentication_invalid', `codex is not logged in for CODEX_HOME ${this.opts.codexHome} (no auth.json)`)
    }
    return null
  }

  async capabilities(): Promise<BackendCapabilities> {
    const problem = this.unavailable()
    return {
      kind: this.kind, mode: this.mode, available: !problem, availabilityReason: problem?.detail ?? null,
      features: { isolatedSession: true, samePrimaryTurns: false, recoverAcceptedTurn: true, permissionReply: false, cancel: true, eventReplay: true },
      permissionModes: ['backend_policy'],
      fallback: { orderedFallback: true, supportedFallbackTriggers: TRIGGERS, cleanFailureFallback: true, checkpointHandoff: false, sameOwnerResetRecovery: false, nativeGoal: false },
      toolProfile: this.toolProfile(),
    }
  }

  async preflight(_ctx: AttemptContext, _signal: AbortSignal): Promise<{ kind: 'ok' } | NotSent> {
    return this.unavailable() ?? this.workspaceProblem() ?? { kind: 'ok' }
  }

  async open(ctx: AttemptContext, _signal: AbortSignal): Promise<OpenResult> {
    const prior = readPidFile(ctx.runDir)
    if (isAlive(prior.pid, prior.identity)) return notSent('startup_failed', `attempt ${ctx.executionAttemptId} already has a running codex exec process (${prior.pid})`, false)
    try {
      const root = this.opts.workspaceRoot
      const homeDir = join(ctx.runDir, HOME_DIR)
      // Private, disposable state lives in runDir; the shared workspace only holds artifacts.
      const scratch = root ? [homeDir] : [join(ctx.runDir, WORK_DIR), homeDir]
      for (const d of scratch) {
        rmSync(d, { recursive: true, force: true })
        mkdirSync(d, { recursive: true, mode: 0o700 })
      }
      const workDir = root ?? join(ctx.runDir, WORK_DIR)
      const artifactDir = root ? artifactDirFor(root, ctx.taskId, ctx.executionAttemptId) : null
      // Never emptied: a retried open must not lose what an earlier submit already saved.
      if (artifactDir) mkdirSync(artifactDir, { recursive: true, mode: 0o755 })
      const schemaPath = ctx.outputSchema ? join(ctx.runDir, SCHEMA_FILE) : null
      if (schemaPath) writeFileSync(schemaPath, JSON.stringify(ctx.outputSchema), { mode: 0o600 })
      return {
        kind: 'opened',
        handle: {
          backendSessionId: null, backendTurnId: `exec:${ctx.executionAttemptId}`,
          pid: null, pgid: null, processStartIdentity: null,
          extra: { workDir, homeDir, schemaPath, ...(artifactDir ? { artifactDir } : {}) },
        },
      }
    } catch (e) {
      return notSent('startup_failed', `could not prepare the exec directories: ${errorText(e)}`)
    }
  }

  async submit(ctx: AttemptContext, handle: BackendHandle, input: { inputKind: 'text' | 'native_goal'; prompt: string }, _signal: AbortSignal): Promise<SubmitResult> {
    if (input.inputKind === 'native_goal') return notSent('capability_unavailable', 'codex exec has no native goal input', false)
    const workDir = String(handle.extra.workDir ?? join(ctx.runDir, WORK_DIR))
    const homeDir = String(handle.extra.homeDir ?? join(ctx.runDir, HOME_DIR))
    const schemaPath = typeof handle.extra.schemaPath === 'string' ? handle.extra.schemaPath : null
    const artifactDir = typeof handle.extra.artifactDir === 'string' ? handle.extra.artifactDir : undefined
    const workspace = !!this.opts.workspaceRoot
    const args = buildExecArgs({ workDir, model: explicitModel(ctx.candidate), outputSchemaPath: schemaPath, search: this.opts.search, ignoreUserConfig: this.opts.ignoreUserConfig, workspace })
    const prompt = artifactDir ? artifactPreamble(workDir, artifactDir) + input.prompt : input.prompt
    const fds: number[] = []
    try {
      fds.push(openSync(join(ctx.runDir, EVENTS_FILE), 'w', 0o600))
      fds.push(openSync(join(ctx.runDir, STDERR_FILE), 'w', 0o600))
    } catch (e) {
      for (const fd of fds) closeSync(fd)
      return notSent('startup_failed', `could not create exec run files: ${errorText(e)}`, false)
    }
    try {
      const child = spawn(this.opts.bin, args, { cwd: workDir, env: execEnv(this.opts.codexHome, homeDir, process.env, artifactDir), detached: true, stdio: ['pipe', fds[0], fds[1]] })
      const started = await new Promise<{ ok: true } | { ok: false; detail: string }>(resolve => {
        child.once('spawn', () => resolve({ ok: true }))
        child.once('error', e => resolve({ ok: false, detail: errorText(e) }))
      })
      if (!started.ok || !child.pid) return notSent('startup_failed', `codex exec did not start: ${started.ok ? 'no pid' : started.detail}`, false)
      // Later child errors (e.g. a failed kill) must never become an uncaught exception in the router.
      child.on('error', e => this.opts.log?.(`codex exec ${ctx.executionAttemptId}: ${errorText(e)}`))
      const pid = child.pid
      const entry: LiveProcess = { exit: null }
      this.live.set(ctx.executionAttemptId, entry)
      child.once('exit', (code, sig) => { entry.exit = { exitCode: code, signal: sig, controlledShutdown: null } })
      const identity = await settledIdentity(pid)
      // Durable before anything else can fail: recovery finds the process even if the engine never stored the pid.
      writeFileSync(join(ctx.runDir, PID_FILE), JSON.stringify({ pid, identity }), { mode: 0o600 })
      child.stdin?.on('error', () => { /* codex closed stdin early; its exit status tells the story */ })
      child.stdin?.end(prompt)
      return { kind: 'accepted', handle: { ...handle, pid, pgid: pid, processStartIdentity: identity } }
    } finally {
      for (const fd of fds) closeSync(fd)
    }
  }

  async *observe(ctx: AttemptContext, handle: BackendHandle, signal: AbortSignal): AsyncIterable<BackendEvent> {
    const proc = processRef(ctx, handle)
    if (!proc.pid) { yield { type: 'lost', detail: 'no codex exec process was recorded for this attempt' }; return }
    const reader = new EventFileReader(join(ctx.runDir, EVENTS_FILE))
    const mapper = new CodexExecEventMapper()
    let announcedThread = false
    const drain = function* (final: boolean): Generator<BackendEvent> {
      for (const line of final ? reader.readRemaining() : reader.readLines()) {
        yield* mapper.map(line)
        if (!announcedThread && mapper.threadId) {
          announcedThread = true
          yield { type: 'handle', handle: { ...handle, pid: proc.pid, pgid: proc.pid, processStartIdentity: proc.identity, backendSessionId: mapper.threadId } }
        }
      }
    }
    while (!signal.aborted) {
      yield* drain(false)
      const exited = this.exited(ctx, proc)
      if (mapper.terminal || exited) {
        if (!exited) await waitFor(() => this.exited(ctx, proc), this.exitWaitMs)
        yield* drain(true)
        const ended = this.turnEnded(ctx, mapper)
        // The exit status is now recorded in turn.ended; later checks fall back to pid + start time.
        this.live.delete(ctx.executionAttemptId)
        yield ended
        return
      }
      await sleep(this.pollMs, signal)
    }
  }

  private exited(ctx: AttemptContext, proc: ProcessRef): boolean {
    const entry = this.live.get(ctx.executionAttemptId)
    if (entry) return entry.exit !== null
    return !isAlive(proc.pid, proc.identity)
  }

  private turnEnded(ctx: AttemptContext, mapper: CodexExecEventMapper): BackendEvent {
    const proc = this.live.get(ctx.executionAttemptId)?.exit ?? NO_PROCESS
    const rollout = mapper.threadId ? findRollout(this.opts.codexHome, mapper.threadId) : null
    const observations = { effectiveModel: rollout ? readEffectiveModel(rollout) : null, webSearchCount: mapper.webSearchCount }
    const completed = mapper.terminal?.kind === 'completed'
    const codexMessage = mapper.terminal?.kind === 'failed' ? mapper.terminal.detail : mapper.lastError
    const why = mapper.lastError ?? stderrTail(ctx.runDir)
    const stopReason = mapper.terminal?.kind === 'failed'
      ? mapper.terminal.detail
      : (completed ? 'completed' : `codex exec exited without a turn end (exit ${proc.exitCode ?? 'unknown'}${proc.signal ? `, ${proc.signal}` : ''}): ${why}`)
    return {
      type: 'turn.ended',
      outcome: completed ? 'completed' : 'failed',
      finalText: completed ? mapper.finalText : null,
      protocol: { backendFinished: mapper.terminal !== null, activeToolCount: mapper.activeToolCount, stopReason },
      process: proc,
      ...(completed ? {} : { failureCode: failureCodeOf(codexMessage) }),
      effects: this.effects(mapper),
      observations,
    }
  }

  /**
   * No tool ran: nothing can have changed. Read-only sandbox and no user tools: a run cannot write outside its
   * own scratch dirs. Otherwise (user MCP servers loaded, or a writable workspace with network) any tool call may
   * have had effects, so a failure after one is never treated as side-effect-free.
   */
  private effects(mapper: CodexExecEventMapper): 'none' | 'unknown' {
    if (mapper.toolCount === 0) return 'none'
    return this.opts.ignoreUserConfig && !this.opts.workspaceRoot ? 'none' : 'unknown'
  }

  async replyPermission(): Promise<'confirmed' | 'unknown'> {
    return 'unknown'
  }

  async interrupt(ctx: AttemptContext, handle: BackendHandle): Promise<void> {
    const proc = processRef(ctx, handle)
    signalOwnedGroup(proc.pid, proc.identity, 'SIGINT')
  }

  async release(ctx: AttemptContext, handle: BackendHandle, graceMs: number): Promise<ReleaseResult> {
    const proc = processRef(ctx, handle)
    const owned = () => ownsGroup(proc.pid, proc.identity)
    if (owned()) {
      signalOwnedGroup(proc.pid, proc.identity, 'SIGTERM')
      if (!(await waitFor(() => !owned(), graceMs))) {
        signalOwnedGroup(proc.pid, proc.identity, 'SIGKILL')
        if (!(await waitFor(() => !owned(), KILL_WAIT_MS))) {
          return { released: false, backgroundWorkSettled: false, detail: `codex exec process group ${proc.pid} survived SIGKILL` }
        }
      }
    }
    this.live.delete(ctx.executionAttemptId)
    return { released: true, backgroundWorkSettled: true, detail: this.cleanup(ctx, handle) }
  }

  /**
   * Removes the private scratch/HOME dirs in runDir and this thread's rollout; the event log in runDir is kept
   * for audit. Never touches the shared workspace: the artifact dir and other tasks' files stay.
   */
  private cleanup(ctx: AttemptContext, handle: BackendHandle): string {
    const notes: string[] = ['codex exec process stopped']
    for (const d of [WORK_DIR, HOME_DIR]) {
      try { rmSync(join(ctx.runDir, d), { recursive: true, force: true }) } catch (e) { notes.push(`${d} dir not removed: ${errorText(e)}`) }
    }
    const threadId = handle.backendSessionId ?? threadIdFromEvents(ctx.runDir)
    const rollout = threadId ? findRollout(this.opts.codexHome, threadId) : null
    if (rollout) {
      try { rmSync(rollout, { force: true }) } catch (e) { notes.push(`rollout not removed: ${errorText(e)}`) }
    }
    return notes.join('; ')
  }

  async locate(ctx: AttemptContext, handle: BackendHandle): Promise<LocateResult> {
    const proc = processRef(ctx, handle)
    if (!proc.pid) return 'absent'
    if (!this.exited(ctx, proc)) return 'running'
    const mapper = new CodexExecEventMapper()
    for (const line of new EventFileReader(join(ctx.runDir, EVENTS_FILE)).readRemaining()) mapper.map(line)
    return mapper.terminal ? 'ended' : 'missing'
  }
}

/** The handle's pid, or the pidfile written at spawn when the engine never stored one. */
function processRef(ctx: AttemptContext, handle: BackendHandle): ProcessRef {
  if (handle.pid) return { pid: handle.pid, identity: handle.processStartIdentity }
  return readPidFile(ctx.runDir)
}

function readPidFile(runDir: string): ProcessRef {
  try {
    const v = JSON.parse(readFileSync(join(runDir, PID_FILE), 'utf8')) as { pid?: unknown; identity?: unknown }
    const pid = typeof v.pid === 'number' && Number.isInteger(v.pid) && v.pid > 1 ? v.pid : null
    return { pid, identity: typeof v.identity === 'string' ? v.identity : null }
  } catch {
    return { pid: null, identity: null }
  }
}

/**
 * Incremental reader of a JSONL file that is still being written. Bytes are
 * buffered until a newline, so a multi-byte character split across reads is
 * never decoded half-way.
 */
class EventFileReader {
  private offset = 0
  private pending: Buffer = Buffer.alloc(0)

  constructor(private readonly path: string) {}

  /** Complete lines appended since the last call. */
  readLines(): string[] {
    this.pending = Buffer.concat([this.pending, this.readNew()])
    const lines: string[] = []
    let start = 0
    for (let i = this.pending.indexOf(0x0a); i >= 0; i = this.pending.indexOf(0x0a, start)) {
      lines.push(this.pending.subarray(start, i).toString('utf8'))
      start = i + 1
    }
    this.pending = this.pending.subarray(start)
    return lines
  }

  /** Complete lines plus a final unterminated line (use once the writer has exited). */
  readRemaining(): string[] {
    const lines = this.readLines()
    if (this.pending.length) {
      lines.push(this.pending.toString('utf8'))
      this.pending = Buffer.alloc(0)
    }
    return lines
  }

  private readNew(): Buffer {
    let fd: number
    try { fd = openSync(this.path, 'r') } catch { return Buffer.alloc(0) }
    try {
      const parts: Buffer[] = []
      const buf = Buffer.alloc(READ_CHUNK)
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, this.offset)
        if (n <= 0) break
        this.offset += n
        parts.push(Buffer.from(buf.subarray(0, n)))
      }
      return Buffer.concat(parts)
    } finally {
      closeSync(fd)
    }
  }
}

function threadIdFromEvents(runDir: string): string | null {
  const mapper = new CodexExecEventMapper()
  for (const line of new EventFileReader(join(runDir, EVENTS_FILE)).readRemaining()) {
    mapper.map(line)
    if (mapper.threadId) return mapper.threadId
  }
  return null
}

/** Last ≤1 KiB of stderr, read without loading the whole file. */
function stderrTail(runDir: string): string {
  const path = join(runDir, STDERR_FILE)
  let fd: number
  try { fd = openSync(path, 'r') } catch { return 'no stderr' }
  try {
    const size = statSync(path).size
    const len = Math.min(size, STDERR_TAIL_BYTES)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    const s = buf.toString('utf8').replace(/^�+/, '').trim()
    return s || 'no stderr'
  } catch {
    return 'no stderr'
  } finally {
    closeSync(fd)
  }
}

/** Router-injected instructions (English): where this task's files go. */
function artifactPreamble(workspaceRoot: string, artifactDir: string): string {
  return [
    `Working directory: ${workspaceRoot} (a workspace shared with other tasks; do not modify files outside your artifact directory).`,
    `Artifact directory for this task: ${artifactDir} (also in $ROUTER_TASK_ARTIFACT_DIR).`,
    'Save every file you download or produce for this task there; it is kept after the task ends. List the saved paths in your answer.',
    '', '',
  ].join('\n')
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const t = setTimeout(done, ms)
    function done() { clearTimeout(t); signal.removeEventListener('abort', done); resolve() }
    signal.addEventListener('abort', done, { once: true })
  })
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
