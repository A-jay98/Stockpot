import 'fake-indexeddb/auto'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { db } from '../../../offline/db'
import type {
  Capture,
  CaptureLine,
  Location,
  Product,
  ShoppingItem,
  ShoppingTrip,
  Store,
} from '../../../offline/replica'
import { adminMe } from '../../../test-utils'
import { lastMe } from '../../auth/session'
import type { Member } from '../../household/members'
import { sharePresence, shoppersNow, shopperText, watchText } from '../../household/presence'
import type { Row } from '../items'
import { groupBySpot, money, nextSpot } from './finish'
import { ReceiptReview } from './ReceiptReview'
import { amountText, reviewLines } from './receipt'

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
const line = (id: string, n: number, extra: Partial<CaptureLine> = {}): CaptureLine => ({
  ...base,
  id,
  captureId: 'c1',
  n,
  raw: id.toUpperCase(),
  name: null,
  qty: null,
  unit: null,
  count: 1,
  priceCents: null,
  kind: 'food',
  productId: null,
  ingredientId: null,
  matchSource: 'rule',
  matchConfidence: 1,
  locationId: null,
  expiresOn: null,
  expiryKind: null,
  amountKind: 'exact',
  level: null,
  split: null,
  state: 'proposed',
  stockItemIds: [],
  shoppingItemId: null,
  barcode: null,
  ...extra,
})
const product = (id: string, name: string): Product => ({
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
})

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

