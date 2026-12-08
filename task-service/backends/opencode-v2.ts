/**
 * OpenCode 2.4.x task backend (`opencode` / `http_sse`), selected when
 * `agents.opencode.nativeV2` is true. The legacy OpenCodeTaskBackend speaks
 * the 1.x API (`/session`, `prompt_async`, `/session/status`), which 2.x does
 * not have.
 *
 * Owner = one OpenCode session per execution attempt, created with a
 * deterministic id (`POST /api/session {id}` returns an existing session
 * unchanged, so open() is retry-safe). Turn = one prompt with a deterministic
 * `msg_` id; `POST /prompt` is idempotent per id, so submit() may safely
 * re-send after a transport error.
 *
 * Stateless observation: every poll re-derives the turn from `/inbox`,
 * `/message` and `/permission` (no in-memory run), so observe/locate/release
 * work the same after a router restart. Text, tools, permissions and the end
 * all come from stored items: the turn ends at the `idle` item after our
 * input. Release is session-scoped: never stops `opencode serve`, keeps the
 * session for audit.
 */
import { createHash } from 'crypto'
import { openCodeAuthHeaders } from '../../adapters/opencode/auth'
import { parseModel } from '../../adapters/opencode/model'
import { textPartId, v2Request, V2ProtocolError } from '../../adapters/opencode/v2-coordinator'
import { explicitModel } from '../schema/primitives'
import type {
  AttemptContext, BackendCapabilities, BackendEvent, BackendHandle, LocateResult, NotSent, OpenResult,
  ReleaseResult, SubmitResult, TaskBackend, ToolProfile, TurnProcess,
} from './backend'
import { notSent } from './backend'
import { conformFinalText, outputSchemaInstruction } from './output-schema'

export interface OpenCodeV2TaskBackendOptions {
  baseUrl: string
  passwordEnv?: string
  requestTimeoutMs: number
  /** How long a capabilities() health probe stays valid. Default 10 s. */
  healthTtlMs?: number
  /** Observation poll interval. Default 1000 ms. */
  pollMs?: number
  /** Status poll interval while release waits for the session to settle. Default 200 ms. */
  releasePollMs?: number
  /** Consecutive failed polls before observe() reports `lost`. Default 120. */
  maxConsecutivePollFailures?: number
  /** A turn neither queued nor stored for this long (session idle) never reached OpenCode. Default 30 s. */
  absentTimeoutMs?: number
  /**
   * Permission rules for a `broker` task session. Default BROKER_RULES: every shell command and every file
   * change asks, so the MCP client decides.
   */
  brokerRules?: PermissionRule[]
  now?: () => number
  fetchImpl?: typeof fetch
}

export type PermissionRule = { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }
/** OpenCode 2.4.5 permission actions (observed): `shell` for commands, `edit` for both write and edit, `read`. */
export const BROKER_RULES: PermissionRule[] = [
  { action: 'shell', resource: '*', effect: 'ask' },
  { action: 'edit', resource: '*', effect: 'ask' },
]
/** `backend_policy` (no one to ask): read-only, like codex/exec. Commands and file changes are denied; reads and web search run. */
export const READ_ONLY_RULES: PermissionRule[] = [
  { action: 'shell', resource: '*', effect: 'deny' },
  { action: 'edit', resource: '*', effect: 'deny' },
]
const DEFAULT_HEALTH_TTL_MS = 10_000
// Small pages: tool outputs make items large, and each response is capped at 4 MiB.
const MAX_PAGES = 200
const PAGE = 20
const SUBMIT_ATTEMPTS = 3
/** OpenCode 2.4.x's built-in web search tool (one call = one search). */
const WEB_SEARCH_TOOL = 'websearch'
const NO_PROCESS: TurnProcess = { exitCode: null, signal: null, controlledShutdown: null }
const TRIGGERS: BackendCapabilities['fallback']['supportedFallbackTriggers'] = [
  { code: 'backend_unavailable', stage: 'before_delivery' },
  { code: 'startup_failed', stage: 'before_delivery' },
  { code: 'rate_limited', stage: 'before_delivery' },
  { code: 'provider_unavailable', stage: 'before_delivery' },
]

