import 'fake-indexeddb/auto'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { pendingCommands } from '../../offline/outbox'
import { adminMe, jsonResponse, renderApp } from '../../test-utils'
import { meal } from './logic/fixtures'

const me = { ...adminMe, mealPlanning: true }
const ID = '0190a1b2-0000-7000-8000-00000000d001'
const ramen = {
  id: ID,
  source: 'themealdb',
  title: 'Ramen',
  category: 'Pork',
  area: 'Japanese',
  pageUrl: 'https://www.themealdb.com/meal/1',
  have: 0,
  total: 1,
  tags: [],
}
let online = true

beforeEach(async () => {
  await Promise.all(db.tables.map((x) => x.clear()))
  await db.meta.put({ key: 'sync.household', value: me.activeHouseholdId })
  await db.meal.bulkPut([meal('Soup', ['leek']), meal('Stew', ['beef']), meal('Tacos', ['corn'])])
  online = true
  vi.stubGlobal('fetch', async (req: Request) => {
    const { pathname } = new URL(req.url)
    if (online && pathname === '/api/v1/discover/all')
      return jsonResponse({ recipes: [{ ...ramen, ingredients: ['Noodles'] }] })
    if (online && pathname === `/api/v1/discover/${ID}`)
      return jsonResponse({
        ...ramen,
        missing: ['Noodles'],
        ingredients: ['200g Noodles'],
        lines: [{ line_id: 'l', raw: '200g Noodles', name: 'Noodles' }],
        steps: [],
      })
    throw new TypeError('offline')
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const suggest = async () => {
  const user = userEvent.setup()
  renderApp('/cook/plan', { me })
  await user.click(await screen.findByRole('button', { name: 'Plan it for me' }))
  await user.click(await screen.findByRole('button', { name: /^Suggest \d meals$/ }))
  await screen.findByRole('button', { name: 'Use plan' })
  return user
}

const sent = async () => (await pendingCommands(db)).map((c) => c.type)

test('drafts are not saved until Use plan, which one Undo takes back', async () => {
  const user = await suggest()
  expect(screen.getByText('New from All recipes · Needs noodles')).toBeInTheDocument()
  expect(await db.plan_entry.count()).toBe(0)
  expect(await db.recipe.count()).toBe(0)

  const count = screen.getAllByRole('button', { name: 'Keep' }).length
  await user.click(screen.getByRole('button', { name: 'Use plan' }))
  await waitFor(async () => expect(await db.plan_entry.count()).toBe(count))
  // The new one is saved to My recipes now.
  expect((await db.recipe.toArray()).map((r) => r.title)).toEqual(['Ramen'])
  expect((await sent()).filter((t) => t === 'plan.entry.add')).toHaveLength(count)

  await user.click(await screen.findByRole('button', { name: 'Undo' }))
  await waitFor(async () => expect(await db.plan_entry.count()).toBe(0))
})

test('offline it suggests own meals only', async () => {
  online = false
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
  const user = await suggest()
  expect(screen.queryByText(/New from All recipes/)).not.toBeInTheDocument()

  const rows = screen.getAllByRole('button', { name: 'Keep' }).length
  await user.click(screen.getAllByRole('button', { name: 'Leave this day empty' })[0]!)
  expect(screen.getAllByRole('button', { name: 'Keep' })).toHaveLength(rows - 1)
  await user.click(screen.getByRole('button', { name: 'Reshuffle' }))
  await new Promise((r) => setTimeout(r, 100))
  // Today was emptied, so it stays empty.
  expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Add dinner')
})
