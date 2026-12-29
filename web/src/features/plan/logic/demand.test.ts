import { describe, expect, it } from 'vitest'
import { rat } from '../../../lib/units'
import { demand, roundUp } from './demand'
import {
  day,
  entry,
  ingredient,
  item,
  line,
  meal,
  NOW,
  type Parts,
  product,
  recipe,
  stock,
  world,
} from './fixtures'
import { planKey } from './keys'

const run = (p: Parts) => demand(world(p), { cooked: new Map() }, NOW)

/** "buy 100 g late" for each line of an entry. */
const lines = (d: ReturnType<typeof run>, id = 'a') =>
  d.entries.get(id)?.lines.map((l) => {
    const m = l.missing
    const q = m ? ` ${Number(m.qty.n) / Number(m.qty.d)} ${m.unit}` : ''
    return `${l.status}${q}${l.late ? ' late' : ''}${l.ticked ? ' ticked' : ''}`
  })

/** One dinner for 2 from a 4-serving recipe, `offset` days ahead. */
const cook = (l: ReturnType<typeof line>[], rest: Parts, more = {}, offset = 1) =>
  run({
    recipes: [recipe('r', l)],
    entries: [entry('a', offset, { recipeId: 'r', ...more })],
    ...rest,
  })

const cases: [string, Parameters<typeof cook>, string[]][] = [
  ['scales by people', [[line('chicken', '600 g')], {}], ['buy 300 g']],
  ['and by meals covered', [[line('chicken', '600 g')], {}, { span: 2 }], ['buy 600 g']],
  [
    'partial amounts',
    [[line('chicken', '600 g')], { stock: [stock('s', 'chicken', '100 g')] }],
    ['buy 200 g'],
  ],
  [
    'several items across units',
    [
      [line('chicken', '600 g')],
      { stock: [stock('s', 'chicken', '100 g'), stock('t', 'chicken', '0.2 kg')] },
    ],
    ['have'],
  ],
  [
    'stock that expires before the day',
    [
      [line('chicken', '600 g')],
      { stock: [stock('s', 'chicken', '900 g', { expiresOn: day(0) })] },
    ],
    ['buy 300 g late'],
  ],
  [
    'stock that expires on the day',
    [
      [line('chicken', '600 g')],
      { stock: [stock('s', 'chicken', '900 g', { expiresOn: day(1) })] },
    ],
    ['have'],
  ],
  [
    'a ticked item not put away yet',
    [
      [line('chicken', '600 g')],
      {
        products: [],
        listItems: [item('i', { productId: 'chicken', qty: '500', unit: 'g', checkedAt: 'x' })],
        stock: [stock('z', 'chicken', '0 g')],
      },
    ],
    ['have'],
  ],
  [
    'a ticked item already put away is not counted twice',
    [
      [line('chicken', '600 g')],
      {
        listItems: [item('i', { productId: 'chicken', checkedAt: 'x', stockItemId: 's' })],
        stock: [stock('z', 'chicken', '0 g')],
      },
    ],
    ['buy 300 g'],
  ],
  [
    'a full item is enough',
    [[line('rice', '600 g')], { stock: [stock('s', 'rice', 'full')] }],
    ['have'],
  ],
  [
    'most is a check',
    [[line('rice', '600 g')], { stock: [stock('s', 'rice', 'most')] }],
    ['check 300 g'],
  ],
  [
    'almost out is a ticked check',
    [[line('rice', '600 g')], { stock: [stock('s', 'rice', 'almost_out')] }],
    ['check 300 g ticked'],
  ],
  [
    'and so is an item marked low',
    [[line('rice', '600 g')], { stock: [stock('s', 'rice', 'half', { low: true })] }],
    ['check 300 g ticked'],
  ],
  [
    'a broader ingredient serves when the nearer one expires first',
    [
      [line('thighs', '600 g')],
      {
        ingredients: [ingredient('thighs', { parentId: 'chicken' }), ingredient('chicken')],
        products: [product('chicken')],
        stock: [
          stock('s', 'thighs', '100 g', { expiresOn: day(0) }),
          stock('t', 'chicken', '1 kg'),
        ],
      },
    ],
    ['have'],
  ],
  [
    'low is a ticked check',
    [[line('rice', '600 g')], { stock: [stock('s', 'rice', 'low')] }],
    ['check 300 g ticked'],
  ],
  [
    'no amount in stock is a check',
    [[line('rice', '600 g')], { stock: [{ ...stock('s', 'rice', '1 g'), quantity: null }] }],
    ['check 300 g'],
  ],
  [
    'units that do not convert are a check',
    [[line('spinach', '600 g')], { stock: [stock('s', 'spinach', '1 bag')] }],
    ['check 300 g'],
  ],
  [
    'a line without amount takes any stock',
    [[line('rice')], { stock: [stock('s', 'rice', 'low')] }],
    ['have'],
  ],
  ['and needs buying without stock', [[line('rice')], {}], ['buy']],
  [
    'optional and staple lines are skipped',
    [
      [line('a', '1', { optional: true }), line('b', '1', { staple: true }), line('salt', '1 tsp')],
      {},
    ],
    [],
  ],
  [
    'unknown servings are not scaled',
    [[line('egg', '6')], { recipes: [recipe('r', [line('egg', '6')], {}, null)] }],
    ['buy 6 ea'],
  ],
]

