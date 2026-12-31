# Router Task MCP — Operations

How to enable, use, observe, disable and roll back the router task service and its MCP server. Design: [router-task-mcp-design.md](./router-task-mcp-design.md).

## 1. Components

| Piece | Where | Notes |
|---|---|---|
| Task service | inside `router.ts` (launchd `com.openclaw.feishuchannel-router`) | Started only when `agents.yaml` has `taskService.enabled: true`, or in drain mode (§4) |
| Private state | `~/.claude/channels/feishu/task-service/` (0700) | `task-service.db` (SQLite WAL), `task.sock` (0600), `runs/<executionAttemptId>/` (0700) |
| MCP server (HTTP, default) | `mcp/http.ts`, inside the router | Streamable HTTP at `http://127.0.0.1:8767/mcp`, started and stopped with the task service. Loopback only, Host/Origin allowlist, optional bearer token. Stateless. |
| MCP server (stdio, optional) | `bin/router-task-mcp` → `mcp/task-mcp.ts` | Same tools over task.sock for clients that only speak stdio. Never starts the router. |
| Operator CLI | `bun task-service/admin.ts` | `inspect` / `release`. Not reachable through MCP. |
| JSON Schemas | `schemas/router-task/` | Regenerate with `bun run schemas`. A test fails if they are stale. |

## 2. Enable