type Item = { id: string; type: string; [k: string]: any }
type Part = { type: string; [k: string]: any }
interface HealthCache { atMs: number; healthy: boolean; detail: string | null; webSearch: boolean }

/** What the stored items say about one turn. */
export interface TurnView {
  queued: boolean
  /** Our input was delivered (a stored user item with our id). */
  found: boolean
  /** Assistant items after our input, oldest first. */
  assistants: Item[]
  /** The `idle` item that ends our turn, when the turn is over. */
  end: Item | null
  /** Another client's user input was delivered after ours. */
  foreign: boolean
}

function digest(parts: string[]): string { return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 26) }
export function v2TaskSessionId(executionAttemptId: string): string { return `ses_${digest(['task', executionAttemptId])}` }
export function v2TaskTurnId(executionAttemptId: string, turnId: string): string { return `msg_${digest(['task', executionAttemptId, turnId])}` }

export class OpenCodeV2TaskBackend implements TaskBackend {
  readonly kind = 'opencode' as const
  readonly mode = 'http_sse' as const
  private health: HealthCache | null = null
  private readonly now: () => number

  constructor(private readonly o: OpenCodeV2TaskBackendOptions) {
    this.now = o.now ?? Date.now
  }

  private request(path: string, body?: unknown, signal?: AbortSignal): Promise<any> {
    return v2Request({ baseUrl: this.o.baseUrl, requestTimeoutMs: this.o.requestTimeoutMs, passwordEnv: this.o.passwordEnv }, path, body, signal, undefined, this.o.fetchImpl)
  }
  private session(id: string, suffix = ''): string { return `/api/session/${encodeURIComponent(id)}${suffix}` }

  async capabilities(): Promise<BackendCapabilities> {
    const fresh = this.health && this.now() - this.health.atMs < (this.o.healthTtlMs ?? DEFAULT_HEALTH_TTL_MS) ? this.health : await this.probe()
    return {
      kind: this.kind, mode: this.mode, available: fresh.healthy, availabilityReason: fresh.healthy ? null : (fresh.detail ?? 'unhealthy'),
      features: { isolatedSession: true, samePrimaryTurns: false, recoverAcceptedTurn: true, permissionReply: true, cancel: true, eventReplay: true },
      permissionModes: ['broker', 'backend_policy'],
      fallback: {
        orderedFallback: true, supportedFallbackTriggers: TRIGGERS,
        cleanFailureFallback: false, checkpointHandoff: false, sameOwnerResetRecovery: false, nativeGoal: false,
      },
      toolProfile: toolProfile(fresh.webSearch),
    }
  }

  async preflight(_ctx: AttemptContext): Promise<{ kind: 'ok' } | NotSent> {
    const h = await this.probe()
    return h.healthy ? { kind: 'ok' } : notSent('backend_unavailable', `OpenCode health check failed: ${h.detail ?? 'unhealthy'}`)
  }

  async open(ctx: AttemptContext, signal: AbortSignal): Promise<OpenResult> {
    let model: ReturnType<typeof parseModel>
    try { model = parseModel(explicitModel(ctx.candidate)) } catch (e) { return notSent('model_unavailable', errorText(e)) }
    const id = v2TaskSessionId(ctx.executionAttemptId)
    const directory = ctx.workdir.canonicalPath
    try {
      const created = await this.request('/api/session', {
        id, location: { directory },
        ...(model ? { model: { id: model.modelID, providerID: model.providerID } } : {}),
        permissions: ctx.permissionMode === 'broker' ? (this.o.brokerRules ?? BROKER_RULES) : READ_ONLY_RULES,
      }, signal)
      if (created?.data?.id !== id) return notSent('startup_failed', 'OpenCode returned a different session id')
      return { kind: 'opened', handle: { backendSessionId: id, backendTurnId: v2TaskTurnId(ctx.executionAttemptId, ctx.turnId), pid: null, pgid: null, processStartIdentity: null, extra: { directory } } }
    } catch (e) {
      // Nothing runs in an empty session; a session that may exist holds no input.
      return notSent(rejectionCode(e), `OpenCode session creation failed: ${errorText(e)}`)
    }
  }

