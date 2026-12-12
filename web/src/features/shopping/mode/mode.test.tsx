import 'fake-indexeddb/auto'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { db } from '../../../offline/db'
import type {
  Category,
  Location,
  Product,
  ProductStat,
  ShoppingItem,
  ShoppingList,
  ShoppingTrip,
  Store,
  StoreCategoryOrder,
} from '../../../offline/replica'
import { adminMe, renderApp } from '../../../test-utils'
import { lastMe } from '../../auth/session'
import type { Row } from '../items'
import { isHere, lastStore, matchScan, storeOrder, storesBought, walkingGroups } from './logic'

const T = '2026-11-20T10:00:00Z'
const base = { householdId: 'h', createdAt: T, updatedAt: T, rev: 1 }

const store = (id: string, name: string, sort: number): Store => ({
  ...base,
  id,
  name,
  sort,
  color: null,
})
const category = (id: string, name: string, sort: number): Category => ({
  ...base,
  id,
  householdId: null,
  slug: id,
  name,
  icon: null,
  sort,
})
const product = (id: string, name: string, extra: Partial<Product> = {}): Product => ({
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
  ...extra,
})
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
  checkedAt: null,
  checkedBy: null,
  stockItemId: null,
  ...extra,
})
const row = (i: ShoppingItem, p: Product | null = null): Row => ({
  ...i,
  title: p?.name ?? i.text,
  brand: null,
  product: p,
})
const trip = (id: string, storeId: string | null, startedAt: string, extra = {}): ShoppingTrip => ({
  ...base,
  id,
  storeId,
  listId: 'list-1',
  userId: 'u1',
  startedAt,
  finishedAt: startedAt,
  ...extra,
})
const stat = (productId: string, storeId: string, times: number, last: string): ProductStat => ({
  ...base,
  id: `${productId}-${storeId}`,
  productId,
  storeId,
  timesBought: times,
  lastBoughtAt: last,
  typicalQty: null,
  typicalUnit: null,
  medianIntervalDays: null,
  lastQty: null,
})

describe('store picker order', () => {
  const costco = store('costco', 'Costco', 1)
  const nofrills = store('nofrills', 'No Frills', 2)
  const tnt = store('tnt', 'T&T', 3)
  const now = Date.parse('2026-12-01T00:00:00Z')

  test('recent trips first, then purchase frecency, then the household order', () => {
    const trips = [
      trip('t1', 'tnt', '2026-11-10T00:00:00Z'),
      trip('t2', null, '2026-11-30T00:00:00Z'),
    ]
    // Costco: many purchases long ago; No Frills: a few lately.
    const stats = [
      stat('a', 'costco', 10, '2026-06-01T00:00:00Z'),
      stat('b', 'nofrills', 3, '2026-11-28T00:00:00Z'),
    ]
    expect(storeOrder([costco, nofrills, tnt], trips, stats, now).map((s) => s.id)).toEqual([
      'tnt',
      'nofrills',
      'costco',
    ])
    expect(storeOrder([tnt, nofrills, costco], [], [], now).map((s) => s.id)).toEqual([
      'costco',
      'nofrills',
      'tnt',
    ])
  })

  test('preselects where this user last shopped', () => {
    const trips = [
      trip('t1', 'costco', '2026-11-10T00:00:00Z'),
      trip('t2', 'tnt', '2026-11-20T00:00:00Z', { userId: 'u2' }),
    ]
    expect(lastStore([nofrills, costco, tnt], trips, 'u1')).toBe('costco')
    expect(lastStore([nofrills, costco], [], 'u1')).toBe('nofrills')
    expect(lastStore([], [], 'u1')).toBeNull()
  })
})

