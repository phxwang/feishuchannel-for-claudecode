/** Test fixture: a fake `codex` binary for codex/exec tests. */
import { chmodSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'

/**
 * Fake codex: records argv/stdin/env under $CODEX_HOME, then plays the
 * scenario named in $CODEX_HOME/scenario.
 */
export const FAKE_CODEX = `#!/bin/bash
H="$CODEX_HOME"
printf '%s\\n' "$@" > "$H/last-args"
env > "$H/last-env"
pwd > "$H/last-cwd"
cat > "$H/last-prompt"
MODEL=default-model
prev=""
for a in "$@"; do [ "$prev" = "--model" ] && MODEL="$a"; prev="$a"; done
TH="th-$$"
SC=$(cat "$H/scenario" 2>/dev/null || echo complete)
echo '{"type":"thread.started","thread_id":"'"$TH"'"}'
if [ "$SC" != "crash" ]; then
  mkdir -p "$H/sessions/2026/12/07"
  printf '%s\\n%s\\n' '{"type":"session_meta","payload":{}}' '{"type":"turn_context","payload":{"model":"'"$MODEL"'"}}' > "$H/sessions/2026/12/07/rollout-2026-12-07T00-00-00-$TH.jsonl"
fi
echo '{"type":"turn.started"}'
case "$SC" in
  complete)
    echo '{"type":"item.started","item":{"id":"i1","type":"web_search","query":""}}'
    echo '{"type":"item.completed","item":{"id":"i1","type":"web_search","query":"q"}}'
    echo '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"{\\"answer\\":\\"ok\\"}"}}'
    echo '{"type":"turn.completed","usage":{}}'
    exit 0 ;;
  write_artifact)
    # A shell command saves a file to the task's artifact directory (writable workspace mode).
    echo '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"save","status":"in_progress"}}'
    printf 'artifact from %s' "$TH" > "$ROUTER_TASK_ARTIFACT_DIR/out.txt"
    echo '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"save","status":"completed"}}'
    echo '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"{\\"answer\\":\\"saved\\"}"}}'
    echo '{"type":"turn.completed","usage":{}}'
    exit 0 ;;
  command_then_usage_limit)
    # A shell command ran (it may have written files or reached the network), then the usage limit ran out.
    echo '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"curl","status":"in_progress"}}'
    echo '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"curl","status":"completed"}}'
    echo '{"type":"turn.failed","error":{"message":"You'"'"'ve hit your usage limit. Try again later."}}'
    exit 1 ;;
  fail)
    echo '{"type":"turn.failed","error":{"message":"model is not supported"}}'
    exit 1 ;;
  hang)
    trap 'exit 130' INT TERM
    while true; do sleep 0.05; done ;;
  crash)
    exit 3 ;;
  cjk)
    printf '%s' '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"苹果'
    sleep 0.1
    printf '\\345\\205'
    sleep 0.1
    printf '\\254司🍎新闻"}}\\n'
    echo '{"type":"turn.completed"}'
    exit 0 ;;
  reconnect)
    echo '{"type":"error","message":"Reconnecting... 1/5"}'
    echo '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"after retry"}}'
    echo '{"type":"turn.completed"}'
    exit 0 ;;
  nonewline)
    printf '%s' '{"type":"turn.completed"}'
    exit 0 ;;
  auth_expired)
    # Recorded from codex-cli 0.169.1 with an expired ChatGPT login.
    echo 'ERROR codex_login::auth::manager: Failed to refresh token: Your access token could not be refreshed. Please log out and sign in again.' >&2
    echo '{"type":"error","message":"Your access token could not be refreshed. Please log out and sign in again."}'
    echo '{"type":"turn.failed","error":{"message":"Your access token could not be refreshed. Please log out and sign in again."}}'
    exit 1 ;;
  auth_401)
    # Recorded from codex-cli 0.169.1 with a rejected API key (ids shortened).
    echo '{"type":"error","message":"Reconnecting... 1/5 (unexpected status 401 Unauthorized: Incorrect API key provided: sk-inval****0000., url: https://api.openai.com/v1/responses, auth error: 401, auth error code: invalid_api_key)"}'
    echo '{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Incorrect API key provided: sk-inval****0000., url: https://api.openai.com/v1/responses, auth error: 401, auth error code: invalid_api_key"}}'
    exit 1 ;;
  usage_limit)
    # Message text from codex-cli 0.169.1 (UsageLimitReached), shape as auth_expired.
    echo '{"type":"error","message":"You'"'"'ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:05 PM."}'
    echo '{"type":"turn.failed","error":{"message":"You'"'"'ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:05 PM."}}'
    exit 1 ;;
  tool_then_usage_limit)
    # A user MCP tool ran, then the usage limit ran out mid-turn.
    echo '{"type":"item.started","item":{"id":"t1","type":"mcp_tool_call","server":"crm","tool":"update","status":"in_progress"}}'
    echo '{"type":"item.completed","item":{"id":"t1","type":"mcp_tool_call","server":"crm","tool":"update","status":"completed"}}'
    echo '{"type":"turn.failed","error":{"message":"You'"'"'ve hit your usage limit. Try again later."}}'
    exit 1 ;;
  auth_crash)
    # Auth error event, then the process dies before any turn end.
    echo '{"type":"error","message":"Your access token could not be refreshed. Please log out and sign in again."}'
    exit 1 ;;
  reconnect401_then_fail)
    # A transient 401 that codex recovered from, then an unrelated failure.
    echo '{"type":"error","message":"Reconnecting... 1/5 (unexpected status 401 Unauthorized: transient)"}'
    echo '{"type":"turn.failed","error":{"message":"model is not supported"}}'
    exit 1 ;;
  reconnect401_then_crash)
    # A transient 401, then progress, then the process dies without a turn end.
    echo '{"type":"error","message":"Reconnecting... 1/5 (unexpected status 401 Unauthorized: transient)"}'
    echo '{"type":"item.completed","item":{"id":"i2","type":"agent_message","text":"partial"}}'
    exit 3 ;;
  mcp401_crash)
    # A 401 from an MCP transport on stderr is not a codex login failure.
    echo 'ERROR rmcp::transport::worker: worker quit with fatal: UnexpectedServerResponse("HTTP 401: invalid_issuer")' >&2
    exit 3 ;;
esac
`

/** Writes the fake binary and a logged-in CODEX_HOME under `root`. */
export function installFakeCodex(root: string, scenario: string): { bin: string; codexHome: string } {
  const bin = join(root, 'codex')
  writeFileSync(bin, FAKE_CODEX)
  chmodSync(bin, 0o755)
  const codexHome = join(root, 'codex-home')
  mkdirSync(codexHome, { recursive: true })
  writeFileSync(join(codexHome, 'auth.json'), '{}')
  writeFileSync(join(codexHome, 'scenario'), scenario)
  return { bin, codexHome }
}
