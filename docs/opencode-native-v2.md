# OpenCode native v2 insertion and delivery (feature-gated)

Status: implementation for isolated acceptance testing, **not deployed and not production-certified**. Legacy remains the default.

**Target protocol: OpenCode 2.4.x** (`opencode serve`, verified on 2.4.5; the EC2 host runs 2.4.6). Earlier drafts of this mode targeted a pre-release v2 API (`session.next.*` events, `/api/session/{id}/history` and `/event`) that 2.4.x does not have. The legacy adapter (`nativeV2: false`) only speaks the OpenCode 1.x API; against a 2.x server its health check now reports unhealthy instead of mistaking the web UI's `200 text/html` for a status response.

**Auth:** when the server sets `OPENCODE_SERVER_PASSWORD`, put the same value in the router's environment and name that variable in `passwordEnv`. The router sends HTTP Basic auth as user `opencode` (both adapters, all requests and event streams). Bearer is rejected by every OpenCode version checked. Reference design: https://feishu.cn/docx/HRDDd2QGnomWolxn1KdcvMJ7n24 (v2.1).

## Enable only in an isolated test route

The optional `agents.opencode` flags all default to false:

```yaml
agents:
  opencode:
    type: opencode
    baseUrl: http://localhost:4096
    requestTimeoutSeconds: 10
    taskTimeoutSeconds: 3600
    taskHardCapSeconds: 28800
    maxConcurrency: 4
    nativeV2: false
    streamText: false
```

Native mode always shows a progress card; there is no separate flag for it. (`progressCards` was removed; an old config that still sets it loads fine and the key is ignored.)

To enable these for one project only, override them under that project — every other OpenCode group keeps inheriting the global (default-off) values:

```yaml
projects:
  qttresearch:
    workdir: /path/to/qttresearch
    allowedAgents: [claude, opencode]
    opencode:
      nativeV2: true
      model: deepseek/deepseek-flash   # providerID/modelID; required for a new native session
      # streamText: true
```

