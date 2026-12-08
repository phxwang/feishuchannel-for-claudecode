/**
 * Router-side `assignment.outputSchema` for backends without native structured
 * output (OpenCode 2.x): the schema goes into the prompt, and the final message
 * must parse as JSON and validate against it, or the turn fails. Never passes
 * an unchecked answer through.
 */
import Ajv, { type ValidateFunction } from 'ajv'
import Ajv2019 from 'ajv/dist/2019'
import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'

export type Conformed = { ok: true; text: string } | { ok: false; detail: string }

const compiled = new Map<string, ValidateFunction | Error>()
const MAX_CACHED = 32
const FENCE = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i

/** English text appended to the prompt (agents get English router text). */
export function outputSchemaInstruction(schema: Record<string, unknown>): string {
  return [
    'Output format (mandatory): your final message must be only a single JSON value that validates against the JSON Schema below.',
    'No prose before or after it, no code fences. The router validates it and rejects anything else.',
    `JSON Schema: ${JSON.stringify(schema)}`,
  ].join('\n')
}

/** A fresh instance per schema (no `$id` clashes between tasks), with the draft the schema names. */
function compile(schema: Record<string, unknown>): ValidateFunction {
  const dialect = typeof schema.$schema === 'string' ? schema.$schema : ''
  const opts = { allErrors: false, strict: false }
  const ajv = /2020-12/.test(dialect) ? new Ajv2020(opts) : /2019-09/.test(dialect) ? new Ajv2019(opts) : new Ajv(opts)
  addFormats(ajv)
  // draft-04/06/07 and unnamed: validate with draft-07 rules (ajv bundles no older meta-schemas).
  const { $schema: _, ...rest } = schema
  return ajv.compile(/2019-09|2020-12/.test(dialect) ? schema : rest)
}

/** Why `schema` cannot be used to check answers, or null. Prepare calls this so a bad schema fails before any run. */
export function outputSchemaProblem(schema: Record<string, unknown>): string | null {
  const v = validator(schema)
  return v instanceof Error ? `outputSchema could not be compiled: ${v.message}` : null
}

function validator(schema: Record<string, unknown>): ValidateFunction | Error {
  const key = JSON.stringify(schema)
  let v = compiled.get(key)
  if (!v) {
    try { v = compile(schema) } catch (e) { v = e instanceof Error ? e : new Error(String(e)) }
    if (compiled.size >= MAX_CACHED) compiled.delete(compiled.keys().next().value!)
    compiled.set(key, v)
  }
  return v
}

/** The final message as compact JSON if it matches `schema`, else why not. */
export function conformFinalText(text: string | null, schema: Record<string, unknown>): Conformed {
  const v = validator(schema)
  if (v instanceof Error) return { ok: false, detail: `outputSchema could not be compiled: ${v.message}` }
  const trimmed = (text ?? '').trim()
  if (!trimmed) return { ok: false, detail: 'final message is empty; outputSchema requires JSON' }
  const body = FENCE.exec(trimmed)?.[1]?.trim() ?? trimmed
  let value: unknown
  try { value = JSON.parse(body) } catch { return { ok: false, detail: 'final message is not JSON; outputSchema requires a bare JSON value' } }
  if (!v(value)) {
    const e = v.errors?.[0]
    return { ok: false, detail: `final message does not match outputSchema: ${e?.instancePath || '/'} ${e?.message ?? 'invalid'}` }
  }
  return { ok: true, text: JSON.stringify(value) }
}
