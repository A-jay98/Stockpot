import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type { Location, Product, StockItem } from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'
import { addDays, today } from './dates'

const HH = adminMe.activeHouseholdId as string
const base = { householdId: HH, createdAt: '2026-11-01T00:00:00Z', updatedAt: '', rev: 1 }

beforeEach(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline') // the replica and outbox are all the UI needs
  })
  await db.meta.put({ key: 'sync.household', value: HH })
  const loc = (id: string, name: string, kind: Location['kind'], sort: number): Location => ({
    ...base,
    id,
    name,
    kind,
    sort,
  })
  await db.location.bulkPut([
    loc('l-fridge', 'Fridge', 'fridge', 1),
    loc('l-freezer', 'Freezer', 'freezer', 2),
  ])
  const prod = (id: string, name: string): Product => ({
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
    matchSource: 'none',
    matchConfidence: null,
    enrichState: 'done',
    enrichAttempts: 0,
    offCode: null,
    note: null,
  })
  await db.product.bulkPut([prod('p-milk', 'Milk'), prod('p-rice', 'Rice'), prod('p-eggs', 'Eggs')])
  const item = (id: string, productId: string, over: Partial<StockItem>): StockItem => ({
    ...base,
    id,
    productId,
    locationId: 'l-fridge',
    amountKind: 'exact',
    quantity: '2',
    unit: 'l',
    portions: null,
    level: null,
    low: false,
    expiresOn: null,
    expiryKind: null,
    openedOn: null,
    thawedOn: null,
    frozenOn: null,
    source: 'manual',
    parentItemId: null,
    note: null,
    ...over,
  })
  await db.stock_item.bulkPut([
    item('s-milk', 'p-milk', { expiresOn: addDays(today(), -1), expiryKind: 'best_before' }),
    item('s-eggs', 'p-eggs', {
      expiresOn: addDays(today(), 2),
      expiryKind: 'use_by',
      quantity: '12',
      unit: 'ea',
    }),
    item('s-rice', 'p-rice', {
      expiresOn: addDays(today(), 300),
      amountKind: 'level',
      level: 'low',
      quantity: null,
      unit: null,
    }),
  ])
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

const outbox = async () => (await db.outbox.toArray()).map((r) => r.type)

test('kitchen groups by place, sorts by expiry, searches and filters', async () => {
  const user = userEvent.setup()
  renderApp('/kitchen')
  const fridge = await screen.findByRole('region', { name: 'Fridge' })
  expect(
    within(fridge)
      .getAllByRole('link')
      .map((r) => r.textContent?.slice(0, 4)),
  ).toEqual(['Milk', 'Eggs', 'Rice'])
  expect(within(fridge).getByText('3 items')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Search kitchen' }))
  await user.type(screen.getByRole('textbox', { name: 'Search' }), 'egg')
  expect(within(fridge).getAllByRole('listitem')).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: 'Close search' }))
  expect(within(fridge).getAllByRole('listitem')).toHaveLength(3)
})

test('use soon shows expired and soon items first, with recipes for them', async () => {
  renderApp('/kitchen')
  const strip = await screen.findByRole('region', { name: 'Use soon' })
  expect(
    within(strip)
      .getAllByRole('link')
      .map((a) => a.textContent?.slice(0, 4)),
  ).toEqual(['Reci', 'Milk', 'Eggs'])
  expect(within(strip).getByRole('link', { name: 'Recipes for these' })).toHaveAttribute(
    'href',
    '/cook',
  )
})

test('an empty kitchen offers to fill it', async () => {
  await db.stock_item.clear()
  renderApp('/kitchen')
  expect(await screen.findByRole('link', { name: 'Fill your kitchen' })).toHaveAttribute(
    'href',
    '/kitchen/fill',
  )
})

test('item detail uses one less, marks low and discards, all through the outbox', async () => {
  const user = userEvent.setup()
  renderApp('/kitchen/s-eggs')
  expect(await screen.findByRole('heading', { name: 'Eggs', level: 2 })).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Use one less' }))
  await waitFor(async () => expect((await db.stock_item.get('s-eggs'))?.quantity).toBe('11'))
  await user.click(screen.getByRole('switch', { name: 'Running low' }))
  await waitFor(async () => expect((await db.stock_item.get('s-eggs'))?.low).toBe(true))
  await user.click(screen.getByRole('button', { name: 'Discard' }))
  await user.click(await screen.findByRole('button', { name: 'Spoiled' }))
  await waitFor(async () => expect(await db.stock_item.get('s-eggs')).toBeUndefined())
  expect(await outbox()).toEqual([
    'inventory.stock.consume',
    'inventory.stock.mark_low',
    'inventory.stock.discard',
  ])
  expect(await screen.findByRole('heading', { name: 'Kitchen', level: 1 })).toBeInTheDocument()
})

