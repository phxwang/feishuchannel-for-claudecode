/**
 * Text of a prompt somebody has to decide on. Unlike `safeSummary`, which
 * feeds public progress lines, this keeps the command readable and verbatim
 * (line breaks, globs, redirects).
 *
 * Redaction must never hide what a command does, so when the two conflict,
 * showing wins: only a plain literal is replaced, never whitespace, quotes,
 * separators, substitutions or redirects. A quoted secret containing any of
 * those is therefore left visible. Every quantifier over a repeatable class
 * is bounded or anchored, so cost stays linear in the input.
 */
export const MAX_PERMISSION_TEXT_CHARS = 8192
const TRUNCATED_SUFFIX = '… [truncated]'
const REDACTED = '[redacted]'

const LITERAL = String.raw`[^\s;&|"'\x60$()<>{}\\,]+`
/** A bare literal, or one wrapped in matching quotes. */
const VALUE = `(?:"${LITERAL}"|'${LITERAL}'|${LITERAL})`
const SECRET_NAME = String.raw`(?:token|password|passwd|secret|(?:api|access|private|secret)[_-]?key)`

const RULES: readonly (readonly [RegExp, string])[] = [
  [/\b(Bearer +)[\w.~+/=-]{8,}/gi, `$1${REDACTED}`],
  [/\b(Authorization: ?Basic +)[\w+/=-]+/gi, `$1${REDACTED}`],
  [/(?<![\w-])(?:sk-|gh[opusr]_|github_pat_|xox[abpr]-)[\w-]{12,}/g, REDACTED],
  [/(?<![\w-])AKIA[A-Z0-9]{16}(?!\w)/g, REDACTED],
  // user:password@ in any URL
  [/(:\/\/[\w.~%+-]{0,128}:)[^\s/@;&|"'`$()<>\\]{1,256}@/g, `$1${REDACTED}@`],
  // NAME=value, name: value, "name": "value". No space after `=`: `TOKEN= cmd` runs cmd.
  [new RegExp(String.raw`(?<![\w-])([\w-]{0,64}?${SECRET_NAME}(?:=|["']?: ?))${VALUE}`, 'gi'), `$1${REDACTED}`],
  // --password value, but not --no-password or a following flag or path
  [new RegExp(String.raw`(?<![\w-])(--(?!no-)[\w-]{0,64}?${SECRET_NAME} )(?![-/~.])${VALUE}`, 'gi'), `$1${REDACTED}`],
  // curl -u user:password, but not docker's -u uid:gid
  [new RegExp(String.raw`(\s(?:-u|--user)[ =]["']?)(?!\d+:\d+(?:\s|$))([\w.@+-]{1,128}:)${LITERAL}`, 'g'), `$1$2${REDACTED}`],
  [new RegExp(String.raw`(\bmysql(?:dump|admin)?\b[^\n;&|]{0,200}? -p)${LITERAL}`, 'g'), `$1${REDACTED}`],
]

/** Everything in C0/C1 except the line feed. */
const CONTROL_CHARS_RE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g

export function permissionText(value: string): string {
  const printable = value.replace(/\t/g, ' ').replace(CONTROL_CHARS_RE, '')
  const text = RULES.reduce((acc, [re, replacement]) => acc.replace(re, replacement), printable)
  return text.length <= MAX_PERMISSION_TEXT_CHARS
    ? text
    : text.slice(0, MAX_PERMISSION_TEXT_CHARS - TRUNCATED_SUFFIX.length) + TRUNCATED_SUFFIX
}