describe('store filter and walking order', () => {
  const fruit = category('fruit', 'Fruit', 1)
  const dairy = category('dairy', 'Dairy', 2)
  const bakery = category('bakery', 'Bakery', 3)
  const cats = [fruit, dairy, bakery]

  test('an item is here when it lists the store, lists none, or was bought here', () => {
    const bought = storesBought([stat('p-bread', 'nofrills', 2, T)])
    const listed = row(item('a', { storeIds: ['nofrills'] }))
    const anywhere = row(item('b'))
    const elsewhere = row(item('c', { storeIds: ['costco'] }))
    const boughtHere = row(item('d', { storeIds: ['costco'], productId: 'p-bread' }))
    expect(isHere(listed, 'nofrills', bought)).toBe(true)
    expect(isHere(anywhere, 'nofrills', bought)).toBe(true)
    expect(isHere(elsewhere, 'nofrills', bought)).toBe(false)
    expect(isHere(boughtHere, 'nofrills', bought)).toBe(true)
    expect(isHere(elsewhere, null, bought)).toBe(true)
  })

  const rows = [
    row(item('apple', { categoryId: 'fruit' })),
    row(item('milk', { categoryId: 'dairy' })),
    row(item('bun', { categoryId: 'bakery' })),
    row(item('foil')),
  ]
  const order: StoreCategoryOrder[] = [
    { ...base, id: 'o1', storeId: 's', categoryId: 'dairy', position: 0.1 },
    { ...base, id: 'o2', storeId: 's', categoryId: 'fruit', position: 0.8 },
  ]

  test('the household order applies until the store has two finished trips', () => {
    expect(walkingGroups(rows, cats, order, 1).map((g) => g.key)).toEqual([
      'fruit',
      'dairy',
      'bakery',
      'none',
    ])
  })

  test('then learned categories lead, unlearned follow, uncategorised last', () => {
    expect(walkingGroups(rows, cats, order, 2).map((g) => g.key)).toEqual([
      'dairy',
      'fruit',
      'bakery',
      'none',
    ])
  })
})

describe('scan matching', () => {
  const milk = product('p-milk', 'Milk 2%', { ingredientId: 'i-milk' })
  const storeMilk = product('p-store-milk', 'Store milk', { ingredientId: 'i-milk' })
  const rows = [
    row(item('eggs', { productId: 'p-eggs' })),
    row(item('milk', { productId: 'p-milk' }), milk),
  ]

  test('the same product first, then the same ingredient', () => {
    expect(matchScan(rows, 'p-milk', 'i-milk')).toMatchObject({
      kind: 'open',
      row: { id: 'milk' },
      by: 'product',
    })
    expect(matchScan(rows, storeMilk.id, storeMilk.ingredientId)).toMatchObject({
      kind: 'open',
      row: { id: 'milk' },
      by: 'ingredient',
    })
    expect(matchScan(rows, 'p-chips', null)).toEqual({ kind: 'none' })
  })

  test('an item already in the cart is found, not ticked twice', () => {
    const inCart = [row(item('milk', { productId: 'p-milk', checkedAt: T }), milk)]
    expect(matchScan(inCart, 'p-milk', null)).toMatchObject({ kind: 'cart', row: { id: 'milk' } })
    const putAway = [row(item('milk', { productId: 'p-milk', checkedAt: T, stockItemId: 's' }))]
    expect(matchScan(putAway, 'p-milk', null)).toEqual({ kind: 'none' })
  })
})