describe('full recipes', () => {
  it.each(cases)('%s', (_, args, want) => {
    expect(lines(cook(...args))).toEqual(want)
  })

  it('does not count the same onions twice', () => {
    const d = run({
      recipes: [recipe('r', [line('onion', '4')])],
      entries: [entry('b', 2, { recipeId: 'r' }), entry('a', 1, { recipeId: 'r' })],
      stock: [stock('s', 'onion', '3')],
    })
    expect(lines(d, 'a')).toEqual(['have'])
    expect(lines(d, 'b')).toEqual(['buy 1 ea'])
    expect(d.stockFor.get('s')).toBe('a')
  })

  it('takes what expires first', () => {
    const d = run({
      recipes: [recipe('r', [line('onion', '4')])],
      entries: [entry('a', 1, { recipeId: 'r' })],
      stock: [
        stock('late', 'onion', '2', { expiresOn: day(9) }),
        stock('soon', 'onion', '2', { expiresOn: day(2) }),
      ],
    })
    expect([...d.stockFor.keys()]).toEqual(['soon'])
  })

  it('needs nothing for a slot that is over, a note or a cooked entry', () => {
    const w = world({
      meals: [meal('m', ['bread'])],
      entries: [
        entry('over', 0, { mealId: 'm' }, 'breakfast'),
        entry('past', -1, { mealId: 'm' }),
        entry('note', 1, { kind: 'note', noteKind: 'takeaway' }),
        entry('done', 1, { mealId: 'm' }),
      ],
    })
    const later = new Date(2026, 2, 10, 12)
    expect(demand(w, { cooked: new Map([['done', {} as never]]) }, later).entries.size).toBe(0)
  })
})

