/**
 * Find where a prompt landed in a Claude Code transcript, so a reply wait can
 * be rebuilt after a crash or reboot left no handoff record. A match is also
 * the proof that the prompt was delivered. Quotes of the prompt inside other
 * text never match, nor do identical prompts from before `sinceMs`.
 */
import { existsSync, readFileSync } from 'fs'
import type { PromptLocation } from '../profile'

const GOAL_PREFIX = '/goal '
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/
/** How Claude Code records a paste it collapsed in the input box. */
const PASTED_RE = /^<pasted_content id="([^"]*)">\n([\s\S]*?)\n?<\/pasted_content(?: id="\1")?>$/
const NEWLINE = 0x0a

interface TranscriptRecord {
  type?: string
  timestamp?: string
  message?: { content?: unknown }
  attachment?: { type?: string; met?: boolean; sentinel?: boolean; condition?: unknown }
}

function userText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const texts = content.flatMap(b => (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string' ? [b.text as string] : []))
  return texts.length ? texts.join('') : null
}

function isPromptRecord(r: TranscriptRecord, prompt: string): boolean {
  const goal = prompt.startsWith(GOAL_PREFIX) ? prompt.slice(GOAL_PREFIX.length).trim() : null
  if (r.type === 'attachment') {
    const a = r.attachment
    return goal !== null && a?.type === 'goal_status' && a.met === false && a.sentinel === true && String(a.condition).trim() === goal
  }
  if (r.type !== 'user') return false
  const text = userText(r.message?.content)?.trim()
  if (!text) return false
  if (text === prompt || PASTED_RE.exec(text)?.[2].trim() === prompt) return true
  return goal !== null && text.startsWith('<command-name>/goal</command-name>') && COMMAND_ARGS_RE.exec(text)?.[1].trim() === goal
}

function parseRecord(line: string): TranscriptRecord | null {
  try {
    const v: unknown = JSON.parse(line)
    return typeof v === 'object' && v !== null ? v as TranscriptRecord : null
  } catch {
    return null  // a half-written last line is expected after a crash
  }
}

/** Claude Code's `system/turn_duration` record, written after a turn's Stop hooks have run. */
export function isClaudeTurnFinishedRecord(line: string): boolean {
  if (!line.includes('"turn_duration"')) return false
  const r = parseRecord(line) as { type?: string; subtype?: string } | null
  return r?.type === 'system' && r.subtype === 'turn_duration'
}

export function findClaudePrompt(transcriptPath: string, prompt: string, sinceMs: number): PromptLocation | null {
  if (!existsSync(transcriptPath)) return null
  const wanted = prompt.trim()
  const buf = readFileSync(transcriptPath)
  let offset = 0
  while (offset < buf.length) {
    const nl = buf.indexOf(NEWLINE, offset)
    if (nl === -1) return null
    const record = parseRecord(buf.toString('utf8', offset, nl))
    const atMs = Date.parse(record?.timestamp ?? '')
    if (record && atMs >= sinceMs && isPromptRecord(record, wanted)) return { offset, atMs }
    offset = nl + 1
  }
  return null
}
