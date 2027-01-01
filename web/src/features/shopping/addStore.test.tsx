import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type { Product, ProductStat } from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'
import { lastMe } from '../auth/session'

// What's added from the List goes to the filtered store and the chosen list, however it's added.
// This has regressed before: a new way of adding to the List gets a case here.
// The public API adds to the List by the same rules: internal/publicapi/list_test.go has these cases too.

const base = {
  householdId: 'h',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  rev: 1,
}
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

// Mandarins are always bought at Costco, so a wrong store shows up as well as a missing one.
const mandarins: Product = {
  ...base,
  id: 'p-mand',
  name: 'Mandarins',
  brand: null,
  ingredientId: null,
  extraIngredientIds: [],
  categoryId: null,
  icon: null,
  defaultStoreId: 'costco',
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
}
// Bought about every 10 days, last 20 days ago: offered under "Due again" and "You often buy".
const stat: ProductStat = {
  ...base,
  id: 's-mand',
  productId: 'p-mand',
  storeId: 'costco',
  timesBought: 5,
  lastBoughtAt: daysAgo(20),
  typicalQty: '2',
  typicalUnit: 'lb',
  medianIntervalDays: 10,
  lastQty: '2',
}

beforeEach(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline')
  })
  // No camera in jsdom: the scanner shows the typed-code form.
  Reflect.deleteProperty(navigator, 'mediaDevices')
  lastMe.set(adminMe)
  await db.meta.put({ key: 'sync.household', value: adminMe.activeHouseholdId })
  await db.shopping_list.bulkPut([
    { ...base, id: 'list-1', name: 'Groceries', sort: 0 },
    { ...base, id: 'list-2', name: 'Party', sort: 1 },
  ])
  await db.store.bulkPut([
    { ...base, id: 'costco', name: 'Costco', sort: 1, color: null },
    { ...base, id: 'walmart', name: 'Walmart', sort: 2, color: null },
  ])
  await db.product.put(mandarins)
  await db.product_stat.bulkPut([stat, { ...stat, id: 's-mand-all', storeId: null }])
  await db.product_barcode.put({
    ...base,
    id: 'b1',
    productId: 'p-mand',
    code: '00000096385074',
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  lastMe.set(null)
  await Promise.all(db.tables.map((t) => t.clear()))
})

type User = ReturnType<typeof userEvent.setup>
type Added = { listId: string; text: string; storeIds?: string[] }

const added = async () =>
  (await db.outbox.toArray())
    .filter((r) => r.type === 'shopping.item.add')
    .map((r) => r.payload as Added)

const expectAdded = (...want: Partial<Added>[]) =>
  waitFor(async () => expect(await added()).toMatchObject(want))

async function filterBy(user: User, store: RegExp) {
  const filter = await screen.findByRole('group', { name: 'Store filter' })
  await user.click(await within(filter).findByRole('button', { name: store }))
}

async function openSheet(user: User) {
  const tabs = screen.getByRole('navigation', { name: 'Tabs' })
  await user.click(within(tabs).getByRole('button', { name: 'Add to List' }))
  return screen.findByRole('dialog', { name: 'Add' })
}

async function scanMandarins(user: User) {
  await user.type(await screen.findByLabelText('Barcode number'), '96385074')
  await user.click(screen.getByRole('button', { name: 'Look up' }))
  const card = await screen.findByRole('region', { name: 'Scanned code' })
  await user.click(await within(card).findByRole('button', { name: 'Add to list' }))
}