const swipeLeft = (el: HTMLElement) => {
  const target = el.closest('[data-swipe-offset]') as HTMLElement
  fireEvent.pointerDown(target, { pointerId: 1, clientX: 300, clientY: 10, button: 0 })
  for (let i = 1; i <= 4; i++)
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 300 - 25 * i, clientY: 10 })
  fireEvent.pointerUp(target, { pointerId: 1, clientX: 200, clientY: 10 })
}

const withList = async (onList: string[] = []) => {
  await db.shopping_list.put({ ...base, id: 'list-1', name: 'Shopping', sort: 1 })
  await db.shopping_item.bulkPut(
    onList.map((productId, i) => ({
      ...base,
      id: `si-${i}`,
      listId: 'list-1',
      productId,
      text: productId,
      qty: null,
      unit: null,
      categoryId: null,
      storeIds: [],
      note: null,
      sort: i,
      checkedAt: null,
      checkedBy: null,
      stockItemId: null,
    })),
  )
}
const row = async (name: string) =>
  within(await screen.findByRole('region', { name: 'Fridge' })).findByRole('link', {
    name: new RegExp(`^${name}`),
  })
/** The toast text (Radix also copies it into a live region). */
const toasted = async (text: string) =>
  expect((await screen.findAllByText(text)).length).toBeGreaterThan(0)
const listed = async () => (await db.shopping_item.toArray()).map((i) => i.productId)

test('swipe left, Low: marks it low and puts it on the List; Undo takes both back', async () => {
  await withList()
  const user = userEvent.setup()
  renderApp('/kitchen')
  swipeLeft(await row('Eggs'))
  await user.click(await screen.findByRole('button', { name: 'Low' }))
  await toasted('Eggs is low · added to List')
  await waitFor(async () => expect((await db.stock_item.get('s-eggs'))?.low).toBe(true))
  expect(await listed()).toEqual(['p-eggs'])

  await user.click(screen.getAllByRole('button', { name: 'Undo' }).at(-1) as HTMLElement)
  await waitFor(async () => expect((await db.stock_item.get('s-eggs'))?.low).toBe(false))
  expect(await listed()).toEqual([])
  expect(await outbox()).toEqual([
    'inventory.stock.mark_low',
    'shopping.item.add',
    'shopping.item.delete',
    'inventory.stock.unmark_low',
  ])
})

test('swipe left, Out: finishes the item and lists it; Undo restores it as it was', async () => {
  await withList()
  const user = userEvent.setup()
  renderApp('/kitchen')
  swipeLeft(await row('Eggs'))
  await user.click(await screen.findByRole('button', { name: 'Out' }))
  await toasted('Eggs is out · added to List')
  await waitFor(async () => expect(await db.stock_item.get('s-eggs')).toBeUndefined())
  expect(await listed()).toEqual(['p-eggs'])

  await user.click(screen.getAllByRole('button', { name: 'Undo' }).at(-1) as HTMLElement)
  await waitFor(async () =>
    expect(await db.stock_item.get('s-eggs')).toMatchObject({ quantity: '12', unit: 'ea' }),
  )
  expect(await listed()).toEqual([])
  const rows = await db.outbox.toArray()
  const used = rows.find((r) => r.type === 'inventory.stock.use_up')?.payload as { eventId: string }
  expect(rows.find((r) => r.type === 'inventory.stock.restore')?.payload).toMatchObject({
    id: 's-eggs',
    of: used.eventId,
  })
  expect(await row('Eggs')).toBeInTheDocument()
})

test('Low on something already on the List does not add it twice', async () => {
  await withList(['p-rice'])
  const user = userEvent.setup()
  renderApp('/kitchen')
  swipeLeft(await row('Rice'))
  await user.click(await screen.findByRole('button', { name: 'Out' }))
  await toasted('Rice is out · already on the List')
  await waitFor(async () => expect(await db.stock_item.get('s-rice')).toBeUndefined())
  expect(await listed()).toEqual(['p-rice'])
  expect(await outbox()).toEqual(['inventory.stock.use_up'])
})

