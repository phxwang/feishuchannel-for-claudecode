/** Opt-in native v2 (OpenCode 2.4.x `/api/session/*`): admission and step ownership, never legacy parentID.
 * One coordinator per endpoint + canonical directory + session. No abort/resubmit fallback.
 *
 * Protocol facts this relies on (verified against `opencode serve` 2.4.5; see docs/opencode-native-v2.md):
 * - `POST /prompt {id, text, delivery}` is idempotent per `id`: a retry returns the original inbox item.
 * - `GET /inbox` lists inputs not yet delivered to the agent; delivered user inputs move to `GET /message`
 *   with the same id, followed by the turn's `assistant` items and a terminal `idle {outcome}` item.
 * - `GET /api/event` is the global live stream (volatile: missed while disconnected). Session events carry
 *   `data.sessionID` and a per-session `durable.seq`. It is used for live progress and ownership only;
 *   completion, ownership and final text are always re-derived from `/inbox` + `/message`.
 * - There is no replayable per-session history: `/api/session/{id}/history` and `/event` do not exist, and
 *   the experimental `/log` returns only its `log.synced` marker. */
import { createHash } from 'crypto'
import { realpathSync } from 'fs'
import { resolve } from 'path'
import type { AgentEvent } from '../agent-adapter'
import { openCodeAuthHeaders } from './auth'
import type { TextPartSnapshot } from './presentation'
import { SSEBuffer } from './sse'

export type Delivery = 'steer' | 'queue'
export interface ModelSelection { model?: { id: string; providerID: string }; variant?: string }
type V2Event = { type: string; durable?: { seq: number }; data: Record<string, any> }
type Item = { id: string; type: string; [k: string]: any }
type Group = { id: string; source: string; inputs: Set<string>; consumed: Set<string>; messages: Set<string>; texts: Map<string, TextPartSnapshot>; taskId: string; started: number; lastProgress: number; failed?: string }
export interface V2Callbacks {
  started(groupId: string): void
  event(groupId: string, event: AgentEvent): void
  settled(groupId: string, texts: TextPartSnapshot[], outcome: { reason?: string; detail?: string }): Promise<void>
}
export interface V2Config {
  baseUrl: string; directory: string; sessionId: string; requestTimeoutMs: number; idleTimeoutMs: number; hardCapMs: number
  passwordEnv?: string; pollMs?: number; onWarn?: (message: string) => void
  /** `/message` page size (default 100); smaller only to exercise paging. */
  pageSize?: number
}
export class V2ProtocolError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

const MAX_PAGES = 20
const PAGE = 100
const STREAM_CONNECT_WAIT_MS = 2000
const STREAM_RETRY_MS = 1000
const MAX_TRACKED = 4096
const UNOWNED_RETRY_MS = 5000

export function nativeInputId(sessionId: string, sourceMessageId: string): string {
  return 'msg_' + createHash('sha256').update(JSON.stringify([sessionId, sourceMessageId])).digest('hex').slice(0, 26)
}
export function coordinatorKey(endpoint: string, directory: string, sessionId: string): string {
  let canonical: string
  try { canonical = realpathSync(directory) } catch { canonical = resolve(directory) }
  return JSON.stringify([new URL(endpoint).origin + new URL(endpoint).pathname.replace(/\/$/, ''), canonical, sessionId])
}
/** Text part key shared by live `session.text.ended` (its `ordinal`) and stored assistant content (index among text parts). */
export function textPartId(ordinal: number): string { return `text:${ordinal}` }

/** Bounded HTTP including body download. `body === undefined` is a GET, `null` a POST without a body.
 * Mutating requests are NEVER automatically retried. */
