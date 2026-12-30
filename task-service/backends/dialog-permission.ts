/**
 * Classifies a menu parsed off a tmux CLI pane for the task service (design doc
 * §9.8, §11.6). Only a numbered menu with exactly one one-shot allow option
 * and exactly one deny option is a brokerable permission request; anything
 * else needs a human at the terminal (`interaction.required`).
 */
import { createHash } from 'crypto'
import type { Dialog, DialogOption } from '../../tmux/dialog'

export interface PermissionPair {
  allow: DialogOption
  deny: DialogOption
}

const ALLOW_RE = /^\s*(yes|allow|approve|run|proceed|accept|continue)\b/i
/** Wording that turns an allow into a standing grant — never a one-shot allow. */
const STANDING_RE = /\b(always|every|all|session|remember|permanent(ly)?|future|ask again|from now on|auto[- ]mode)\b/i
const DENY_RE = /^\s*(no|deny|reject|cancel|decline|skip|abort)\b/i

const DIALOG_ID_PREFIX = 'dlg:'

/** Whether a request id came from a tmux menu; a pane shows only one menu at a time. */
export const isDialogRequestId = (id: string): boolean => id.startsWith(DIALOG_ID_PREFIX)

/**
 * Stable id for "this exact menu": context, question and numbered labels, so a
 * redraw keeps the id. The context matters: the question is usually the
 * generic "Do you want to proceed?", identical for every command.
 */
export function dialogRequestId(dialog: Dialog): string {
  const text = [dialog.kind, dialog.context ?? '', dialog.question, ...dialog.options.map(o => `${o.number}. ${o.label}`)].join('\n')
  return `${DIALOG_ID_PREFIX}${createHash('sha256').update(text).digest('hex').slice(0, 32)}`
}

export function findDenyOption(dialog: Dialog): DialogOption | null {
  if (dialog.kind !== 'numbered') return null
  const denies = dialog.options.filter(o => DENY_RE.test(o.label))
  return denies.length === 1 ? denies[0] : null
}

export function permissionPair(dialog: Dialog): PermissionPair | null {
  if (dialog.kind !== 'numbered') return null
  const allows = dialog.options.filter(o => ALLOW_RE.test(o.label) && !STANDING_RE.test(o.label))
  const deny = findDenyOption(dialog)
  return allows.length === 1 && deny ? { allow: allows[0], deny } : null
}

/** What the client sees: the question and options, then what is being asked for (the engine redacts and bounds it). */
export function describeDialog(dialog: Dialog): string {
  const menu = `${dialog.question} [${dialog.options.map(o => `${o.number}. ${o.label}`).join(' | ')}]`
  return dialog.context ? `${menu}\n${dialog.context}` : menu
}
