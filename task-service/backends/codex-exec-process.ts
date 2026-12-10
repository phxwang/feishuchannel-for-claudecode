/**
 * Process plumbing for `codex/exec`: argv, a minimal environment, and
 * pid-reuse-safe liveness checks / process-group signalling.
 */
import { spawnSync } from 'child_process'
import { join } from 'path'

export interface ExecArgsInput {
  workDir: string
  model: string | undefined
  outputSchemaPath: string | null
  search: boolean
  ignoreUserConfig: boolean
  /** Shared writable workspace with unrestricted network (`web_workspace` profile) instead of the read-only sandbox. */
  workspace?: boolean
}

/**
 * Codex permission profile for the shared workspace: the built-in `:workspace`
 * profile (writes to the --cd root and the system temp dir, protected
 * subdirectories kept) plus unrestricted command networking. Never mixed with
 * the legacy `--sandbox` flag.
 */
const WORKSPACE_PERMISSIONS = [
  'default_permissions="web_workspace"',
  'permissions.web_workspace.extends=":workspace"',
  'permissions.web_workspace.network.enabled=true',
  'features.network_proxy=false',
] as const

/** argv after the binary. The prompt is always read from stdin (`-`). */
export function buildExecArgs(i: ExecArgsInput): string[] {
  return [
    ...(i.search ? ['--search'] : []),
    'exec', '--json', '--skip-git-repo-check',
    ...(i.workspace ? WORKSPACE_PERMISSIONS.flatMap(c => ['-c', c]) : ['--sandbox', 'read-only']),
    ...(i.ignoreUserConfig ? ['--ignore-user-config'] : []),
    '--cd', i.workDir,
    ...(i.model ? ['--model', i.model] : []),
    ...(i.outputSchemaPath ? ['--output-schema', i.outputSchemaPath] : []),
    '-',
  ]
}

/** Only what codex needs to run and reach the network; router secrets never leak into the agent. */
const PASSTHROUGH_ENV = [
  'PATH', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'all_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
] as const

/**
 * Minimal environment. HOME points at a private per-attempt directory so CLI
 * tools do not resolve the router user's real home (~/.ssh, ~/.codex, state).
 */
export function execEnv(codexHome: string, home: string, source: NodeJS.ProcessEnv = process.env, artifactDir?: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of PASSTHROUGH_ENV) {
    const v = source[k]
    if (v !== undefined) env[k] = v
  }
  return { ...env, HOME: home, CODEX_HOME: codexHome, NO_COLOR: '1', ...(artifactDir ? { ROUTER_TASK_ARTIFACT_DIR: artifactDir } : {}) }
}

/** Router ids are [A-Za-z0-9_-]; anything else (`..`, `/`, spaces) could escape the workspace. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/

/** `<root>/runs/<taskId>/<attemptId>`. Throws on an id that is not a plain path segment. */
export function artifactDirFor(workspaceRoot: string, taskId: string, attemptId: string): string {
  for (const id of [taskId, attemptId]) {
    if (!SAFE_ID.test(id)) throw new Error(`unsafe task or attempt id for an artifact directory: ${JSON.stringify(id)}`)
  }
  return join(workspaceRoot, 'runs', taskId, attemptId)
}

/** Start time of `pid` as reported by ps; distinguishes a live owner from a reused pid. */
export function processIdentity(pid: number): string | null {
  const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' })
  const out = r.status === 0 ? r.stdout.trim() : ''
  return out || null
}

/** processIdentity with a few retries: ps can miss a process in the instant after spawn. */
export async function settledIdentity(pid: number, attempts = 5): Promise<string | null> {
  for (let i = 0; i < attempts; i++) {
    const id = processIdentity(pid)
    if (id) return id
    await new Promise(r => setTimeout(r, 20))
  }
  return null
}

function pidExists(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' }
}

/** True only when `pid` is running AND is the process we started (same start time). Unknown identity fails closed. */
export function isAlive(pid: number | null, identity: string | null): boolean {
  if (!pid || !identity || !pidExists(pid)) return false
  return processIdentity(pid) === identity
}

/** A process group we may signal: any member still exists and we can signal it. */
function groupSignalable(pgid: number): boolean {
  try { process.kill(-pgid, 0); return true } catch { return false }
}

/**
 * Is `pgid` still the group we started? Its leader (pid == pgid) must either be
 * our process (same start time) or be gone while the group survives. A group id
 * cannot be reused while any member is alive, so a leaderless group is still ours.
 */
export function ownsGroup(pgid: number | null, identity: string | null): boolean {
  if (!pgid || !groupSignalable(pgid)) return false
  if (!pidExists(pgid)) return true
  return identity !== null && processIdentity(pgid) === identity
}

/** Signal our process group (codex and its tool subprocesses); never a group we cannot prove is ours. */
export function signalOwnedGroup(pgid: number | null, identity: string | null, sig: NodeJS.Signals): boolean {
  if (!ownsGroup(pgid, identity)) return false
  try { process.kill(-pgid!, sig); return true } catch { return false }
}

export async function waitFor(cond: () => boolean, timeoutMs: number, pollMs = 50): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  for (;;) {
    if (cond()) return true
    if (Date.now() >= deadline) return false
    await new Promise(r => setTimeout(r, pollMs))
  }
}
