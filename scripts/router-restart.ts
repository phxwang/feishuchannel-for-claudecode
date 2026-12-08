#!/usr/bin/env bun
/**
 * Planned restart of the launchd-managed router, with a report on running
 * router-task tasks: each should be handed off by the old router and taken
 * back by the new one (`owner.resumed`), never turned UNKNOWN.
 *
 *   bun run router:restart -- <launchd label>     (or FEISHU_ROUTER_LABEL)
 *
 * Exit 0 when every running task was taken back (or none was running),
 * 1 when any went UNKNOWN or was not confirmed in time, 2 on usage/launchctl errors.
 */
import { spawnSync } from 'child_process'
import { existsSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { OWNER_PHASES } from '../task-service/core/handoff'
import { taskServicePaths } from '../task-service/index'
import { TaskStore } from '../task-service/store/task-store'

const CONFIRM_TIMEOUT_MS = 30_000
const POLL_MS = 500

export type TakeoverState = 'resumed' | 'unknown' | 'pending'

/** How a task fared, from the event types committed after the restart began. */
export function takeoverState(typesSinceRestart: string[]): TakeoverState {
  if (typesSinceRestart.includes('task.unknown')) return 'unknown'
  if (typesSinceRestart.includes('owner.resumed')) return 'resumed'
  return 'pending'
}

function typesAfter(store: TaskStore, taskId: string, afterSeq: number): string[] {
  return store.readEvents(taskId, afterSeq, 1000, 4 * 1024 * 1024).map(e => e.type)
}

async function main(): Promise<number> {
  const label = process.argv[2] ?? process.env.FEISHU_ROUTER_LABEL
  if (!label) {
    console.error('usage: bun run router:restart -- <launchd label>   (or set FEISHU_ROUTER_LABEL)')
    return 2
  }
  const stateDir = process.env.FEISHU_STATE_DIR ?? join(homedir(), '.claude', 'channels', 'feishu')
  const dbPath = taskServicePaths(stateDir).dbPath
  const store = existsSync(dbPath) ? new TaskStore(dbPath) : null
  const running = (store?.listNonClosed() ?? []).filter(t => OWNER_PHASES.has(t.phase))
  const since = new Map(running.map(t => [t.taskId, t.lastSeq]))
  console.log(running.length
    ? `running tasks (${running.length}): ${running.map(t => `${t.taskId} [${t.backend.kind}/${t.backend.mode}, ${t.phase}]`).join(', ')}`
    : 'no running router-task tasks')

  const target = `gui/${process.getuid!()}/${label}`
  const kick = spawnSync('launchctl', ['kickstart', '-k', target], { encoding: 'utf8' })
  if (kick.status !== 0) {
    console.error(`launchctl kickstart -k ${target} failed: ${(kick.stderr || kick.stdout).trim()}`)
    return 2
  }
  console.log(`restarted ${target}`)
  if (!store || !running.length) return 0

  const states = new Map<string, TakeoverState>()
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS
  while (Date.now() < deadline) {
    for (const t of running) states.set(t.taskId, takeoverState(typesAfter(store, t.taskId, since.get(t.taskId)!)))
    if ([...states.values()].every(s => s !== 'pending')) break
    await new Promise(r => setTimeout(r, POLL_MS))
  }
  for (const t of running) console.log(`  ${t.taskId}: ${states.get(t.taskId)}`)
  store.close()
  return [...states.values()].every(s => s === 'resumed') ? 0 : 1
}

if (import.meta.main) process.exit(await main())
