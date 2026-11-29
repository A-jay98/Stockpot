import { expect, test } from 'vitest'
import { leftAfter, parsePart, planSplit } from './split'

const pack = { amountKind: 'exact', quantity: '1.500', unit: 'kg', portions: null } as const
const soup = { amountKind: 'portions', quantity: null, unit: null, portions: 6 } as const

test('explicit amounts take what they ask for and leave the rest', () => {
  const plan = planSplit(pack, 3, [{ quantity: '0.5' }, { quantity: '0.25' }, { quantity: '0.4' }])
  expect(plan).toMatchObject({
    ok: true,
    taken: { quantity: '1.15' },
    left: { quantity: '0.35' },
    gone: false,
  })
  expect(planSplit(pack, 2, [{ quantity: '1' }, { quantity: '0.5' }])).toMatchObject({
    ok: true,
    gone: true,
  })
  expect(planSplit(soup, 2, [{ portions: 2 }, { portions: 1 }])).toMatchObject({
    ok: true,
    left: { portions: 3 },
  })
})

test('equal parts share the item, as the server does', () => {
  expect(planSplit(pack, 4, null)).toMatchObject({
    ok: true,
    gone: true,
    parts: Array(4).fill({ quantity: '0.375' }),
  })
  expect(planSplit({ ...pack, quantity: '1' }, 3, null)).toMatchObject({
    parts: [{ quantity: '0.333' }, { quantity: '0.333' }, { quantity: '0.334' }],
  })
  expect(planSplit(soup, 4, null)).toMatchObject({
    parts: [{ portions: 2 }, { portions: 2 }, { portions: 1 }, { portions: 1 }],
  })
  expect(planSplit({ ...soup, portions: 1 }, 2, null)).toMatchObject({ ok: false })
})

test('refuses parts that overflow, are zero or missing', () => {
  expect(planSplit(pack, 2, [{ quantity: '1' }, { quantity: '0.6' }])).toEqual({
    ok: false,
    error: 'The parts add up to 1.6 kg, more than the 1.500 kg left.',
  })
  expect(planSplit(soup, 2, [{ portions: 4 }, { portions: 3 }])).toMatchObject({ ok: false })
  expect(planSplit(pack, 2, [{ quantity: '1' }, { quantity: '0' }])).toMatchObject({ ok: false })
  expect(planSplit(pack, 2, [{ quantity: '1' }, {}])).toMatchObject({ ok: false })
  expect(planSplit(pack, 3, [{ quantity: '1' }])).toMatchObject({ ok: false })
})

test('parsePart reads typed amounts for the item kind', () => {
  expect(parsePart('exact', ' 0,5 ')).toEqual({ quantity: '0.5' })
  expect(parsePart('exact', '0')).toBeNull()
  expect(parsePart('exact', 'abc')).toBeNull()
  expect(parsePart('portions', '2')).toEqual({ portions: 2 })
  expect(parsePart('portions', '1.5')).toBeNull()
  expect(parsePart('portions', '0')).toBeNull()
})

test('leftAfter counts what the item keeps, or how far the parts overflow', () => {
  expect(leftAfter(pack, [{ quantity: '1' }, null])).toEqual({ text: '0.5 kg', over: false })
  expect(leftAfter(pack, [{ quantity: '1' }, { quantity: '0.75' }])).toEqual({
    text: '0.25 kg',
    over: true,
  })
  expect(leftAfter(soup, [{ portions: 7 }])).toEqual({ text: '1 portion', over: true })
})
