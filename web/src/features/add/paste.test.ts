import { expect, test } from 'vitest'
import type { Ingredient, Product, ProductStat, ShoppingItem } from '../../offline/replica'
import { buildIndex } from '../catalog/suggest'
import { type PasteRow, reviewPaste, rowPick } from './paste'
import { boughtLately, oftenBought } from './quick'

// The public API adds to the List by the same rules: internal/publicapi/list_test.go has these cases too.
const base = {
  householdId: 'h',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  rev: 1,
}
const NOW = Date.parse('2026-12-11T12:00:00Z')
const TODAY = '2026-12-11'
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString()

const prod = (id: string, name: string, extra: Partial<Product> = {}): Product => ({
  ...base,
  id,
  name,
  brand: null,
  ingredientId: null,
  extraIngredientIds: [],
  categoryId: null,
  icon: null,
  defaultStoreId: null,
  defaultQty: null,
  defaultUnit: null,
  package: null,
  defaultLocationKind: null,
  shelfLife: null,
  matchSource: 'rule',
  matchConfidence: 1,
  enrichState: 'done',
  enrichAttempts: 0,
  offCode: null,
  note: null,
  ...extra,
})
const ing = (id: string, name: string): Ingredient => ({
  ...base,
  id,
  slug: id,
  name,
  plural: `${name}s`,
  parentId: null,
  categoryId: null,
  icon: null,
  aliases: [],
  shelfLife: {},
  defaultUnit: null,
  source: 'seed',
})
const stat = (productId: string, times: number, last: string | null): ProductStat => ({
  ...base,
  id: `st-${productId}`,
  productId,
  storeId: null,
  timesBought: times,
  lastBoughtAt: last,
  typicalQty: null,
  typicalUnit: null,
  medianIntervalDays: null,
  lastQty: null,
})

const products = [prod('p-tooth', 'Toothpaste'), prod('p-oat', 'Oat milk')]
const ingredients = [ing('i-cilantro', 'Cilantro')]
const index = buildIndex({ products, ingredients, stats: [], stores: [] })
const byId = new Map(products.map((p) => [p.id, p]))
const ingById = new Map(ingredients.map((i) => [i.id, i]))
/** The row at `i`, failing the test when it isn't there. */
const at = (rows: (PasteRow | undefined)[], i: number): PasteRow => {
  const r = rows[i]
  if (!r) throw new Error(`no row ${i}`)
  return r
}
const review = (text: string) => reviewPaste(text, index, byId, ingById, TODAY, undefined, NOW)

test('review: known, matched and new lines; nothing matched has no ids', () => {
  const rows = review('tooth\n2 onions\noat milk, cilantor')
  expect(rows.map((r) => [r.typed, r.status, r.matchName])).toEqual([
    ['Tooth', 'match', 'Toothpaste'],
    ['Onions', 'new', undefined],
    ['Oat milk', 'known', 'Oat milk'],
    ['Cilantor', 'match', 'Cilantro'],
  ])
  expect(rowPick(at(rows, 0), false)).toEqual({
    name: 'Toothpaste',
    productId: 'p-tooth',
    storeIds: [],
  })
  expect(rowPick(at(rows, 1), false)).toEqual({
    name: 'Onions',
    asTyped: true,
    storeIds: [],
    qty: '2',
    qtyTyped: true,
  })
  expect(rowPick(at(rows, 3), false)).toMatchObject({
    name: 'Cilantro',
    ingredientId: 'i-cilantro',
  })
})

test('a match flipped to new is exactly what was typed: no product, no ingredient', () => {
  const [tooth] = review('tooth')
  expect(rowPick(at([tooth], 0), true)).toEqual({ name: 'Tooth', asTyped: true, storeIds: [] })
})

test('amounts: packs multiply, units are typed, rough levels carry no quantity', () => {
  const [rice, milk] = review('2 x 500 g rice\nhalf a bottle of oat milk')
  expect(rowPick(at([rice], 0), false)).toMatchObject({
    qty: '1000',
    unit: 'g',
    qtyTyped: true,
    unitTyped: true,
  })
  expect(milk?.item.level).toBe('half')
  expect(rowPick(at([milk], 0), false)).not.toHaveProperty('qty')
})

test('blank lines and separators are not items', () => {
  expect(review('\n , \n')).toEqual([])
})

test('quick adds: often bought by frecency, minus what is open on the list; bought lately by date', () => {
  const all = [prod('a', 'Apples'), prod('b', 'Bread'), prod('c', 'Coffee'), prod('d', 'Dish soap')]
  const stats = [
    stat('a', 12, daysAgo(3)),
    stat('b', 2, daysAgo(1)),
    stat('c', 8, daysAgo(40)),
    stat('d', 0, null), // never bought
  ]
  const onList = [{ productId: 'c', checkedAt: null } as ShoppingItem]
  expect(oftenBought(all, stats, onList, NOW).map((p) => p.name)).toEqual(['Apples', 'Bread'])
  expect(boughtLately(all, stats).map((p) => p.name)).toEqual(['Bread', 'Apples', 'Coffee'])
})
