import { describe, expect, test } from 'vitest'
import type { RecipeLine } from '../../offline/replica'
import { batchLabel, factorFor, panHints, scaleKind, scaleLine } from './scale'

const line = (raw: string, over: Partial<RecipeLine>): RecipeLine => ({
  line_id: raw,
  raw,
  name: raw,
  optional: false,
  staple: false,
  ...over,
})
const show = (l: RecipeLine, f: number) => {
  const s = scaleLine(l, f)
  return [s.qty_max ? `${s.qty}-${s.qty_max}` : s.qty, s.unit].filter(Boolean).join(' ')
}

describe('scaleKind', () => {
  test.each([
    ['salt', 'seasoning'],
    ['ground cumin', 'seasoning'],
    ['black pepper', 'seasoning'],
    ['red bell pepper', 'linear'],
    ['peppers', 'linear'],
    ['red pepper flakes', 'seasoning'],
    ['baking powder', 'leavening'],
    ['instant yeast', 'leavening'],
    ['garlic', 'aromatic'],
    ['fresh ginger', 'aromatic'],
    ['chicken thighs', 'linear'],
    ['onion', 'linear'],
  ])('%s → %s', (name, kind) => {
    expect(scaleKind({ name, raw: name })).toBe(kind)
  })
  test('the matched slug counts too', () => {
    expect(scaleKind({ name: 'it', raw: 'it' }, 'baking-soda')).toBe('leavening')
  })
})