  async submit(ctx: AttemptContext, handle: BackendHandle, input: { inputKind: 'text' | 'native_goal'; prompt: string }, signal: AbortSignal): Promise<SubmitResult> {
    if (input.inputKind === 'native_goal') return notSent('capability_unavailable', 'OpenCode has no native goal input', false)
    if (!handle.backendSessionId) return notSent('startup_failed', 'no OpenCode session recorded')
    // No native structured output: the schema rides in the prompt and the answer is checked when the turn ends.
    const text = ctx.outputSchema ? `${input.prompt}\n\n${outputSchemaInstruction(ctx.outputSchema)}` : input.prompt
    const body = { id: handle.backendTurnId, text, delivery: 'steer', resume: true }
    let last: unknown
    // Idempotent per id: a re-send after a lost acknowledgement returns the original item, never a second turn.
    for (let attempt = 0; attempt < SUBMIT_ATTEMPTS && !signal.aborted; attempt++) {
      try {
        const r = await this.request(this.session(handle.backendSessionId, '/prompt'), body, signal)
        if (r?.data?.id !== handle.backendTurnId) return { kind: 'unknown', detail: 'unrecognized prompt acknowledgement' }
        return { kind: 'accepted' }
      } catch (e) {
        last = e
        const status = e instanceof V2ProtocolError ? e.status : undefined
        const rejected = status !== undefined && status >= 400 && status < 500
        // Proof of not-sent is only a 4xx to the very first request: after an ambiguous attempt (transport
        // error, 5xx) the input may be stored, and a 2xx with an unreadable body may have been accepted.
        if (rejected && attempt === 0) return notSent(status === 429 ? 'rate_limited' : rejectionCode(e), errorText(e), true)
        if (rejected || (status !== undefined && status < 400)) break
      }
    }
    return { kind: 'unknown', detail: `prompt acknowledgement lost: ${errorText(last)}` }
  }

  async *observe(ctx: AttemptContext, handle: BackendHandle, signal: AbortSignal): AsyncIterable<BackendEvent> {
    const sessionId = handle.backendSessionId
    if (!sessionId) { yield { type: 'lost', detail: 'no OpenCode session recorded for this attempt' }; return }
    const state = new TurnState()
    let failures = 0, absentSince: number | null = null
    while (!signal.aborted) {
      let view: TurnView, permissions: any[], active: boolean
      try {
        view = await this.readTurn(sessionId, handle.backendTurnId, signal)
        permissions = view.end ? [] : await this.permissions(sessionId, signal)
        active = await this.isActive(sessionId, signal)
        failures = 0
      } catch (e) {
        if (signal.aborted) return
        if (e instanceof V2ProtocolError && e.status === 404) { yield { type: 'lost', detail: 'OpenCode session disappeared during the turn' }; return }
        if (++failures >= (this.o.maxConsecutivePollFailures ?? 120)) { yield { type: 'lost', detail: `OpenCode observation lost: ${errorText(e)}` }; return }
        await sleep(this.o.pollMs ?? 1000, signal)
        continue
      }
      if (!view.found && !view.queued && !active) {
        absentSince ??= this.now()
        if (this.now() - absentSince >= (this.o.absentTimeoutMs ?? 30_000)) { yield { type: 'lost', detail: 'the prompt is neither queued nor stored in the OpenCode session' }; return }
      } else absentSince = null
      for (const event of state.update(view, permissions)) yield event
      if (view.end) { yield state.ended(view, ctx.outputSchema); return }
      if (view.foreign) { yield { type: 'lost', detail: 'another client sent input to this task\'s OpenCode session' }; return }
      await sleep(this.o.pollMs ?? 1000, signal)
    }
  }

