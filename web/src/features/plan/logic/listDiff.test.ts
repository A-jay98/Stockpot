import { describe, expect, it } from 'vitest'
import { demand } from './demand'
import { entry, item, line, meal, NOW, type Parts, product, recipe, stock, world } from './fixtures'
import { behind, listDiff, type PlanItem } from './listDiff'

const feta: Parts = { meals: [meal('m', ['feta'])], entries: [entry('a', 1, { mealId: 'm' })] }

const run = (items: PlanItem[], parts: Parts = feta, waiting: string[] = []) => {
  const w = world(parts)
  const d = listDiff(w, demand(w, { cooked: new Map() }, NOW), items, w.entries, new Set(waiting))
  return {
    add: d.add.map((t) => t.key),
    change: d.change.map((c) => c.item.id),
    remove: d.remove.map((i) => i.id),
    covered: d.covered.map((c) => c.item.id),
    check: d.check.map((t) => t.key),
    behind: behind(d),
  }
}
const none = { add: [], change: [], remove: [], covered: [], check: [], behind: 0 }

const ours = (more: Partial<PlanItem> = {}) =>
  item('row', { planManaged: true, planKey: 'i:feta', planEntryIds: ['a'], ...more })

const nothing: Parts = {}

const cases: [string, PlanItem[], Parts | undefined, Partial<ReturnType<typeof run>>][] = [
  ['adds what is missing', [], undefined, { add: ['i:feta'], behind: 1 }],
  ['nothing when the row is right', [ours()], undefined, {}],
  [
    'changes a row whose meals differ',
    [ours({ planEntryIds: ['gone'] })],
    undefined,
    { change: ['row'], behind: 1 },
  ],
  [
    'changes a row whose amount differs',
    [ours({ qty: '2', unit: 'ea' })],
    {
      recipes: [recipe('r', [line('feta', '200 g')])],
      entries: [entry('a', 1, { recipeId: 'r' })],
    },
    { change: ['row'], behind: 1 },
  ],
  // Adding a row with no amount fills in the usual one ("1 pack").
  ['keeps the amount when the need has none', [ours({ qty: '1', unit: 'pack' })], undefined, {}],
  ['removes a row no longer needed', [ours()], nothing, { remove: ['row'], behind: 1 }],
  [
    'removes a second row for a key',
    [ours(), ours({ id: 'twin' })],
    undefined,
    { remove: ['twin'], behind: 1 },
  ],
  [
    'covered by the same name typed by hand',
    [item('hand', { text: 'Feta' })],
    undefined,
    { covered: ['hand'] },
  ],
  [
    'covered by a product of the ingredient',
    [item('hand', { productId: 'greek' })],
    { ...feta, products: [product('greek', { ingredientId: 'feta' })] },
    { covered: ['hand'] },
  ],
  [
    'a row someone edited is theirs',
    [ours({ planManaged: false, qty: '9' })],
    undefined,
    { covered: ['row'] },
  ],
  ['never removes a hand row', [item('hand', { text: 'soap' })], nothing, {}],
  ['never touches a ticked row', [ours({ checkedAt: 'x' })], nothing, {}],
  [
    'a declined key is not added',
    [],
    { ...feta, entries: [entry('a', 1, { mealId: 'm', declinedKeys: ['i:feta'] })] },
    {},
  ],
  [
    'unless another meal wants it',
    [],
    {
      ...feta,
      entries: [
        entry('a', 1, { mealId: 'm', declinedKeys: ['i:feta'] }),
        entry('b', 2, { mealId: 'm' }),
      ],
    },
    { add: ['i:feta'], behind: 1 },
  ],
]

describe('list diff', () => {
  it.each(cases)('%s', (_, items, parts, want) => {
    expect(run(items, parts)).toEqual({ ...none, ...want })
  })

  it('keeps rows while "Did you cook it?" is unanswered', () => {
    const parts = { ...feta, entries: [entry('a', -1, { mealId: 'm' })] }
    expect(run([ours()], parts, ['a'])).toEqual(none)
    expect(run([ours()], parts)).toEqual({ ...none, remove: ['row'], behind: 1 })
  })

  it('offers checks without counting them', () => {
    const parts: Parts = {
      recipes: [recipe('r', [line('rice', '600 g')])],
      entries: [entry('a', 1, { recipeId: 'r' })],
      stock: [stock('s', 'rice', 'half')],
    }
    expect(run([], parts)).toEqual({ ...none, check: ['i:rice'] })
  })
})