test('the item page offers Ran out, the same as the swipe', async () => {
  await withList()
  const user = userEvent.setup()
  renderApp('/kitchen/s-milk')
  await user.click(await screen.findByRole('button', { name: 'Ran out' }))
  await toasted('Milk is out · added to List')
  expect(await screen.findByRole('heading', { name: 'Kitchen', level: 1 })).toBeInTheDocument()
  expect(await listed()).toEqual(['p-milk'])
})

type SplitPayload = { all: boolean; parts: { quantity?: string; portions?: number }[] }
const lastSplit = async () => {
  const rows = await db.outbox.toArray()
  return rows.filter((r) => r.type === 'inventory.stock.split').at(-1)?.payload as SplitPayload
}

test('split sheet: equal parts send all, set amounts send explicit amounts', async () => {
  const user = userEvent.setup()
  await db.stock_item.update('s-milk', { quantity: '1.5', unit: 'kg' })
  renderApp('/kitchen/s-milk')
  await screen.findByRole('heading', { name: 'Milk', level: 2 })
  await user.click(screen.getByRole('button', { name: 'Split' }))
  const sheet = await screen.findByRole('dialog')
  expect(within(sheet).getByText('About 0.75 kg each')).toBeInTheDocument()
  await user.click(within(sheet).getByRole('button', { name: 'More parts' }))
  await user.click(within(sheet).getByRole('button', { name: 'Split' }))
  await waitFor(async () => expect((await lastSplit())?.all).toBe(true))
  expect((await lastSplit()).parts).toHaveLength(3)
  expect((await lastSplit()).parts[0]?.quantity).toBeUndefined()
})

test('split sheet: set amounts tracks what is left and blocks parts that overflow', async () => {
  const user = userEvent.setup()
  await db.stock_item.update('s-milk', { quantity: '1.5', unit: 'kg' })
  renderApp('/kitchen/s-milk')
  await screen.findByRole('heading', { name: 'Milk', level: 2 })
  await user.click(screen.getByRole('button', { name: 'Split' }))
  const sheet = await screen.findByRole('dialog')
  await user.click(within(sheet).getByRole('radio', { name: 'Set amounts' }))
  const split = within(sheet).getByRole('button', { name: 'Split' })
  expect(split).toBeDisabled() // empty parts
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 1 amount' }), '1')
  expect(within(sheet).getByText('Left in the pack: 0.5 kg')).toBeInTheDocument()
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }), '0.6')
  expect(within(sheet).getByText('0.1 kg more than the pack has')).toBeInTheDocument()
  expect(split).toBeDisabled()
  await user.clear(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }))
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }), '0')
  expect(split).toBeDisabled() // zero part
  await user.clear(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }))
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }), '0.25')
  expect(within(sheet).getByText('Left in the pack: 0.25 kg')).toBeInTheDocument()

  // A consume landed after the sheet opened: the live item no longer holds enough.
  await db.stock_item.update('s-milk', { quantity: '1' })
  expect(await within(sheet).findByText('0.25 kg more than the pack has')).toBeInTheDocument()
  expect(split).toBeDisabled()
  expect(await lastSplit()).toBeUndefined()

  await user.clear(within(sheet).getByRole('textbox', { name: 'Part 1 amount' }))
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 1 amount' }), '0.5')
  await user.click(split)
  await waitFor(async () => expect(await lastSplit()).toMatchObject({ all: false }))
  expect((await lastSplit()).parts.map((p) => p.quantity)).toEqual(['0.5', '0.25'])
  await waitFor(async () => expect((await db.stock_item.get('s-milk'))?.quantity).toBe('0.25'))
})