export async function v2Request(config: Pick<V2Config, 'baseUrl' | 'requestTimeoutMs' | 'passwordEnv'>, path: string,
  body?: unknown, signal?: AbortSignal, timeoutMs = config.requestTimeoutMs, fetchImpl: typeof fetch = fetch): Promise<any> {
  const controller = new AbortController(), cancel = () => controller.abort()
  if (signal?.aborted) controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(cancel, timeoutMs)
  try {
    const response = await fetchImpl(new URL(path, config.baseUrl), { method: body === undefined ? 'GET' : 'POST',
      headers: { ...(body == null ? {} : { 'content-type': 'application/json' }), ...openCodeAuthHeaders(config.passwordEnv) },
      body: body == null ? undefined : JSON.stringify(body), signal: controller.signal })
    if (!response.ok) { void response.body?.cancel().catch(() => {}); throw new V2ProtocolError(`OpenCode v2 HTTP ${response.status} (${path})`, response.status) }
    const reader = response.body?.getReader(); let bytes = 0, text = ''; const decoder = new TextDecoder()
    if (reader) try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break
        bytes += value.byteLength
        if (bytes > 4 * 1024 * 1024) { await reader.cancel(); throw new V2ProtocolError('OpenCode v2 response exceeds 4 MiB budget') }
        text += decoder.decode(value, { stream: true })
      }
      text += decoder.decode()
    } finally { reader.releaseLock() }
    if (!text) return null
    try { return JSON.parse(text) } catch { throw new V2ProtocolError(`OpenCode v2 returned non-JSON (${path}); is this an OpenCode 2.4.x server?`, response.status) }
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel) }
}