describe('receipt review model', () => {
  const products = new Map([
    ['p-onion', product('p-onion', 'Onions')],
    ['p-yog', product('p-yog', 'Greek yogurt')],
    ['p-ban', product('p-ban', 'Bananas')],
  ])
  const cart = [
    row(item('i-onion', { productId: 'p-onion', qty: '2', unit: 'ea' })),
    row(item('i-yog', { productId: 'p-yog', qty: '500', unit: 'g' })),
    row(item('i-lemon', { text: 'Lemons' })),
  ]
  const lines = [
    line('onion', 1, {
      productId: 'p-onion',
      qty: '3',
      unit: 'lb',
      shoppingItemId: 'i-onion',
      priceCents: 249,
    }),
    line('yog', 2, { productId: 'p-yog', qty: '500.0', unit: 'g', shoppingItemId: 'i-yog' }),
    line('ban', 3, { productId: 'p-ban', qty: '1.2', unit: 'kg' }),
    line('bag', 4, { kind: 'not_food', raw: 'BAG FEE' }), // can't be added: left out
    line('gum', 5, { name: 'Gum', state: 'skipped' }),
  ]

  test('matched, amounts fixed from the receipt, extras, and what the receipt missed', () => {
    const m = reviewLines(lines, cart, products)
    expect(m.lines.map((l) => [l.line.id, l.kind, l.tag, l.amount, l.keep])).toEqual([
      ['onion', 'fixed', 'was × 2', '3 lb', true],
      ['yog', 'matched', 'Matched', '500 g', true],
      ['ban', 'extra', 'Not on list', '1.2 kg', true],
      ['gum', 'extra', 'Skipped', '', false],
    ])
    expect([m.matched, m.fixed, m.extras]).toEqual([2, 1, 1])
    expect(m.notOnReceipt.map((r) => r.id)).toEqual(['i-lemon'])
  })

  test('a skipped line gives its item back to the cart', () => {
    const m = reviewLines(
      [line('onion', 1, { productId: 'p-onion', shoppingItemId: 'i-onion', state: 'skipped' })],
      cart,
      products,
    )
    expect(m.notOnReceipt.map((r) => r.id)).toEqual(['i-onion', 'i-yog', 'i-lemon'])
  })

  test('a line matched to an item already put away is still matched, not an extra', () => {
    const m = reviewLines(
      [line('onion', 1, { productId: 'p-onion', shoppingItemId: 'gone' })],
      [],
      products,
    )
    expect(m.lines[0]).toMatchObject({ kind: 'matched', tag: 'Matched' })
  })

  test('amounts and money', () => {
    expect(amountText('2', 'ea')).toBe('× 2')
    expect(amountText('2.50', 'kg')).toBe('2.5 kg')
    expect(amountText(null, 'kg')).toBe('')
    expect(money(162)).toBe('$1.62')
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

describe('receipt review', () => {
  beforeEach(async () => {
    lastMe.set(adminMe)
    await db.location.bulkPut([fridge, pantry])
  })
  afterEach(async () => {
    lastMe.set(null)
    await Promise.all(db.tables.map((t) => t.clear()))
  })

  test('put away all: commits the kept lines, the cart items the receipt missed go as ticked', async () => {
    const user = userEvent.setup()
    const capture = {
      ...base,
      id: 'c1',
      kind: 'receipt',
      status: 'review',
      storeId: 'lidl',
      tripId: 't1',
    } as Capture
    const products = [product('p-onion', 'Onions'), product('p-ban', 'Bananas')]
    const cart = [
      row(item('i-onion', { productId: 'p-onion', qty: '2', unit: 'ea' })),
      row(item('i-lemon', { text: 'Lemons' })),
    ]
    const lines = [
      line('onion', 1, {
        productId: 'p-onion',
        qty: '3',
        unit: 'lb',
        shoppingItemId: 'i-onion',
        priceCents: 249,
      }),
      line('ban', 2, { productId: 'p-ban', qty: '1.2', unit: 'kg', priceCents: 162 }),
    ]
    let done = -1
    const { rerender } = render(
      <ReceiptReview
        capture={capture}
        lines={lines}
        cart={cart}
        products={products}
        locations={[fridge, pantry]}
        choose={() => ({
          locationId: 'pantry',
          expiresOn: '',
          noExpiry: false,
          expiresAfterAll: false,
        })}
        onDone={(n) => {
          done = n
        }}
      />,
    )
    const list = screen.getByRole('list', { name: 'Receipt lines' })
    expect(within(list).getByText('was × 2')).toBeInTheDocument()
    expect(screen.getByText('$4.11')).toBeInTheDocument()
    // Skipping the extra is a line update; the page re-renders from the replica.
    await user.click(screen.getByRole('button', { name: 'Skip Bananas' }))
    await waitFor(async () =>
      expect((await db.outbox.toArray()).map((r) => [r.type, r.payload])).toContainEqual([
        'capture.line.update',
        { id: 'ban', state: 'skipped' },
      ]),
    )
    rerender(
      <ReceiptReview
        capture={capture}
        lines={[lines[0] as CaptureLine, { ...(lines[1] as CaptureLine), state: 'skipped' }]}
        cart={cart}
        products={products}
        locations={[fridge, pantry]}
        choose={() => ({
          locationId: 'pantry',
          expiresOn: '',
          noExpiry: false,
          expiresAfterAll: false,
        })}
        onDone={(n) => {
          done = n
        }}
      />,
    )
    await user.click(screen.getByRole('button', { name: 'Put away all 2' }))
    await waitFor(() => expect(done).toBe(2))
    const sent = (await db.outbox.toArray()).map((r) => [r.type, r.payload])
    expect(sent).toContainEqual(['capture.commit', { id: 'c1', lines: ['onion'] }])
    // Lemons weren't on the receipt: checked into the kitchen as ticked.
    expect(sent).toContainEqual([
      'shopping.item.check',
      expect.objectContaining({
        id: 'i-lemon',
        inventory: expect.objectContaining({ locationId: 'pantry' }),
      }),
    ])
    // The onions were put away by the commit: no second check for them.
    expect(
      sent.filter(
        ([t, p]) => t === 'shopping.item.check' && (p as { id: string }).id === 'i-onion',
      ),
    ).toEqual([])
  })
})