describe('scaleLine', () => {
  test('factor 1 and lines without an amount are unchanged', () => {
    const l = line('1 tsp salt', { qty: '1', unit: 'tsp', name: 'salt' })
    expect(scaleLine(l, 1)).toBe(l)
    const t = line('salt to taste', { name: 'salt' })
    expect(scaleLine(t, 3)).toBe(t)
  })

  test('main ingredients scale linearly, landing on round grams and kg', () => {
    expect(show(line('800 g chicken', { qty: '800', unit: 'g', name: 'chicken' }), 2)).toBe(
      '1.6 kg',
    )
    expect(show(line('500 g beef', { qty: '500', unit: 'g', name: 'beef' }), 1 / 3)).toBe('170 g')
    expect(show(line('1 kg potatoes', { qty: '1', unit: 'kg', name: 'potatoes' }), 0.5)).toBe(
      '500 g',
    )
    expect(show(line('400 ml stock', { qty: '400', unit: 'ml', name: 'stock' }), 1.5)).toBe(
      '600 ml',
    )
  })

  test('spoons move between tsp, tbsp and cup', () => {
    const oil = line('1 tbsp oil', { qty: '1', unit: 'tbsp', name: 'olive oil' })
    expect(show(oil, 0.5)).toBe('1.5 tsp')
    expect(show(oil, 4)).toBe('4 tbsp')
    expect(show(oil, 8)).toBe('0.5 cup')
    expect(show(line('2 tsp honey', { qty: '2', unit: 'tsp', name: 'honey' }), 3)).toBe('2 tbsp')
    expect(show(line('½ cup milk', { qty: '0.5', unit: 'cup', name: 'milk' }), 0.75)).toBe('6 tbsp')
    expect(show(line('1 cup rice', { qty: '1', unit: 'cup', name: 'rice' }), 4 / 3)).toBe(
      '1.333 cup',
    )
  })

  test('seasoning, leavening and aromatics scale gently', () => {
    const salt = scaleLine(line('1 tsp salt', { qty: '1', unit: 'tsp', name: 'salt' }), 2)
    expect(salt).toMatchObject({ qty: '1.75', unit: 'tsp', gentle: true })
    const bp = scaleLine(
      line('2 tsp baking powder', { qty: '2', unit: 'tsp', name: 'baking powder' }),
      2,
    )
    expect(bp).toMatchObject({ qty: '3.5', unit: 'tsp', gentle: true })
    const garlic = scaleLine(
      line('4 cloves garlic', { qty: '4', unit: 'clove', name: 'garlic' }),
      2,
    )
    expect(garlic).toMatchObject({ qty: '7', unit: 'clove', gentle: true })
    // Halving keeps a little more than half.
    expect(show(line('1 tsp cumin', { qty: '1', unit: 'tsp', name: 'cumin' }), 0.5)).toBe('0.5 tsp')
    expect(
      scaleLine(line('1 tsp cumin', { qty: '1', unit: 'tsp', name: 'cumin' }), 0.25),
    ).toMatchObject({ qty: '0.375', gentle: true })
  })

  test('large amounts of salt (a brine) scale fully', () => {
    const brine = scaleLine(line('60 g salt', { qty: '60', unit: 'g', name: 'salt' }), 2)
    expect(brine).toMatchObject({ qty: '120', unit: 'g' })
    expect(brine.gentle).toBeUndefined()
  })

  test('whole items stay whole', () => {
    expect(show(line('3 eggs', { qty: '3', unit: 'ea', name: 'eggs' }), 0.5)).toBe('2 ea')
    expect(show(line('1 egg', { qty: '1', unit: 'ea', name: 'egg' }), 0.5)).toBe('1 ea')
    expect(show(line('1 can tomatoes', { qty: '1', unit: 'can', name: 'tomatoes' }), 1.5)).toBe(
      '1.5 can',
    )
    expect(show(line('2 cans beans', { qty: '2', unit: 'can', name: 'beans' }), 1.5)).toBe('3 can')
    expect(show(line('1 onion', { qty: '1', unit: 'ea', name: 'onion' }), 0.5)).toBe('0.5 ea')
    expect(show(line('3 onions', { qty: '3', unit: 'ea', name: 'onions' }), 1.5)).toBe('5 ea')
    const r = scaleLine(line('1 lemon', { qty: '1', unit: 'ea', name: 'lemon' }), 1 / 3)
    expect(r).toMatchObject({ qty: '0.25', rounded: true })
  })

  test('ranges scale both ends in one unit', () => {
    expect(
      show(line('2-3 tbsp oil', { qty: '2', qty_max: '3', unit: 'tbsp', name: 'oil' }), 2),
    ).toBe('4-6 tbsp')
  })

  test('ounces and pounds', () => {
    expect(show(line('8 oz pasta', { qty: '8', unit: 'oz', name: 'pasta' }), 2)).toBe('1 lb')
    expect(show(line('1 lb beef', { qty: '1', unit: 'lb', name: 'beef' }), 0.5)).toBe('0.5 lb')
    expect(show(line('1 lb beef', { qty: '1', unit: 'lb', name: 'beef' }), 0.2)).toBe('3 oz')
  })
})

test('factorFor and batch labels', () => {
  expect(factorFor(4, 6)).toBe(1.5)
  expect(factorFor(null, 6)).toBe(1)
  expect(batchLabel(0.5)).toBe('×½')
  expect(batchLabel(1.5)).toBe('×1½')
  expect(batchLabel(2)).toBe('×2')
})

test('pan hints grow each side by √factor', () => {
  const steps = [
    { text: 'Pour into a 20 cm round tin and bake 40 minutes.' },
    { text: 'Spread in a 9x13 inch baking dish.' },
    { text: 'Simmer 20 minutes.' },
  ]
  expect(panHints(steps, 1)).toEqual([])
  expect(
    panHints(
      [
        { text: 'Bake 25 minutes on a tray, cut into 4 x 5 cm squares.' },
        { text: 'Use a 9-inch pie dish.' },
      ],
      2,
    ),
  ).toEqual(['9″ dish → about 12.5″, or two'])
  expect(panHints(steps, 2)).toEqual([
    '20 cm tin → about 28 cm, or two',
    '9×13″ pan → about 12.5×18.5″, or two pans',
  ])
})
