/**
 * The handoff record a tmux task backend leaves for the next router at a
 * planned restart: `<runDir>/tmux-handoff.json` (0600, attempt-private dir).
 * Written atomically; read back strictly (anything malformed counts as "no
 * handoff", which falls back to the ordinary restart path).
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { z } from 'zod'
import type { ReplyAnchor } from '../../tmux/manager'
import type { BackendEvent } from './backend'

const FILE = 'tmux-handoff.json'
const VERSION = 1

const anchorSchema = z.object({
  sessionId: z.string().nullable(),
  transcriptPath: z.string().nullable(),
  startOffset: z.number().int().min(0),
  signalPath: z.string().nullable(),
  baselineStopMs: z.number().min(0),
  beforeSendMs: z.number().min(0),
}).strict()

const handoffSchema = z.object({
  v: z.literal(VERSION),
  workdir: z.string().min(1),
  prompt: z.string(),
  goalInput: z.boolean(),
  goalCleared: z.boolean(),
  interrupted: z.boolean(),
  anchor: anchorSchema,
  /** Events of a turn that already ended in the old router but were not recorded yet. */
  ended: z.array(z.object({ type: z.string().min(1) }).passthrough()).optional(),
}).strict()

export interface TmuxHandoff {
  workdir: string
  prompt: string
  goalInput: boolean
  goalCleared: boolean
  interrupted: boolean
  anchor: ReplyAnchor
  ended?: BackendEvent[]
}

export function writeHandoff(runDir: string, h: TmuxHandoff): void {
  const path = join(runDir, FILE)
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify({ v: VERSION, ...h }), { mode: 0o600 })
  renameSync(tmp, path)
}

export function readHandoff(runDir: string): TmuxHandoff | null {
  const path = join(runDir, FILE)
  if (!existsSync(path)) return null
  try {
    const { v: _v, ended, ...h } = handoffSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
    // Written by this module from the backend's own queue; the type tag was checked above.
    return { ...h, ...(ended ? { ended: ended as unknown as BackendEvent[] } : {}) }
  } catch {
    return null
  }
}

export function removeHandoff(runDir: string): void {
  rmSync(join(runDir, FILE), { force: true })
}
