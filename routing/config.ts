/**
 * agents.yaml loader — schema validation + fail-closed startup checks.
 *
 * Backend/infra config only (agents, projects, fallback policy) — NOT
 * access control and NOT chat->project routing. That lives in access.json
 * (see resolver.ts's LegacyAccess type), which is the single source of
 * truth for which chat maps to which project and, optionally, which agent.
 *
 * A missing agents.yaml is not an error: callers fall back to Claude-only
 * behavior driven entirely by access.json (see resolver.ts). A *present but
 * invalid* agents.yaml IS an error — we never silently start with a
 * partially-valid infra config.
 */
import { existsSync, readFileSync, realpathSync } from 'fs'
import { isAbsolute, resolve } from 'path'
import { z } from 'zod'
import { AGY_EFFORTS, AGY_PERMISSION_MODES, type AgySpawnSettings, type OpenCodeAgentConfig, type RouterConfig } from './types'
import { taskServiceConfigSchema } from '../task-service/config'

const AGENT_KINDS = ['claude', 'opencode', 'agy'] as const

const agySpawnSchema = z.object({
  model: z.string().min(1).optional(),
  effort: z.enum(AGY_EFFORTS).optional(),
  permissionMode: z.enum(AGY_PERMISSION_MODES).optional(),
}).strict()

const agentPolicySchema = z.object({
  primary: z.enum(AGENT_KINDS),
  fallback: z.enum(AGENT_KINDS).nullable().default(null),
  policy: z.literal('pre_execution_only').optional(),
  mode: z.enum(['socket', 'tmux']).optional(),
  model: z.string().optional(),
}).refine(p => p.fallback === null || p.fallback !== p.primary, {
  message: 'agent.fallback must differ from agent.primary',
})

const routerConfigSchema = z.object({
  version: z.literal(1),
  defaults: z.object({
    agent: agentPolicySchema,
    routingKey: z.enum(['thread', 'chat']).default('chat'),
    stickyBackend: z.boolean().default(true),
  }),
  agents: z.object({
    claude: z.object({
      type: z.literal('claude-channel'),
      socket: z.string().min(1),
      health: z.object({ workerTtlSeconds: z.number().positive() }),
    }).optional(),
    opencode: z.object({
      type: z.literal('opencode'),
      baseUrl: z.string().url(),
      passwordEnv: z.string().optional(),
      requestTimeoutSeconds: z.number().positive(),
      taskTimeoutSeconds: z.number().positive(),
      taskHardCapSeconds: z.number().positive().optional(),
      maxConcurrency: z.number().int().positive(),
      // OpenCode 2.4.x (native v2) is the default; set false only for a 1.x server.
      nativeV2: z.boolean().default(true),
      // progressCards was removed: native mode always shows a progress
      // card. Not strict, so an old config still setting it loads and
      // simply drops the key.
      streamText: z.boolean().default(false),
    }).optional(),
    agy: agySpawnSchema.extend({ bin: z.string().min(1).optional() }).strict().optional(),
  }).default({}),
  projects: z.record(z.string(), z.object({
    workdir: z.string().min(1),
    allowedAgents: z.array(z.enum(AGENT_KINDS)).min(1),
    /** Per-project overrides for agents.opencode feature flags. */
    opencode: z.object({
      nativeV2: z.boolean().optional(),
      streamText: z.boolean().optional(),
      model: z.string().min(1).optional(),
    }).optional(),
    /** Per-project overrides for agents.agy spawn flags. */
    agy: agySpawnSchema.optional(),
  })),
  fallback: z.object({
    enabled: z.boolean().default(true),
    triggerOn: z.array(z.enum(['backend_unavailable', 'startup_timeout', 'rate_limited', 'capacity_exhausted'])).default([]),
    neverTriggerOn: z.array(z.string()).default([]),
    maxAttempts: z.number().int().min(0).default(1),
    cooldownSeconds: z.number().min(0).default(300),
    notifyUser: z.boolean().default(true),
  }).default({}),
  /** Router task MCP (docs/router-task-mcp-design.md §6). Optional; inert unless enabled. */
  taskService: taskServiceConfigSchema.optional(),
})

export class RouterConfigError extends Error {}

/**
 * Validate a parsed config object against the schema, then enforce the
 * cross-field / filesystem invariants that zod can't express:
 *   - every project.workdir must be an absolute path that canonicalizes to
 *     somewhere inside `allowedRoots`
 *   - defaults.agent's primary/fallback don't need to be valid for any
 *     specific project here — that's checked per-chat at resolve time
 *     (resolver.ts), since which project a chat uses comes from access.json
 *     and can change without restarting the router.
 * Throws RouterConfigError on any violation — callers must fail closed.
 */
