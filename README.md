# Feishu Channel for Claude Code

[![npm version](https://img.shields.io/npm/v/feishuchannel-for-claudecode)](https://www.npmjs.com/package/feishuchannel-for-claudecode)
[![license](https://img.shields.io/npm/l/feishuchannel-for-claudecode)](LICENSE)

A [Feishu (Lark)](https://www.feishu.cn/) channel plugin for [Claude Code](https://docs.anthropic.com/en/docs/claude-code), built on Claude Code's **native [Channel interface](https://docs.anthropic.com/en/docs/claude-code/channels)**. Send messages to a Feishu bot and interact with Claude — right in your chat, with **WebSocket persistent connection** mode requiring no public HTTPS endpoint.

Claude Code is the primary way in — you install the plugin, run `claude-feishu`, and every message from Feishu reaches a live Claude Code instance. But the router behind it isn't limited to Claude: each Feishu group can instead be pointed at an [OpenCode](https://opencode.ai) session, and a group can even **fall back to OpenCode automatically** when its Claude Code worker isn't connected. Same bot, same chat, your choice of backend per group.

```bash
npx feishuchannel-for-claudecode   # one-command install
```

## Multi-Group Router — One Bot, Many Projects (and Backends)

The killer feature: **route different Feishu groups to different Claude Code instances — or to OpenCode** — each working in its own project directory. A single Feishu bot serves your entire team — each group gets its own isolated agent with full project context, and the backend is a per-group config choice, not a code change.

```
                             ┌─ Claude Code (project-a)
Feishu Bot ──→ Router ───────┤─ Claude Code (project-b)
           (single WebSocket)├─ OpenCode      (project-c)
                             └─ Claude Code (project-d), fallback → OpenCode
                                 ▲ Claude Code workers auto-connect via Unix socket
```

**How it works:**
- The **router** holds the single Feishu WebSocket connection and routes messages by `chat_id → project → backend (claude | opencode)`
- For **Claude Code**, each **worker** (server.ts) runs inside a Claude Code instance, registered by its working directory, and connects to the router over a Unix socket
- For **OpenCode**, the router talks directly to an `opencode serve` HTTP/SSE API — no worker process, no manual per-project startup
- The first `claude-feishu` launch **auto-spawns the router** — no manual setup needed
- When all Claude Code workers disconnect, the router **auto-shuts down** after a grace period — this check only counts Claude Code workers, so if you run OpenCode-only groups with no Claude Code project ever connected, run the router as a persistent service instead (see [Running the Router as a Service](#3-running-the-router-as-a-service-recommended-for-anything-long-running))

**Zero-config startup** — just run `claude-feishu` in each project directory:

```bash
cd /path/to/project-a && claude-feishu   # spawns router + connects as worker
cd /path/to/project-b && claude-feishu   # connects to existing router
cd /path/to/project-c && claude-feishu   # connects to existing router
```

Map Feishu groups to project directories in `~/.claude/channels/feishu/access.json`:

```jsonc
{
  "groups": {
    "oc_groupA": { "workdir": "/path/to/project-a", ... },
    "oc_groupB": { "workdir": "/path/to/project-b", ... }
  },
  "defaultWorkdir": "/path/to/default-project"  // DMs route here
}
```

> See [Multi-Group Router Setup](#multi-group-router-setup) for full configuration details, or [OpenCode Backend](#opencode-backend) to route specific chats to OpenCode instead of Claude Code.

## Features

- **Multi-group routing** — One Feishu bot serves multiple Claude Code instances, each in its own project
- **Auto-managed router** — Router spawns on first launch, shuts down when all workers disconnect
- **OpenCode backend (opt-in per group/DM)** — Route specific chats to [OpenCode](https://opencode.ai) instead of Claude Code, with sessions persisted in SQLite across router restarts
- **Claude → OpenCode fallback (opt-in)** — If no Claude Code worker is connected, or Claude Code just hit its usage rate limit, hand that message to OpenCode instead of dropping it (pre-execution cases only, see [Fallback to OpenCode](#fallback-to-opencode))
- **Long OpenCode turns that don't get cut off** — Turns run asynchronously and are observed by polling, so a multi-minute/multi-step turn isn't killed by an HTTP transport timeout (see [OpenCode Backend](#opencode-backend))
- **Claude via tmux (experimental)** — Keystroke-based delivery mode with live progress cards, streaming replies, and interactive dialog cards (see [Claude via tmux](#claude-via-tmux-experimental))
- **Antigravity (agy) backend (experimental)** — Route a chat to the Antigravity CLI running in tmux, with the same progress cards, streaming, permission/model-picker cards and session commands as Claude via tmux; zero config by default, per-directory model/effort/mode overrides (see [Antigravity (agy) via tmux](#antigravity-agy-via-tmux-experimental))
- **Configurable pre-execution fallback** — `agent.fallback` can be `opencode`, `agy` or `claude`; it only fires when the message provably never reached the primary backend
- **Direct messages** — Chat with Claude through Feishu DMs
- **Group chats** — Add the bot to group chats with @mention support
- **Access control** — Pairing-based onboarding, allowlists, and per-group policies
- **Confirm cards** — Interactive confirmation cards for risky actions
- **Permission cards** — Interactive approve/deny cards for tool permission requests
- **Unanswered reminders** — Auto-nudges Claude if a message goes unanswered for 30+ minutes (up to 3 times, escalating intervals)
- **Attachments** — Send and receive files and images
- **Reactions** — Configurable emoji reactions on message receipt
- **Smart connection** — Only connects when launched as a channel, skipping unnecessary connections
- **Graceful shutdown** — Detects parent process exit via ppid polling, preventing orphaned processes

## Prerequisites

- [Bun](https://bun.sh/) runtime
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI installed
- A Feishu (or Lark) workspace with admin access to create apps

## Quick Start

### 1. Create a Feishu App

1. Go to [Feishu Open Platform](https://open.feishu.cn) (or [Lark Open Platform](https://open.larksuite.com) for international)
2. Create a **Custom App** (enterprise internal app)
3. Note the **App ID** (`cli_...`) and **App Secret**
4. Under **Events & Callbacks**, configure two separate tabs:

   **Event Configuration** tab:
   - Switch connection method to **Using persistent connection** (WebSocket mode) at the top of the page
   - Add event: `im.message.receive_v1`

   **Callback Configuration** tab:
   - Also switch to **Using persistent connection** (WebSocket mode)
   - Add callback: `card.action.trigger` (Card interaction callback) — required for confirm card buttons to work

5. Under **Permissions & Scopes**, add:

   | Permission | Purpose |
   |---|---|
   | `im:message` | Send messages |
   | `im:message.receive_v1` | Receive messages |
   | `im:message.p2p_msg:readonly` | Read DM messages |
   | `im:message.group_at_msg:readonly` | Read group @mentions |
   | `im:chat:readonly` | Read chat metadata |
   | `im:resource` | Download attachments |

6. **Publish** the app version so permissions take effect

### 2. Install the Plugin

One command:

```bash
npx feishuchannel-for-claudecode
```

This clones the repo, installs dependencies, registers the Claude Code plugin, and creates the `claude-feishu` shortcut — all automatically.

<details>
<summary>Manual installation</summary>

```bash
git clone https://github.com/phxwang/feishuchannel-for-claudecode.git
cd feishuchannel-for-claudecode
bun install
claude plugin marketplace add .
claude plugin install feishu@feishu-local
```

</details>

### 3. Start Claude Code with the Feishu Channel

```bash
claude-feishu
```

On subsequent launches, `claude-feishu` automatically resumes the session named after the current directory (e.g., a session named `ccmyproject` is matched in the `myproject/` directory). If no matching session is found, an interactive session picker opens.

Or use the full command:

```bash
claude --dangerously-load-development-channels plugin:feishu@feishu-local
```

### 4. Configure Credentials

In your Claude Code terminal:

```
/feishu:auth cli_YOUR_APP_ID YOUR_APP_SECRET
```

Credentials are stored in `~/.claude/channels/feishu/.env` (mode 600).

### 5. Pair Your Account

1. Open Feishu and search for your bot by app name
2. Send any message to the bot
3. The bot replies with a pairing code
4. In Claude Code, run:

   ```
   /feishu:access pair <code>
   ```

5. The bot confirms: *"Paired! Say hi to Claude."*

You're ready — send messages to the bot and Claude will respond.

## Multi-Group Router Setup

> The steps below start with the zero-config ad-hoc flow (fine for quick local testing), but if you're relying on this daily — or running any group on OpenCode, which has no worker to auto-spawn the router — install the router as a persistent service first (**[step 3](#3-running-the-router-as-a-service-recommended-for-anything-long-running)**) and skip step 2's manual spawn-ordering entirely: each `claude-feishu` just connects to the already-running router.

### 1. Configure Group Workdirs

Add `workdir` to each group in `~/.claude/channels/feishu/access.json`:

```jsonc
{
  "groups": {
    "oc_groupA": {
      "requireMention": true,
      "allowFrom": [],
      "workdir": "/path/to/project-a"
    },
    "oc_groupB": {
      "requireMention": true,
      "allowFrom": [],
      "workdir": "/path/to/project-b"
    }
  },
  "defaultWorkdir": "/path/to/default-project"  // DMs route here
}
```

### 2. Start Claude Code Instances

In separate terminals, start Claude in each project directory:

```bash
cd /path/to/project-a
claude-feishu

cd /path/to/project-b
claude-feishu
```

The **first** instance auto-spawns the router (unless a router is already running as a service, in which case it just connects). Subsequent instances connect as workers. The router matches incoming messages by `chat_id → project → backend (Claude Code worker, or OpenCode directly)`.

### 3. Running the Router as a Service (recommended for anything long-running)

The auto-spawn behavior above is convenient for quick starts, but for a machine that stays up (a dev box, a server), run the router as a supervised background service instead — it survives crashes and reboots without depending on any particular `claude-feishu` instance staying alive to relaunch it. Ad-hoc `bun router.ts` or a tmux pane both work for testing, but **once a service is installed, don't also start the router manually** — `router-lock.ts` prevents two routers from serving traffic at once, so a manually-started process will just exit immediately (or fight with the service over the singleton lock).

**macOS (launchd):**

**1. Install** — pick a label (`com.<you>.feishuchannel-router`), then write the plist. Fill in the absolute paths for your setup: `which bun` for the bun binary, the repo's absolute path, and wherever you want logs written.

```bash
mkdir -p ~/Library/LaunchAgents ~/logs   # or wherever you want StandardOut/ErrorPath to live

cat > ~/Library/LaunchAgents/com.you.feishuchannel-router.plist <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.you.feishuchannel-router</string>
  <key>ProgramArguments</key>
  <array>
    <string>/path/to/bun</string>
    <string>/path/to/feishuchannel/router.ts</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>WorkingDirectory</key><string>/path/to/feishuchannel</string>
  <key>StandardOutPath</key><string>/path/to/logs/router.stdout.log</string>
  <key>StandardErrorPath</key><string>/path/to/logs/router.stderr.log</string>
</dict>
</plist>
PLIST

launchctl load -w ~/Library/LaunchAgents/com.you.feishuchannel-router.plist
```

`load -w` starts it immediately and registers it to start on every future login/reboot too — no separate "enable" step needed.

**2. Verify it's actually running:**

```bash
launchctl print gui/$(id -u)/com.you.feishuchannel-router | head -5
# state = running    <- what you want to see
```

**3. Restart** after pulling a code update (`KeepAlive` only relaunches it on an unexpected exit, not on demand):

```bash
launchctl kickstart -k gui/$(id -u)/com.you.feishuchannel-router
# or, with a report on running router-task tasks (each should be handed off and taken back):
bun run router:restart -- com.you.feishuchannel-router
```

A restart sends SIGTERM, and the router hands its running router-task tasks to the next one (see `docs/router-task-mcp-operations.md` §4a).

**Which code change needs which action** — the two halves of this plugin are deployed completely differently:

- **`router.ts` and anything it imports** (`routing/*`, `adapters/*`, `claude-tmux-worker.ts`, `feishu-attachment.ts`, `feishu-download.ts`, `data-uri.ts`, `chunk-text.ts`, `rate-limit-reset.ts`, `reconnect-backoff.ts`, `router-lock.ts`) run as this standalone service, executed directly from the repo's working directory (see `ProgramArguments`/`WorkingDirectory` above). A code change here needs **only a restart** (`launchctl kickstart -k ...`) — there is no separate install step, since the service always re-reads the files from this same path on every launch.
- **`server.ts`** (and `worker-link.ts`) runs as an MCP plugin *inside* each Claude Code process, loaded from `~/.claude/plugins/cache/feishu-local/feishu/<version>/` — a cached copy, not this repo directly. A change here needs the plugin cache refreshed: bump the version in `.claude-plugin/plugin.json` and `package.json`, then `claude plugin marketplace update feishu-local && claude plugin update feishu@feishu-local`, then restart each Claude Code instance (the worker) so it picks up the new plugin version.

**4. Uninstall**, if you go back to ad-hoc/`claude-feishu`-auto-spawn mode:

```bash
launchctl unload -w ~/Library/LaunchAgents/com.you.feishuchannel-router.plist
rm ~/Library/LaunchAgents/com.you.feishuchannel-router.plist
```

**Router-internal status** (connected workers, regardless of how the process was started):

```bash
kill -USR1 $(pgrep -f 'bun.*router.ts')
tail -10 ~/.claude/channels/feishu/router-debug.log
```

## OpenCode Backend

The router can also dispatch a group (or DM) to [OpenCode](https://opencode.ai) instead of Claude Code — useful as an alternative backend for specific projects. This is opt-in per group/DM and has zero effect on anything not explicitly configured.

**Prerequisites:** a running `opencode serve` instance, bound to localhost:

```bash
opencode serve --hostname 127.0.0.1 --port 4096
```

(Run it as a persistent daemon — e.g. via `launchd`/`systemd` — independent of the router's own lifecycle.)

### 1. Declare backends and projects in `agents.yaml`

Create `~/.claude/channels/feishu/agents.yaml` (optional — if this file is absent, everything stays Claude-only with unchanged behavior):

```yaml
version: 1
defaults:
  agent:
    primary: claude
    fallback: null
agents:
  claude:
    type: claude-channel
    socket: /Users/you/.claude/channels/feishu/router.sock
    health:
      workerTtlSeconds: 15
  opencode:
    type: opencode
    baseUrl: http://127.0.0.1:4096
    requestTimeoutSeconds: 30
    taskTimeoutSeconds: 600        # no-progress timeout, re-armed by tool/text activity
    taskHardCapSeconds: 28800      # optional absolute cap (default 8 hours)
    maxConcurrency: 4
projects:
  my-project:
    workdir: /path/to/my-project
    allowedAgents: [claude, opencode]
fallback:
  enabled: true    # see "Fallback to OpenCode" below for exactly what this does
  triggerOn: []              # reserved for a future richer fallback state machine, currently unused
  neverTriggerOn: [permission_denied, user_abort, invalid_request, tool_failure, partial_execution]  # reserved, currently unused
  maxAttempts: 1              # reserved, currently unused
  cooldownSeconds: 300         # reserved, currently unused
  notifyUser: true            # reserved, currently unused
```

`agents.yaml` never decides which project a chat maps to — that's still `access.json`'s job (see below). It only declares which backends exist and which agents each project is allowed to use. Only `fallback.enabled` is actually read by the router today — the other `fallback.*` fields are validated but not yet consulted anywhere in dispatch; they're placeholders for a future richer fallback policy.

`requestTimeoutSeconds` bounds each individual HTTP request to `opencode serve`. `taskTimeoutSeconds` is a **no-progress** timeout: any observed tool, text or permission activity re-arms it, so a legitimate long turn is not killed just for exceeding a fixed wall-clock duration. `taskHardCapSeconds` is the absolute ceiling regardless of progress (default 8 hours) — see [Long turns](#long-turns).

### 2. Opt a group or DM into OpenCode via `access.json`

`access.json` is the single source of truth for chat → project/agent mapping. Add an optional `agent` field to any group entry (or `defaultAgent` at the top level for DMs):

```jsonc
{
  "groups": {
    "oc_groupA": {
      "workdir": "/path/to/my-project",
      "agent": { "primary": "opencode", "fallback": null }
    }
  }
}
```

Any group/DM without an explicit `agent` field stays on Claude, regardless of what's declared in `agents.yaml`. A request for an agent not in that project's `allowedAgents` (or a workdir not declared in `agents.yaml` at all) silently falls back to Claude-only — check `router-debug.log` if a group doesn't behave as expected.

### Long turns

A turn is submitted once to `POST /session/{id}/prompt_async` (which returns immediately) and then observed by polling `/session/status` and reading `/session/{id}/message` once the session is idle. No single HTTP request has to stay open for the duration of the turn, so long multi-step turns (75+ steps, several minutes) are no longer cut off by the HTTP transport with a `connection_failed: The operation timed out.` while `opencode serve` keeps working in the background.

- `requestTimeoutSeconds` bounds each individual HTTP call; `taskTimeoutSeconds` is a no-progress timeout re-armed by tool/text/permission activity, and `taskHardCapSeconds` (default 8 hours) is the absolute cap.
- When a turn is reclaimed, the failure message says why — e.g. `⏱️ OpenCode 任务超时：已运行 1小时1分；已 1小时0分 无新进展；最后活动：工具 bash` — instead of a bare `task_timeout`.
- The adapter submits its own user-message ID and finalizes only from assistant messages whose `parentID` matches that ID, so concurrent or stale turns in the same session can't be mistaken for this one.
- A lost `prompt_async` acknowledgement is ambiguous — the server may already have accepted the prompt — so the adapter watches the exact message ID instead of submitting the prompt a second time.
- Completion requires an idle `/session/status` plus a final assistant message with a completion timestamp (and not a `tool-calls` continuation); stale SSE idle notifications never finalize a turn.
- Permission requests are observed both on the SSE stream and by polling `/permission`, so a dropped stream doesn't strand a task waiting for approval.

### Fallback to OpenCode

Set `agent.fallback: "opencode"` on a group/DM (alongside `primary: "claude"`) and `agents.yaml`'s `fallback.enabled: true` to let that chat fail over to OpenCode. This covers two narrow, safe cases where the message provably never reached Claude, so there's no partial work to reconcile:

- **No Claude Code worker connected** for that project at all.
- **Claude Code is rate-limited.** The worker tails its own transcript for the `error:"rate_limit"` event Claude Code writes when it hits a usage limit, and tells the router it's unavailable until Claude's own stated reset time (`rate-limit-reset.ts` parses text like `"...resets 9:30pm (Asia/Singapore)"` — the IANA zone Claude reports is used directly, so this is correct even across timezones/DST). If that text can't be parsed, it falls back to a fixed 30-minute cooldown (`worker-link.ts`'s `DEFAULT_DEGRADED_MS`), refreshed on each new rate_limit event. The router skips routing to that worker entirely until the window ends.

In either case the router replies with a one-line notice and hands the task to OpenCode instead of showing the usual "no active session" error.

It does **not** cover a Claude worker accepting a task and then failing partway through — that needs real task-state tracking (the design doc's full fallback state machine, `routing/task-machine.ts`), which exists as pure logic but isn't wired into the live dispatch path yet.

**Notes:**
- OpenCode sessions are sticky per conversation and persisted in SQLite (`router.db`) — they survive a router restart. A binding is evicted only when `GET /session/{id}` confirms the session is gone (HTTP 404/410); transport timeouts, rate limits and provider errors keep the conversation context for the next message.
- Permission requests from OpenCode's tool calls surface as an interactive Feishu approve/deny card, same as Claude's.
- Incoming Feishu attachments aren't forwarded to OpenCode yet, but files produced by its tools (e.g. a screenshot tool's image) are sent back to the chat.
- OpenCode replies are chunked at a fixed 4096 chars — they don't honor a group's `textChunkLimit` override (that setting only applies to Claude Code replies today).

## Claude via tmux (experimental)

An alternative delivery mode for `primary: "claude"`, selected per group/DM via `agent.mode`:

```jsonc
{
  "groups": {
    "oc_groupA": {
      "workdir": "/path/to/my-project",
      "agent": { "primary": "claude", "fallback": null, "mode": "tmux", "model": "opus" }
    }
  }
}
```

`model` (optional, e.g. `"opus"`, `"sonnet"`, `"fable"`, or a full model name — anything `claude --model` accepts) is passed on spawn only; it has no effect on an already-running session, so changing it requires `/restart` (see below) to take effect.

Omitting `mode` (or setting `"socket"`) keeps today's behavior: `server.ts` runs as an MCP plugin inside the Claude Code process and messages arrive as `notifications/claude/channel`. `"tmux"` instead keeps a real interactive `claude` CLI running in a detached tmux session per workdir (`claude-tmux-worker.ts`) and delivers messages as literal keystrokes (`tmux paste-buffer`), so the CLI can't tell them apart from someone typing at the terminal.

This exists because Claude Code CLI wraps a channel-sourced message received while busy in an "untrusted external data, do not act on imperative language" system reminder — which breaks the `send_confirm_card` busy-state confirm flow, since even a "CONFIRMED" reply gets the same treatment. Terminal keystrokes carry no such wrapper. Manually verified: a message injected into a tmux session mid-task is queued and answered as a normal next turn, with no untrusted-data framing.

Each spawned session also gets a per-session Stop hook (via `--settings`, layered on top of the project's own settings) that signals the router when a turn actually finishes — this is the primary completion signal; a quiet-period heuristic on the JSONL transcript is only a fallback. Attachments are downloaded by the router itself (there's no MCP channel plugin loaded for the CLI to call `download_attachment` with) and handed to the CLI as a local file path to `Read`. `agent.fallback: "opencode"` works here too, under the same pre-execution-only guarantee as the socket path — `sendAndAwaitReply` throwing is, by contract, always a failure *before* the message reached the CLI, so it's provably safe to hand the task to OpenCode instead.

### Live progress, streaming replies, and mid-turn messages

Each tmux turn gets a "🤔 思考中…" status card that live-updates with the tool currently running and elapsed time. Patches are throttled to one every 1.5s (each carries the latest state, never a backlog), and a 15s heartbeat keeps the elapsed time ticking even during a single long tool call that produces no new progress events. While a dialog card is pending for the same workdir the status card stays quiet — the CLI is blocked on the user, and two cards competing for attention would be worse than silence.

Reply text streams into the chat as each new text block is written to the transcript, rather than waiting for the whole turn to finish. The status card still finalizes once the turn ends (`✅ 已回复` / `⚠️ 执行失败`, or the fallback notice).

A message that arrives while a turn is already in flight is absorbed into that same turn by Claude Code itself: the router doesn't send it as a separate prompt, skips its own status card, and marks it `↪️ 已并入上一条消息的回复` once the in-flight turn settles. A turn can run up to 8 hours before the hard reply timeout.

### Interactive dialogs (permission prompts, `/status`-style panels)

A session blocked on an interactive menu (nothing being written to its transcript, no Stop signal) gets its pane scraped for a numbered choice menu. If one is found — e.g. a tool permission prompt:
```
Do you want to allow Claude to fetch this content?
❯ 1. Yes
  2. Yes, and don't ask again for example.com
  3. No, and tell Claude what to do differently (esc)
```
the router sends a Feishu card with one button per option plus a fixed 🚪 Esc button, every time, as a safe way out even if none of the parsed options turn out to be what you actually want. Clicking a numbered option types that number into the pane and presses Enter; clicking Esc just presses Escape. Detection is deliberately conservative (consecutive options starting at 1, and the menu must be the last thing on screen — tolerating a short, specific list of known trailing decoration like `/model`'s "▸ More models" / effort indicator / "Enter to set as default · ... Esc to cancel" footer, not just any text) specifically so a numbered list inside Claude's own *finished* reply text is never mistaken for a pending menu. An unanswered card times out after 30 minutes; unlike an explicit `/esc`/`/restart` cancellation (which has already dealt with the session its own way and gets no extra keystroke), a genuine timeout also sends a real Escape so the CLI isn't left sitting on an open menu indefinitely.

Cards are built as Feishu interactive-card schema 2.0, which dropped the older `tag: 'action'` button-row wrapper — each option is its own full-width `column_set` row instead.

`/restart` and `/esc` both cancel any dialog this workdir is still waiting on before acting — otherwise a click arriving after a `/restart` would hit a brand-new, unrelated session under the same name.

`/select <n>` is the manual escape hatch for a menu whose layout the parser doesn't recognize (so no card was ever sent): it types option `n` into the pane and presses Enter, exactly like clicking that option on a card would.

A plain tab bar with no numbered options (`/status`'s "Settings  Status   Config   Usage   Stats") also gets a card — one button per tab name — but navigating it is necessarily an *approximation*: which tab is actually focused is conveyed by color/style alone, invisible to a plain-text pane capture, so `parseTabBar` just assumes the panel opened on the leftmost tab and reaches option N by pressing Right (N-1) times, wrapping circularly since there's no Left. After a switch, a screenshot of wherever it actually landed is sent, followed automatically by a fresh card offering the same tab choices again — and that repeat card (and its Right-press math) is relative to the *real* last-clicked tab, not re-assuming leftmost every time, so a chain of switches stays accurate even if the first guess wasn't. That tracking only lives for one message's whole switching chain, though — pressing Esc, or sending a new message later, resets back to the leftmost assumption.

A horizontal slider (`/effort`) gets a card too — one button per level, the current one marked 📍. Clicking a level moves the marker there with Left/Right and presses Enter only once the pane shows it landed; if it didn't, nothing is confirmed and a fresh card is sent. Enter does what the panel's own footer says: it saves the level as the default for new sessions, except `max`, which applies to the current session only. `/effort <level>` skips the panel entirely.

This doesn't catch every possible interactive state — a deeper nested view inside a panel (e.g. `/status`'s own Settings tab, itself a scrollable, searchable list of toggles) has neither a numbered menu nor a plain tab bar to convert, so it still just sits there. For that case, `pane-screenshot.ts` instead renders the pane (ANSI colors included, via `ansi-to-html` + a headless Chromium) to a PNG and sends it as an image — so you can at least see what's on screen, even though clicking into it isn't possible. Falls back to doing nothing (logged, not an error) if this machine has no cached Playwright Chromium build. `/esc` (a bare Escape keypress straight to the session) and `/restart` (kill + respawn) remain the ways to actually get past a stuck panel like this.

Not every slash command produces a real assistant turn at all — a repeat `/model` when the model is already set, for instance, just prints "Kept model as X" instantly with no panel and no Stop-hook signal. That output is recognized too (it's recorded in the transcript as local-command output, not an assistant message) and surfaced the same way a normal reply would be, instead of the router sitting there until the full reply timeout elapses with nothing to show for it.

**Known gaps:**
- Tab-bar navigation (`/status`'s top-level tabs) is a best-effort guess, not a measured fact — it can land on the wrong tab, and the tracking that keeps repeat switches relative to the real last click doesn't survive past Esc or a new message. Deeper nested views inside a panel get a screenshot instead of a card; use `/esc` to actually dismiss one.
- A tmux session survives a router restart (its context isn't lost, unlike socket mode), and the router persists each workdir's `--session-id` in `router.db` so after a restart it reattaches to the exact transcript file. Only if that bookkeeping is lost (e.g. a fresh state directory) does it fall back to "newest transcript by mtime", which can misattribute output if more than one `claude` process targets the same directory.
- Idle tmux sessions are killed after an hour of no messages (`TMUX_IDLE_MS` in `router.ts`).
- The `claude` binary is resolved once at startup (`Bun.which`, then `~/.local/bin/claude` and a couple of other common install paths) rather than trusting PATH inside the spawned tmux pane — found the hard way when a launchd service's stripped PATH didn't include it, see `claude-tmux-worker.ts`'s `resolveClaudeBin`.

## Antigravity (agy) via tmux (experimental)

Routes a group/DM to the [Antigravity CLI](https://antigravity.google) running interactively in a detached tmux session per workdir, through the same machinery as Claude via tmux: live status card, streamed replies, permission/picker cards, `/esc` `/restart` `/select`, stuck-pane screenshots, and pre-delivery fallback.

```yaml
# agents.yaml — the only required change: allow agy for the project
projects:
  myproj:
    workdir: /path/to/myproj
    allowedAgents: [claude, opencode, agy]
```

```jsonc
// access.json
"oc_groupA": { "workdir": "/path/to/myproj", "agent": { "primary": "agy", "fallback": "opencode" } }
```

**One-time setup:** `agy plugin install ./agy-plugin` (done by `bin/install.js` when `agy` is on PATH). The plugin's hooks tell the router when a turn ends; they do nothing outside router-spawned sessions (gated on `FEISHU_AGY_SIGNAL_DIR`).

**Optional settings** (unset = agy's own defaults), most specific wins: access.json `agent.model` / `agent.effort` → `projects.<id>.agy` → `agents.agy`:

```yaml
agents:
  agy: { bin: agy, model: gemini-3.8-flash-high, effort: high, permissionMode: accept-edits }  # permissionMode: accept-edits | auto | plan
projects:
  myproj:
    agy: { model: claude-opus-4-6-thinking }
```

These are spawn-time flags — `/restart` applies a change. `/model` in chat changes the live session through a picker card.

**Behavior differences from Claude via tmux:**
- A message sent mid-turn is **queued** by agy and answered as its own turn (its card shows `⏳ 已排队` until its turn starts), instead of being absorbed into the running turn.
- `/restart` keeps the conversation (`agy --conversation <id>`); `/clear` `/reset` `/new` start a fresh one. Idle sessions are killed after an hour but resume the same conversation on the next message.
- agy's default agent mode is `auto`: edits and safe commands are approved without a card; irreversible actions still ask.
- A quota/spend-cap error marks agy unavailable for that workdir for 30 minutes; new messages go to the fallback.
- `agent.fallback: "agy"` also works from a Claude route (socket or tmux), under the same pre-execution-only rule as OpenCode.

Design notes and live-verified CLI behavior: [docs/agy-integration-plan.md](docs/agy-integration-plan.md).

## Access Management

All access commands are run in your Claude Code terminal via `/feishu:access`.

### Check Status

```
/feishu:access
```

### DM Policies

| Policy | Behavior |
|---|---|
| `pairing` (default) | Unknown users get a pairing code to approve |
| `allowlist` | Unknown users are silently dropped |
| `disabled` | All messages dropped |

```
/feishu:access policy allowlist
```

> **Tip:** Once all your users are paired, switch to `allowlist` to prevent unsolicited pairing requests.

### Manage Users

```bash
# Approve a pairing
/feishu:access pair <code>

# Deny a pairing
/feishu:access deny <code>

# Manually allow a user by open_id
/feishu:access allow ou_xxxxxxxxxxxxxxxxxxxx

# Remove a user
/feishu:access remove ou_xxxxxxxxxxxxxxxxxxxx
```

### Group Chats

Groups are off by default. The bot must be added to the group by a group admin first.

```bash
# Enable a group (responds on @mention only)
/feishu:access group add oc_xxxxxxxxxxxxxxxxxxxx

# Respond to all messages (no @mention needed)
/feishu:access group add oc_xxxxxxxxxxxxxxxxxxxx --no-mention

# Restrict to specific users within the group
/feishu:access group add oc_xxxxxxxxxxxxxxxxxxxx --allow ou_id1,ou_id2

# Remove a group
/feishu:access group rm oc_xxxxxxxxxxxxxxxxxxxx
```

### Delivery Settings

```bash
# React to received messages with an emoji (default: Get)
/feishu:access set ackReaction Get

# Set max characters per message chunk
/feishu:access set textChunkLimit 4096

# Custom mention patterns for group chats
/feishu:access set mentionPatterns ["@claude","@assistant"]
```

## File Layout

```
~/.claude/channels/feishu/
├── .env              # App credentials (FEISHU_APP_ID, FEISHU_APP_SECRET)
├── access.json       # Access control + chat->project/agent mapping (auto-managed)
├── agents.yaml        # Optional backend/infra config: OpenCode, agy, per-project overrides, fallback
├── approved/         # Pairing approval signals (transient)
├── inbox/            # Downloaded attachments
├── debug.log         # Worker (server.ts) debug log
├── router-debug.log  # Router debug log
├── router.sock       # Unix socket workers connect to
├── router.db         # SQLite: conversation bindings, tmux session-id pins, permission callbacks, processed-event dedup
└── router.lock/       # Router singleton lock (prevents duplicate router processes)
```

Antigravity (agy) routing also uses:

```
~/.gemini/config/plugins/feishu-router/   # Router hook plugin (installed from ./agy-plugin)
$TMPDIR/feishu-agy-tmux/<session>/         # Per-session hook signals (Stop.json, last.json)
```

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `FEISHU_APP_ID` | Yes | Feishu app ID (`cli_...`) |
| `FEISHU_APP_SECRET` | Yes | Feishu app secret |
| `FEISHU_ENCRYPT_KEY` | No | Event payload encryption key |
| `FEISHU_ACCESS_MODE` | No | Set to `static` to disable pairing |
| `FEISHU_STATE_DIR` | No | Override state directory path (default `~/.claude/channels/feishu`) |
| `FEISHU_PROJECTS_ROOT` | No | Root directory `agents.yaml` project workdirs must resolve under (default `~/Projects`) |

## How It Works

### Smart Connection

The plugin detects whether it's running under a Feishu channel Claude instance by walking up the process tree and checking for `--dangerously-load-development-channels` with `feishu` in the ancestor's command line. Non-channel Claude instances (e.g., regular `claude` or `claude --channels plugin:discord@...`) skip the Feishu WebSocket connection entirely, keeping the MCP tools available without unnecessary remote connections.

### Orphan Protection

When the parent Claude process exits, the plugin detects the ppid change within 2 seconds and shuts down gracefully. This prevents orphaned `bun server.ts` processes from consuming 100% CPU — a workaround for Bun not reliably firing stdin `end`/`close` events on broken unix domain sockets.

## Testing

```bash
bun test
```

261 tests across 19 files. `server.test.ts` covers access control (gate logic), text chunking, mention detection, permission reply parsing, confirm code generation, and chat authorization. `routing/*.test.ts` covers config loading/validation (including allowed-root canonicalization for symlinked paths), route resolution (`access.json` + `agents.yaml` merge, sanitization), conversation bindings, SQLite storage (including tmux session-id persistence), OpenCode session-eviction rules, and the (currently-unwired) fallback state machine. `adapters/**/*.test.ts` covers the OpenCode async prompt/status-poll client (SSE parsing, permission polling, status-poll completion, multi-step message merging, attachment forwarding, timeout/abort paths), and the Claude adapter's capability boundaries. `claude-tmux-worker.test.ts` covers dialog/tab-bar parsing and reply-completion heuristics; the remaining root-level tests cover attachments, pane screenshots, data-URI decoding, chunking, rate-limit parsing, and reconnect backoff.

## Security

- Credentials are stored with `chmod 600` — only the owner can read them
- Pairing codes expire after 1 hour
- After 2 unapproved messages, senders are silently dropped until the code expires
- Access mutations can only be made from the Claude Code terminal — never from channel messages (prompt injection protection)
- Group chats require explicit opt-in per group

## License

MIT