describe('light meals', () => {
  const light = (rest: Parts, more = {}) =>
    run({
      meals: [meal('m', ['feta'])],
      entries: [entry('a', 1, { mealId: 'm', ...more })],
      ...rest,
    })

  it.each<[string, Parts, object, string[]]>([
    ['nothing in stock', {}, {}, ['buy']],
    ['its ingredient', { stock: [stock('s', 'feta', 'low')] }, {}, ['have']],
    [
      'expired by then',
      { stock: [stock('s', 'feta', 'full', { expiresOn: day(0) })] },
      {},
      ['buy late'],
    ],
    ['said to have it', {}, { keyState: { feta: 'have' } }, ['have']],
    ['said to need it', { stock: [stock('s', 'feta')] }, { keyState: { feta: 'need' } }, ['buy']],
  ])('%s', (_, parts, more, want) => {
    expect(lines(light(parts, more))).toEqual(want)
  })

  it.each([[{ id: 'k', name: 'x', product_id: 'feta' }], [{ id: 'k', name: ' FETA ' }]])(
    'matches by product or name: %o',
    (key) => {
      const d = run({
        meals: [meal('m', [key])],
        entries: [entry('a', 1, { mealId: 'm' })],
        stock: [stock('s', 'feta')],
      })
      expect(lines(d)).toEqual(['have'])
    },
  )

  it('forgets an ingredient that is gone', () => {
    const d = run({
      meals: [meal('m', [{ id: 'k', name: 'Feta', ingredient_id: 'gone' }])],
      entries: [entry('a', 1, { mealId: 'm' })],
    })
    expect([...d.totals.keys()]).toEqual(['n:feta'])
  })

  it('takes nothing from the stock', () => {
    const d = run({
      meals: [meal('m', ['onion'])],
      recipes: [recipe('r', [line('onion', '2')])],
      entries: [entry('b', 1, { mealId: 'm' }), entry('a', 2, { recipeId: 'r' })],
      stock: [stock('s', 'onion', '1')],
    })
    expect(lines(d, 'a')).toEqual(['have'])
  })

  it('uses the meal’s recipe once attached, and falls back when it is gone', () => {
    const parts: Parts = {
      meals: [meal('m', ['feta'], 'r')],
      entries: [entry('a', 1, { mealId: 'm' })],
    }
    expect(
      run({ ...parts, recipes: [recipe('r', [line('pasta', '400 g')])] }).entries.get('a')?.light,
    ).toBe(false)
    expect(run(parts).entries.get('a')?.light).toBe(true)
  })
})

describe('totals', () => {
  const two = (a: string, b: string, more: Parts = {}, declined: string[] = []) =>
    run({
      recipes: [recipe('r', [line('x', a)], {}, 2), recipe('q', [line('x', b)], {}, 2)],
      entries: [
        entry('a', 1, { recipeId: 'r' }),
        entry('b', 2, { recipeId: 'q', declinedKeys: declined }),
      ],
      ...more,
    }).totals.get('i:x')

  it('adds per key in a common unit', () => {
    expect(two('720 g', '0.5 kg')).toMatchObject({
      status: 'buy',
      qty: '1250',
      unit: 'g',
      entryIds: ['a', 'b'],
    })
  })

  it('marks amounts that do not convert', () => {
    expect(two('200 g', '2 bag')).toMatchObject({
      status: 'check',
      qty: '200',
      unit: 'g',
      ticked: true,
    })
  })

  it('converts with the ingredient’s own measures', () => {
    const more = { ingredients: [ingredient('x', { conversions: { ea: '150 g' } })] }
    expect(two('300 g', '2', more)).toMatchObject({ status: 'buy', qty: '600', unit: 'g' })
  })

  it('leaves out what an entry declined', () => {
    expect(two('100 g', '300 g', {}, ['i:x'])).toMatchObject({ qty: '100', entryIds: ['a'] })
  })

  it.each([
    ['301', 'g', '350'],
    ['300', 'ml', '300'],
    ['1.21', 'kg', '1.3'],
    ['1.2', 'l', '1.2'],
    ['1.5', 'ea', '2'],
    ['0.5', 'can', '1'],
  ])('rounds %s %s up to %s', (qty, unit, want) => {
    expect(roundUp({ qty: rat(qty) as NonNullable<ReturnType<typeof rat>>, unit })).toBe(want)
  })

  it.each([
    [{ ingredient_id: 'i', product_id: 'p', name: 'n' }, 'i:i'],
    [{ product_id: 'p', name: 'n' }, 'p:p'],
    [{ name: '  Mac   AND Cheese ' }, 'n:mac and cheese'],
  ])('plan key of %o', (x, want) => {
    expect(planKey(x)).toBe(want)
  })
})