Project-level values win over `agents.opencode`; unset keys inherit. `agents.yaml` is read at router startup, so restart the router after changing these flags (and don't restart/toggle while that project has an active turn).

Per-chat thinking effort is configured in `access.json` on that chat's agent policy. The model is preserved unless one is supplied; any change is applied only when the session is idle, immediately before a fresh turn — never mid-execution:

```jsonc
{
  "groups": {
    "oc_qttresearch": {
      "workdir": "/path/to/qttresearch",
      "agent": { "primary": "opencode", "fallback": null, "variant": "high" }
    }
  }
}
```

For `deepseek-flash` the available variants are `low`, `high` and `max`. `agent.model` (also `providerID/modelID`) takes precedence over the project-level default.

`nativeV2` selects a separate native API session/coordinator, not a new field on legacy `prompt_async`. Native bindings use the existing conversation key plus `:native-v2`; legacy bindings, session selection and permission handling are untouched. Do not toggle this flag during an active execution. `streamText` only affects native mode. With streaming off, authoritative final text is still delivered.

Native mode resolves its model from the per-chat `agent.model`, then the project-level `opencode.model`; a new session gets that model (and variant) at creation, and a reused session is switched only when idle. It does **not** migrate legacy history or legacy model configuration. Existing attachment prompts continue using the router's existing text/path context; v2 tool-produced data-URI attachments are collected from authoritative message projections. Arbitrary URL/file references are not fetched automatically.

## User semantics

- Ordinary messages default to `delivery: steer`: while busy they join the current execution group, observer, text owner and progress card. Admission is acknowledged as “submitted, awaiting executor reception”, not “processed”. The next safe step boundary may be after a long-running tool; no instant preemption is promised.
- `/queue <task>` explicitly admits a separate group with `delivery: queue`. It is not declared consumed until the input leaves `/inbox` and appears as a user item in `/message`.
- `/stop` uses native `/interrupt`, not abort-and-resubmit. Pending input is not deleted. The coordinator becomes suspended so a later prompt can never wake that pending work; the chat's next message unbinds it and starts a fresh OpenCode session (the old one is left as is for inspection). Detected foreign input does the same.
- Native API failures never fall back to legacy or automatically repeat the prompt. A lost admission acknowledgement is `outcome_unknown`; the same deterministic ID remains associated with the source message and is observed, not resubmitted.
- Input IDs use `msg_` plus a session/source-message SHA-256 prefix (26 hex characters). `POST /prompt` is idempotent per id (verified: the same id twice yields one user message and one turn). Within one process exact duplicate events return the same result. A conflicting duplicate is rejected. No crash-recovery/exactly-once guarantee is made.

## Ownership and completion

The coordinator key contains endpoint, realpath directory and session. Only one source conversation may own its active/queued groups. Reusing a persisted native session first requires bounded idle proof (`/api/session/active`) and an empty `/inbox`; an active session or one with queued input is not silently adopted/woken after router restart.

**Authoritative state is `/inbox` + `/message`, never the live stream.** OpenCode 2.4.x has no replayable per-session event history (the experimental `/api/experimental/session/{id}/log` returns only its `log.synced` marker), so the coordinator re-derives everything that matters from the stored items:

- Ownership: in `/message` order, each of our user inputs (by id) owns the `assistant` and `idle` items up to the next user input. A foreign *user* input after ours suspends the coordinator and suppresses that work's output; the agent's own synthetic/compaction items do not.
- Completion: every input of the group has left `/inbox`, the session is not in `/api/session/active`, and the group's last owned item is an `idle` item. `idle.outcome` other than `succeeded` closes the group with `execution_<outcome>` and the error message; the text produced so far is still delivered.
- `/message` is read newest-first and only back to the oldest open input (bounded pages), so a long session costs only its tail. The first page asks `order=desc`; later pages send only the cursor, which carries the order (2.4.5 rejects `order` together with `cursor` with 400). The end of the list is an empty page. An input that never reached the server is simply not found: its group ends by its own timeout, others are unaffected.
- A group ends only when an `idle` item follows its latest input and latest assistant step, so an earlier execution's `idle` never closes a group whose steered/queued input is still running.

The global `/api/event` stream (volatile by contract) is used for live progress only: tool start/finish (tool names from `session.tool.input.started`), completed text parts (`session.text.ended`, keyed by `ordinal` — the index among the message's text parts, matching the stored content), and early ownership (`session.inbox.delivered` → `session.step.started`). The coordinator subscribes before posting an input, filters by `sessionID`, de-duplicates by the per-session `durable.seq`, and reconnects on its own. A permission whose source step was missed live is attributed from `/message` before it is surfaced. Polling is serialized (no overlapping reader/poller or duplicate ownership mutation).

Native progress consumes **completed text parts**, not token deltas. Final reconciliation filters stored assistant items by ownership and keeps their text parts in order. The successful legacy task-timeout implementation is unchanged.

## Delivery and display guarantees

- Text snapshots coalesce at 750 ms with one serial sender and per-message/part confirmed-delivery cursors. A streamed “checking…” cannot suppress a different final assistant's conclusion.
- Appending requires prefix consistency. Non-prefix revisions use an explicit final “updated version”; ambiguous send acknowledgements use a labeled resend, never an exactly-once claim. No blind automatic send retry is enabled until Feishu idempotence/rate-limit semantics are proven.
- Unicode surrogate pairs and whitespace are preserved under the existing 4096 UTF-16-unit chunk budget. Actual Feishu limit verification remains a rollout prerequisite.
- Snapshot backlog is bounded (256 parts/512 KiB), then streaming degrades to authoritative reconciliation. Final text delivery has a 30-second budget and every native SDK HTTP operation (including token acquisition and uploads) a 5-second transport timeout. Over-budget/error output is explicitly reported as delivery failure, not “replied”; automated long-answer document/file fallback is not implemented in this increment.
- Cards are optional, independent of execution and text sends: 1.5-second latest-state coalescing, 15-second heartbeat, one serial patch chain, suppression after three consecutive ordinary patch failures, and idempotent terminal patch after any earlier patch. Parallel same-name tools use message/part/call identity; terminal tools never become running again. Permissions are a set with source-message ownership; permission replies bypass output queues.
- Public tool summaries use the tool name only, not raw command/input. Known secret forms are redacted before truncation/escaping. Regex redaction is not a general-purpose data-loss-prevention boundary.
- Attachment sending retains existing best-effort behavior; terminal wording says “attachment attempted”, not confirmed delivery. Aggregate multi-chat limits, jitter/Retry-After-aware retries, and native long-answer file delivery require further acceptance work.
- Closing removes the group and freezes its output. Late ordinary events cannot revive its card. Timeout/interrupt can flush owned completed text marked incomplete; timeout explicitly says remote execution may still be running rather than falsely claiming remote stop. Native timeouts use the actual configured idle/hard limits.

## Resource limits

Per coordinator: 32 pending groups, 4096 retained input identities, 1 MiB SSE framing buffer, 4 MiB per JSON response, 20 newest-first message pages (100 items each) per projection. The router caps native coordinators at 256. Limits fail explicitly rather than silently guessing turn ownership. A full input ledger requires a new/rebound session; it is not evicted in a way that could reexecute duplicate input.

## Evidence and tests: OpenCode 2.4.5 (2026-12-08)

Against a local `opencode serve` 2.4.5 with `OPENCODE_SERVER_PASSWORD` set and `deepseek/deepseek-flash`:

- `/api/info`: no auth → 401, Bearer → 401, Basic `opencode:<password>` → 200.
- `/api/session/{id}/history` and `/api/session/{id}/event` are absent from `/openapi.json`; the 1.x `/session/*` paths are gone and unknown paths answer `200 text/html`.
- Same prompt `id` posted twice: both 200 with the same inbox item; one user message, one turn.
- Live event order for one turn: `inbox.enqueued` → `execution.started` → `inbox.delivered` → `step.started` → `text.started/delta/ended` → `step.ended` → `execution.succeeded`, all with a contiguous per-session `durable.seq` (except `text.delta` and `usage.updated`).
- `adapters/opencode/v2-coordinator.live.test.ts` (opt-in, `OPENCODE_LIVE=1`) drives the coordinator through the real server: Basic vs Bearer, a plain reply, a turn with a bash tool (live text keys equal the final ones), three turns on one session read in 2-item pages (each reply excludes the earlier ones), and `/stop` interrupting a running tool.

Not yet verified: a Feishu group end to end, and permission prompts from a real server (the reply body `{decision: once|reject}` and `source.messageID` are taken from the 2.4.5 OpenAPI).

## Earlier evidence (2026-11-13, OpenCode 1.18.15, pre-release v2 API; superseded)

Read-only `/global/health` on the installed service reported version 1.18.15. Its `/doc` exposes both legacy and native API families. In isolated `/tmp/feishuchannel-steer-probe-20261113` sessions only:

- Native session creation, steer/queue admission with `resume:false`, deterministic IDs, durable history pagination, and projection shapes succeeded.
- Admission did not itself create a visible user projection. An executing native probe subsequently produced `session.next.prompted`, confirming actual consumption is distinct.
- Exact same-ID/same-payload replay returned the original admission sequence; different payload/delivery returned HTTP 409. This differs from current upstream `dev` prose; implementation never relies on first-wins payload mutation.
- A controlled model/tool probe did not reach `step.started` or a tool within 85 seconds. Only that isolated session was interrupted. Therefore **real busy-tool insertion/queue timing remains unverified**, not disproven and not certified.
- No business session injection, deployment, service restart, live router configuration edit or live Feishu message/card acceptance test was performed.

Mock regressions (`v2-coordinator.test.ts`, shaped after the 2.4.5 run) cover busy A + B/C steer, explicit queue, idle/admission races, duplicate/ambiguous acknowledgements, cross-chat/foreign input isolation, source-owned permissions, configured timeouts, serial terminal card races, same-name parallel tools, prefix/revision/Unicode delivery and final completion after partial streaming.

Run:

```sh
bun install --ignore-scripts --frozen-lockfile
bun test
bun run check:opencode
bun build router.ts --target=bun --outfile=/tmp/feishuchannel-router-check.js
git diff --check
```

There is no Python test suite in this Bun/TypeScript project; `pytest` is not applicable. Keep every live feature flag **off** until the real multi-minute tool, native B/C insertion + queue order, authorization, forced SSE loss, and Feishu-visible final delivery/card acceptance scenarios pass in an explicitly isolated test route.