describe('shopping mode', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    // No camera in jsdom: the scanner shows the typed-code form.
    Reflect.deleteProperty(navigator, 'mediaDevices')
    lastMe.set(adminMe)
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    lastMe.set(null)
    await Promise.all(db.tables.map((t) => t.clear()))
  })

  async function seed() {
    const fridge: Location = { ...base, id: 'loc-fridge', name: 'Fridge', kind: 'fridge', sort: 1 }
    const list: ShoppingList = { ...base, id: 'list-1', name: 'Groceries', sort: 0 }
    await db.category.bulkPut([category('fruit', 'Fruit', 1), category('dairy', 'Dairy', 2)])
    await db.store.bulkPut([store('costco', 'Costco', 1), store('nofrills', 'No Frills', 2)])
    await db.location.put(fridge)
    await db.shopping_list.put(list)
    await db.product.bulkPut([
      product('p-milk', 'Milk 2%', { categoryId: 'dairy', defaultLocationKind: 'fridge' }),
      product('p-banana', 'Bananas', { categoryId: 'fruit' }),
    ])
    await db.product_barcode.put({
      ...base,
      id: 'link',
      productId: 'p-milk',
      code: '00068700115202',
    })
    await db.shopping_item.bulkPut([
      item('i-milk', { productId: 'p-milk', text: 'Milk 2%', categoryId: 'dairy' }),
      item('i-banana', {
        productId: 'p-banana',
        text: 'Bananas',
        categoryId: 'fruit',
        storeIds: ['costco'],
        sort: 20,
      }),
    ])
  }

  const sent = async (type: string) =>
    (await db.outbox.toArray()).filter((r) => r.type === type).map((r) => r.payload)

  test('start at a store, scan to tick with a best before, finish into put-away', async () => {
    const user = userEvent.setup()
    renderApp('/')
    await waitFor(async () =>
      expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
    )
    await seed()

    await user.click(await screen.findByRole('button', { name: /^Start shopping/ }))
    const picker = await screen.findByRole('dialog', { name: 'Where are you shopping?' })
    await user.click(within(picker).getByRole('button', { name: 'No Frills' }))
    await user.click(within(picker).getByRole('button', { name: 'Start shopping' }))

    const header = await screen.findByRole('region', { name: 'Shopping now' })
    expect(header).toHaveTextContent('No Frills')
    const [started] = (await sent('shopping.trip.start')) as { id: string }[]
    expect(started).toMatchObject({ listId: 'list-1', storeId: 'nofrills' })
    // Bananas are a Costco item: folded away.
    const fold = screen.getByRole('button', { name: /1 item not usually at No Frills/ })
    expect(fold).toHaveTextContent('Bananas')
    expect(screen.getByRole('region', { name: 'Dairy' })).toHaveTextContent('Milk 2%')

    await user.click(screen.getByRole('button', { name: 'Scan to tick' }))
    const field = await screen.findByLabelText('Barcode number')
    await user.type(field, '068700115202')
    await user.click(screen.getByRole('button', { name: 'Look up' }))
    // The card swaps from "Looking it up" to the result: find it once it has the result.
    await screen.findByText('On your list')
    const card = screen.getByRole('region', { name: 'Scanned code' })
    await waitFor(() => expect(card).toHaveTextContent('Ticked off · goes to the Fridge'))
    await waitFor(async () =>
      expect(await sent('shopping.item.check')).toEqual([
        expect.objectContaining({ id: 'i-milk', tripId: started?.id, storeId: 'nofrills' }),
      ]),
    )
    await user.click(within(card).getByRole('button', { name: '+3 days' }))
    await waitFor(async () =>
      expect((await db.shopping_item.get('i-milk'))?.expiresOn).toMatch(/^\d{4}-\d{2}-\d{2}$/),
    )
    const picked = (await db.shopping_item.get('i-milk'))?.expiresOn
    await user.keyboard('{Escape}')

    expect(
      await within(await screen.findByRole('region', { name: 'In cart' })).findByText('Milk 2%'),
    ).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Finish trip' }))
    const sheet = await screen.findByRole('dialog', { name: '1 in your cart' })
    // Grouped by where it goes; one tap puts it all away.
    const fridge = within(sheet).getByRole('button', { name: /Fridge/ })
    expect(fridge).toHaveTextContent('Milk 2%')
    expect(within(sheet).getByText('1 stays on the List for next time.')).toBeInTheDocument()
    await user.click(within(sheet).getByRole('button', { name: 'Put away 1' }))
    await waitFor(async () => expect(await sent('shopping.trip.finish')).toHaveLength(1))
    await waitFor(async () =>
      expect((await sent('shopping.item.check')).at(-1)).toMatchObject({
        id: 'i-milk',
        storeId: 'nofrills',
        inventory: { expiresOn: picked, locationId: 'loc-fridge' },
      }),
    )
    // Off to the Kitchen, out of shopping mode.
    expect(await screen.findByText('1 put away in Kitchen')).toBeInTheDocument()
  })

  test('scanning something not on the list adds it to the cart', async () => {
    const user = userEvent.setup()
    renderApp('/')
    await waitFor(async () =>
      expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
    )
    await seed()
    await db.product.put(product('p-chips', 'Tortilla chips'))
    await db.product_barcode.put({
      ...base,
      id: 'l2',
      productId: 'p-chips',
      code: '04006381333931',
    })
    await db.shopping_trip.put({
      ...trip('trip-1', 'costco', T),
      userId: adminMe.user.id,
      finishedAt: null,
    })

    await user.click(await screen.findByRole('button', { name: 'Scan to tick' }))
    await user.type(await screen.findByLabelText('Barcode number'), '4006381333931')
    await user.click(screen.getByRole('button', { name: 'Look up' }))
    const card = await screen.findByRole('region', { name: 'Scanned code' })
    expect(await within(card).findByText('Not on your list')).toBeInTheDocument()
    await user.click(within(card).getByRole('button', { name: 'Add to cart' }))
    await screen.findByText('On your list')
    await waitFor(async () => {
      const [added] = await sent('shopping.item.add')
      expect(added).toMatchObject({ productId: 'p-chips', storeIds: ['costco'] })
      expect(await sent('shopping.item.check')).toEqual([
        expect.objectContaining({ id: (added as { id: string }).id, tripId: 'trip-1' }),
      ])
    })
    // Known code: nothing new to learn.
    expect(await sent('catalog.barcode.link')).toEqual([])
  })

  test('an unknown code: "which one is this?" ticks the item and remembers the code', async () => {
    const user = userEvent.setup()
    renderApp('/')
    await waitFor(async () =>
      expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
    )
    await seed()
    await db.shopping_item.put(item('i-soap', { text: 'Detergent', sort: 30 }))
    await db.shopping_trip.put({
      ...trip('trip-1', 'costco', T),
      userId: adminMe.user.id,
      finishedAt: null,
    })

    await user.click(await screen.findByRole('button', { name: 'Scan to tick' }))
    await user.type(await screen.findByLabelText('Barcode number'), '037000127864')
    await user.click(screen.getByRole('button', { name: 'Look up' }))
    const list = await screen.findByRole('list', { name: 'Items on your list' })
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Milk 2%', 'Bananas', 'Detergent'])
    await user.click(within(list).getByRole('button', { name: 'Detergent' }))
    await screen.findByText('On your list')
    await waitFor(async () => {
      const [check] = (await sent('shopping.item.check')) as { id: string; productId?: string }[]
      expect(check).toMatchObject({ id: 'i-soap', tripId: 'trip-1' })
      // The free-text item got a product; the code is remembered for it.
      expect(await sent('catalog.barcode.link')).toEqual([
        expect.objectContaining({ code: '00037000127864', productId: check?.productId }),
      ])
    })
  })

  test('a code the household knows as something else moves when the user picks the item', async () => {
    const user = userEvent.setup()
    renderApp('/')
    await waitFor(async () =>
      expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
    )
    await seed()
    await db.product.put(product('p-chips', 'Tortilla chips'))
    await db.product_barcode.put({
      ...base,
      id: 'l2',
      productId: 'p-chips',
      code: '04006381333931',
    })
    await db.shopping_trip.put({
      ...trip('trip-1', 'costco', T),
      userId: adminMe.user.id,
      finishedAt: null,
    })
    await user.click(await screen.findByRole('button', { name: 'Scan to tick' }))
    await user.type(await screen.findByLabelText('Barcode number'), '4006381333931')
    await user.click(screen.getByRole('button', { name: 'Look up' }))
    const card = await screen.findByRole('region', { name: 'Scanned code' })
    await user.click(await within(card).findByRole('button', { name: "It's something on my list" }))
    await user.click(
      within(screen.getByRole('list', { name: 'Items on your list' })).getByRole('button', {
        name: 'Bananas',
      }),
    )
    await screen.findByText('On your list')
    await waitFor(async () =>
      expect(await sent('catalog.barcode.link')).toEqual([
        expect.objectContaining({ code: '04006381333931', productId: 'p-banana' }),
      ]),
    )
  })
})