  async replyPermission(_ctx: AttemptContext, handle: BackendHandle, backendRequestId: string, decision: 'allow_once' | 'deny_once'): Promise<'confirmed' | 'unknown'> {
    if (!handle.backendSessionId) return 'unknown'
    try {
      await this.request(this.session(handle.backendSessionId, `/permission/${encodeURIComponent(backendRequestId)}/reply`), { decision: decision === 'allow_once' ? 'once' : 'reject' })
      return 'confirmed'
    } catch { return 'unknown' }
  }

  async interrupt(_ctx: AttemptContext, handle: BackendHandle): Promise<void> {
    if (handle.backendSessionId) await this.request(this.session(handle.backendSessionId, '/interrupt'), null)
  }

  async release(_ctx: AttemptContext, handle: BackendHandle, graceMs: number): Promise<ReleaseResult> {
    const sessionId = handle.backendSessionId
    if (!sessionId) return { released: true, backgroundWorkSettled: true, detail: 'no OpenCode session was created' }
    try {
      if (await this.isActive(sessionId)) {
        await this.request(this.session(sessionId, '/interrupt'), null)
        if (!await this.waitIdle(sessionId, graceMs)) return { released: false, backgroundWorkSettled: false, detail: `session ${sessionId} still running after ${graceMs} ms` }
      }
      let view = await this.readTurn(sessionId, handle.backendTurnId)
      if (view.queued) {
        // Acknowledged but not yet delivered: it could still start later. Withdraw our own input only.
        await this.deleteQueued(sessionId, handle.backendTurnId)
        view = await this.readTurn(sessionId, handle.backendTurnId)
        if (view.queued) return { released: false, backgroundWorkSettled: false, detail: `session ${sessionId} still holds the queued prompt` }
      }
      if (view.assistants.some(m => toolParts(m).some(p => isRunning(p)))) return { released: false, backgroundWorkSettled: false, detail: `session ${sessionId} idle but a tool part is still running` }
      return { released: true, backgroundWorkSettled: true, detail: `session ${sessionId} idle; no running tool (session kept)` }
    } catch (e) {
      if (e instanceof V2ProtocolError && e.status === 404) return { released: true, backgroundWorkSettled: true, detail: `session ${sessionId} no longer exists` }
      return { released: null, backgroundWorkSettled: null, detail: `could not verify session ${sessionId}: ${errorText(e)}` }
    }
  }

  async locate(_ctx: AttemptContext, handle: BackendHandle): Promise<LocateResult> {
    if (!handle.backendSessionId) return 'absent'
    try {
      const view = await this.readTurn(handle.backendSessionId, handle.backendTurnId)
      if (view.end) return 'ended'
      return view.found || view.queued ? 'running' : 'absent'
    } catch (e) {
      return e instanceof V2ProtocolError && e.status === 404 ? 'missing' : 'unreachable'
    }
  }

  /** Our input's place in the session: still queued, or delivered with the items after it. */
  async readTurn(sessionId: string, turnId: string, signal?: AbortSignal): Promise<TurnView> {
    const inbox = await this.request(this.session(sessionId, '/inbox'), undefined, signal)
    if (!Array.isArray(inbox?.data)) throw new V2ProtocolError('v2 inbox contract changed')
    const queued = inbox.data.some((i: Item) => i.id === turnId)
    const newestFirst: Item[] = []
    let cursor: string | undefined, found = false
    for (let page = 0; page < MAX_PAGES && !found; page++) {
      // The cursor carries the order; 2.4.5 rejects `order` together with `cursor`.
      const r = await this.request(this.session(sessionId, `/message?limit=${PAGE}&${cursor ? `cursor=${encodeURIComponent(cursor)}` : 'order=desc'}`), undefined, signal)
      if (!Array.isArray(r?.data)) throw new V2ProtocolError('v2 message contract changed')
      for (const item of r.data as Item[]) { if (item.type === 'user' && item.id === turnId) { found = true; break } newestFirst.push(item) }
      cursor = r.cursor?.next ?? undefined
      if (!cursor || !r.data.length) break
    }
    if (!found) return { queued, found: false, assistants: [], end: null, foreign: false }
    const after = newestFirst.reverse()
    const nextUser = after.findIndex(i => i.type === 'user')
    const ours = nextUser < 0 ? after : after.slice(0, nextUser)
    const turnItems = ours.filter(i => i.type === 'assistant' || i.type === 'idle')
    const last = turnItems.at(-1)
    return { queued, found: true, assistants: turnItems.filter(i => i.type === 'assistant'), end: last?.type === 'idle' ? last : null, foreign: nextUser >= 0 }
  }