1. Add a `taskService` block to `~/.claude/channels/feishu/agents.yaml`. The example below lists every backend and the main options:

   ```yaml
   taskService:
     enabled: true
     # maxConcurrentTasks: 8          # optional; default: no cap
     dynamicWorkdirs:
       roots: [/Users/openclaw/Projects, /tmp]
       allowedAgents: [opencode, claude, codex, agy]
       requireGitWorktree: false
     backends:
       opencode: { models: ["deepseek/deepseek-flash"] }   # endpoint/password from agents.opencode; OpenCode 1.x needs agents.opencode.nativeV2: false
       claude:   { models: ["opus", "sonnet"] }
       codex:
         models: ["gpt-5.5-codex"]
         sandbox: workspace-write        # codex/tmux only
         maxConcurrentTasks: 4           # shared by codex/tmux and codex/exec
         exec:                           # optional: enables codex/exec (see below)
           # codexHome: /var/lib/router/codex-home   # optional; default: the router user's $CODEX_HOME or ~/.codex
           search: true                  # live web search for every exec task (default true)
           ignoreUserConfig: true        # never load $CODEX_HOME/config.toml (default true)
           # workspaceRoot: /home/ec2-user/codex-workspace   # optional: writable shared workspace + unrestricted network
       agy:      { models: ["<agy model id>"] }
     http:                             # router-task MCP over Streamable HTTP (default: on)
       enabled: true
       host: 127.0.0.1                 # loopback only: 127.0.0.1 | localhost | ::1
       port: 8767
       # bearerTokenFile: /path/to/token   # optional; clients then send Authorization: Bearer <token>
   ```

   `models` is optional for every backend. When it is left out, the candidate's model string is passed straight through to the agent CLI, which decides what it accepts. An empty block such as `claude: {}` enables the backend with no restriction. When `models` is listed, it acts as an allowlist. `model: "default"` always passes: it means the backend's own configured default (no model flag).

   Rules enforced at load time (the task service refuses to start if they are violated; the chat router keeps running):
   - A root may not be `/`, `$HOME`, or contain `$HOME`, the Feishu state directory or `~/.claude`.
   - `taskService.projects.<id>` must exist under top-level `projects`.
   - `codex.sandbox` only accepts `read-only` and `workspace-write`.
   - `codex.exec.codexHome` must be absolute. `ignoreUserConfig: false` requires an explicit `codexHome` that is not `~/.codex`.
   - `codex.exec.workspaceRoot` must be absolute, may not be `/`, may not contain `$HOME`, the Feishu state directory or `~/.claude`, and may not be inside the state directory.

   **`codex/exec` (research tasks).** Each attempt is one fresh `codex [--search] exec --json --sandbox read-only --ignore-user-config --skip-git-repo-check --cd <scratch> [--model M] [--output-schema F] -` process. The prompt goes in on stdin. The process gets only an allowlisted environment (PATH, locale, proxy and CA variables) plus `CODEX_HOME` and a private `HOME`, never the router's own secrets. It runs in a new 0700 scratch directory under the attempt's run dir, and is started in its own process group so cancel and timeout stop codex and every tool subprocess. Set it up once:

   ```sh
   codex login      # as the router's OS user; exec uses its ~/.codex login
   ```

   By default exec uses the router user's own login (`$CODEX_HOME`, else `~/.codex`) and always passes `--ignore-user-config`, so that home's `config.toml` (MCP servers, plugins) is never loaded. On EC2 the router runs as its own system user, so this login is already separate from everyone else's. Set `codexHome` only to keep exec's login apart from that user's interactive codex.

   The task's `workdir`/`projectId` is still checked by access control (use a fixed project such as `qtt-peek`), but codex never runs in it. `capabilities()` reports `authentication_invalid` while `auth.json` is missing from that CODEX_HOME.

   - **Model:** sessions are never reused, so `--model` always takes effect. The model codex actually used is read from the thread's rollout (`turn_context.model`) and reported as `executionAttempts[].effectiveModel`, or `null` when it cannot be read. This is why exec does not pass `--ephemeral`. The rollout is deleted when the owner is released, together with the scratch directory. `events.jsonl`, `stderr.log` and `output-schema.json` stay in the run dir for audit.
   - **Web search:** `executionAttempts[].webSearchCount` counts completed `web_search` items.
   - **Sandbox order:** prepare refuses a fallback candidate whose `toolProfile.sandbox` is weaker than the primary's (`read-only` < `workspace-write` < `none`; no profile counts as `none`), so a read-only codex task never re-runs unsandboxed.
   - **Structured output:** `assignment.outputSchema` (a JSON Schema object, up to 64 KiB) is passed with `--output-schema`. Prepare refuses it with `UNSUPPORTED_CAPABILITY` if any candidate's `toolProfile.outputSchema` is not true (codex/exec and OpenCode 2.4.x declare it). Clients must still validate the result.
   - **Quota and rate limits:** a spent usage limit ("You've hit your usage limit", "Quota exceeded…") ends the turn as `quota_exhausted`, and a 429 codex stopped retrying ("exceeded retry limit, last status: 429") as `rate_limited`. Both are clean-failure triggers (effects are `none` unless user MCP tools are loaded and a tool call ran, which blocks the clean fallback), so a policy with `{code: quota_exhausted, stage: clean_failure}` / `{code: rate_limited, stage: clean_failure}` hands the task to the next candidate (after the fallback authorization).
   - **Timeout:** `policy.runTimeoutSeconds` ends the task as `timed_out` (`terminalReason: RUN_TIMEOUT`, not UNKNOWN) and kills the process group. Set it below the client's own deadline.
   - **Read access:** `--sandbox read-only` blocks writes, not reads. The agent's `HOME` is a private per-attempt directory, but absolute paths that the router's OS user can read are still readable, and with web search on, injected page content could ask for them. Run the router as a dedicated OS user that can read nothing sensitive (wiki R1′), and keep the Feishu state directory and other services' secrets unreadable to it.
   - **Shared workspace (`workspaceRoot`).** Without it, exec runs read-only as described above. With it, `--sandbox read-only` is replaced by codex's permission profile `-c default_permissions="web_workspace" -c permissions.web_workspace.extends=":workspace" -c permissions.web_workspace.network.enabled=true -c features.network_proxy=false`: commands can write inside the workspace (and the system temp dir; codex's protected subdirectories stay protected) and reach any host. The process runs with `--cd <workspaceRoot>`. Each attempt gets `<workspaceRoot>/runs/<taskId>/<attemptId>/` (ids must be plain `[A-Za-z0-9_-]` segments). The router prepends a short English note to the prompt naming that directory and also passes it as `ROUTER_TASK_ARTIFACT_DIR`. The directory is persisted with the attempt's owner record and returned as `executionAttempts[].artifactDir`, so it survives a router restart. Release never deletes it or anything else in the workspace; only the private HOME in the run dir and the rollout are removed. Per-attempt directories prevent filename collisions; they are not a security boundary between tasks sharing the workspace. `HOME`, `CODEX_HOME`, the run files and the minimal environment stay outside the workspace. Preflight creates the root if needed and fails with `startup_failed` when the router user cannot write to it. `toolProfile` becomes `{sandbox: workspace-write, network: unrestricted}`, so prepare refuses a fallback weaker than that (`none`), and a read-only primary cannot fall back to it.
   - **Side effects in workspace mode:** a turn in which any tool ran (command, search, file change) reports `effects: unknown`, so a quota, rate-limit or login failure after that point is never handed to a clean-failure fallback (the task closes with `fallbackState: blocked`). A failure before any tool ran is still `none`, and before-delivery fallbacks are unchanged.
   - **Restart:** stdout is a file, so after a router restart observe() re-reads it. A process that is still alive (checked by pid and start time) keeps being observed. One that exited without `turn.completed` ends as `failed`. The pid is also written to `<runDir>/pid.json` at spawn, so a crash before the engine stores it still lets release find and stop the process. Signals go only to a process group whose leader has the recorded start time (pid-reuse safe).

