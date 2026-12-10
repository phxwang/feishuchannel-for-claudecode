/** codex/exec with a persistent shared workspace (writable files, unrestricted network). */
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AttemptContext, BackendEvent, BackendHandle } from './backend'
import { CodexExecBackend } from './codex-exec'
import { installFakeCodex } from './codex-exec-fixture'
import { artifactDirFor, buildExecArgs, execEnv } from './codex-exec-process'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function setup(scenario: string, ids: { taskId?: string; attemptId?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'codex-ws-'))
  dirs.push(root)
  const { bin, codexHome } = installFakeCodex(root, scenario)
  const workspaceRoot = join(root, 'codex-workspace')
  const runDir = join(root, `run-${ids.attemptId ?? 'att_1'}`)
  mkdirSync(runDir, { mode: 0o700 })
  const backend = new CodexExecBackend({ bin, codexHome, search: true, ignoreUserConfig: true, workspaceRoot, pollMs: 20 })
  const ctx: AttemptContext = {
    taskId: ids.taskId ?? 'task_1', executionAttemptId: ids.attemptId ?? 'att_1', executionId: 'exe_1', turnId: 'turn_1',
    candidate: { kind: 'codex', mode: 'exec', model: 'gpt-6.2-sol', variant: null },
    workdir: { canonicalPath: root, dev: 0, ino: 0 }, permissionMode: 'backend_policy', runDir,
    outputSchema: null,
  }
  return { root, codexHome, workspaceRoot, runDir, backend, ctx }
}

type Setup = ReturnType<typeof setup>

async function runOn(s: Setup): Promise<Setup & { handle: BackendHandle; events: BackendEvent[] }> {
  const signal = new AbortController().signal
  expect(await s.backend.preflight(s.ctx, signal)).toEqual({ kind: 'ok' })
  const opened = await s.backend.open(s.ctx, signal)
  if (opened.kind !== 'opened') throw new Error(`open: ${JSON.stringify(opened)}`)
  const submitted = await s.backend.submit(s.ctx, opened.handle, { inputKind: 'text', prompt: 'download the PDF' }, signal)
  if (submitted.kind !== 'accepted' || !submitted.handle) throw new Error(`submit: ${JSON.stringify(submitted)}`)
  const events: BackendEvent[] = []
  for await (const e of s.backend.observe(s.ctx, submitted.handle, signal)) events.push(e)
  return { ...s, handle: submitted.handle, events }
}

const args = (codexHome: string) => readFileSync(join(codexHome, 'last-args'), 'utf8').trim().split('\n')

describe('codex/exec workspace arguments', () => {
  test('uses the web_workspace permission profile instead of the read-only sandbox', () => {
    const argv = buildExecArgs({ workDir: '/ws', model: 'gpt-6.2-sol', outputSchemaPath: '/s.json', search: true, ignoreUserConfig: true, workspace: true })
    expect(argv).toEqual([
      '--search', 'exec', '--json', '--skip-git-repo-check',
      '-c', 'default_permissions="web_workspace"',
      '-c', 'permissions.web_workspace.extends=":workspace"',
      '-c', 'permissions.web_workspace.network.enabled=true',
      '-c', 'features.network_proxy=false',
      '--ignore-user-config', '--cd', '/ws', '--model', 'gpt-6.2-sol', '--output-schema', '/s.json', '-',
    ])
    expect(argv).not.toContain('--sandbox')
  })

  test('passes the artifact directory to the agent, and still no router secrets', () => {
    const env = execEnv('/ch', '/run/home', { PATH: '/bin', FEISHU_APP_SECRET: 's', OPENCODE_SERVER_PASSWORD: 'p' }, '/ws/runs/t/a')
    expect(env).toEqual({ PATH: '/bin', HOME: '/run/home', CODEX_HOME: '/ch', NO_COLOR: '1', ROUTER_TASK_ARTIFACT_DIR: '/ws/runs/t/a' })
  })

  test('artifact directories stay under runs/<taskId>/<attemptId> and refuse unsafe ids', () => {
    expect(artifactDirFor('/ws', 'task_01ABC', 'att_01XYZ')).toBe('/ws/runs/task_01ABC/att_01XYZ')
    for (const [t, a] of [['..', 'a'], ['t', '../x'], ['t/x', 'a'], ['', 'a'], ['t', '.'], ['t', 'a b']]) {
      expect(() => artifactDirFor('/ws', t, a)).toThrow(/unsafe/)
    }
  })
})