export function validateRouterConfig(raw: unknown, allowedRoots: string[]): RouterConfig {
  const parsed = routerConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new RouterConfigError(`agents.yaml schema invalid: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  }
  const cfg = parsed.data as RouterConfig

  // Canonicalize the roots too: workdir is compared as a realpath below, and
  // on platforms where temp dirs are symlinks (macOS /var -> /private/var) a
  // merely `resolve()`d root would never match its own canonical children.
  const realRoots = allowedRoots.map(root => {
    try {
      return existsSync(root) ? realpathSync(root) : resolve(root)
    } catch {
      return resolve(root)
    }
  })

  for (const [projectId, proj] of Object.entries(cfg.projects)) {
    if (!isAbsolute(proj.workdir)) {
      throw new RouterConfigError(`project "${projectId}": workdir must be an absolute path, got "${proj.workdir}"`)
    }
    let real: string
    try {
      real = existsSync(proj.workdir) ? realpathSync(proj.workdir) : resolve(proj.workdir)
    } catch (e) {
      throw new RouterConfigError(`project "${projectId}": cannot resolve workdir "${proj.workdir}": ${e}`)
    }
    const withinAllowedRoot = realRoots.some(root => {
      const rroot = root.endsWith('/') ? root.slice(0, -1) : root
      return real === rroot || real.startsWith(rroot + '/')
    })
    if (!withinAllowedRoot) {
      throw new RouterConfigError(`project "${projectId}": workdir "${real}" is outside allowed roots [${allowedRoots.join(', ')}]`)
    }
    // Store the canonicalized path back, not the raw YAML string — resolver.ts
    // compares this against access.json's workdir by exact string equality, and
    // a trailing slash or un-resolved symlink would otherwise silently fail
    // that match (falling back to Claude-only with no error, since access.json
    // can be edited live and isn't itself validated against agents.yaml).
    proj.workdir = real
  }

  return cfg
}

/**
 * Effective `agents.opencode` settings for one project workdir, with the
 * project's `opencode` overrides merged over the global backend config.
 *
 * Routes carry the workdir (not the agents.yaml project key) — see
 * resolver.ts's `ResolvedRoute.project` — so the lookup must match on the
 * project's workdir, normalized the same way the config loader does.
 */
export function resolveOpenCodeConfig(config: RouterConfig | null, workdir: string): OpenCodeAgentConfig | undefined {
  const base = config?.agents.opencode
  if (!base) return undefined
  const target = resolve(workdir)
  const project = Object.values(config.projects).find(p => resolve(p.workdir) === target)
  const override = project?.opencode
  if (!override) return base
  return {
    ...base,
    nativeV2: override.nativeV2 ?? base.nativeV2,
    streamText: override.streamText ?? base.streamText,
    model: override.model ?? base.model,
  }
}

/**
 * Effective agy spawn flags for one workdir: per-chat (access.json
 * `agent.model` / `agent.effort`) over `projects.<id>.agy` over `agents.agy`.
 * Keys left undefined everywhere are omitted, so agy uses its own default.
 */
export function resolveAgySpawnOptions(
  config: RouterConfig | null, workdir: string, chat: { model?: string; effort?: string },
): AgySpawnSettings {
  const base = config?.agents.agy ?? {}
  const target = resolve(workdir)
  const project = config ? Object.values(config.projects).find(p => resolve(p.workdir) === target) : undefined
  const override = project?.agy ?? {}
  const merged: Record<string, string | undefined> = {
    model: chat.model ?? override.model ?? base.model,
    effort: chat.effort ?? override.effort ?? base.effort,
    permissionMode: override.permissionMode ?? base.permissionMode,
  }
  return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)) as AgySpawnSettings
}

/**
 * Load agents.yaml from disk. Returns null if the file does not exist
 * (legacy-only mode). Throws RouterConfigError if the file exists but is
 * malformed or violates an invariant — never returns a partially-valid config.
 */
export function loadRouterConfig(path: string, allowedRoots: string[]): RouterConfig | null {
  if (!existsSync(path)) return null
  let raw: unknown
  try {
    raw = Bun.YAML.parse(readFileSync(path, 'utf8'))
  } catch (e) {
    throw new RouterConfigError(`agents.yaml failed to parse: ${e}`)
  }
  return validateRouterConfig(raw, allowedRoots)
}
