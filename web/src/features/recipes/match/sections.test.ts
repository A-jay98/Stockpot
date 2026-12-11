import { expect, test } from 'vitest'
import type { RankedRecipe, StockUse } from './rank'
import { cookSections, tonightChoices } from './sections'

/** Just the fields the sections read. */
function r(
  id: string,
  o: {
    have: number
    missing?: number
    urgency?: number
    score?: number
    saved?: boolean
    idea?: boolean
  },
): RankedRecipe {
  const missing = o.missing ?? 0
  return {
    recipe: { id, saved: o.saved ?? !o.idea, sourceKind: o.idea ? 'idea' : 'manual' },
    have: o.have,
    sub: 0,
    missing,
    required: o.have + missing,
    score: o.score ?? 1,
    soon: o.urgency ? [{ urgency: o.urgency } as StockUse] : [],
    lines: [],
  } as unknown as RankedRecipe
}

const ids = (xs: RankedRecipe[]) => xs.map((x) => x.recipe.id)

// rankRecipes order: best score first.
const ranked = [
  r('curry', { have: 4, missing: 1, urgency: 1, score: 3 }), // urgent, 80% in stock: tonight
  r('omelette', { have: 3, urgency: 0.6, score: 2.5 }), // ready, going off soon
  r('soup', { have: 5, score: 2.4 }), // ready, nothing urgent
  r('pie-idea', { have: 4, idea: true, score: 2.2 }),
  r('stew', { have: 6, urgency: 0.3, score: 2 }), // ready, a little urgent
  r('pasta', { have: 3, missing: 1, score: 1.5 }),
  r('ghormeh', { have: 4, missing: 2, score: 1.2 }),
  r('lasagne', { have: 2, missing: 3, score: 1 }), // too much missing
  r('empty', { have: 0 }),
]

test('the Cook tab: tonight, ready by what is going off, missing a couple, one idea', () => {
  const s = cookSections(ranked)
  expect(s.tonight?.recipe.id).toBe('curry')
  expect(ids(s.ready)).toEqual(['omelette', 'stew', 'soup'])
  expect(ids(s.missing)).toEqual(['pasta', 'ghormeh'])
  expect(s.idea?.recipe.id).toBe('pie-idea')
})

test('"Another" cycles through urgent picks first, then anything ready, and wraps', () => {
  expect(ids(tonightChoices(ranked))).toEqual(['curry', 'omelette', 'soup', 'pie-idea', 'stew'])
  const second = cookSections(ranked, 1)
  expect(second.tonight?.recipe.id).toBe('omelette')
  // The hero is never repeated below; curry is back in Missing a couple.
  expect(ids(second.ready)).toEqual(['stew', 'soup'])
  expect(ids(second.missing)).toEqual(['curry', 'pasta', 'ghormeh'])
  expect(cookSections(ranked, 5).tonight?.recipe.id).toBe('curry')
})

test('the idea shown as tonight is not shown again as the idea', () => {
  const s = cookSections([
    r('pie-idea', { have: 4, idea: true }),
    r('x-idea', { have: 1, missing: 3, idea: true }),
  ])
  expect(s.tonight?.recipe.id).toBe('pie-idea')
  expect(s.idea?.recipe.id).toBe('x-idea')
  expect(s.ready).toEqual([])
})

test('limits and an empty kitchen', () => {
  const many = Array.from({ length: 9 }, (_, i) => r(`r${i}`, { have: 2, missing: 1 }))
  expect(cookSections(many).missing).toHaveLength(3)
  expect(cookSections([])).toEqual({
    tonightChoices: 0,
    ready: [],
    missing: [],
    idea: undefined,
    tonight: undefined,
  })
})