describe('CodexExecBackend with a shared workspace', () => {
  test('capabilities report a writable workspace with unrestricted network', async () => {
    const { backend } = setup('complete')
    expect((await backend.capabilities()).toolProfile).toEqual({
      webSearch: true, sandbox: 'workspace-write', network: 'unrestricted', hostUserTools: false, outputSchema: true, reportsEffectiveModel: true,
    })
  })

  test('preflight fails with a clear startup error when the workspace root is not usable', async () => {
    const s = setup('complete')
    writeFileSync(s.workspaceRoot, 'not a directory')
    const r = await s.backend.preflight(s.ctx, new AbortController().signal)
    expect(r).toMatchObject({ kind: 'not_sent', code: 'startup_failed' })
    expect((r as { detail: string }).detail).toContain(s.workspaceRoot)
  })

  test('runs in the workspace root and tells the agent its artifact directory', async () => {
    const r = await runOn(setup('write_artifact'))
    const artifactDir = join(r.workspaceRoot, 'runs', 'task_1', 'att_1')
    const argv = args(r.codexHome)
    expect(argv[argv.indexOf('--cd') + 1]).toBe(r.workspaceRoot)
    expect(readFileSync(join(r.codexHome, 'last-cwd'), 'utf8').trim()).toBe(realpathSync(r.workspaceRoot))
    expect(readFileSync(join(r.codexHome, 'last-prompt'), 'utf8')).toContain(artifactDir)
    expect(readFileSync(join(r.codexHome, 'last-prompt'), 'utf8')).toEndWith('download the PDF')
    expect(r.handle.extra.artifactDir).toBe(artifactDir)
    expect(readFileSync(join(artifactDir, 'out.txt'), 'utf8')).toStartWith('artifact from')
    // HOME and the router's run files never live in the shared workspace.
    expect(readFileSync(join(r.codexHome, 'last-env'), 'utf8')).toContain(`HOME=${join(r.runDir, 'home')}`)
  })

  test('release keeps the artifacts and never touches other files in the workspace', async () => {
    const r = await runOn(setup('write_artifact'))
    const other = join(r.workspaceRoot, 'runs', 'task_other', 'att_9', 'keep.txt')
    mkdirSync(join(other, '..'), { recursive: true })
    writeFileSync(other, 'unrelated')
    const rel = await r.backend.release(r.ctx, r.handle, 300)
    expect(rel).toMatchObject({ released: true, backgroundWorkSettled: true })
    expect(existsSync(join(r.workspaceRoot, 'runs', 'task_1', 'att_1', 'out.txt'))).toBe(true)
    expect(readFileSync(other, 'utf8')).toBe('unrelated')
    expect(existsSync(join(r.runDir, 'home'))).toBe(false)
    // Idempotent.
    expect((await r.backend.release(r.ctx, r.handle, 300)).released).toBe(true)
    expect(existsSync(join(r.workspaceRoot, 'runs', 'task_1', 'att_1', 'out.txt'))).toBe(true)
  })

  test('concurrent attempts write to separate directories', async () => {
    const a = setup('write_artifact', { taskId: 'task_a', attemptId: 'att_a' })
    const b = setup('write_artifact', { taskId: 'task_b', attemptId: 'att_b' })
    const shared = new CodexExecBackend({ bin: a.backend['opts'].bin, codexHome: a.codexHome, search: true, ignoreUserConfig: true, workspaceRoot: a.workspaceRoot, pollMs: 20 })
    const [ra, rb] = await Promise.all([runOn({ ...a, backend: shared }), runOn({ ...b, workspaceRoot: a.workspaceRoot, backend: shared })])
    const fa = readFileSync(join(a.workspaceRoot, 'runs', 'task_a', 'att_a', 'out.txt'), 'utf8')
    const fb = readFileSync(join(a.workspaceRoot, 'runs', 'task_b', 'att_b', 'out.txt'), 'utf8')
    expect(fa).not.toBe(fb)
    expect(ra.handle.extra.artifactDir).not.toBe(rb.handle.extra.artifactDir)
  })

  test('an unsafe task id is refused before anything starts', async () => {
    const s = setup('complete', { taskId: '../escape' })
    const opened = await s.backend.open(s.ctx, new AbortController().signal)
    expect(opened).toMatchObject({ kind: 'not_sent', code: 'startup_failed' })
    expect(existsSync(join(s.workspaceRoot, '..', 'escape'))).toBe(false)
  })

  test('a failure after a command ran has unknown effects (no automatic clean fallback)', async () => {
    const r = await runOn(setup('command_then_usage_limit'))
    expect(r.events.find(e => e.type === 'turn.ended')).toMatchObject({ failureCode: 'quota_exhausted', effects: 'unknown' })
  })

  test('a failure before any tool ran is still side-effect-free', async () => {
    const r = await runOn(setup('usage_limit'))
    expect(r.events.find(e => e.type === 'turn.ended')).toMatchObject({ failureCode: 'quota_exhausted', effects: 'none' })
  })

  test('observe and locate re-attach after a router restart; the artifact dir comes from the persisted handle', async () => {
    const r = await runOn(setup('write_artifact'))
    const fresh = new CodexExecBackend({ bin: '/nonexistent', codexHome: r.codexHome, search: true, ignoreUserConfig: true, workspaceRoot: r.workspaceRoot, pollMs: 20 })
    const replay: BackendEvent[] = []
    for await (const e of fresh.observe(r.ctx, r.handle, new AbortController().signal)) replay.push(e)
    expect(replay.find(e => e.type === 'turn.ended')).toMatchObject({ outcome: 'completed', finalText: '{"answer":"saved"}', observations: { effectiveModel: 'gpt-6.2-sol' } })
    expect((await fresh.release(r.ctx, r.handle, 300)).released).toBe(true)
    expect(existsSync(join(String(r.handle.extra.artifactDir), 'out.txt'))).toBe(true)
  })
})
