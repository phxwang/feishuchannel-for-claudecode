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
