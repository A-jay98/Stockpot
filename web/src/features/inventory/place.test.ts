import { expect, test } from 'vitest'
import type { Category, Ingredient, Location } from '../../offline/replica'
import { homeKind, homeLocation, type PlaceContext } from './place'

const base = {
  householdId: null,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01',
  rev: 1,
}
const loc = (id: string, kind: Location['kind'], sort: number): Location => ({
  ...base,
  id,
  name: id,
  kind,
  sort,
})
const ing = (id: string, extra: Partial<Ingredient> = {}): Ingredient => ({
  ...base,
  id,
  slug: id,
  name: id,
  plural: null,
  parentId: null,
  categoryId: null,
  icon: null,
  aliases: [],
  shelfLife: {},
  defaultUnit: null,
  source: 'seed',
  ...extra,
})
const cat = (id: string, kind: Category['defaultLocationKind']): Category => ({
  ...base,
  id,
  slug: id,
  name: id,
  icon: null,
  sort: 0,
  defaultLocationKind: kind,
})

const ingredients = new Map(
  [
    ing('grains', { categoryId: 'pantry', defaultLocationKind: 'pantry' }),
    ing('rice', { parentId: 'grains', categoryId: 'pantry' }),
    ing('potato', { categoryId: 'veg', defaultLocationKind: 'pantry' }),
    ing('carrot', { categoryId: 'veg' }),
  ].map((i) => [i.id, i]),
)
const categories = new Map([cat('veg', 'fridge'), cat('pantry', 'pantry')].map((c) => [c.id, c]))
const p = (extra: Partial<Parameters<typeof homeKind>[0]> = {}) => ({
  ingredientId: null,
  categoryId: null,
  defaultLocationKind: null,
  ...extra,
})

test('the usual kind: product, else nearest ingredient, else category', () => {
  expect(
    homeKind(
      p({ defaultLocationKind: 'freezer', ingredientId: 'potato' }),
      ingredients,
      categories,
    ),
  ).toBe('freezer')
  expect(homeKind(p({ ingredientId: 'potato' }), ingredients, categories)).toBe('pantry')
  expect(homeKind(p({ ingredientId: 'rice' }), ingredients, categories)).toBe('pantry')
  expect(homeKind(p({ ingredientId: 'carrot' }), ingredients, categories)).toBe('fridge')
  expect(homeKind(p({ categoryId: 'veg', ingredientId: 'potato' }), ingredients, categories)).toBe(
    'pantry',
  )
  expect(homeKind(p(), ingredients, categories)).toBeNull()
})

test("the user's pick wins; 'other' falls back to a pantry; else the first", () => {
  const ctx: PlaceContext = {
    locations: [
      loc('pantry', 'pantry', 3),
      loc('fridge', 'fridge', 1),
      loc('freezer', 'freezer', 2),
    ],
    ingredients,
    categories,
    picks: new Map([['p-rice', 'freezer']]),
  }
  const rice = { id: 'p-rice', ...p({ ingredientId: 'rice' }) }
  expect(homeLocation(rice, ctx)?.id).toBe('freezer')
  expect(homeLocation({ ...rice, id: 'p-other-rice' }, ctx)?.id).toBe('pantry')
  expect(homeLocation({ id: 'x', ...p({ defaultLocationKind: 'other' }) }, ctx)?.id).toBe('pantry')
  expect(homeLocation({ id: 'x', ...p() }, ctx)?.id).toBe('fridge')
})
