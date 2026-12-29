import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { dispatch, pendingCommands } from '../../offline/outbox'
import { applyReducer } from '../../offline/reducers'
import type { Product, StockItem } from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'
import { addDays, today } from '../inventory/dates'
import { ateIt, portionsToEat } from './ateIt'
import { plannedEntry } from './cookPlan'
import { AteItButton } from './slots/AteItButton'
import '../cook/commands'
import './commands'

const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const T = '2026-11-20T10:00:00Z'
const base = (id: string) => ({ id, householdId: HH, createdAt: T, updatedAt: T, rev: 5 })
const me = { ...adminMe, mealPlanning: true }

const item = (id: string, productId: string, a: Partial<StockItem>) =>
  ({
    ...base(id),
    productId,
    locationId: 'l-fridge',
    amountKind: 'exact',
    quantity: null,
    unit: null,
    portions: null,
    level: null,
    low: false,
    expiresOn: null,
    ...a,
  }) as StockItem

const entry = (id: string, date: string) =>
  dispatch('plan.entry.add', {
    id,
    date,
    slot: 'dinner',
    kind: 'cook',
    title: 'Tacos',
    mealId: 'm',
    span: 2,
    people: 2,
  })

beforeEach(async () => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
  await db.location.bulkPut([
    { ...base('l-fridge'), name: 'Fridge', kind: 'fridge', sort: 10 },
    { ...base('l-freezer'), name: 'Freezer', kind: 'freezer', sort: 20 },
  ])
  await db.product.put({
    ...base('p'),
    name: 'Cheddar',
    extraIngredientIds: [],
  } as unknown as Product)
  await db.stock_item.put(item('s', 'p', { quantity: '200', unit: 'g' }))
  await db.meal.put({
    ...base('m'),
    name: 'Tacos',
    recipeId: null,
    keyItems: [
      { id: 'k', name: 'Cheddar' },
      { id: 'n', name: 'Tortillas' },
    ],
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

const payloads = async (type: string) =>
  (await pendingCommands()).filter((c) => c.type === type).map((c) => c.payload)

test('a light meal is cooked, its leftovers eaten, and all of it undone', async () => {
  await entry('e', today())
  renderApp('/cook/plan/e/cook', { me })
  fireEvent.click(await screen.findByRole('button', { name: 'Cheddar' }))
  expect(screen.queryByRole('button', { name: 'Tortillas' })).not.toBeInTheDocument()
  // Four made, two eaten tonight, two for the next dinner.
  expect(await screen.findByText('For tomorrow, from the plan')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(async () => expect(await payloads('meal.cook')).toHaveLength(1))
  const [p] = (await payloads('meal.cook')) as {
    id: string
    planEntryId: string
    finished: { stockItemId: string }[]
    store: { portions: number }[]
  }[]
  expect(p).toMatchObject({ planEntryId: 'e', finished: [{ stockItemId: 's' }] })
  expect(p?.store.map((s) => s.portions)).toEqual([2])

  // As after a pull that left these rows alone: applying again changes nothing.
  for (const c of await pendingCommands()) await applyReducer(db, c.type, c.payload, c.clientTime)
  expect(await db.stock_item.get('s')).toBeUndefined()
  expect(await db.cook_session.get(p?.id ?? '')).toMatchObject({ mealId: 'm', recipeId: null })
  const product = await db.product.filter((x) => x.mealId === 'm').first()
  expect(product?.name).toBe('Leftover tacos')
  const left = () => db.stock_item.filter((s) => s.productId === product?.id).toArray()
  expect(await left()).toHaveLength(1)

  // Ate it: both portions go, and Undo brings them back.
  const meal = await portionsToEat(db, { cookEntryId: 'e' })
  if (!meal) throw new Error('nothing to eat')
  let n = 0
  const done = await ateIt(dispatch, meal, { date: addDays(today(), 1), slot: 'dinner' }, () =>
    String(++n),
  )
  expect(done.portions).toBe(2)
  expect(await left()).toHaveLength(0)
  expect(await portionsToEat(db, { cookEntryId: 'e' })).toBeNull()
  await done.undo()
  expect((await left())[0]?.portions).toBe(2)
  expect(await db.plan_entry.count()).toBe(1)

  await dispatch('recipe.cook.undo', { id: p?.id ?? '' })
  expect((await db.stock_item.get('s'))?.quantity).toBe('200')
})

test('a freezer note is eaten in part and put back', async () => {
  await db.stock_item.put(
    item('f', 'p', { amountKind: 'portions', portions: 3, locationId: 'l-freezer' }),
  )
  await dispatch('plan.entry.add', {
    id: 'note',
    date: today(),
    slot: 'dinner',
    kind: 'note',
    noteKind: 'freezer',
    title: 'Chili',
    stockItemId: 'f',
    span: 1,
    people: 2,
  })
  render(<AteItButton entryId="note" date={today()} slot="dinner" />)
  fireEvent.click(await screen.findByRole('button', { name: 'Ate it' }))
  await waitFor(async () => expect((await db.stock_item.get('f'))?.portions).toBe(1))
  await waitFor(async () =>
    expect((await db.plan_entry.toArray()).map((e) => e.noteKind)).toEqual(['leftovers_eaten']),
  )
})

test('cooking a meal planned later counts as that dinner and moves it to today', async () => {
  await db.recipe.put({
    ...base('r'),
    title: 'Curry',
    currentVersionId: 'v',
    servings: 6,
    tags: [],
    saved: true,
  } as never)
  await db.recipe_version.put({
    ...base('v'),
    recipeId: 'r',
    ingredients: [],
    servings: 6,
  } as never)
  await db.meal.update('m', { recipeId: 'r' })
  await entry('e', addDays(today(), 2))
  renderApp('/recipes/r/cook', { me })
  expect(await screen.findByRole('switch', { name: /Counts as .*dinner/ })).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: 'Update stock and store 2 portions' }))
  await waitFor(async () => expect(await payloads('recipe.cook')).toHaveLength(1))
  expect((await payloads('recipe.cook'))[0]).toMatchObject({ planEntryId: 'e', portionsMade: 4 })
  expect((await db.plan_entry.get('e'))?.date).toBe(today())
})

test('a stale plan link is ignored once that entry is cooked or swapped', async () => {
  await entry('e', today())
  expect(await plannedEntry('r', 'e')).toBeUndefined()
  await db.meal.update('m', { recipeId: 'r' })
  expect((await plannedEntry('r', 'e'))?.id).toBe('e')
  await db.cook_session.put({ ...base('c'), planEntryId: 'e', undoneAt: null } as never)
  expect(await plannedEntry('r', 'e')).toBeUndefined()
})