export class V2SessionCoordinator {
  private groups = new Map<string, Group>()
  private inputs = new Map<string, { group: Group; payload: string; error?: string; result: Promise<{ groupId: string; joined: boolean; status: 'admitted' | 'outcome_unknown' }> }>()
  private current?: Group
  private active?: Group
  private init?: Promise<void>
  private serial: Promise<unknown> = Promise.resolve()
  private observing?: Promise<void>
  private run?: AbortController
  private connected?: Promise<void>
  private wake?: () => void
  private lastSeq = 0
  private permissionGroups = new Map<string, Group>()
  private lastError?: string
  private suspended = false
  private resolvedPermissions = new Set<string>()
  private toolNames = new Map<string, string>()
  /** Unowned permission id → when ownership was last re-derived for it (bounded retry, not every poll). */
  private unownedPermissions = new Map<string, number>()
  private inboxTypes = new Map<string, string>()
  constructor(private config: V2Config, private callbacks: V2Callbacks, private fetchImpl: typeof fetch = fetch) {}
  /** After `/stop` or foreign input this coordinator refuses new input for good; the router binds a fresh session. */
  get isSuspended(): boolean { return this.suspended }
  private path(suffix = '') { return `/api/session/${encodeURIComponent(this.config.sessionId)}${suffix}` }
  private request(path: string, body?: unknown, signal?: AbortSignal, timeout?: number) {
    return v2Request(this.config, path, body, signal, timeout, this.fetchImpl)
  }
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serial.then(fn); this.serial = next.catch(() => {}); return next
  }
  /** Idle proof: sessions absent from `/api/session/active` are not running. Fails closed if the probe errors. */
  private async sessionActive(signal?: AbortSignal): Promise<boolean> {
    const active = await this.request('/api/session/active', undefined, signal)
    if (!active || typeof active.data !== 'object' || active.data === null) throw new V2ProtocolError('会话活跃状态探针不可用')
    return !!active.data[this.config.sessionId]
  }

  private async probeIdle(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, timeoutMs)
    for (;;) {
      if (signal?.aborted) return false
      if (!await this.sessionActive(signal)) return true
      if (Date.now() >= deadline) return false
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }

  private async inbox(signal?: AbortSignal): Promise<Item[]> {
    const inbox = await this.request(this.path('/inbox'), undefined, signal)
    if (!Array.isArray(inbox?.data)) throw new V2ProtocolError('v2 inbox contract missing')
    return inbox.data
  }

  /**
   * Applies a per-chat model/variant just before a fresh turn starts. The
   * model is preserved unless one is explicitly configured; only the variant
   * is changed when the group asks for a different thinking effort.
   */
  private async ensureSelection(selection?: ModelSelection) {
    const wanted = selection?.model
    const variant = selection?.variant?.trim() || undefined
    if (!wanted && !variant) return
    const info = await this.request(this.path(''))
    const current = info?.data?.model
    const model = wanted ?? (current?.id && current?.providerID
      ? { id: String(current.id), providerID: String(current.providerID) } : undefined)
    if (!model) throw new V2ProtocolError('会话未配置模型；请在 agents.yaml 的 projects.*.opencode.model 设置 providerID/modelID')
    if (current?.id === model.id && current?.providerID === model.providerID && (!variant || current?.variant === variant)) return
    await this.request(this.path('/model'), { model: { ...model, ...(variant ? { variant } : {}) } })
  }

  private async initialize() {
    // Restart recovery is intentionally not inferred. A reused v2 session must be idle with nothing queued.
    if (!await this.probeIdle(Math.min(this.config.requestTimeoutMs, 1000))) throw new V2ProtocolError('会话仍在执行；拒绝自动唤醒')
    if ((await this.inbox()).length) throw new V2ProtocolError('会话含未消费输入；拒绝自动唤醒，请先在 OpenCode 核验')
  }
  submit(source: string, messageId: string, text: string, delivery: Delivery = 'steer', selection?: ModelSelection) {
    return this.lock(async () => {
      if (this.suspended) throw new V2ProtocolError('会话已停止或归属异常，待处理输入未删除；需在 OpenCode 核验后重新绑定独立会话')
      const id = nativeInputId(this.config.sessionId, messageId)
      const payload = JSON.stringify({ id, text, delivery, resume: true })
      const previous = this.inputs.get(id)
      if (previous) {
        if (previous.error) throw new V2ProtocolError(previous.error)
        if (previous.payload !== payload || previous.group.source !== source) throw new V2ProtocolError('Conflicting duplicate input')
        return previous.result
      }
      this.init ??= this.initialize(); await this.init
      // Resolve idle-vs-insertion at the same serialization boundary as admission.
      if (this.groups.size) await this.settleIdle()
      // Never mutate model/variant mid-execution; only when starting a fresh group.
      if (!this.groups.size) await this.ensureSelection(selection)
      this.evictClosedInputs()
      if (this.inputs.size >= MAX_TRACKED) throw new V2ProtocolError('Session input ledger full; rotate to a new session')
      if (this.groups.size >= 32) throw new V2ProtocolError('Too many queued execution groups')
      if ([...this.groups.values()].some(group => group.source !== source)) throw new V2ProtocolError('Session belongs to another chat; insertion refused')
      const joined = delivery === 'steer' && !!this.active
      const group: Group = joined ? this.active! : { id, source, inputs: new Set(), consumed: new Set(), messages: new Set(), texts: new Map(), taskId: id, started: Date.now(), lastProgress: Date.now() }
      if (!joined) { this.groups.set(group.id, group); this.callbacks.started(group.id) }
      group.inputs.add(id)
      if (delivery === 'steer') this.active = group
      // Record before awaiting admission. Delivery can beat the HTTP response.
      let resolveResult!: (value: { groupId: string; joined: boolean; status: 'admitted' | 'outcome_unknown' }) => void
      const result = new Promise<{ groupId: string; joined: boolean; status: 'admitted' | 'outcome_unknown' }>(resolve => { resolveResult = resolve })
      this.inputs.set(id, { group, payload, result })
      // The live stream has no replay: be subscribed before the input can start running.
      await this.ensureObserver()
      let status: 'admitted' | 'outcome_unknown' = 'admitted'
      try {
        const response = await this.request(this.path('/prompt'), JSON.parse(payload))
        if (response?.data?.id !== id || response.data.sessionID !== this.config.sessionId) throw new Error('Unrecognized admission receipt')
      } catch (error) {
        if (error instanceof V2ProtocolError && [400, 401, 403, 404, 409, 422, 429].includes(error.status ?? 0)) {
          this.inputs.get(id)!.error = error.message
          group.inputs.delete(id)
          if (!group.inputs.size) {
            this.groups.delete(group.id)
            if (this.active === group) this.active = undefined
            if (this.current === group) this.current = undefined
            void this.callbacks.settled(group.id, [], { reason: error.message })
          }
          resolveResult({ groupId: group.id, joined, status: 'outcome_unknown' })
          throw error
        }
        // May be admitted: observe this same ID. A resend with the same id would be safe, but we never resend.
        status = 'outcome_unknown'
      }
      if (!this.groups.has(group.id)) status = 'outcome_unknown'
      resolveResult({ groupId: group.id, joined, status })
      return result
    })
  }
  /** Starts the observer (once) and resolves when the live stream is subscribed, or after a bounded wait. */
  private async ensureObserver(): Promise<void> {
    // An observer whose run was aborted (all groups had closed) is winding down: let it finish, then
    // subscribe afresh, so the input is never posted before the new stream is listening.
    if (this.observing && this.run?.signal.aborted) await this.observing
    if (!this.observing && !this.suspended) {
      const controller = new AbortController(); this.run = controller
      let ready!: () => void
      this.connected = new Promise<void>(resolve => { ready = resolve })
      this.observing = this.observe(controller.signal, ready).catch(() => { this.config.onWarn?.('opencode v2 observer stopped unexpectedly') }).finally(() => {
        controller.abort(); this.observing = undefined; ready()
        if (this.groups.size) void this.ensureObserver()
      })
    }
    const connected = this.connected ?? Promise.resolve()
    return Promise.race([connected, new Promise<void>(resolve => setTimeout(resolve, Math.min(STREAM_CONNECT_WAIT_MS, this.config.requestTimeoutMs)))])
  }
  /** One reader, reconnecting; no ownership HTTP or Feishu await in the SSE pump. Gaps are covered by `/message`. */
  private async stream(signal: AbortSignal, ready: () => void) {
    while (!signal.aborted) {
      try {
        const response = await this.fetchImpl(new URL('/api/event', this.config.baseUrl),
          { signal, headers: openCodeAuthHeaders(this.config.passwordEnv) })
        if (response.ok && response.body) {
          const reader = response.body.getReader(), decoder = new TextDecoder(), buffer = new SSEBuffer()
          try {
            while (!signal.aborted) {
              const { done, value } = await reader.read(); if (done) break
              for (let item of buffer.push(decoder.decode(value, { stream: true }))) {
                if (typeof item === 'string') { try { item = JSON.parse(item) } catch { continue } }
                const event = item as V2Event
                if (event?.type === 'server.connected') { ready(); continue }
                if (event?.data?.sessionID !== this.config.sessionId) continue
                const seq = event.durable?.seq
                if (typeof seq === 'number') { if (seq <= this.lastSeq) continue; this.lastSeq = seq }
                this.consume(event)
              }
            }
          } finally { void reader.cancel().catch(() => {}) }
        } else { void response.body?.cancel().catch(() => {}); this.lastError = `进度连接 HTTP ${response.status}` }
      } catch { /* reconnect below; completion never depends on the stream */ }
      ready()
      if (!signal.aborted) await this.sleep(STREAM_RETRY_MS, signal, false)
    }
  }
  private externalInput() {
    // External client injected input: never broadcast its work into this chat.
    this.suspended = true
    for (const group of this.groups.values()) group.failed = 'external_input_detected'
    this.current = undefined
  }
  private consume(event: V2Event) {
    const data = event.data
    if (event.type === 'session.inbox.enqueued') {
      if (this.inboxTypes.size >= MAX_TRACKED) this.inboxTypes.clear()
      if (typeof data.item?.type === 'string') this.inboxTypes.set(data.inboxID, data.item.type)
      return
    }
    if (event.type === 'session.inbox.delivered') {
      const input = this.inputs.get(data.inboxID)
      if (!input) {
        // Synthetic/compaction items are the agent's own; only a foreign *user* input means another client.
        if (this.inboxTypes.get(data.inboxID) === 'user') this.externalInput()
        return
      }
      this.current = input.group; this.current.consumed.add(data.inboxID); this.current.lastProgress = Date.now(); this.active = this.current
      return
    }
    if (event.type.startsWith('session.execution.')) { this.wake?.(); return }
    if (event.type === 'session.step.started' && this.current && !this.current.failed) {
      if (this.current.messages.size >= MAX_TRACKED) { this.current.failed = 'step_ownership_budget_exceeded'; this.suspended = true }
      else this.current.messages.add(data.assistantMessageID)
    }
    if (event.type === 'session.tool.input.started') {
      if (this.toolNames.size >= MAX_TRACKED) this.toolNames.clear()
      this.toolNames.set(data.id, String(data.name ?? 'tool'))
    }
    const group = [...this.groups.values()].find(g => g.messages.has(data.assistantMessageID))
    if (!group || group.failed) return
    group.lastProgress = Date.now()
    const identity = { taskId: group.taskId, messageId: data.assistantMessageID, partId: data.id, callId: data.id }
    const toolName = this.toolNames.get(data.id) ?? 'tool'
    if (event.type === 'session.tool.called') this.callbacks.event(group.id, { ...identity, type: 'tool.started', toolName })
    if (event.type === 'session.tool.success') this.callbacks.event(group.id, { ...identity, type: 'tool.completed', toolName })
    if (event.type === 'session.tool.failed') this.callbacks.event(group.id, { ...identity, type: 'tool.failed', toolName, error: 'tool failed' })
    if (event.type === 'session.text.ended') {
      const snapshot = { messageId: data.assistantMessageID, partId: textPartId(Number(data.ordinal ?? 0)), text: String(data.text ?? '') }
      if (group.texts.size < 256 && [...group.texts.values()].reduce((bytes, p) => bytes + p.text.length * 2, 0) + snapshot.text.length * 2 <= 512 * 1024) group.texts.set(JSON.stringify([snapshot.messageId, snapshot.partId]), snapshot)
      this.callbacks.event(group.id, { type: 'text.snapshot', taskId: group.taskId, ...snapshot })
    }
  }
  /**
   * The session's items in order, oldest first, from the earliest item any open group needs.
   * Pages newest-first so a long session costs only its tail.
   */
  private async projections(targets: Set<string>, signal?: AbortSignal): Promise<Item[]> {
    const items: Item[] = []; let cursor: string | undefined
    const missing = new Set(targets)
    const size = this.config.pageSize ?? PAGE
    for (let page = 0; page < MAX_PAGES; page++) {
      // The cursor carries the order (2.4.5 answers 400 "Cursor cannot be combined with order").
      const query = `limit=${size}&${cursor ? `cursor=${encodeURIComponent(cursor)}` : 'order=desc'}`
      const result = await this.request(this.path(`/message?${query}`), undefined, signal)
      if (!Array.isArray(result?.data)) throw new V2ProtocolError('v2 message contract changed')
      for (const item of result.data as Item[]) { items.push(item); missing.delete(item.id) }
      cursor = result.cursor?.next ?? undefined
      // The last full page may still carry a `next`; the end is an empty page.
      if (!cursor || !result.data.length || !missing.size) break
    }
    // A target still missing was never admitted (or is older than the budget): its group stays open until
    // its own timeout; the others are judged on what was read.
    return items.reverse()
  }
  /** Authoritative ownership: each delivered input owns the assistant/idle items up to the next user input. */
  /**
   * Authoritative ownership: each delivered input owns the assistant/idle items up to the next user input.
   * `ended` is true only when an `idle` item follows the group's latest input and latest assistant step, so
   * an earlier execution's `idle` can never close a group whose later (steered/queued) input is still running.
   */
  private assignOwnership(items: Item[]): Map<Group, { items: Item[]; ended: boolean }> {
    const owned = new Map<Group, { items: Item[]; ended: boolean }>()
    let owner: Group | undefined, started = false
    for (const item of items) {
      if (item.type === 'user') {
        const input = this.inputs.get(item.id)
        if (input) {
          owner = input.group; started = true; owner.consumed.add(item.id)
          const state = owned.get(owner) ?? { items: [], ended: false }
          owned.set(owner, { ...state, ended: false })
          continue
        }
        if (started) { this.externalInput(); owner = undefined }
        continue
      }
      if (!owner || (item.type !== 'assistant' && item.type !== 'idle')) continue
      if (item.type === 'assistant' && owner.messages.size < MAX_TRACKED) owner.messages.add(item.id)
      const state = owned.get(owner)!
      owned.set(owner, { items: [...state.items, item], ended: item.type === 'idle' })
    }
    return owned
  }
  private finalTexts(group: Group, items: Item[]): TextPartSnapshot[] {
    if (group.failed === 'external_input_detected') return []
    return items.filter(i => i.type === 'assistant').flatMap(message => (message.content ?? [])
      .filter((p: any) => p.type === 'text')
      .map((p: any, ordinal: number) => ({ messageId: message.id, partId: textPartId(ordinal), text: String(p.text ?? '') })))
  }
  private emitAttachments(group: Group, items: Item[]) {
    for (const message of items) for (const part of message.type === 'assistant' ? message.content ?? [] : []) {
      if (part.type !== 'tool' || part.state?.status !== 'completed') continue
      for (const file of part.state.content ?? []) if (file?.type === 'file' && typeof file.uri === 'string' && file.uri.startsWith('data:')) {
        this.callbacks.event(group.id, { type: 'attachment.completed', taskId: group.taskId, mime: file.mime, dataUrl: file.uri, filename: file.name ?? undefined })
      }
    }
  }
  private async settleIdle(signal?: AbortSignal) {
    if (!this.groups.size || !await this.probeIdle(Math.min(250, this.config.requestTimeoutMs), signal)) return
    const queued = new Set((await this.inbox(signal)).map(item => item.id))
    const targets = new Set([...this.groups.values()].flatMap(g => [...g.inputs].filter(id => !queued.has(id))))
    if (!targets.size) return
    const owned = this.assignOwnership(await this.projections(targets, signal))
    for (const group of [...this.groups.values()]) {
      const state = owned.get(group) ?? { items: [], ended: false }
      const items = state.items
      if (!group.failed) {
        if ([...group.inputs].some(id => queued.has(id) || !group.consumed.has(id))) continue
        if (!state.ended) continue
      }
      const end = items.at(-1)
      const reason = group.failed ?? (end?.type === 'idle' && end.outcome !== 'succeeded' ? `execution_${end.outcome}` : undefined)
      const detail = end?.type === 'idle' && end.error?.message ? String(end.error.message) : undefined
      this.emitAttachments(group, items)
      this.close(group, this.finalTexts(group, items), { reason, detail })
    }
  }
  private checkTimeouts() {
    const now = Date.now()
    for (const group of [...this.groups.values()]) {
      if (now - group.started >= this.config.hardCapMs || now - group.lastProgress >= this.config.idleTimeoutMs) {
        // Provider stop is explicitly unconfirmed; do not claim cancellation.
        this.close(group, [...group.texts.values()], { reason: 'task_timeout', detail: `无进展上限 ${this.config.idleTimeoutMs / 1000}秒；总上限 ${this.config.hardCapMs / 1000}秒${this.lastError ? `；${this.lastError}` : ''}；远端可能仍在运行` })
      }
    }
    if (!this.groups.size) this.run?.abort()
  }
  private async surfacePermissions(signal: AbortSignal) {
    const requests = await this.request(this.path('/permission'), undefined, signal)
    if (!Array.isArray(requests?.data)) throw new V2ProtocolError('v2 permission contract changed')
    const fresh = (requests.data as any[]).filter(p => !this.permissionGroups.has(p.id) && !this.resolvedPermissions.has(p.id))
    if (!fresh.length) return
    const ownerOf = (p: any) => [...this.groups.values()].find(g => !g.failed && g.messages.has(p.source?.messageID))
    // Live step events may have been missed (no replay): learn ownership from the stored items, then retry.
    // At most every UNOWNED_RETRY_MS per request (a foreign request may stay pending for long), never every poll.
    const now = Date.now()
    const unowned = fresh.filter(p => !ownerOf(p) && now - (this.unownedPermissions.get(p.id) ?? 0) >= UNOWNED_RETRY_MS)
    if (unowned.length) {
      if (this.unownedPermissions.size >= MAX_TRACKED) this.unownedPermissions.clear()
      for (const p of unowned) this.unownedPermissions.set(p.id, now)
      const targets = new Set([...this.groups.values()].flatMap(g => [...g.inputs]))
      this.assignOwnership(await this.projections(targets, signal))
    }
    for (const permission of fresh) {
      // Permission source must identify an owned assistant step, never session-only guessing.
      const group = ownerOf(permission); if (!group) continue
      this.permissionGroups.set(permission.id, group)
      group.lastProgress = Date.now()
      this.callbacks.event(group.id, { type: 'permission.requested', taskId: group.taskId, requestId: permission.id,
        toolName: permission.action ?? 'tool', description: 'OpenCode 请求工具授权' })
    }
  }
  /** `wakeable`: the observer's poll wait, cut short by execution events (`this.wake`). */
  private sleep(ms: number, signal: AbortSignal, wakeable = true) {
    return new Promise<void>(resolve => {
      const timer = setTimeout(done, ms)
      const self = this
      function done() { clearTimeout(timer); signal.removeEventListener('abort', done); if (self.wake === done) self.wake = undefined; resolve() }
      if (wakeable) this.wake = done
      signal.addEventListener('abort', done, { once: true })
    })
  }
  private async observe(signal: AbortSignal, ready: () => void) {
    const watchdog = setInterval(() => this.checkTimeouts(), Math.max(1, Math.min(1000, this.config.idleTimeoutMs, this.config.hardCapMs)))
    void this.stream(signal, ready)
    try {
      // Groups exist before the observer starts (submit records them first), so this runs while there is work.
      while (this.groups.size && !signal.aborted) {
        try {
          await this.lock(async () => { await this.surfacePermissions(signal); await this.settleIdle(signal) })
        } catch { this.lastError = '进度连接异常'; this.config.onWarn?.('opencode v2: observation failed; retrying') }
        if (this.groups.size) await this.sleep(this.config.pollMs ?? 1000, signal)
      }
    } finally { clearInterval(watchdog) }
  }
  private close(group: Group, texts: TextPartSnapshot[], outcome: { reason?: string; detail?: string }) {
    if (!this.groups.delete(group.id)) return
    if (this.active === group) this.active = undefined
    if (this.current === group) this.current = undefined
    for (const [id, owner] of this.permissionGroups) if (owner === group) this.permissionGroups.delete(id)
    void this.callbacks.settled(group.id, texts, outcome).catch(() => this.config.onWarn?.('opencode v2: final delivery failed'))
  }
  async respondPermission(id: string, allow: boolean) {
    if (!this.permissionGroups.has(id)) throw new V2ProtocolError('Unknown v2 permission request')
    await this.request(this.path(`/permission/${encodeURIComponent(id)}/reply`), { decision: allow ? 'once' : 'reject' })
    this.permissionGroups.delete(id)
    if (this.resolvedPermissions.size >= MAX_TRACKED) this.resolvedPermissions.clear()
    this.resolvedPermissions.add(id)
  }
  /** Oldest first: forget inputs of closed groups. Safe: a resend of the same id is idempotent on the server. */
  private evictClosedInputs() {
    if (this.inputs.size < MAX_TRACKED) return
    for (const [id, entry] of this.inputs) {
      if (this.inputs.size < MAX_TRACKED / 2) break
      if (!this.groups.has(entry.group.id)) this.inputs.delete(id)
    }
  }
  async stop(source: string) {
    if ([...this.groups.values()].some(g => g.source !== source)) throw new V2ProtocolError('Session belongs to another chat')
    // Cancel observation HTTP before waiting for its short mutation lock: stop
    // must not queue behind stalled inbox/projection requests.
    this.suspended = true
    this.run?.abort()
    return this.lock(async () => {
      let confirmed = false
      try { await this.request(this.path('/interrupt'), null); confirmed = true }
      finally {
        for (const group of [...this.groups.values()]) this.close(group, [...group.texts.values()], {
          reason: confirmed ? 'interrupted' : 'interrupt_outcome_unknown',
          detail: '停止已请求；待处理输入未删除，不自动恢复执行',
        })
      }
    })
  }
}
