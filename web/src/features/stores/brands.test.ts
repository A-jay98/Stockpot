import { expect, test } from 'vitest'
import fixture from '../../../../internal/capture/receipt/testdata/store_brands.json'
import { listQty } from '../catalog/suggest'
import { brandAliases, brandOf, logoAspects, logoBox, nameWithoutBrand, storeLook } from './brands'

test('brand aliases match the table the receipt reader uses', () => {
  expect(brandAliases()).toEqual(fixture.brands)
  for (const c of fixture.cases) expect(brandOf(c.name)?.brand ?? null, c.name).toBe(c.brand)
})

test('well-known stores match by name words, others get initials and a steady colour', () => {
  expect(brandOf('Costco Burnaby')?.brand).toBe('Costco')
  expect(brandOf("Trader Joe's")?.brand).toBe("Trader Joe's")
  expect(brandOf('T&T Supermarket')?.brand).toBe('T&T')
  expect(brandOf('Superstore')?.brand).toBe('Real Canadian Superstore')
  expect(brandOf('Targets of opportunity')).toBeUndefined()
  expect(brandOf("Penny's Bakery")).toBeUndefined()
  expect(brandOf('Save On Meats')).toBeUndefined()
  expect(brandOf('Metro')?.brand).toBe('Metro')
  expect(storeLook({ name: 'Lidl', color: null }).path).toBeTruthy()
  const corner = storeLook({ name: 'Corner shop', color: null })
  expect(corner.mono).toBe('CS')
  expect(corner.brand).toBeUndefined()
  expect(storeLook({ name: 'Corner shop', color: null }).bg).toBe(corner.bg)
  expect(storeLook({ name: 'Corner shop', color: '#123456' }).bg).toBe('#123456')
})

test('logo brands show their logo and the rest of the store name', () => {
  const costco = storeLook({ name: 'Costco Burnaby', color: null })
  expect(costco.logo).toBeTruthy()
  expect(costco.rest).toBe('Burnaby')
  expect(storeLook({ name: 'Costco', color: null }).rest).toBe('')
  expect(storeLook({ name: 'Costco Wholesale', color: null }).rest).toBe('')
  const b = (n: string) => brandOf(n) ?? expect.fail(n)
  expect(nameWithoutBrand("Trader Joe's - Main St", b("Trader Joe's"))).toBe('Main St')
  expect(nameWithoutBrand('T&T Supermarket Metrotown', b('T&T Supermarket'))).toBe('Metrotown')
  expect(nameWithoutBrand('Save-On-Foods', b('Save-On-Foods'))).toBe('')
  expect(nameWithoutBrand('Métro', b('Metro'))).toBe('')
  expect(storeLook({ name: 'Lidl', color: null }).logo).toBeUndefined()
})

test('list amounts: packages as multiples, measures as amounts', () => {
  expect(listQty('1', 'bag')).toEqual({ times: null, unit: 'bag' })
  expect(listQty('2', 'bag')).toEqual({ times: '2×', unit: 'bag' })
  expect(listQty('3', 'ea')).toEqual({ times: '3×', unit: null })
  expect(listQty(null, null)).toEqual({ times: null, unit: null })
  expect(listQty('500', 'g')).toEqual({ times: null, unit: '500 g' })
  expect(listQty(null, 'l')).toEqual({ times: null, unit: null })
})

test('logo aspects match the cropped SVG viewBoxes', () => {
  const files = import.meta.glob<string>('./logos/*.svg', {
    eager: true,
    query: '?raw',
    import: 'default',
  })
  const slug = (f: string) => f.slice('./logos/'.length, -'.svg'.length)
  expect(Object.keys(logoAspects).sort()).toEqual(Object.keys(files).map(slug).sort())
  for (const [f, svg] of Object.entries(files)) {
    const [, , w, h] = (svg.match(/viewBox="([^"]+)"/)?.[1] ?? '')
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    expect(logoAspects[slug(f)], f).toBeCloseTo((w ?? 0) / (h ?? 1), 2)
  }
})

test('logoBox keeps wordmarks of different shapes about equally big', () => {
  const wide = logoBox(5.26, 16)
  const narrow = logoBox(3.6, 16)
  expect(wide.height).toBeLessThan(narrow.height)
  expect(logoBox(1.2, 16, 22).height).toBe(22)
  expect(logoBox(4, 16)).toEqual({ height: 16, width: 64 })
})
