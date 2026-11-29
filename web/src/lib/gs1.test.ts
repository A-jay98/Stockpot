import { describe, expect, it } from 'vitest'
import fixture from '../../../internal/barcode/testdata/gs1.json'
import { BarcodeError, checkDigit, cleanManual, lookupable, parseCode } from './gs1'

type Case = { name: string; input: string; format: string; want?: object; error?: string }

describe('gs1 fixture', () => {
  for (const c of fixture.cases as Case[]) {
    it(c.name, () => {
      if (c.error) {
        let err: unknown
        try {
          parseCode(c.input, c.format)
        } catch (e) {
          err = e
        }
        expect(err).toBeInstanceOf(BarcodeError)
        expect((err as BarcodeError).code).toBe(c.error)
        return
      }
      expect(parseCode(c.input, c.format)).toEqual({ ...c.want, raw: c.input })
    })
  }
})

describe('gs1 helpers', () => {
  it('computes check digits', () => {
    expect(checkDigit('06870011520')).toBe('2')
    expect(checkDigit('400638133393')).toBe('1')
  })
  it('knows what Open Food Facts can look up', () => {
    expect(lookupable(parseCode('4006381333931'))).toBe(true)
    expect(lookupable(parseCode('212345012994'))).toBe(false)
    expect(lookupable(parseCode('hello'))).toBe(false)
  })
  it('cleans typed codes', () => {
    expect(cleanManual(' 0 68700-11520 2 ')).toBe('068700115202')
  })
  it('refuses huge input', () => {
    expect(() => parseCode('x'.repeat(513))).toThrow(BarcodeError)
  })
})
