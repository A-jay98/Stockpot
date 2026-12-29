import { describe, expect, it } from 'vitest'
import type {
  CookSession,
  Location,
  PlanEntry,
  PlanSlot,
  StockItem,
} from '../../../offline/replica'
import { derive, missedEntries, waitingEntries } from './derive'
import { day, entry, NOW, session, stock } from './fixtures'

const run = (
  entries: PlanEntry[],
  sessions: CookSession[] = [],
  items: StockItem[] = [],
  locations: Location[] = [],
) => derive(entries, sessions, items, locations, NOW, 14)

/** "dinner 1 of a" for every leftover. */
const leftovers = (d: ReturnType<typeof run>) =>
  [...d.slots.values()].flatMap((s) => {
    const offset = (Date.parse(s.date) - Date.parse(day(0))) / 86_400_000
    return s.leftoverOf ? [`${s.slot} ${offset} of ${s.leftoverOf.id}`] : []
  })

const note = (id: string, offset: number, slot: PlanSlot = 'dinner') =>
  entry(id, offset, { kind: 'note', noteKind: 'eating_out' }, slot)

const fromCook = (portions: number, more: Partial<StockItem> = {}) =>
  stock('left', 'soup', portions, { cookSessionId: 's', ...more })

const cases: [string, Parameters<typeof run>, string[], Record<string, number>][] = [
  [
    'a cook covers the next dinners',
    [[entry('a', 0, { span: 3 })]],
    ['dinner 1 of a', 'dinner 2 of a'],
    {},
  ],
  [
    'leftovers can go to lunch',
    [[entry('a', 0, { span: 2, leftoverSlot: 'lunch' })]],
    ['lunch 1 of a'],
    {},
  ],
  [
    'breakfast leftovers stay breakfast',
    [[entry('a', 0, { span: 2 }, 'breakfast')]],
    ['breakfast 1 of a'],
    {},
  ],
  ['notes are skipped', [[entry('a', 0, { span: 2 }), note('out', 1)]], ['dinner 2 of a'], {}],
  [
    'a single cook does not end a running pool',
    [[entry('a', 0, { span: 3 }), entry('b', 1)]],
    ['dinner 2 of a', 'dinner 3 of a'],
    {},
  ],
  [
    'a bigger cook ends it and leaves spare meals',
    [[entry('a', 0, { span: 3 }), entry('b', 1, { span: 2 })]],
    ['dinner 2 of b'],
    { a: 2 },
  ],
  [
    'at most four days after the cook',
    [[entry('a', 0, { span: 4 }), note('1', 1), note('2', 2), note('3', 3)]],
    ['dinner 4 of a'],
    { a: 2 },
  ],
  [
    'past slots are not filled',
    [[entry('a', -2, { span: 3 })]],
    ['dinner 0 of a', 'dinner 1 of a'],
    {},
  ],
  [
    'a cooked entry counts the real portions',
    [[entry('a', 0, { span: 2 })], [session('s', 'a', day(0))], [fromCook(6)]],
    ['dinner 1 of a', 'dinner 2 of a', 'dinner 3 of a'],
    {},
  ],
  [
    'portions are divided by people and rounded',
    [[entry('a', 0)], [session('s', 'a', day(0))], [fromCook(5)]],
    ['dinner 1 of a', 'dinner 2 of a', 'dinner 3 of a'],
    {},
  ],
  [
    'at least one meal while a portion is left',
    [[entry('a', 0, { people: 4 })], [session('s', 'a', day(0))], [fromCook(1)]],
    ['dinner 1 of a'],
    {},
  ],
  [
    'frozen portions do not count',
    [
      [entry('a', 0, { span: 2 })],
      [session('s', 'a', day(0))],
      [fromCook(4, { locationId: 'f' })],
      [{ id: 'f', kind: 'freezer' } as Location],
    ],
    [],
    {},
  ],
  [
    'four days count from when it was cooked',
    [[entry('a', 0), note('1', 1)], [session('s', 'a', day(-3))], [fromCook(4)]],
    [],
    { a: 2 },
  ],
  [
    'an undone cook is not cooked',
    [
      [entry('a', 0, { span: 2 })],
      [{ ...session('s', 'a', day(0)), undoneAt: '2026-03-10T00:00:00Z' }],
    ],
    ['dinner 1 of a'],
    {},
  ],
]

describe('leftovers', () => {
  it.each(cases)('%s', (_, args, want, spare) => {
    const d = run(...args)
    expect(leftovers(d)).toEqual(want)
    expect(Object.fromEntries(d.spare)).toEqual(spare)
  })

  it('keeps both entries of a doubled slot', () => {
    const d = run([entry('a', 0), entry('b', 0)])
    expect(d.slots.get(`${day(0)}|dinner`)?.entries).toHaveLength(2)
  })
})

describe('missed', () => {
  it('asks about yesterday’s uncooked lunch and dinner, newest first', () => {
    const entries = [
      entry('old', -2),
      entry('breakfast', -1, {}, 'breakfast'),
      entry('lunch', -1, {}, 'lunch'),
      entry('dinner', -1),
      entry('done', -1),
      note('out', -1),
      entry('today', 0),
    ]
    const cooked = new Map([['done', session('s', 'done', day(-1))]])
    expect(missedEntries(entries, cooked, NOW).map((e) => e.id)).toEqual(['dinner', 'lunch'])
  })
})

describe('waiting', () => {
  it('keeps today’s uncooked lunch once it is over', () => {
    const entries = [entry('lunch', 0, {}, 'lunch'), entry('yesterday', -1)]
    expect([...waitingEntries(entries, new Map(), NOW)]).toEqual(['yesterday'])
    const later = new Date(2026, 2, 10, 16)
    expect([...waitingEntries(entries, new Map(), later)]).toEqual(['yesterday', 'lunch'])
  })
})
