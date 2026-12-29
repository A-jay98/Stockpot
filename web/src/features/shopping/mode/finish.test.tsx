import { describe, expect, test } from 'vitest'
import type { Location, ShoppingItem, ShoppingTrip, Store } from '../../../offline/replica'
import { adminMe } from '../../../test-utils'
import { lastMe } from '../../auth/session'
import type { Member } from '../../household/members'
import { sharePresence, shoppersNow, shopperText, watchText } from '../../household/presence'
import type { Row } from '../items'
import { groupBySpot, nextSpot } from './finish'

const T = '2026-12-11T10:00:00Z'
const base = { householdId: 'h', createdAt: T, updatedAt: T, rev: 1 }
const loc = (id: string, kind: Location['kind'], sort: number): Location => ({
  ...base,
  id,
  name: id[0]?.toUpperCase() + id.slice(1),
  kind,
  sort,
})
const fridge = loc('fridge', 'fridge', 1)
const freezer = loc('freezer', 'freezer', 2)
const pantry = loc('pantry', 'pantry', 3)

const item = (id: string, extra: Partial<ShoppingItem> = {}): ShoppingItem => ({
  ...base,
  id,
  listId: 'list-1',
  productId: null,
  text: id,
  qty: null,
  unit: null,
  categoryId: null,
  storeIds: [],
  note: null,
  sort: 10,
  checkedAt: T,
  checkedBy: null,
  stockItemId: null,
  ...extra,
})
const row = (i: ShoppingItem): Row => ({ ...i, title: i.text, brand: null, product: null })
describe('finish trip: grouping by spot', () => {
  const rows = [row(item('milk')), row(item('peas')), row(item('rice')), row(item('cheese'))]
  const spot: Record<string, string> = {
    milk: 'fridge',
    peas: 'freezer',
    rice: 'pantry',
    cheese: 'fridge',
  }

  test('groups in the household order, empty spots left out', () => {
    const g = groupBySpot(rows, (r) => spot[r.id] ?? '', [pantry, fridge, freezer])
    expect(g.map((x) => [x.location.id, x.rows.map((r) => r.id)])).toEqual([
      ['pantry', ['rice']],
      ['fridge', ['milk', 'cheese']],
      ['freezer', ['peas']],
    ])
    expect(groupBySpot(rows.slice(0, 1), () => 'fridge', [pantry, fridge]).length).toBe(1)
  })

  test('an unknown spot goes to the first one; no spots, no groups', () => {
    const g = groupBySpot([row(item('x'))], () => 'gone', [fridge, pantry])
    expect(g.map((x) => x.location.id)).toEqual(['fridge'])
    expect(groupBySpot(rows, () => 'fridge', [])).toEqual([])
  })

  test('a spot chip cycles through the spots', () => {
    const all = [fridge, freezer, pantry]
    expect(nextSpot(all, 'fridge')).toBe('freezer')
    expect(nextSpot(all, 'pantry')).toBe('fridge')
    expect(nextSpot(all, '')).toBe('fridge')
  })
})

describe('shopping presence visibility', () => {
  const m = (id: string, displayName: string): Member => ({
    id,
    displayName,
    role: 'member',
    sharesShopping: false,
  })
  const members = new Map(
    [m('me', 'AJ'), m('sam', 'Sam Lee'), m('kim', 'Kim')].map((x) => [x.id, x]),
  )
  const lidl: Store = { ...base, id: 'lidl', name: 'Lidl', sort: 1, color: null }
  const trip = (id: string, userId: string, extra: Partial<ShoppingTrip> = {}): ShoppingTrip => ({
    ...base,
    id,
    userId,
    storeId: 'lidl',
    listId: 'list-1',
    startedAt: T,
    finishedAt: null,
    shared: true,
    ...extra,
  })

  test('only other members’ open trips they chose to share', () => {
    const trips = [
      trip('t-sam', 'sam'),
      trip('t-kim', 'kim', { shared: false }), // didn't opt in
      trip('t-old', 'sam', { finishedAt: T }), // finished
      trip('t-me', 'me'), // mine
      trip('t-gone', 'stranger'), // not a member any more
    ]
    const items = [item('a', { tripId: 't-sam' }), item('b', { tripId: 't-sam', checkedAt: null })]
    const s = shoppersNow(trips, 'me', members, new Map([['lidl', lidl]]), items)
    expect(s.map((x) => [x.tripId, x.name, x.ticked])).toEqual([['t-sam', 'Sam', 1]])
    expect(shopperText(s[0] as (typeof s)[number])).toBe('Sam is shopping at Lidl now')
    expect(shoppersNow(trips, 'sam', members, new Map(), []).map((x) => x.tripId)).toEqual(['t-me'])
  })

  test('who can see me shopping', () => {
    expect(watchText([...members.values()].slice(0, 2), 'me')).toBe("Sam can see you're shopping")
    expect(watchText([...members.values()], 'me')).toBe("Sam and Kim can see you're shopping")
    expect(watchText([m('me', 'AJ')], 'me')).toBeNull()
  })

  test('the toggle keeps a local change until the server has it', () => {
    lastMe.set(adminMe)
    try {
      expect(sharePresence.get()).toBe(false)
      sharePresence.set(true)
      sharePresence.adopt(false) // the server's answer from before the change
      expect(sharePresence.get()).toBe(true)
      sharePresence.adopt(false, Date.now() + 5 * 60_000) // later, the server wins
      expect(sharePresence.get()).toBe(false)
    } finally {
      localStorage.clear()
      lastMe.set(null)
    }
  })
})
