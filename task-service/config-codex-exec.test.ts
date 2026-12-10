import { describe, expect, test } from 'bun:test'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { defaultCodexHome, finalizeTaskServiceConfig, taskServiceConfigSchema, TaskServiceConfigError } from './config'
import { tempRoot } from './test-helpers'

function finalize(exec: Record<string, unknown>) {
  const dir = tempRoot('rcfg-')
  const home = join(dir, 'home')
  const work = join(dir, 'work')
  mkdirSync(join(home, '.codex'), { recursive: true })
  mkdirSync(work, { recursive: true })
  const raw = taskServiceConfigSchema.parse({ enabled: true, dynamicWorkdirs: { roots: [work] }, backends: { codex: { exec } } })
  return { home, dir, run: () => finalizeTaskServiceConfig(raw, { projects: {}, allowedRoots: [work], stateDir: join(dir, 'state'), home }) }
}

describe('backends.codex.exec config', () => {
  test('codexHome is optional and defaults to the router user\'s ~/.codex with user config ignored', () => {
    const { home, run } = finalize({})
    const exec = run().backends.codex?.exec
    expect(exec).toEqual({ codexHome: join(home, '.codex'), search: true, ignoreUserConfig: true })
  })

  test('an explicit codexHome is kept (canonicalized)', () => {
    const { dir, run } = finalize({ codexHome: join(tempRoot('rch-'), 'ch') })
    expect(run().backends.codex?.exec?.codexHome).toContain('/ch')
    expect(dir).toBeTruthy()
  })

  test('codexHome must be absolute', () => {
    expect(finalize({ codexHome: 'rel/ch' }).run).toThrow(TaskServiceConfigError)
  })

  test('loading user config requires a dedicated codexHome', () => {
    expect(finalize({ ignoreUserConfig: false }).run).toThrow(/dedicated codexHome/)
    const f = finalize({ ignoreUserConfig: false })
    const withHome = finalize({ ignoreUserConfig: false, codexHome: join(f.home, '.codex') })
    expect(withHome.run).not.toThrow()
  })

  test('workspaceRoot is optional and, when set, must be an absolute path outside home/state roots', () => {
    expect(finalize({}).run().backends.codex?.exec?.workspaceRoot).toBeUndefined()
    const ok = finalize({})
    const ws = join(ok.home, 'codex-workspace')
    const set = finalize({ workspaceRoot: ws })
    expect(set.run().backends.codex?.exec?.workspaceRoot).toContain('/codex-workspace')
    expect(finalize({ workspaceRoot: 'rel/ws' }).run).toThrow(/must be absolute/)
    expect(finalize({ workspaceRoot: '/' }).run).toThrow(TaskServiceConfigError)
    const f = finalize({})
    const raw = taskServiceConfigSchema.parse({ enabled: true, dynamicWorkdirs: { roots: [join(f.dir, 'work')] }, backends: { codex: { exec: { workspaceRoot: f.dir } } } })
    expect(() => finalizeTaskServiceConfig(raw, { projects: {}, allowedRoots: [join(f.dir, 'work')], stateDir: join(f.dir, 'state'), home: f.home })).toThrow(/contains/)
  })

  test('workspaceRoot may not be inside the router state directory', () => {
    const f = finalize({})
    const raw = taskServiceConfigSchema.parse({ enabled: true, dynamicWorkdirs: { roots: [join(f.dir, 'work')] }, backends: { codex: { exec: { workspaceRoot: join(f.dir, 'state', 'ws') } } } })
    expect(() => finalizeTaskServiceConfig(raw, { projects: {}, allowedRoots: [join(f.dir, 'work')], stateDir: join(f.dir, 'state'), home: f.home })).toThrow(/state directory/)
  })

  test('defaultCodexHome honors an absolute CODEX_HOME', () => {
    expect(defaultCodexHome('/h', { CODEX_HOME: '/srv/codex' })).toBe('/srv/codex')
    expect(defaultCodexHome('/h', { CODEX_HOME: 'relative' })).toBe('/h/.codex')
    expect(defaultCodexHome('/h', {})).toBe('/h/.codex')
  })
})
