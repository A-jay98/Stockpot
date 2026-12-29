import 'fake-indexeddb/auto'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type { Product, ShoppingItem, ShoppingList } from '../../offline/replica'
import { adminMe, jsonResponse, renderApp } from '../../test-utils'
import { lastMe } from '../auth/session'

const T = '2026-11-20T10:00:00Z'
const base = { householdId: 'h', createdAt: T, updatedAt: T, rev: 1 }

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

describe('scan to add to the shopping list', () => {
  beforeEach(() => {
    vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => true)
    vi.stubGlobal('fetch', async (req: Request) => {
      if (req.url.includes('/v1/barcodes/04006381333931'))
        return jsonResponse({
          code: { raw: '04006381333931', kind: 'gtin', key: '04006381333931', display: 'x' },
          source: 'off',
          provider: 'off',
          status: 'found',
          info: { name: 'Pencils', qty: '12', unit: 'ea', categories: [] },
          suggestion: { name: 'Pencils', confidence: 0.4 },
        })
      throw new TypeError('offline')
    })
    // No camera in jsdom: the scanner shows the typed-code form.
    Reflect.deleteProperty(navigator, 'mediaDevices')
    lastMe.set(adminMe)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    lastMe.set(null)
    await Promise.all(db.tables.map((t) => t.clear()))
  })

  async function start() {
    const user = userEvent.setup()
    renderApp('/')
    await waitFor(async () =>
      expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
    )
    const list: ShoppingList = { ...base, id: 'list-1', name: 'Groceries', sort: 0 }
    await db.shopping_list.put(list)
    await db.product.bulkPut([product('p-milk', 'Milk 2%'), product('p-chips', 'Tortilla chips')])
    await db.product_barcode.bulkPut([
      { ...base, id: 'l1', productId: 'p-milk', code: '00068700115202' },
      { ...base, id: 'l2', productId: 'p-chips', code: '00000096385074' },
    ])
    await db.shopping_item.put(item('i-milk', { productId: 'p-milk', text: 'Milk 2%' }))
    await user.click(await screen.findByRole('button', { name: 'Scan to add' }))
    return user
  }

  async function scan(user: ReturnType<typeof userEvent.setup>, code: string) {
    await user.type(await screen.findByLabelText('Barcode number'), code)
    await user.click(screen.getByRole('button', { name: 'Look up' }))
  }

  const sent = async (type: string) =>
    (await db.outbox.toArray()).filter((r) => r.type === type).map((r) => r.payload)

  test('a product found online goes on the list as a new product, its code remembered', async () => {
    const user = await start()
    await scan(user, '4006381333931')
    await screen.findByText('Pencils, 12 ea')
    expect(screen.getByText('From Open Food Facts')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add to list' }))
    await waitFor(async () => {
      const [added] = (await sent('shopping.item.add')) as { productId: string; text: string }[]
      expect(added).toMatchObject({ listId: 'list-1', text: 'Pencils' })
      expect(await sent('catalog.barcode.link')).toEqual([
        expect.objectContaining({ productId: added?.productId, code: '04006381333931' }),
      ])
    })
    // Ready for the next one.
    expect(await screen.findByLabelText('Barcode number')).toBeInTheDocument()
  })

  test('a scan named as a new item keeps that name, not a plural-alike product’s', async () => {
    const user = await start()
    await db.product.put(product('p-pig', 'Pig in a blanket'))
    await scan(user, '5000000000005')
    // The sheet's own name field, not the List page's behind it.
    const sheet = screen.getByRole('dialog')
    await user.type(await within(sheet).findByLabelText('Item name'), 'Pigs in a blanket')
    await user.click(within(sheet).getByRole('button', { name: /New item, exactly as typed/ }))
    await user.click(await screen.findByRole('button', { name: 'Add to list' }))
    await waitFor(async () => {
      const [added] = (await sent('shopping.item.add')) as { productId: string; text: string }[]
      expect(added?.text).toBe('Pigs in a blanket')
      expect(added?.productId).not.toBe('p-pig')
    })
  })

  test('a known code goes on the list as that product, nothing new learned', async () => {
    const user = await start()
    await scan(user, '96385074')
    const card = await screen.findByRole('region', { name: 'Scanned code' })
    await within(card).findByText("You've bought this before")
    await user.click(within(card).getByRole('button', { name: 'Add to list' }))
    await waitFor(async () =>
      expect(await sent('shopping.item.add')).toEqual([
        expect.objectContaining({ productId: 'p-chips', text: 'Tortilla chips' }),
      ]),
    )
    expect(await sent('catalog.barcode.link')).toEqual([])
  })

  test('something already on the list says so', async () => {
    const user = await start()
    await scan(user, '068700115202')
    expect(await screen.findByText('Already on the list.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add to list' })).not.toBeInTheDocument()
  })
})
