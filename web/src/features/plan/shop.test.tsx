import 'fake-indexeddb/auto'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { PlanEntry, ShoppingItem } from '../../offline/replica'
import { Toaster } from '../../ui'
import { originMeta } from '../shopping/list/origin'
import { entry, item } from './logic/fixtures'
import { ShopBar } from './slots/ShopBar'
import { usePlan } from './usePlan'
import { whenLabel } from './when'
import './commands'
import '../shopping/commands'

const LIST = 'list'
const day = (n: number) => {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const rows = async () =>
  (await db.shopping_item.toArray()).sort((a, b) => a.text.localeCompare(b.text))
const row = async (text: string) => (await rows()).find((i) => i.text === text) as ShoppingItem
const declined = async (id = 'e1') => (await db.plan_entry.get(id))?.declinedKeys

const add = (id: string, name: string) => ({
  id,
  text: name,
  qty: '2',
  unit: 'ea',
  planKey: `n:${name}`,
  planEntryIds: ['e1'],
  planManaged: true,
})

beforeEach(async () => {
  await db.shopping_list.put({ id: LIST, name: 'Groceries', sort: 0 } as never)
  await db.meal.put({
    id: 'm1',
    name: 'Tacos',
    recipeId: null,
    keyItems: ['Tortillas', 'Beans'].map((name) => ({ id: name, name })),
  } as never)
  await db.plan_entry.put(entry('e1', 0, { date: day(1), title: 'Tacos', mealId: 'm1' }))
})

afterEach(async () => {
  cleanup()
  await Promise.all(db.tables.map((t) => t.clear()))
})

describe('list reducers', () => {
  const apply = (p: object) => dispatch('plan.list.apply', { listId: LIST, ...p })

  test('two applies of one review make one row', async () => {
    await apply({ adds: [add('a', 'leek')] })
    await apply({ adds: [{ ...add('b', 'leek'), qty: '3' }] })
    expect(await rows()).toMatchObject([{ id: 'a', qty: '3', origin: 'plan', planManaged: true }])
  })

  test('ticked, edited and hand-added rows are never changed or removed', async () => {
    await apply({ adds: [add('t', 'ticked'), add('e', 'edited')] })
    await dispatch('shopping.item.add', { id: 'h', listId: LIST, text: 'hand', qty: '2' })
    await dispatch('shopping.item.check', { id: 't' })
    await dispatch('shopping.item.update', { id: 'e', qty: '4' })
    const ids = ['t', 'e', 'h']
    await apply({ changes: ids.map((id) => ({ id, qty: '9' })), removes: ids })
    expect((await rows()).map((r) => [r.id, r.qty])).toEqual([
      ['e', '4'],
      ['h', '2'],
      ['t', '2'],
    ])
    // Another phone's apply doesn't take back an edited amount.
    await apply({ adds: [add('x', 'edited')] })
    expect((await db.shopping_item.get('e'))?.qty).toBe('4')
  })

  test('a need without an amount leaves the filled-in one alone', async () => {
    await apply({ adds: [add('a', 'leek')] })
    const { qty: _, unit: __, ...bare } = add('b', 'leek')
    await apply({ adds: [bare] })
    expect(await db.shopping_item.get('a')).toMatchObject({ qty: '2', unit: 'ea' })
  })

  test('a note keeps the row managed; removing it declines, Undo takes that back', async () => {
    await apply({ adds: [add('a', 'leek')] })
    await dispatch('shopping.item.update', { id: 'a', note: 'thin ones' })
    expect((await row('leek')).planManaged).toBe(true)
    await dispatch('shopping.item.delete', { id: 'a' })
    expect(await declined()).toEqual(['n:leek'])
    await dispatch('shopping.item.add', { listId: LIST, ...add('b', 'leek'), origin: 'plan' })
    expect(await declined()).toEqual([])
  })

  test('removing a ticked or edited row declines nothing', async () => {
    await apply({ adds: [add('t', 'ticked'), add('e', 'edited')] })
    await dispatch('shopping.item.check', { id: 't' })
    await dispatch('shopping.item.update', { id: 'e', qty: '4' })
    await dispatch('shopping.item.delete', { id: 't' })
    await dispatch('shopping.item.delete', { id: 'e' })
    expect(await declined()).toEqual([])
  })
})

function Bar() {
  const plan = usePlan()
  return plan ? <ShopBar plan={plan} /> : null
}

function renderBar() {
  const router = createMemoryRouter([{ path: '/', element: <Bar /> }])
  render(
    <>
      <RouterProvider router={router} />
      <Toaster />
    </>,
  )
  return userEvent.setup()
}

describe('the shopping bar', () => {
  test('a filled-in amount on a key item is not a change', async () => {
    await dispatch('plan.list.apply', {
      listId: LIST,
      adds: ['tortillas', 'beans'].map((n) => add(n, n)),
    })
    renderBar()
    expect(await screen.findByText('Everything is on the List')).toBeTruthy()
  })

  test('review, leave one out, add, then undo', async () => {
    const user = renderBar()
    expect(await screen.findByText('2 things to buy')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Shop for this' }))
    const sheet = await screen.findByRole('dialog', { name: 'Shop for the plan' })
    await user.click(within(sheet).getByRole('checkbox', { name: 'Beans' }))
    await user.click(within(sheet).getByRole('button', { name: 'Add 1 to List' }))

    await screen.findByText('Everything is on the List')
    expect(await rows()).toMatchObject([
      { text: 'Tortillas', planKey: 'n:tortillas', planEntryIds: ['e1'], planManaged: true },
    ])
    expect(await declined()).toEqual(['n:beans'])

    await user.click(screen.getByRole('button', { name: 'Undo' }))
    await screen.findByText('2 things to buy')
    expect(await rows()).toEqual([])
    expect(await declined()).toEqual([])
  })

  test('a removed meal offers to take its rows off', async () => {
    await dispatch('plan.list.apply', { listId: LIST, adds: [add('a', 'leek')] })
    await dispatch('plan.entry.remove', { id: 'e1' })
    const user = renderBar()
    expect(await screen.findByText('The List is 1 change behind')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: 'Review' }))
    await user.click(await screen.findByRole('button', { name: 'Remove 1' }))
    await waitFor(async () => expect(await rows()).toEqual([]))
    await user.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(async () =>
      expect(await rows()).toMatchObject([{ text: 'leek', qty: '2', planManaged: true }]),
    )
  })
})

test('a list row says which planned meals it is for', () => {
  const planEntries = new Map<string, PlanEntry>(
    [
      entry('a', 0, { date: '2026-03-12', title: 'Shakshuka' }),
      entry('b', 0, { date: '2026-03-14', title: 'Curry' }),
    ].map((e) => [e.id, e]),
  )
  const ctx = {
    meId: undefined,
    members: new Map(),
    recipeTitles: new Map(),
    planEntries,
    now: new Date(),
  }
  const text = (planEntryIds: string[]) =>
    originMeta(item('i', { origin: 'plan', planEntryIds }), ctx)?.text
  expect(text(['a'])).toBe('Shakshuka · Thu')
  expect(text(['b', 'a'])).toBe('For 2 meals, from Thu')
  expect(text(['gone'])).toBeUndefined()
  expect(whenLabel({ date: '2026-03-12', slot: 'dinner' }, '2026-03-12')).toBe('tonight')
  expect(whenLabel({ date: '2026-03-14', slot: 'lunch' }, '2026-03-12')).toBe('Sat lunch')
})