  private async deleteQueued(sessionId: string, inboxId: string): Promise<void> {
    const res = await (this.o.fetchImpl ?? fetch)(new URL(this.session(sessionId, `/inbox/${encodeURIComponent(inboxId)}`), this.o.baseUrl),
      { method: 'DELETE', headers: openCodeAuthHeaders(this.o.passwordEnv), signal: AbortSignal.timeout(this.o.requestTimeoutMs) })
    void res.body?.cancel().catch(() => {})
    if (!res.ok && res.status !== 404) throw new V2ProtocolError(`OpenCode v2 HTTP ${res.status} (DELETE inbox)`, res.status)
  }

  private async permissions(sessionId: string, signal?: AbortSignal): Promise<any[]> {
    const r = await this.request(this.session(sessionId, '/permission'), undefined, signal)
    if (!Array.isArray(r?.data)) throw new V2ProtocolError('v2 permission contract changed')
    return r.data
  }

  private async isActive(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    const r = await this.request('/api/session/active', undefined, signal)
    if (!r || typeof r.data !== 'object' || r.data === null) throw new V2ProtocolError('v2 active-session contract changed')
    return !!r.data[sessionId]
  }

  private async waitIdle(sessionId: string, graceMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, graceMs)
    for (;;) {
      if (!await this.isActive(sessionId)) return true
      if (Date.now() >= deadline) return false
      await new Promise(r => setTimeout(r, Math.min(this.o.releasePollMs ?? 200, Math.max(1, deadline - Date.now()))))
    }
  }

  private async probe(): Promise<HealthCache> {
    try {
      const info = await this.request('/api/info')
      const healthy = !!info && typeof info === 'object' && !Array.isArray(info)
      this.health = { atMs: this.now(), healthy, detail: healthy ? null : '/api/info did not return a JSON object', webSearch: healthy && await this.hasSearchProvider() }
    } catch (e) {
      this.health = { atMs: this.now(), healthy: false, detail: errorText(e), webSearch: false }
    }
    return this.health
  }

  /** Without a registered provider the `websearch` tool exists but every call is cancelled. */
  private async hasSearchProvider(): Promise<boolean> {
    try {
      const r = await this.request('/api/websearch/provider')
      return Array.isArray(r?.data) && r.data.length > 0
    } catch { return false }
  }
}

/** Per-observation dedupe of text/tool/permission events derived from stored items. */
class TurnState {
  private delivered = false
  private readonly texts = new Map<string, string>()
  private readonly tools = new Map<string, 'started' | 'completed' | 'failed'>()
  private readonly asked = new Set<string>()

  update(view: TurnView, permissions: any[]): BackendEvent[] {
    const out: BackendEvent[] = []
    if (view.found && !this.delivered) { this.delivered = true; out.push({ type: 'delivery', status: 'accepted' }) }
    for (const message of view.assistants) {
      textParts(message).forEach((p, ordinal) => {
        const streamId = `${message.id}:${textPartId(ordinal)}`, text = String(p.text ?? '')
        if (text && this.texts.get(streamId) !== text) { this.texts.set(streamId, text); out.push({ type: 'text', streamId, text, mode: 'snapshot' }) }
      })
      for (const part of toolParts(message)) {
        const status = isRunning(part) ? 'started' : part.state?.status === 'completed' ? 'completed' : part.state?.status === 'error' ? 'failed' : null
        if (!status || this.tools.get(part.id) === status) continue
        if (status !== 'started' && !this.tools.has(part.id)) out.push({ type: 'tool', toolCallId: part.id, name: String(part.name ?? 'tool'), status: 'started' })
        this.tools.set(part.id, status)
        out.push({ type: 'tool', toolCallId: part.id, name: String(part.name ?? 'tool'), status, ...(status === 'failed' && part.state?.error?.message ? { detail: String(part.state.error.message) } : {}) })
      }
    }
    const open = new Set<string>()
    for (const p of permissions) {
      open.add(p.id)
      if (this.asked.has(p.id)) continue
      this.asked.add(p.id)
      const resources = Array.isArray(p.resources) ? p.resources.join(', ') : ''
      out.push({ type: 'permission.requested', backendRequestId: p.id, toolCallId: p.source?.id ?? null, toolName: String(p.action ?? 'tool'), description: resources ? `${p.action}: ${resources}` : String(p.action ?? 'tool') })
    }
    // Answered (by us or anyone), withdrawn, or the turn ended: no longer pending on the server.
    for (const id of [...this.asked]) if (!open.has(id)) { this.asked.delete(id); out.push({ type: 'permission.cleared', backendRequestId: id }) }
    return out
  }

