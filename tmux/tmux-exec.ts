/** Thin `tmux` subprocess wrapper shared by the tmux manager and profiles. */
export async function runTmux(
  args: string[],
  opts: { stdin?: string } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  // `stdin` feeds the command's standard input (e.g. `load-buffer -`), so a
  // large payload never has to fit tmux's command-length limit as an argument.
  const stdin = opts.stdin === undefined ? 'ignore' : new Blob([opts.stdin])
  const proc = Bun.spawn(['tmux', ...args], { stdin, stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { ok: exitCode === 0, stdout, stderr }
}