2. Restart the router:

   ```sh
   launchctl kickstart -k gui/$(id -u)/com.openclaw.feishuchannel-router
   grep task-service ~/.claude/channels/feishu/router-debug.log | tail
   ```

   Expect `task-service: listening on …/task-service/task.sock` and `task-service: MCP (streamable HTTP) listening on http://127.0.0.1:8767/mcp`. If the port is taken, the HTTP endpoint logs `MCP HTTP endpoint NOT started`, and the task service and the stdio launcher keep working.

3. Register the MCP server in the client. Use the HTTP endpoint, which the router serves:

   ```json
   { "mcpServers": { "router-task": { "type": "http", "url": "http://127.0.0.1:8767/mcp" } } }
   ```

   Add `"headers": { "Authorization": "Bearer <token>" }` when `http.bearerTokenFile` is set. A client that only speaks stdio can still use the launcher:

   ```json
   { "mcpServers": { "router-task": { "command": "/Users/openclaw/Projects/feishuchannel/bin/router-task-mcp" } } }
   ```

   The launcher's `--service-socket` flag is optional. It defaults to `$FEISHU_STATE_DIR/task-service/task.sock`.

## 3. Using it (client flow)

1. `router_capabilities`: check that the backends and modes you need are `available` and support your `permissionMode`.
2. `router_task_prepare` with a stable `clientTaskId`, a `scopeKey`, `projectId: null` (dynamic directory) or a named project, the `workdir`, the `backend` tuple, the `assignment`, and the full `policy`. Nothing runs yet.
3. `router_task_start` with `authorization = {revision, expiresAt (≤60 s ahead), promptSha256, contractSha256, fallbackPlanSha256}`. Every digest appears in the prepare snapshot except `promptSha256`, which is the SHA-256 of the exact prompt bytes and which the client computes itself.
4. Loop on `router_events_read` (`waitSeconds` up to 20). Store your cursor only after you have processed the events.
5. Handling events:
   - `permission.requested`: answer with `router_permission_reply` (`allow_once` / `deny_once`).
   - `authorization.required`: re-check your own gates, then `router_task_authorize` with `transitionSha256` from the request.
6. At `QUIESCENT`: read `router_task_result` / `router_turn_text_read`, then call `router_task_close`. Watch for `CLOSED` with `cleanup.ownerReleased: true`.
7. To stop early: `router_task_cancel`, then wait for `CLOSED`.

Retries: on a transport error, repeat the **same** call with the **same** `idempotencyKey`. Do not invent a new key.

UNKNOWN is an attention state. It never means success and never permits a second task in the same scope.

## 4. Disable and drain

- Set `taskService.enabled: false` and restart the router.
- If no task is left that is not CLOSED, the socket is not created, and the MCP server returns `SERVICE_UNAVAILABLE`.
- Otherwise the service starts in **drain mode**:
  - `router_task_prepare` and `router_task_start` are refused.
  - Queries, seal, cancel, close, permission and authorization replies, and recovery keep working.
  - The log lists the task ids that are still live.
  - Close or cancel them, and the next restart with no live tasks removes the socket.

## 4a. Planned restart (handoff)

Restart the router with `bun run router:restart -- <launchd label>` (or `launchctl kickstart -k gui/$(id -u)/<label>`). On SIGTERM the router hands its running tasks to the next one instead of leaving them to recovery:

