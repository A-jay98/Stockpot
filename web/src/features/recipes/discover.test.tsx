import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { pendingCommands } from '../../offline/outbox'
import type { Ingredient } from '../../offline/replica'
import { jsonResponse, renderApp } from '../../test-utils'
import type { DiscoverRecipe } from './discover'

const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const ID = '0190a1b2-0000-7000-8000-00000000d001'
const EGG = '0190a1b2-0000-7000-8000-00000000e001'
const COVER = 'a'.repeat(64)

const meal: DiscoverRecipe = {
  id: ID,
  source: 'themealdb',
  title: 'Shakshouka',
  category: 'Vegetarian',
  area: 'Egyptian',
  coverBlob: COVER,
  pageUrl: 'https://www.themealdb.com/meal/52963',
  originUrl: 'https://www.example.com/shakshouka',
  pickedAt: '2026-12-22T10:00:00Z',
  have: 3,
  total: 4,
  missing: ['Cumin'],
  tags: ['vegetarian', 'egyptian'],
  servings: 2,
  totalMinutes: 30,
  ingredients: ['4 Eggs', '1 tsp Cumin'],
  lines: [
    {
      line_id: 'l1',
      raw: '4 Eggs',
      qty: '4',
      unit: 'ea',
      name: 'Eggs',
      optional: false,
      staple: false,
      ingredient_id: EGG,
    },
    {
      line_id: 'l2',
      raw: '1 tsp Cumin',
      qty: '1',
      unit: 'tsp',
      name: 'Cumin',
      optional: false,
      staple: false,
    },
  ],
  steps: [{ text: 'Simmer the tomatoes.' }],
}

let calls: Request[] = []

beforeEach(async () => {
  calls = []
  vi.stubGlobal('fetch', async (req: Request) => {
    calls.push(req)
    const { pathname } = new URL(req.url)
    if (pathname === '/api/v1/discover') return jsonResponse({ recipes: [meal] })
    if (pathname === `/api/v1/discover/${ID}`)
      return req.method === 'DELETE' ? new Response(null, { status: 204 }) : jsonResponse(meal)
    throw new TypeError('offline')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

test('Cook shows this week’s recipes and opens one with its credit', async () => {
  const { router } = renderApp('/cook')
  const link = await screen.findByRole('link', { name: /shakshouka/i })
  expect(screen.getByText('Have 3 of 4 · Egyptian · Vegetarian')).toBeInTheDocument()
  fireEvent.click(link)
  await waitFor(() => expect(router.state.location.pathname).toBe(`/cook/discover/${ID}`))
  expect(await screen.findByRole('link', { name: 'TheMealDB' })).toHaveAttribute(
    'href',
    meal.pageUrl,
  )
  expect(screen.getByRole('link', { name: 'example.com' })).toHaveAttribute('href', meal.originUrl)
})

test('A recipe shows icons and amounts, and scales, before it is saved', async () => {
  await db.ingredient.put({
    id: EGG,
    rev: 1,
    slug: 'egg',
    name: 'Egg',
    icon: 'egg',
  } as Ingredient)
  renderApp(`/cook/discover/${ID}`)
  const list = await screen.findByRole('region', { name: 'Ingredients' })
  const egg = within(list).getByText('Eggs').closest('li') as HTMLElement
  expect(egg).toHaveTextContent('4Eggs')
  await waitFor(() => expect(egg.querySelector('svg')).not.toBeNull())
  expect(screen.getByText('30 min · 2 portions')).toBeInTheDocument()
  fireEvent.click(within(list).getByRole('button', { name: /more portions/i }))
  await waitFor(() => expect(egg).toHaveTextContent('6Eggs'))
  expect(screen.queryByRole('button', { name: 'Tips for this batch' })).toBeNull()
})

test('Save makes an ordinary recipe with photo and credit, and drops it from Cook', async () => {
  const { router } = renderApp(`/cook/discover/${ID}`)
  fireEvent.click(await screen.findByRole('button', { name: /save to my recipes/i }))
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/recipes\/[\w-]+$/))
  const [create, update] = await pendingCommands()
  expect(create?.type).toBe('recipe.create')
  expect(create?.payload).toMatchObject({
    title: 'Shakshouka',
    sourceKind: 'url',
    sourceUrl: meal.pageUrl,
    servings: 2,
    totalMinutes: 30,
    discoverId: ID,
    ingredients: meal.ingredients,
    notes: `Recipe and photo from TheMealDB: ${meal.pageUrl}\nOriginally from ${meal.originUrl}\nPortions and time are estimates.`,
  })
  expect(update).toMatchObject({ type: 'recipe.update', payload: { coverBlob: COVER } })

  await router.navigate('/cook')
  expect(await screen.findByRole('heading', { name: 'Cook' })).toBeInTheDocument()
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Discover' })).toBeNull())
  await router.navigate('/cook/discover')
  expect(await screen.findByText('Saved')).toBeInTheDocument()
})

test('Dismiss takes it off the list', async () => {
  const { router } = renderApp(`/cook/discover/${ID}`)
  fireEvent.click(await screen.findByText('Dismiss'))
  await waitFor(() => expect(router.state.location.pathname).toBe('/cook/discover'))
  expect(calls.some((r) => r.method === 'DELETE' && r.url.endsWith(`/v1/discover/${ID}`))).toBe(
    true,
  )
})
