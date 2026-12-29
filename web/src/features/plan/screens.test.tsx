import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, test } from 'vitest'
import { db } from '../../offline/db'
import { pendingCommands } from '../../offline/outbox'
import type { PlanEntry } from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'
import { addDays, today } from '../inventory/dates'
import { entry, meal } from './logic/fixtures'

const me = { ...adminMe, mealPlanning: true }
const t = today()

beforeEach(async () => {
  await Promise.all(db.tables.map((x) => x.clear()))
  await db.meta.put({ key: 'sync.household', value: me.activeHouseholdId })
})

const planned = (id: string, days: number, more: Partial<PlanEntry> = {}) => ({
  ...entry(id, 0, more),
  date: addDays(t, days),
})

const sent = async () => (await pendingCommands(db)).map((c) => [c.type, c.payload] as const)

test('with the flag off Cook shows no plan', async () => {
  await db.plan_entry.put(planned('a', 0, { title: 'Soup', mealId: 'm' }))
  renderApp('/cook')
  await screen.findByRole('region', { name: 'Library' })
  expect(screen.queryByRole('region', { name: 'Next 7 days' })).not.toBeInTheDocument()
})

test('a typed meal is planned, offers key items, and can be undone', async () => {
  const user = userEvent.setup()
  renderApp('/cook/plan', { me })
  await user.click((await screen.findAllByRole('button', { name: 'Add dinner' }))[1] as HTMLElement)
  await user.type(screen.getByRole('textbox', { name: 'What are you making?' }), 'mac and cheese')
  await user.keyboard('{Enter}')

  expect(await screen.findByRole('textbox', { name: 'Add a key item' })).toBeInTheDocument()
  const [row] = await db.plan_entry.toArray()
  expect(row).toMatchObject({ title: 'Mac and cheese', date: addDays(t, 1), span: 2, people: 2 })

  // Under an open sheet the toast is aria-hidden.
  fireEvent.click(screen.getByText('Undo'))
  await waitFor(async () => expect(await db.plan_entry.count()).toBe(0))
})

test('swap sends only what an update takes, and remove can be undone', async () => {
  const user = userEvent.setup()
  await db.meal.bulkPut([meal('Soup', ['leek']), meal('Stew', ['beef'])])
  await db.plan_entry.put(planned('a', 1, { title: 'Soup', mealId: 'Soup', span: 2 }))
  renderApp('/cook/plan', { me })

  await user.click(await screen.findByRole('button', { name: /Soup/ }))
  await user.click(screen.getByRole('button', { name: 'Swap' }))
  await waitFor(async () => expect((await db.plan_entry.get('a'))?.mealId).toBe('Stew'))
  expect((await sent()).at(-1)).toEqual([
    'plan.entry.update',
    { id: 'a', mealId: 'Stew', title: 'Stew' },
  ])

  await user.click(screen.getByRole('button', { name: 'Remove from the plan' }))
  await waitFor(async () => expect(await db.plan_entry.count()).toBe(0))
  await user.click(await screen.findByRole('button', { name: 'Undo' }))
  await waitFor(async () => expect((await db.plan_entry.get('a'))?.mealId).toBe('Stew'))
})

test('yesterday’s dinner is asked about, and moves tonight’s cook to a free day', async () => {
  const user = userEvent.setup()
  await db.meal.bulkPut([meal('Soup'), meal('Stew')])
  await db.plan_entry.bulkPut([
    planned('missed', -1, { title: 'Soup', mealId: 'Soup' }),
    planned('tonight', 0, { title: 'Stew', mealId: 'Stew' }),
  ])
  renderApp('/cook', { me })

  const card = await screen.findByRole('article', { name: 'Missed meal' })
  expect(card).toHaveTextContent('Did you cook Soup last night?')
  await user.click(within(card).getByRole('button', { name: 'Cook it tonight' }))

  expect(await screen.findByRole('article', { name: 'Tonight' })).toHaveTextContent('Soup')
  expect((await db.plan_entry.get('tonight'))?.date).toBe(addDays(t, 1))
})

test('two entries in one slot both show', async () => {
  await db.plan_entry.bulkPut([
    planned('a', 1, { title: 'Soup', mealId: 'a' }),
    planned('b', 1, { title: 'Stew', mealId: 'b' }),
  ])
  renderApp('/cook/plan', { me })
  expect(await screen.findByRole('button', { name: /Soup/ })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /Stew/ })).toBeInTheDocument()
})