test('split sheet: fewer parts drop their amounts, and reopening starts fresh', async () => {
  const user = userEvent.setup()
  await db.stock_item.update('s-milk', { quantity: '1.5', unit: 'kg' })
  renderApp('/kitchen/s-milk')
  await screen.findByRole('heading', { name: 'Milk', level: 2 })
  await user.click(screen.getByRole('button', { name: 'Split' }))
  let sheet = await screen.findByRole('dialog')
  await user.click(within(sheet).getByRole('radio', { name: 'Set amounts' }))
  await user.click(within(sheet).getByRole('button', { name: 'More parts' }))
  for (const i of [1, 2, 3])
    await user.type(within(sheet).getByRole('textbox', { name: `Part ${i} amount` }), '0.2')
  await user.click(within(sheet).getByRole('button', { name: 'Fewer parts' }))
  await user.click(within(sheet).getByRole('button', { name: 'More parts' }))
  expect(within(sheet).getByRole('textbox', { name: 'Part 3 amount' })).toHaveValue('')
  expect(within(sheet).getByText('Left in the pack: 1.1 kg')).toBeInTheDocument()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  await user.click(screen.getByRole('button', { name: 'Split' }))
  sheet = await screen.findByRole('dialog')
  expect(within(sheet).getByRole('radio', { name: 'Equal parts' })).toBeChecked()
  expect(within(sheet).getByRole('status', { name: 'Number of parts' })).toHaveTextContent('2')
})

test('split sheet: portions items take amounts in portions', async () => {
  const user = userEvent.setup()
  await db.stock_item.update('s-milk', {
    amountKind: 'portions',
    portions: 5,
    quantity: null,
    unit: null,
  })
  renderApp('/kitchen/s-milk')
  await screen.findByRole('heading', { name: 'Milk', level: 2 })
  await user.click(screen.getByRole('button', { name: 'Split' }))
  const sheet = await screen.findByRole('dialog')
  expect(within(sheet).getByText('About 3 portions each')).toBeInTheDocument()
  await user.click(within(sheet).getByRole('radio', { name: 'Set amounts' }))
  expect(within(sheet).getAllByText('portions')).toHaveLength(2)
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 1 amount' }), '3')
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }), '3')
  expect(within(sheet).getByText('1 portion more than the pack has')).toBeInTheDocument()
  expect(within(sheet).getByRole('button', { name: 'Split' })).toBeDisabled()
  await user.clear(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }))
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }), '1.5')
  expect(within(sheet).getByRole('button', { name: 'Split' })).toBeDisabled() // not a whole count
  await user.clear(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }))
  await user.type(within(sheet).getByRole('textbox', { name: 'Part 2 amount' }), '1')
  expect(within(sheet).getByText('Left in the pack: 1 portion')).toBeInTheDocument()
  await user.click(within(sheet).getByRole('button', { name: 'Split' }))
  await waitFor(async () => expect(await lastSplit()).toMatchObject({ all: false }))
  expect((await lastSplit()).parts.map((p) => p.portions)).toEqual([3, 1])
  await waitFor(async () => expect((await db.stock_item.get('s-milk'))?.portions).toBe(1))
})

test('a rough-level item shows level choices instead of a stepper', async () => {
  const user = userEvent.setup()
  renderApp('/kitchen/s-rice')
  await screen.findByRole('heading', { name: 'Rice', level: 2 })
  expect(screen.queryByRole('button', { name: 'Use one less' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('radio', { name: 'Half' }))
  await waitFor(async () => expect((await db.stock_item.get('s-rice'))?.level).toBe('half'))
})

test('the old manual add link opens the + sheet on Kitchen: usual spot, "Some" unless typed', async () => {
  const user = userEvent.setup()
  renderApp('/capture/manual')
  const sheet = await screen.findByRole('dialog', { name: 'Add' })
  expect(within(sheet).getByRole('radio', { name: 'To Kitchen' })).toBeChecked()
  const field = within(sheet).getByRole('textbox', { name: 'Item name' })
  await user.type(field, 'rice')
  await user.click(await within(sheet).findByRole('button', { name: /^Rice/ }))
  await user.type(field, '2 kg flour{Enter}')
  await waitFor(async () => expect(await outbox()).toHaveLength(2))
  const [rice, flour] = await db.outbox.toArray()
  expect(rice?.payload).toMatchObject({
    productId: 'p-rice',
    locationId: 'l-fridge',
    amountKind: 'level',
    level: 'full',
    source: 'manual',
  })
  expect(rice?.payload).not.toHaveProperty('expiresOn') // estimated
  expect(flour?.payload).toMatchObject({
    newProduct: { name: 'flour' },
    amountKind: 'exact',
    quantity: '2',
    unit: 'kg',
  })
  expect(within(sheet).getByRole('status')).toHaveTextContent('Added to Kitchen: Rice, flour')
})