  ended(view: TurnView, outputSchema: Record<string, unknown> | null = null): BackendEvent {
    const end = view.end!
    let outcome: 'completed' | 'cancelled' | 'failed' = end.outcome === 'succeeded' ? 'completed' : end.outcome === 'interrupted' ? 'cancelled' : 'failed'
    const lastWithText = [...view.assistants].reverse().find(m => textParts(m).some(p => p.text))
    let finalText = outcome === 'completed' && lastWithText ? textParts(lastWithText).map(p => String(p.text ?? '')).join('') : null
    let stopReason = end.error?.message ? String(end.error.message) : String(end.outcome)
    if (outcome === 'completed' && outputSchema) {
      const conformed = conformFinalText(finalText, outputSchema)
      if (conformed.ok) finalText = conformed.text
      else { outcome = 'failed'; stopReason = `${conformed.detail}; answer began: ${JSON.stringify((finalText ?? '').slice(0, 300))}`; finalText = null }
    }
    const model = [...view.assistants].reverse().find(m => m.model?.id)?.model
    const tools = view.assistants.flatMap(toolParts)
    return {
      type: 'turn.ended', outcome, finalText,
      protocol: { backendFinished: true, activeToolCount: tools.filter(isRunning).length, stopReason },
      process: NO_PROCESS,
      ...(outcome === 'failed' ? { failureCode: 'execution_failed' as const } : {}),
      effects: outcome === 'completed' && !tools.length ? 'none' : 'unknown',
      observations: {
        effectiveModel: model ? `${model.providerID}/${model.id}` : null,
        // Searches that returned results; cancelled or failed calls retrieved nothing.
        webSearchCount: tools.filter(p => p.name === WEB_SEARCH_TOOL && p.state?.status === 'completed').length,
      },
    }
  }
}

function toolProfile(webSearch: boolean): ToolProfile {
  // No OS sandbox, but session rules: backend_policy denies every command and file change (READ_ONLY_RULES);
  // broker asks the MCP client before each one.
  return { webSearch, sandbox: 'read-only', hostUserTools: true, outputSchema: true, reportsEffectiveModel: true }
}

function textParts(message: Item): Part[] { return (message.content ?? []).filter((p: Part) => p?.type === 'text') }
function toolParts(message: Item): Part[] { return (message.content ?? []).filter((p: Part) => p?.type === 'tool') }
function isRunning(part: Part): boolean { return part.state?.status === 'running' || part.state?.status === 'streaming' }

function rejectionCode(e: unknown): 'authentication_invalid' | 'rate_limited' | 'backend_unavailable' | 'startup_failed' {
  if (e instanceof V2ProtocolError) {
    if (e.status === 401 || e.status === 403) return 'authentication_invalid'
    if (e.status === 429) return 'rate_limited'
    if (e.status === undefined || e.status >= 500 || /non-JSON/.test(e.message)) return 'backend_unavailable'
  }
  return e instanceof V2ProtocolError ? 'startup_failed' : 'backend_unavailable'
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

function errorText(e: unknown): string { return e instanceof Error ? e.message : String(e) }
