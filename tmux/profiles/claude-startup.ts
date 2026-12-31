/**
 * Claude Code's "Trust this folder?" startup prompt. It shows the same `❯`
 * as the input box, but text typed into it is lost and Enter picks "No, exit".
 * Only a prompt at the very bottom of the pane counts: a conversation that
 * quotes it is always followed by the input box and status bar.
 */
const TRUST_QUESTION_RE = /trust\b.*\bfolder\?|trust the files in this folder/i
const TRUST_OPTION_RE = /yes,.*\btrust\b/i
const CONFIRM_FOOTER_RE = /enter to confirm/i
/** The prompt spans about six lines; a wrapped path or notice adds a few. */
const PROMPT_LINES = 14

/** Why Claude can't take input yet, or null. */
export function claudeStartupBlocker(plainPane: string): string | null {
  const tail = plainPane.split('\n').filter(l => l.trim() !== '').slice(-PROMPT_LINES)
  const footer = tail[tail.length - 1] ?? ''
  if (!CONFIRM_FOOTER_RE.test(footer)) return null
  if (!tail.some(l => TRUST_QUESTION_RE.test(l)) || !tail.some(l => TRUST_OPTION_RE.test(l))) return null
  return 'Claude Code is asking whether to trust this folder. Run `claude` once in it (or in a parent folder, which covers its subfolders) and choose "Yes, I trust this folder"'
}
