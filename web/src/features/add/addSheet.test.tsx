import 'fake-indexeddb/auto'
import { screen, waitFor, within } from '@testing-library/react'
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
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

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

test('the target toggle switches the sheet to Kitchen', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await user.click(
    within(screen.getByRole('navigation', { name: 'Tabs' })).getByRole('button', {
      name: 'Add to List',
    }),
  )
  const sheet = await screen.findByRole('dialog', { name: 'Add' })
  await user.click(within(sheet).getByRole('radio', { name: 'To Kitchen' }))
  expect(within(sheet).queryByRole('textbox', { name: 'Item name' })).not.toBeInTheDocument()
  expect(within(sheet).getByRole('link', { name: /Scan barcodes/ })).toHaveAttribute(
    'href',
    '/capture?tab=scan',
  )
})
