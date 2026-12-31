/** Test fixture: the router's Claude tmux profile driving tmux/test-fixtures/fake-claude.ts in a real tmux pane. */
import { join } from 'path'
import { TmuxCliManager } from '../../tmux/manager'
import type { TmuxCliProfile } from '../../tmux/profile'
import { claudeProfile } from '../../tmux/profiles/claude'

const FAKE = join(import.meta.dir, '..', '..', 'tmux', 'test-fixtures', 'fake-claude.ts')

/**
 * A manager whose sessions run the fake claude. Two managers built with the
 * same `root` address the same session and transcript for a workdir, the way
 * a restarted router's new manager does. `sessions` stands in for the
 * persisted workdir → session id map (router.db).
 */
export function fakeClaudeManager(root: string, sessions?: Map<string, string>) {
  let spawns = 0
  const transcript = (w: string) => join(root, `${w.split('/').pop()}.jsonl`)
  const profile: TmuxCliProfile = {
    ...claudeProfile,
    sessionName: (w: string) => `${claudeProfile.sessionName(w)}-rtask-test`,
    prepareSpawn: () => {},
    planSpawn: (w: string) => { spawns++; const t = transcript(w); return { argv: [process.execPath, FAKE, t, `${t}.stop`], env: {}, sessionId: 's' } },
    transcriptPath: (w: string) => transcript(w),
    findLatestTranscript: (w: string) => transcript(w),
    stopSignalPath: (w: string) => `${transcript(w)}.stop`,
    afterStop: () => ({ wait: 'done' }),
  }
  const m = new TmuxCliManager(profile, { postStopQuietMs: 200, dialogCheckMs: 300, startupTimeoutMs: 8_000, replyTimeoutMs: 60_000,
    ...(sessions ? { persistence: { get: (w: string) => sessions.get(w), set: (w: string, id: string) => { sessions.set(w, id) }, delete: (w: string) => { sessions.delete(w) } } } : {}) })
  return { m, spawnCount: () => spawns }
}

export const claudeCandidate = { kind: 'claude', mode: 'tmux', model: 'opus', variant: null } as const

export const singleCandidateFallback = {
  enabled: false, candidates: [claudeCandidate], triggerOn: [], maxSwitches: 0, startupRetriesPerCandidate: 0, retryDelaySeconds: 0,
  maxRecoverySeconds: 60, onExhausted: 'fail', sameOwnerReset: { enabled: false, maxWaitSeconds: 0, maxResumeActions: 0 },
}
