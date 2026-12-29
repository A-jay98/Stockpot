import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type { Product } from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'

const base = {
  householdId: 'h',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  rev: 1,
}
const toothpaste: Product = {
  ...base,
  id: 'p-tooth',
  name: 'Toothpaste',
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
}

beforeEach(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline')
  })
  // The replica belongs to the signed-in household, so sync doesn't clear it.
  await db.meta.put({ key: 'sync.household', value: adminMe.activeHouseholdId })
  await db.shopping_list.put({ ...base, id: 'list-1', name: 'Groceries', sort: 0 })
  await db.product.put(toothpaste)
  await db.location.bulkPut([
    { ...base, id: 'l-pantry', name: 'Pantry', kind: 'pantry', sort: 0 },
    { ...base, id: 'l-freezer', name: 'Freezer', kind: 'freezer', sort: 1 },
  ])
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

/** Every command an add flow sends must be an add (or its Undo): nothing that learns a name. */
const onlyAdds = async () => {
  const types = new Set((await db.outbox.toArray()).map((r) => r.type))
  for (const t of types)
    expect([
      'shopping.item.add',
      'shopping.item.delete',
      'inventory.stock.add',
      'inventory.stock.discard',
    ]).toContain(t)
}
const sent = async () =>
  (await db.outbox.toArray()).map((r) => [r.type, (r.payload as { text?: string }).text])

test('+ on the List: picks keep their own name, Enter adds exactly what was typed', async () => {
  const user = userEvent.setup()
  renderApp('/cook')
  const tabs = screen.getByRole('navigation', { name: 'Tabs' })
  await user.click(within(tabs).getByRole('button', { name: 'Add to List' }))
  const sheet = await screen.findByRole('dialog', { name: 'Add' })
  const field = within(sheet).getByRole('textbox', { name: 'Item name' })

  // "tooth" picked as Toothpaste adds Toothpaste and learns nothing from "tooth".
  await user.type(field, 'tooth')
  await user.click(await within(sheet).findByRole('button', { name: /^Toothpaste/ }))
  // Typed text that matches nothing: the "New item" row, exactly as typed.
  await user.type(field, 'oat milk')
  expect(within(sheet).getByText('New item, exactly as typed')).toBeInTheDocument()
  await user.keyboard('{Enter}')

  await waitFor(async () =>
    expect(await sent()).toEqual([
      ['shopping.item.add', 'Toothpaste'],
      ['shopping.item.add', 'oat milk'],
    ]),
  )
  // The sheet stays open for the next one and says what went in.
  expect(within(sheet).getByRole('status')).toHaveTextContent('Added to List: Toothpaste, oat milk')
  expect(field).toHaveValue('')
})

const openSheet = async (user: ReturnType<typeof userEvent.setup>, path = '/') => {
  renderApp(path)
  const tabs = await screen.findByRole('navigation', { name: 'Tabs' })
  await user.click(within(tabs).getByRole('button', { name: /^Add to/ }))
  return screen.findByRole('dialog', { name: 'Add' })
}

test('no add flow learns a name: only adds go out, by the suggestion’s own name', async () => {
  const user = userEvent.setup()
  const sheet = await openSheet(user)
  await user.type(within(sheet).getByRole('textbox', { name: 'Item name' }), 'tooth')
  await user.click(await within(sheet).findByRole('button', { name: /^Toothpaste/ }))
  await waitFor(async () => expect(await sent()).toHaveLength(1))
  const rows = await db.outbox.toArray()
  // No product update, ingredient link or capture that could carry "tooth" as a learned name.
  expect(rows.map((r) => r.type)).toEqual(['shopping.item.add'])
  expect(rows[0]?.payload).toMatchObject({ productId: 'p-tooth', text: 'Toothpaste' })
  expect(JSON.stringify(rows[0]?.payload)).not.toMatch(/"tooth"/i)
  expect((await db.product.get('p-tooth'))?.name).toBe('Toothpaste')
})

test('the target toggle sends adds to the Kitchen, to the usual spot', async () => {
  const user = userEvent.setup()
  const sheet = await openSheet(user)
  await user.click(within(sheet).getByRole('radio', { name: 'To Kitchen' }))
  await user.type(within(sheet).getByRole('textbox', { name: 'Item name' }), 'tooth')
  await user.click(await within(sheet).findByRole('button', { name: /^Toothpaste/ }))
  await waitFor(async () => expect(await sent()).toHaveLength(1))
  const [row] = await db.outbox.toArray()
  expect(row?.type).toBe('inventory.stock.add')
  expect(row?.payload).toMatchObject({
    productId: 'p-tooth',
    locationId: 'l-pantry',
    amountKind: 'level',
    level: 'full',
  })
  expect(within(sheet).getByRole('status')).toHaveTextContent('Added to Kitchen: Toothpaste')
  expect(JSON.stringify(row?.payload)).not.toMatch(/"tooth"/i)
  await onlyAdds()
})