1. Every mutation is refused with `SERVICE_UNAVAILABLE` (`retryable: true`, `sideEffects: none`). Reads keep working until the endpoints close a moment later.
2. For each task with a running turn, the backend persists what the next router needs (claude/agy/codex tmux: `<runDir>/tmux-handoff.json`, the reply wait's transcript anchor; codex/exec and OpenCode: their stored ids already suffice) and the attempt records `owner.handoff`. The whole step is capped at 5 s.
3. The new router takes each one back as the **same owner** (`owner.resumed`; same `executionId`, generation and `controlVersion`): no `task.unknown`, no `needsAttention`, no resent input. A tmux turn is re-read from its anchor, so text written while no router was running arrives, exactly once, and a turn that ended meanwhile completes at once.
4. A pending permission request stays pending under the same `permissionRequestId`; answer it on the new router as usual. A reply whose keystroke was never confirmed is applied again when the prompt shows.

A task that cannot be handed off (input not yet pasted, deadline reached, a backend that cannot resume a turn) takes the crash path: UNKNOWN, then reconcile. `router:restart` prints, per running task, `resumed` or `unknown` and exits non-zero if any was not taken back.

Client side: retry a refused or failed call with the **same** `idempotencyKey` after a few seconds; event cursors stay valid across the restart, and a cut-off long poll is simply issued again.

Limits: only planned restarts (SIGTERM/SIGINT). A Feishu chat reply in flight at the restart is not handed off.

## 5. Rollback

1. Disable as in §4.
2. Revert the branch.
3. Optionally delete `~/.claude/channels/feishu/task-service/`. That removes all task state and does not touch `router.db`, chat routing, or `access.json`.

## 6. Stuck UNKNOWN tasks

1. Inspect the task:

   ```sh
   bun task-service/admin.ts inspect <taskId>
   ```

2. Check the backend by hand, using the owner facts from `inspect`:

   | Backend | What to check |
   |---|---|
   | OpenCode | 2.4.x: `GET /api/session/active` and the session's `/message` (an `idle` item ends the turn). 1.x: session status in `opencode serve` |
   | Claude / agy / Codex | The workdir's tmux session (`tmux ls`, `tmux capture-pane -p -t <session>`): confirm no turn is still running |

3. Only once you have confirmed that nothing the task owns is still running:

   ```sh
   bun task-service/admin.ts release <taskId> --verified-by "checked pid 1234 gone at 14:05"
   ```

   This records `owner.reconciled` with `source: "operator"` and your note, then closes the task.

## 7. Logs and redaction

- Service logs go to the router debug log (`router-debug.log`, `dbg`) with the prefix `task-service:`.
- The MCP server logs to stderr only. Its stdout is JSON-RPC.
- Event payloads never carry tool arguments or tool output. Tool and permission descriptions and backend diagnostics pass through `safeSummary`, which redacts bearer tokens, API keys, passwords and credentials in URLs.
- Prompts are stored only in `task_prompts` (needed to dispatch fallback attempts). They are never returned by any read and are purged after 30 days.
- Per-attempt run files (`runs/<id>/prompt.txt`, `stdout.jsonl`) are mode 0600 inside 0700 directories.

## 8. Retention

An hourly job does the following:

- deletes events of tasks CLOSED more than 7 days ago
- deletes result bodies (final texts, prompts) of tasks CLOSED more than 30 days ago, after which reads return `RESULT_EXPIRED`
- never prunes task, operation or attempt tombstones, or anything belonging to an active or UNKNOWN task

## 9. Capability inventory (phase 1)

All backends run through the router's existing execution objects. A task on a workdir uses that workdir's session (the same one chat uses), and a new workdir gets a new session.

| kind/mode | permission modes | fallback triggers (before delivery) | notes |
|---|---|---|---|
| `opencode/http_sse` | broker, backend_policy | backend_unavailable, startup_failed, rate_limited, provider_unavailable | **OpenCode 2.4.x** (`agents.opencode.nativeV2`, the default): `OpenCodeV2TaskBackend`, one session per execution attempt on the same `opencode serve` (deterministic `ses_` id, so open is retry-safe; the session is kept for audit). The prompt id is idempotent, so a lost acknowledgement is re-sent safely. State is re-derived from `/inbox`, `/message` and `/permission` on every poll, so observation survives a router restart. In `broker` mode each task session asks for every `shell` command and every `edit` (OpenCode files both write and edit under `edit`), so the MCP client decides them; reads are allowed. `backend_policy` sessions are read-only: `shell` and `edit` are denied without asking; reads and web search run. `toolName` is the OpenCode action (`shell`, `edit`). Basic auth from `agents.opencode.passwordEnv`. `toolProfile` `{webSearch, sandbox: read-only (session rules, no OS sandbox), hostUserTools: true, outputSchema: true, reportsEffectiveModel: true}`: OpenCode has no structured output, so the router appends the schema to the prompt and validates the final message with ajv; a schema the router cannot compile is refused at prepare (`INVALID_REQUEST`; drafts 04/07, 2019-09 and 2020-12 are understood); a non-matching answer fails the turn (`execution_failed`, reason and the answer's first 300 characters in `stopReason`) and never reaches the client; a matching one is returned as compact JSON. `effectiveModel` is the reply's `providerID/id`. `webSearchCount` counts completed `websearch` tool calls; `webSearch` is true only when `GET /api/websearch/provider` lists a provider (without one every search is cancelled). **OpenCode 1.x** (explicit `nativeV2: false`): the router's `OpenCodeAdapter`, one session per workdir (`task:workdir:<dir>` binding), a busy session is refused; against a 2.x server this backend reports unavailable. |
| `claude/tmux` | broker (menus), backend_policy (auto-deny) | backend_unavailable, startup_failed, authentication_invalid (+ authentication_invalid at clean_failure) | The router's `tmuxClaude`, shared with chat. A busy session is refused. Preflight runs `claude auth status --json`; a first-request `verification_required` / `authentication_failed` API error is the clean-failure auth case. |
| `agy/tmux` | broker (menus), backend_policy (auto-deny) | backend_unavailable, startup_failed | The router's `tmuxAgy`, shared with chat. The quota cooldown is respected. |
| `codex/tmux` | broker (menus), backend_policy (auto-deny) | backend_unavailable, startup_failed | The Codex profile on the shared tmux manager |
| `codex/exec` | backend_policy only | backend_unavailable, authentication_invalid, startup_failed (+ authentication_invalid, quota_exhausted, rate_limited at clean_failure) | One `codex exec` process per attempt; user config.toml ignored, private HOME. Default: read-only sandbox in a private scratch dir, `toolProfile` `{webSearch, sandbox: read-only, network: disabled, hostUserTools: false, outputSchema: true, reportsEffectiveModel: true}`, effects always `none`. With `exec.workspaceRoot`: writable shared workspace with unrestricted network, retained per-attempt `artifactDir`, `toolProfile.sandbox: workspace-write`, `network: unrestricted`, effects `unknown` once any tool ran. Preflight only checks that `$CODEX_HOME/auth.json` exists; an expired or rejected login shows up as codex's own turn error ("access token could not be refreshed" / "unexpected status 401") and is the clean-failure auth case. stderr is never classified. |
| `fake/exec` | broker, backend_policy | all | Tests only (`backends.fake.enabled`) |

`router_capabilities` reports `toolProfile` for each backend (`null` = the agent inherits the host user's CLI tools, MCP servers and plugins).

A tmux turn in flight is followed from router memory. A **planned** restart hands it to the next router (§4a). If the router dies without one (crash, `kill -9`, reboot), the task is briefly UNKNOWN while the next router reads the CLI's own transcript (Claude only) for the prompt it sent:

- session still there: the turn is followed again (`ACTIVE`), or completed if it finished meanwhile
- session gone: the recorded outcome stands (an achieved goal, or a turn Claude recorded as finished, is `completed`); anything else is `failed` (`session_gone`)
- session in use by another message: it stays UNKNOWN and is retried every 30 s
- session gone and no transcript was ever created: `failed`, the input never arrived
- no proof that the prompt arrived: it stays UNKNOWN; use `router_task_cancel` or `admin.ts release`

A turn found this way gets 15 s to be read before an already-passed run deadline applies. Messages typed into the session by hand while no router ran count as part of the turn. Codex and agy tmux turns still stay UNKNOWN after a crash. Input is never resent.

Claude Code's folder-trust prompt fails a task before delivery (`startup_failed`); the router never answers it. Trust a parent folder once to cover all temporary workdirs under it.

Not advertised in phase 1: clean-failure fallback (except Claude's auth failure), checkpoint handoff, same-owner reset resume, native `/goal` on backends other than `claude/tmux`, multi-turn (`router_task_add_turn` returns `UNSUPPORTED_CAPABILITY`).
