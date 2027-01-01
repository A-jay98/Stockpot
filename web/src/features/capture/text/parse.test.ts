import { describe, expect, it } from 'vitest'
import fixture from '../../../../../internal/capture/text/testdata/parse.json'
import { unitFromWord } from '../../catalog/suggest'
import { type ParsedItem, parseText, readDate, splitItems } from './parse'

const FIELDS = [
  'name',
  'qty',
  'unit',
  'count',
  'level',
  'expiresOn',
  'expiryKind',
  'unsureDate',
  'location',
] as const

const pick = (p: ParsedItem) =>
  Object.fromEntries(FIELDS.flatMap((k) => (p[k] === undefined ? [] : [[k, p[k]]])))

describe('quick add text parser (fixture)', () => {
  it('has at least 40 cases', () => expect(fixture.cases.length).toBeGreaterThanOrEqual(40))
  for (const c of fixture.cases) {
    it(c.text.replace(/\n/g, '⏎'), () => {
      const pairs = 'pairs' in c ? c.pairs : undefined
      expect(parseText(c.text, fixture.today, pairs).map(pick)).toEqual(c.items)
    })
  }
  it('reads the same unit words as the server', () => {
    for (const [word, unit] of Object.entries(fixture.units)) expect(unitFromWord(word)).toBe(unit)
  })
})

describe('splitItems', () => {
  it('keeps pairs from the catalog together', () => {
    expect(splitItems('shrimp and grits and limes', ['shrimp and grits'])).toEqual([
      'shrimp and grits',
      'limes',
    ])
  })
})

describe('readDate', () => {
  it('rolls month-day dates into the next year once past', () => {
    expect(readDate('nov 30', '2026-12-02')).toEqual({ on: '2027-11-30' })
  })
  it('rejects impossible dates', () => {
    expect(readDate('31/02', '2026-12-02')).toEqual({ unsure: '31/02' })
  })
})
