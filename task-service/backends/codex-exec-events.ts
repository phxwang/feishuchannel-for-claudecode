/**
 * `codex exec --json` event stream → BackendEvents, plus the rollout reader
 * that reports which model actually ran (the JSONL stream never names it;
 * the rollout's `turn_context.model` does).
 */
import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import type { BackendEvent } from './backend'

export type ExecTerminal = { kind: 'completed' } | { kind: 'failed'; detail: string }

type ToolStatus = 'started' | 'completed' | 'failed'
interface ExecItem { id?: unknown; type?: unknown; text?: unknown; status?: unknown; exit_code?: unknown; server?: unknown; tool?: unknown }

/** Item types that are output or thinking, not tool calls. */
const NON_TOOL_ITEMS = new Set(['agent_message', 'reasoning', 'todo_list', 'error'])
const THREAD_ID = /^[A-Za-z0-9-]{1,128}$/

export class CodexExecEventMapper {
  threadId: string | null = null
  finalText: string | null = null
  webSearchCount = 0
  terminal: ExecTerminal | null = null
  /** Last `error` event; explains a process that exits without a turn end. */
  lastError: string | null = null
  private readonly tools = new Map<string, ToolStatus>()

  get activeToolCount(): number {
    return [...this.tools.values()].filter(s => s === 'started').length
  }

  /** Tool items (commands, MCP calls, searches) seen in this turn. */
  get toolCount(): number {
    return this.tools.size
  }

  map(raw: string): BackendEvent[] {
    const text = raw.trim()
    if (!text) return []
    let ev: { type?: unknown; thread_id?: unknown; item?: ExecItem; error?: { message?: unknown }; message?: unknown }
    try { ev = JSON.parse(text) } catch { return [{ type: 'diagnostic', detail: 'unparseable codex event line' }] }
    switch (ev.type) {
      case 'thread.started':
        if (typeof ev.thread_id === 'string') this.threadId = ev.thread_id
        return []
      // Progress after an error means codex recovered from it: it no longer explains a later exit.
      case 'item.started': this.lastError = null; return this.item(ev.item, 'started')
      case 'item.updated': return []
      case 'item.completed': this.lastError = null; return this.item(ev.item, 'completed')
      case 'turn.completed':
        this.terminal ??= { kind: 'completed' }
        return []
      case 'turn.failed':
        this.terminal ??= { kind: 'failed', detail: messageOf(ev.error?.message, 'codex turn failed') }
        return []
      case 'error':
        // Not terminal: codex also reports recoverable stream errors ("Reconnecting… n/5") this way.
        this.lastError = messageOf(ev.message, 'codex error')
        return [{ type: 'diagnostic', detail: this.lastError }]
      default: return []
    }
  }

  private item(item: ExecItem | undefined, phase: 'started' | 'completed'): BackendEvent[] {
    if (!item || typeof item.id !== 'string' || typeof item.type !== 'string') return []
    if (item.type === 'agent_message') {
      if (phase !== 'completed' || typeof item.text !== 'string') return []
      this.finalText = item.text
      return [{ type: 'text', streamId: item.id, text: item.text, mode: 'snapshot' }]
    }
    if (item.type === 'reasoning') return phase === 'started' ? [{ type: 'activity', label: 'reasoning' }] : []
    if (NON_TOOL_ITEMS.has(item.type)) return []
    const status: ToolStatus = phase === 'started' ? 'started' : (itemFailed(item) ? 'failed' : 'completed')
    if (this.tools.get(item.id) === status) return []
    this.tools.set(item.id, status)
    if (item.type === 'web_search' && status === 'completed') this.webSearchCount++
    return [{ type: 'tool', toolCallId: item.id, name: toolName(item), status }]
  }
}

function itemFailed(item: ExecItem): boolean {
  if (item.status === 'failed' || item.status === 'declined') return true
  return typeof item.exit_code === 'number' && item.exit_code !== 0
}

function toolName(item: ExecItem): string {
  if (item.type === 'mcp_tool_call' && typeof item.server === 'string' && typeof item.tool === 'string') return `${item.server}.${item.tool}`
  return String(item.type)
}

/**
 * Codex's own wording for a login that no longer works, recorded from
 * codex-cli 0.169.1: an expired/revoked ChatGPT refresh token, and an HTTP 401
 * from the Responses API (rejected API key or access token).
 */
const AUTH_FAILURE_PATTERNS: readonly RegExp[] = [
  /\baccess token could not be refreshed\b/i,
  /\bunexpected status 401\b/i,
]

/** Plan or credit exhaustion, from codex-cli 0.169.1's UsageLimitReached / QuotaExceeded texts. */
const QUOTA_PATTERNS: readonly RegExp[] = [
  /\bhit your usage limit\b/i,
  /\bQuota exceeded\. Check your plan and billing details\b/i,
]
/** Codex retries 429s itself; only its final give-up counts (a "Reconnecting... (429)" line may still recover). */
const RATE_LIMIT_PATTERNS: readonly RegExp[] = [/\bexceeded retry limit, last status: 429\b/i]

/**
 * Failure code for a codex turn that did not complete. Only codex's own error
 * message (turn.failed or the last `error` event) is classified, never stderr:
 * stderr also carries unrelated 401s, e.g. from MCP transports.
 */
export function failureCodeOf(message: string | null): 'authentication_invalid' | 'quota_exhausted' | 'rate_limited' | 'execution_failed' {
  if (!message) return 'execution_failed'
  if (AUTH_FAILURE_PATTERNS.some(p => p.test(message))) return 'authentication_invalid'
  if (QUOTA_PATTERNS.some(p => p.test(message))) return 'quota_exhausted'
  if (RATE_LIMIT_PATTERNS.some(p => p.test(message))) return 'rate_limited'
  return 'execution_failed'
}

function messageOf(v: unknown, fallback: string): string {
  return typeof v === 'string' && v ? v.slice(0, 1024) : fallback
}

/** The rollout file codex wrote for `threadId` under `$CODEX_HOME/sessions`, or null. */
export function findRollout(codexHome: string, threadId: string): string | null {
  if (!THREAD_ID.test(threadId)) return null
  const suffix = `-${threadId}.jsonl`
  const walk = (dir: string, depth: number): string | null => {
    let names: string[]
    try { names = readdirSync(dir) } catch { return null }
    for (const name of names.sort().reverse()) {
      const p = join(dir, name)
      if (name.startsWith('rollout-') && name.endsWith(suffix)) return p
      if (depth < 4 && isDir(p)) {
        const hit = walk(p, depth + 1)
        if (hit) return hit
      }
    }
    return null
  }
  return walk(join(codexHome, 'sessions'), 0)
}

function isDir(p: string): boolean {
  try { return statSync(p).isDirectory() } catch { return false }
}

/** The model recorded in the rollout's first `turn_context`, or null when not reported. */
export function readEffectiveModel(rolloutPath: string): string | null {
  let body: string
  try { body = readFileSync(rolloutPath, 'utf8') } catch { return null }
  for (const raw of body.split('\n')) {
    if (!raw.includes('"turn_context"')) continue
    try {
      const rec = JSON.parse(raw) as { type?: unknown; payload?: { model?: unknown } }
      if (rec.type === 'turn_context' && typeof rec.payload?.model === 'string' && rec.payload.model) return rec.payload.model
    } catch { /* skip malformed line */ }
  }
  return null
}
