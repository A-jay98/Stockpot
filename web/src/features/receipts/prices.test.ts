import { describe, expect, test } from 'vitest'
import type { Capture, CaptureLine, Ingredient, Product } from '../../offline/replica'
import { purchases } from './logic'
import { comparedWith, discounts, parseMoney, priceHistory, priceTicks } from './prices'

let n = 0
const line = (cents: number | null, extra: Partial<CaptureLine> = {}) =>
  ({
    id: `l${++n}`,
    captureId: 'r',
    n,
    raw: 'ITEM',
    name: null,
    qty: null,
    unit: null,
    count: 1,
    priceCents: cents,
    kind: 'food',
    productId: 'p',
    state: 'recorded',
    ...extra,
  }) as CaptureLine
const off = (cents: number, raw = 'TPD') =>
  line(-cents, { raw, kind: 'not_food', state: 'skipped', productId: null })
const product = (id: string, extra: Partial<Product> = {}) =>
  ({ id, name: id, ingredientId: 'i', package: null, ...extra }) as Product

/** One receipt per line, a day apart, the first line oldest. */
function history(
  lines: CaptureLine[],
  {
    stores = [] as string[],
    products = [product('p')],
    ingredient = {} as Partial<Ingredient>,
  } = {},
) {
  const caps = new Map<string, Capture>()
  const own = lines.map((l, i) => {
    const at = `2026-11-${String(i + 1).padStart(2, '0')}T12:00:00Z`
    caps.set(`r${i}`, {
      id: `r${i}`,
      kind: 'receipt',
      status: 'committed',
      purchasedAt: at,
      createdAt: at,
      storeId: stores[i] ?? 's',
      storeText: null,
    } as Capture)
    return { ...l, captureId: `r${i}` }
  })
  const ids = products.map((p) => p.id)
  return priceHistory(
    purchases(ids, own, caps),
    new Map(products.map((p) => [p.id, p])),
    ingredient as Ingredient,
  )
}
const pers = (h: ReturnType<typeof history>) =>
  h.prices.map((p) => (p.per === null ? null : Math.round(p.per)))

describe('discounts', () => {
  test('come off the item above, past other discounts and a deposit', () => {
    const milk = line(599)
    const deposit = line(10, { kind: 'not_food', productId: null })
    const got = discounts([milk, deposit, off(100), off(50), line(400)])
    expect([...got.off]).toEqual([[milk.id, 150]])
    expect(got.folded.size).toBe(2)
  })

  test('money off the whole receipt, or more than the item cost, belongs to no item', () => {
    expect(discounts([line(599), off(100, 'STUDENT DISC')]).folded.size).toBe(0)
    expect(discounts([line(599), off(700)]).folded.size).toBe(0)
    expect(discounts([off(100), line(599)]).folded.size).toBe(0)
  })

  test('of different items listed together can’t be placed; two on one item can', () => {
    const coupon = (item: string) => off(100, `0000111222 / ${item}`)
    const jam = line(599)
    expect(discounts([line(400), jam, coupon('1111'), coupon('2222')]).folded.size).toBe(0)
    expect([...discounts([jam, coupon('1111'), coupon('1111')]).off]).toEqual([[jam.id, 200]])
  })

  test('stay on their own receipt', () => {
    const other = { ...off(100), captureId: 'r2' }
    expect(discounts([line(599), other]).folded.size).toBe(0)
  })
})

describe('priceHistory', () => {
  test('different packs compare by weight', () => {
    const h = history([
      line(649, { qty: '454', unit: 'g' }),
      line(1198, { qty: '1', unit: 'lb', count: 2 }),
    ])
    expect(h.unit?.label).toBe('per 100 g')
    expect(pers(h)).toEqual([132, 143])
  })

  test('big packs read per kilo or litre, eggs per dozen, the rest each', () => {
    expect(history([line(2310, { qty: '2.1', unit: 'kg' })]).unit?.label).toBe('per kg')
    expect(history([line(599, { qty: '4', unit: 'l' })]).unit?.label).toBe('per L')
    const eggs = history([line(879, { qty: '30', unit: 'ea' })], { ingredient: { slug: 'egg' } })
    expect([eggs.unit?.label, pers(eggs)]).toEqual(['a dozen', [352]])
    expect(history([line(300, { count: 2 })]).prices[0]?.per).toBe(150)
  })

  test('no size printed: the size from last time, at that store first', () => {
    const h = history(
      [
        line(600, { qty: '500', unit: 'g' }),
        line(1100, { qty: '1', unit: 'kg' }),
        line(650, { qty: '1', unit: 'ea' }),
      ],
      { stores: ['a', 'b', 'a'] },
    )
    expect(h.prices[0]).toMatchObject({ guessed: true, size: { qty: '500', unit: 'g' }, per: 130 })
  })

  test('a corrected price wins over the receipt and its discount', () => {
    expect(history([line(649, { paidCents: 500 })]).prices[0]).toMatchObject({ cents: 500, off: 0 })
  })

  test('a price that looks misread waits for a check; confirmed, it counts', () => {
    const odd = (extra = {}) => [line(459), line(449), line(4590, extra)]
    expect(history(odd()).prices.map((p) => p.status)).toEqual(['check', 'ok', 'ok'])
    expect(history(odd()).compared).toHaveLength(2)
    expect(history(odd({ priceState: 'ok' })).compared).toHaveLength(3)
    // Two prices alone can't tell which is wrong.
    expect(history([line(459), line(4590)]).compared).toHaveLength(2)
  })

  test('left out prices stay listed and count for nothing', () => {
    const h = history([line(459), line(499, { priceState: 'out' })])
    expect(h.prices.map((p) => p.status)).toEqual(['out', 'ok'])
    expect(h.stores).toHaveLength(1)
  })

  test('stores show their last price, cheapest first', () => {
    const h = history([line(300), line(500), line(400)], { stores: ['a', 'b', 'a'] })
    expect(h.stores.map((s) => [s.key, s.last.cents])).toEqual([
      ['a', 400],
      ['b', 500],
    ])
  })

  test('what can’t be compared is still listed', () => {
    const h = history([
      line(500, { qty: '500', unit: 'g' }),
      line(500, { qty: '400', unit: 'g' }),
      line(300, { qty: '1', unit: 'bunch' }),
    ])
    expect(pers(h)).toEqual([null, 125, 100])
  })
})

test('the same food compares across products, except those kept apart', () => {
  const [a, b, c, x] = [
    product('a'),
    product('b'),
    product('c', { priceApart: true }),
    product('x', { ingredientId: null }),
  ] as [Product, Product, Product, Product]
  const all = [a, b, c, x]
  expect(comparedWith(a, all)).toEqual([a, b])
  expect(comparedWith(c, all)).toEqual([c])
  expect(comparedWith(x, all)).toEqual([x])
})

test('axis ticks are round and cover the prices', () => {
  for (const [lo, hi] of [
    [121, 143],
    [599, 599],
    [1, 2],
    [1100, 2310],
  ] as const) {
    const t = priceTicks(lo, hi)
    expect(t[0]).toBeLessThanOrEqual(lo)
    expect(t.at(-1)).toBeGreaterThanOrEqual(hi)
    expect(t.length).toBeLessThanOrEqual(6)
    expect(new Set(t).size).toBe(t.length)
  }
})

test('typed prices', () => {
  expect(['5.49', '5,4', '$12', '', 'abc', '5.499'].map(parseMoney)).toEqual([
    549,
    540,
    1200,
    null,
    null,
    null,
  ])
})