test('+ on Kitchen opens on Kitchen with "Bought lately"; the List shows "You often buy"', async () => {
  const user = userEvent.setup()
  await db.product_stat.put({
    ...base,
    id: 'st-tooth',
    productId: 'p-tooth',
    storeId: null,
    timesBought: 3,
    lastBoughtAt: '2026-12-01T00:00:00Z',
    typicalQty: null,
    typicalUnit: null,
    medianIntervalDays: null,
    lastQty: null,
  })
  let sheet = await openSheet(user, '/kitchen')
  expect(within(sheet).getByRole('radio', { name: 'To Kitchen' })).toBeChecked()
  expect(within(sheet).getByRole('heading', { name: 'Bought lately' })).toBeInTheDocument()
  await user.click(within(sheet).getByRole('radio', { name: 'To List' }))
  expect(within(sheet).getByRole('heading', { name: 'You often buy' })).toBeInTheDocument()
  // Typing hides the quick adds; tapping one adds it.
  const field = within(sheet).getByRole('textbox', { name: 'Item name' })
  await user.type(field, 'x')
  expect(within(sheet).queryByRole('heading', { name: 'You often buy' })).not.toBeInTheDocument()
  await user.clear(field)
  sheet = screen.getByRole('dialog', { name: 'Add' })
  await user.click(within(sheet).getByRole('button', { name: 'Toothpaste' }))
  await waitFor(async () => expect(await sent()).toEqual([['shopping.item.add', 'Toothpaste']]))
})

test('paste a list: no matching while typing; review, flip a match to new, add all with Undo', async () => {
  const user = userEvent.setup()
  const sheet = await openSheet(user)
  await user.click(within(sheet).getByRole('button', { name: 'Paste a list' }))
  const pasteSheet = await screen.findByRole('dialog', { name: 'Paste a list' })
  const box = within(pasteSheet).getByRole('textbox', {
    name: /Nothing is matched until you tap Review/,
  })
  await user.type(box, 'tooth{Enter}2 onions{Enter}toothpaste')
  expect(within(pasteSheet).queryByRole('list', { name: 'Suggestions' })).not.toBeInTheDocument()
  expect(within(pasteSheet).queryByText(/Toothpaste|Known item|New item/)).not.toBeInTheDocument()

  await user.click(within(pasteSheet).getByRole('button', { name: 'Review 3 items' }))
  const rows = within(pasteSheet).getByRole('list', { name: 'Items to add' })
  expect(within(rows).getAllByRole('listitem')).toHaveLength(3)
  expect(within(rows).getByText('Known item')).toBeInTheDocument()
  expect(within(rows).getByText('New item')).toBeInTheDocument()
  // "tooth" matched Toothpaste; tap it to add "Tooth" as typed instead.
  await user.click(within(rows).getByRole('button', { name: /^Add Tooth as a new item/ }))
  expect(within(rows).getAllByText('New item')).toHaveLength(2)

  await user.click(within(pasteSheet).getByRole('button', { name: 'Add 3 to List' }))
  await waitFor(async () =>
    expect(await sent()).toEqual([
      ['shopping.item.add', 'Tooth'],
      ['shopping.item.add', 'Onions'],
      ['shopping.item.add', 'Toothpaste'],
    ]),
  )
  const adds = await db.outbox.toArray()
  expect(adds[0]?.payload).not.toHaveProperty('ingredientId')
  expect(adds[0]?.payload).not.toMatchObject({ productId: 'p-tooth' })
  expect(adds[1]?.payload).toMatchObject({ qty: '2' })
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

  // A plain click: Radix's swipe-to-dismiss toast wants pointer capture, which jsdom lacks.
  fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
  await waitFor(async () =>
    expect(
      (await db.outbox.toArray()).filter((r) => r.type === 'shopping.item.delete'),
    ).toHaveLength(3),
  )
  await onlyAdds()
})

test('paste to Kitchen reads places and levels from the text', async () => {
  const user = userEvent.setup()
  const sheet = await openSheet(user, '/kitchen')
  await user.click(within(sheet).getByRole('button', { name: 'Paste a list' }))
  const pasteSheet = await screen.findByRole('dialog', { name: 'Paste a list' })
  await user.type(within(pasteSheet).getByRole('textbox'), 'frozen peas, some toothpaste')
  await user.click(within(pasteSheet).getByRole('button', { name: 'Review 2 items' }))
  await user.click(within(pasteSheet).getByRole('button', { name: 'Add 2 to Kitchen' }))
  await waitFor(async () => expect(await db.outbox.count()).toBe(2))
  const [peas, tooth] = await db.outbox.toArray()
  expect(peas?.payload).toMatchObject({
    newProduct: { name: 'Peas' },
    locationId: 'l-freezer',
    amountKind: 'level',
    level: 'full',
  })
  expect(tooth?.payload).toMatchObject({ productId: 'p-tooth', locationId: 'l-pantry' })
  await onlyAdds()
})

