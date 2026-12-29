import 'fake-indexeddb/auto'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type { Ingredient, Product } from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'

beforeEach(() => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline')
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

const base = { householdId: 'h', createdAt: '', updatedAt: '', rev: 1 }

const ingredient = (id: string, name: string): Ingredient => ({
  ...base,
  id,
  slug: id,
  name,
  plural: null,
  parentId: null,
  categoryId: null,
  icon: null,
  aliases: [],
  shelfLife: {},
  defaultUnit: null,
  source: 'seed',
})

const product = (id: string, name: string, ingredientId: string): Product => ({
  ...base,
  id,
  name,
  brand: null,
  ingredientId,
  extraIngredientIds: [],
  categoryId: null,
  icon: null,
  defaultStoreId: null,
  defaultQty: null,
  defaultUnit: null,
  package: null,
  defaultLocationKind: null,
  shelfLife: null,
  matchSource: 'llm',
  matchConfidence: 0.9,
  enrichState: 'done',
  enrichAttempts: 0,
  offCode: null,
  note: null,
})

test('learned names: re-point a wrong match, then forget the name', async () => {
  const user = userEvent.setup()
  renderApp('/settings/names')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await db.ingredient.bulkPut([ingredient('i-butter', 'Butter'), ingredient('i-salt', 'Salt')])
  await db.product.bulkPut([
    product('p-sal', 'sal', 'i-butter'),
    product('p-butter', 'Butter', 'i-butter'),
  ])

  const own = await screen.findByRole('list', { name: 'Learned names' })
  expect(own).toHaveTextContent('salMeans Butter')

  await user.click(screen.getByRole('button', { name: 'Edit sal' }))
  const search = await screen.findByLabelText('Search ingredients')
  await user.clear(search)
  await user.type(search, 'salt')
  await user.click(await screen.findByRole('button', { name: /^Salt/ }))
  await waitFor(async () => expect((await db.product.get('p-sal'))?.ingredientId).toBe('i-salt'))
  expect(await screen.findByText('Means Salt')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Edit sal' }))
  await user.click(await screen.findByRole('button', { name: 'Forget this name' }))
  await waitFor(() => expect(screen.queryByText('Means Salt')).not.toBeInTheDocument())
  expect((await db.outbox.toArray()).map((r) => [r.type, r.payload])).toEqual([
    [
      'catalog.product.set_ingredient',
      { id: 'p-sal', ingredientId: 'i-salt', extraIngredientIds: [] },
    ],
    ['catalog.product.delete', { id: 'p-sal' }],
  ])
})

test('a name that is just its ingredient is not listed, even when searched for', async () => {
  const user = userEvent.setup()
  renderApp('/settings/names')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await db.ingredient.bulkPut([{ ...ingredient('i-egg', 'Egg'), plural: 'Eggs' }])
  await db.product.bulkPut([
    product('p-egg', 'egg', 'i-egg'),
    product('p-eggs', 'Eggs', 'i-egg'),
    product('p-huevos', 'huevos', 'i-egg'),
  ])

  expect(await screen.findByRole('button', { name: 'Edit huevos' })).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: /^Edit / })).toHaveLength(1)

  await user.type(screen.getByLabelText('Search names'), 'eggs')
  expect(await screen.findByText('No names match “eggs”.')).toBeInTheDocument()
})

test('names without an ingredient say why', async () => {
  renderApp('/settings/names')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  const none = { ingredientId: null, matchConfidence: null, enrichState: 'pending' } as const
  const base = product('p-pigs', 'Pigs in a blanket', 'i')
  await db.product.bulkPut([
    { ...base, ...none, matchSource: 'none' },
    {
      ...base,
      ...none,
      id: 'p-new',
      name: 'Corn dogs',
      matchSource: 'none',
      createdAt: new Date().toISOString(),
    },
    { ...base, ...none, id: 'p-tape', name: 'Tape', matchSource: 'user' },
  ])
  const list = await screen.findByRole('list', { name: 'Learned names' })
  expect(list).toHaveTextContent('Pigs in a blanketNo match found, used by name')
  expect(list).toHaveTextContent('Corn dogsMatching…')
  expect(list).toHaveTextContent('TapeNot an ingredient')
})
