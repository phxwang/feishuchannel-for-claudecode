/** Thin `tmux` subprocess wrapper shared by the tmux manager and profiles. */

export interface CommandResult {
  ok: boolean
  stdout: string
  stderr: string
  /** No answer within the limit. Whether the command took effect is unknown. */
  timedOut: boolean
}

/** tmux answers in milliseconds; this only has to outlast a badly overloaded machine. */
const TMUX_TIMEOUT_MS = 15_000

/**
 * Run a command to its end, or give up after `timeoutMs`. Always settles: a
 * reply wait polls tmux in a loop, so one call that never returned would
 * silently stop that loop for good (found live).
 */
export async function runCommand(
  argv: string[],
  opts: { stdin?: string; timeoutMs?: number } = {},
): Promise<CommandResult> {
  // `stdin` feeds the command's standard input (e.g. `load-buffer -`), so a
  // large payload never has to fit tmux's command-length limit as an argument.
  const stdin = opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin])
  const timeoutMs = opts.timeoutMs ?? TMUX_TIMEOUT_MS
  const proc = Bun.spawn(argv, { stdin, stdout: 'pipe', stderr: 'pipe' })
  const finished = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]).then(([stdout, stderr, exitCode]): CommandResult => ({ ok: exitCode === 0, stdout, stderr, timedOut: false }))
  let timer: ReturnType<typeof setTimeout> | undefined
  const gaveUp = new Promise<CommandResult>(resolve => {
    timer = setTimeout(() => {
      proc.kill('SIGKILL')
      resolve({ ok: false, stdout: '', stderr: `${argv.slice(0, 2).join(' ')} timed out after ${timeoutMs} ms`, timedOut: true })
    }, timeoutMs)
  })
  try {
    return await Promise.race([finished, gaveUp])
  } finally {
    clearTimeout(timer)
    finished.catch(() => {})  // may still reject after the timeout already answered
  }
}

export function runTmux(args: string[], opts: { stdin?: string } = {}): Promise<CommandResult> {
  return runCommand(['tmux', ...args], opts)
}

/**
 * Whether a tmux session exists. No answer is not a "no": treating it as one
 * would end a live turn as "session gone" or spawn a second CLI.
 */
export async function sessionExists(name: string, run: typeof runTmux = runTmux): Promise<boolean> {
  const r = await run(['has-session', '-t', name])
  return r.ok || r.timedOut
}