test('paste to Kitchen: the same new thing twice makes one product', async () => {
  const user = userEvent.setup()
  const sheet = await openSheet(user, '/kitchen')
  await user.click(within(sheet).getByRole('button', { name: 'Paste a list' }))
  const pasteSheet = await screen.findByRole('dialog', { name: 'Paste a list' })
  await user.type(within(pasteSheet).getByRole('textbox'), 'flour, 2 kg flour')
  await user.click(within(pasteSheet).getByRole('button', { name: 'Review 2 items' }))
  await user.click(within(pasteSheet).getByRole('button', { name: 'Add 2 to Kitchen' }))
  await waitFor(async () => expect(await db.outbox.count()).toBe(2))
  const [a, b] = (await db.outbox.toArray()).map(
    (r) => r.payload as { newProduct?: { id: string }; productId?: string },
  )
  expect(a?.newProduct).toBeDefined()
  expect(b?.newProduct).toBeUndefined()
  expect(b?.productId).toBe(a?.newProduct?.id)
})

// Regression: "Pig in a blanket" was learned by mistake, and adding "Pigs in a blanket" as a new
// item kept coming out under the old name.
const pig: Product = { ...toothpaste, id: 'p-pig', name: 'Pig in a blanket' }
const PIGS = 'Pigs in a blanket'

async function addAsNew(user: ReturnType<typeof userEvent.setup>, sheet: HTMLElement) {
  await user.type(within(sheet).getByRole('textbox', { name: 'Item name' }), PIGS)
  await user.click(await within(sheet).findByRole('button', { name: /New item, exactly as typed/ }))
}

test('“New item” keeps the typed name, though a product differs only by a plural', async () => {
  const user = userEvent.setup()
  await db.product.put(pig)
  const sheet = await openSheet(user)
  await addAsNew(user, sheet)
  await waitFor(async () => expect(await sent()).toEqual([['shopping.item.add', PIGS]]))
  const [row] = await db.outbox.toArray()
  const { productId } = (row?.payload ?? {}) as { productId: string }
  expect(productId).not.toBe('p-pig')
  expect((await db.product.get(productId))?.name).toBe(PIGS)
  expect((await db.product.get('p-pig'))?.name).toBe('Pig in a blanket')
  await onlyAdds()
})

test('“New item” keeps the typed name in the Kitchen too', async () => {
  const user = userEvent.setup()
  await db.product.put(pig)
  const sheet = await openSheet(user, '/kitchen')
  await addAsNew(user, sheet)
  await waitFor(async () => expect(await db.outbox.count()).toBe(1))
  const [row] = await db.outbox.toArray()
  expect(row?.payload).toMatchObject({ newProduct: { name: PIGS } })
  expect(row?.payload).not.toHaveProperty('productId')
})

test('the same new item twice asks first; Add anyway reuses it under the typed name', async () => {
  const user = userEvent.setup()
  await db.product.put(pig)
  const sheet = await openSheet(user)
  await addAsNew(user, sheet)
  await waitFor(async () => expect(await db.shopping_item.count()).toBe(1))
  // Typed in full again: the product made the first time is offered by its own name.
  await user.type(within(sheet).getByRole('textbox', { name: 'Item name' }), PIGS)
  await user.click(await within(sheet).findByRole('button', { name: /^Pigs in a blanket/ }))
  expect((await screen.findAllByText(`${PIGS} is already on the list`)).length).toBeGreaterThan(0)
  expect(await db.shopping_item.count()).toBe(1)
  fireEvent.click(screen.getByText('Add anyway'))
  await waitFor(async () => expect(await db.shopping_item.count()).toBe(2))
  const items = await db.shopping_item.toArray()
  expect(items.map((i) => i.text)).toEqual([PIGS, PIGS])
  expect(new Set(items.map((i) => i.productId)).size).toBe(1)
  expect(items[0]?.productId).not.toBe('p-pig')
})

test('paste a list: a new line keeps its own name next to a plural-alike product', async () => {
  const user = userEvent.setup()
  await db.product.put(pig)
  const sheet = await openSheet(user)
  await user.click(within(sheet).getByRole('button', { name: 'Paste a list' }))
  const pasteSheet = await screen.findByRole('dialog', { name: 'Paste a list' })
  await user.type(within(pasteSheet).getByRole('textbox'), PIGS)
  await user.click(within(pasteSheet).getByRole('button', { name: 'Review 1 item' }))
  // A plural apart is offered as a match, which can be switched to a new item.
  await user.click(within(pasteSheet).getByRole('button', { name: /as a new item/ }))
  await user.click(within(pasteSheet).getByRole('button', { name: 'Add 1 to List' }))
  await waitFor(async () => expect(await sent()).toEqual([['shopping.item.add', PIGS]]))
  const [row] = await db.outbox.toArray()
  expect(row?.payload).not.toMatchObject({ productId: 'p-pig' })
})