const ways: [string, string, (user: User) => Promise<void>][] = [
  [
    'typed in the List field',
    'Quince',
    async (user) => user.type(screen.getByLabelText('Item name'), 'Quince{Enter}'),
  ],
  [
    'a suggestion in the List field',
    'Mandarins',
    async (user) => {
      await user.type(screen.getByLabelText('Item name'), 'mand')
      const rows = await screen.findByRole('list', { name: 'Suggestions' })
      await user.click(within(rows).getByRole('button', { name: /Mandarins/ }))
    },
  ],
  [
    'a "Due again" chip',
    'Mandarins',
    async (user) => {
      const due = await screen.findByRole('region', { name: 'Suggested' })
      await user.click(within(due).getByRole('button', { name: 'Mandarins' }))
    },
  ],
  [
    'Scan to add',
    'Mandarins',
    async (user) => {
      await user.click(screen.getByRole('button', { name: 'Scan to add' }))
      await scanMandarins(user)
    },
  ],
  [
    'typed in the + sheet',
    'Quince',
    async (user) => {
      const sheet = await openSheet(user)
      await user.type(within(sheet).getByLabelText('Item name'), 'Quince{Enter}')
    },
  ],
  [
    'a "You often buy" chip in the + sheet',
    'Mandarins',
    async (user) => {
      const sheet = await openSheet(user)
      await user.click(await within(sheet).findByRole('button', { name: 'Mandarins' }))
    },
  ],
  [
    'scanned from the + sheet',
    'Mandarins',
    async (user) => {
      const sheet = await openSheet(user)
      await user.click(within(sheet).getByRole('button', { name: 'Scan a barcode' }))
      await scanMandarins(user)
    },
  ],
  [
    'a pasted list',
    'Kumquats',
    async (user) => {
      await user.click(screen.getByRole('button', { name: 'Paste a list' }))
      const paste = await screen.findByRole('dialog', { name: 'Paste a list' })
      await user.type(within(paste).getByRole('textbox'), 'kumquats')
      await user.click(within(paste).getByRole('button', { name: 'Review 1 item' }))
      await user.click(within(paste).getByRole('button', { name: 'Add 1 to List' }))
    },
  ],
]

describe('with a store filter on', () => {
  test.each(ways)('%s goes to that store and the chosen list', async (_, text, add) => {
    const user = userEvent.setup()
    renderApp('/')
    await user.click(await screen.findByRole('radio', { name: 'Party' }))
    await filterBy(user, /Walmart/)
    await add(user)
    await expectAdded({ listId: 'list-2', text, storeIds: ['walmart'] })
  })

  test('"Add anyway" on a duplicate keeps the store', async () => {
    const user = userEvent.setup()
    renderApp('/')
    await filterBy(user, /Walmart/)
    const input = screen.getByLabelText('Item name')
    await user.type(input, 'Quince{Enter}')
    await screen.findByRole('button', { name: /^Quince/ })
    await user.type(input, 'Quince{Enter}')
    fireEvent.click(await screen.findByRole('button', { name: 'Add anyway' }))
    await expectAdded({ storeIds: ['walmart'] }, { storeIds: ['walmart'] })
  })

  test('it wins over the store of a trip left open', async () => {
    await db.shopping_trip.put({
      ...base,
      id: 'trip-1',
      userId: adminMe.user.id,
      listId: 'list-1',
      storeId: 'costco',
      shared: false,
      startedAt: new Date().toISOString(),
      finishedAt: null,
    })
    const user = userEvent.setup()
    renderApp('/')
    // In shopping mode: the trip's store.
    await user.type(await screen.findByLabelText('Add while shopping'), 'Quince{Enter}')
    await expectAdded({ text: 'Quince', storeIds: ['costco'] })
    // Back on the List with another store filtered: that one.
    await user.click(screen.getByRole('button', { name: /back to the list/i }))
    await filterBy(user, /Walmart/)
    const sheet = await openSheet(user)
    await user.type(within(sheet).getByLabelText('Item name'), 'Figs{Enter}')
    await expectAdded({ text: 'Quince' }, { text: 'Figs', storeIds: ['walmart'] })
  })
})

test('a store typed with the item beats the filter', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await filterBy(user, /Walmart/)
  const sheet = await openSheet(user)
  await user.type(within(sheet).getByLabelText('Item name'), 'Figs costco{Enter}')
  await expectAdded({ storeIds: ['costco'] })
})

test('the filter does not follow to the + sheet of another screen', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await filterBy(user, /Walmart/)
  const tabs = screen.getByRole('navigation', { name: 'Tabs' })
  await user.click(within(tabs).getByRole('link', { name: 'Cook' }))
  const sheet = await openSheet(user)
  await user.type(within(sheet).getByLabelText('Item name'), 'Quince{Enter}')
  await expectAdded({ listId: 'list-1' })
  expect((await added())[0]?.storeIds).toBeUndefined()
})
