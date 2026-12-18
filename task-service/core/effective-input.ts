/**
 * The input each fallback candidate receives. Every candidate gets the frozen
 * assignment as is, except when a native_goal task opted in to
 * `nativeGoalFallback: "text"`: fallback candidates without native goal
 * support then get the goal condition as ordinary text. Which candidates
 * those are is frozen at prepare. Pure.
 */
import type { BackendCapabilities } from '../backends/backend'
import { sha256Hex } from '../jcs'
import type { InputKind, TaskRecord } from '../model'

const GOAL_PREFIX = '/goal '

/** The goal condition without its command: what a text-only candidate is sent. */
export function goalAsText(goalPrompt: string): string {
  return goalPrompt.slice(GOAL_PREFIX.length).trim()
}

/** Frozen at prepare; null when every candidate receives the assignment unchanged. */
export function planGoalTextInput(prompt: string, caps: (BackendCapabilities | undefined)[]): TaskRecord['goalTextInput'] {
  const candidateIndexes = caps.flatMap((c, i) => (c?.fallback.nativeGoal ? [] : [i]))
  if (!candidateIndexes.length) return null
  return { candidateIndexes, promptSha256: sha256Hex(Buffer.from(goalAsText(prompt), 'utf8')) }
}

export function effectiveInput(task: TaskRecord, candidateIndex: number): { inputKind: InputKind; inputSha256: string } {
  const text = task.goalTextInput
  return text?.candidateIndexes.includes(candidateIndex)
    ? { inputKind: 'text', inputSha256: text.promptSha256 }
    : { inputKind: task.assignment.inputKind, inputSha256: task.assignment.promptSha256 }
}

/** What to submit to this candidate, given the stored assignment prompt. */
export function effectiveSubmission(task: TaskRecord, candidateIndex: number, prompt: string): { inputKind: InputKind; prompt: string } {
  const { inputKind } = effectiveInput(task, candidateIndex)
  return { inputKind, prompt: inputKind === task.assignment.inputKind ? prompt : goalAsText(prompt) }
}
