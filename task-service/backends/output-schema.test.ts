import { describe, expect, test } from 'bun:test'
import { conformFinalText, outputSchemaInstruction, outputSchemaProblem } from './output-schema'

const schema = {
  type: 'object', additionalProperties: false, required: ['symbol', 'items'],
  properties: { symbol: { type: 'string' }, items: { type: 'array', maxItems: 2, items: { type: 'string' } }, at: { type: 'string', format: 'date-time' } },
}

describe('conformFinalText', () => {
  test('a matching JSON answer passes, as compact JSON', () => {
    expect(conformFinalText(' {"symbol": "AAPL", "items": ["a"]}\n', schema)).toEqual({ ok: true, text: '{"symbol":"AAPL","items":["a"]}' })
  })

  test('one surrounding ```json fence is tolerated', () => {
    expect(conformFinalText('```json\n{"symbol":"X","items":[]}\n```', schema)).toEqual({ ok: true, text: '{"symbol":"X","items":[]}' })
  })

  test('prose around the JSON is refused', () => {
    const r = conformFinalText('Here you go: {"symbol":"X","items":[]}', schema)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.detail).toContain('not JSON')
  })

  test('a schema violation is refused with the failing path', () => {
    const r = conformFinalText('{"symbol":"X","items":["a","b","c"]}', schema)
    expect(r.ok).toBe(false)
    expect(!r.ok && r.detail).toContain('/items')
    expect(conformFinalText('{"symbol":"X","items":[],"extra":1}', schema).ok).toBe(false)
  })

  test('formats are checked', () => {
    expect(conformFinalText('{"symbol":"X","items":[],"at":"yesterday"}', schema).ok).toBe(false)
    expect(conformFinalText('{"symbol":"X","items":[],"at":"2026-12-08T10:00:00+08:00"}', schema).ok).toBe(true)
  })

  test('an empty answer or an unusable schema is refused, never passed through', () => {
    expect(conformFinalText(null, schema).ok).toBe(false)
    expect(conformFinalText('{}', { type: 'not-a-type' }).ok).toBe(false)
  })
})

test('draft-2019/2020 and draft-04/07 schemas compile, and two schemas may share an $id', () => {
  const body = { type: 'object', required: ['a'], properties: { a: { type: 'string' } } }
  for (const $schema of ['https://json-schema.org/draft/2020-12/schema', 'https://json-schema.org/draft/2019-09/schema', 'http://json-schema.org/draft-07/schema#', 'http://json-schema.org/draft-04/schema#']) {
    expect(conformFinalText('{"a":"x"}', { $schema, ...body })).toEqual({ ok: true, text: '{"a":"x"}' })
    expect(conformFinalText('{"a":1}', { $schema, ...body }).ok).toBe(false)
  }
  expect(conformFinalText('{"a":"x"}', { $id: 'https://e.test/s', ...body }).ok).toBe(true)
  expect(conformFinalText('{"b":1}', { $id: 'https://e.test/s', type: 'object', required: ['b'] }).ok).toBe(true)
  expect(outputSchemaProblem({ type: 'not-a-type' })).toContain('could not be compiled')
  expect(outputSchemaProblem(body)).toBeNull()
})

test('the instruction carries the schema verbatim and asks for bare JSON', () => {
  const text = outputSchemaInstruction(schema)
  expect(text).toContain(JSON.stringify(schema))
  expect(text).toMatch(/only/i)
})
