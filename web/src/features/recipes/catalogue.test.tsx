import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { jsonResponse, renderApp } from '../../test-utils'
import { type CatalogueItem, categoriesOf, filterCatalogue, indexCatalogue } from './catalogue'

const id = (n: number) => `0190a1b2-0000-7000-8000-${String(n).padStart(12, '0')}`

const item = (n: number, title: string, x: Partial<CatalogueItem> = {}): CatalogueItem => ({
  id: id(n),
  source: 'themealdb',
  title,
  category: 'Beef',
  area: 'British',
  coverBlob: null,
  pageUrl: `https://www.themealdb.com/meal/${n}`,
  have: 0,
  total: 4,
  tags: [],
  ingredients: ['Beef'],
  ...x,
})

const all = [
  item(1, 'Beef Wellington', { have: 1 }),
  item(2, 'Chicken Congee', {
    category: 'Chicken',
    area: 'Chinese',
    have: 3,
    ingredients: ['Rice'],
  }),
  item(3, 'Paella', { category: 'Seafood', area: 'Spanish', ingredients: ['Prawns', 'Chicken'] }),
  item(4, 'Tacos', { area: 'Mexican' }),
]

let recipes: CatalogueItem[] = all

beforeEach(async () => {
  recipes = all
  vi.stubGlobal('fetch', async (req: Request) => {
    const { pathname } = new URL(req.url)
    if (pathname === '/api/v1/discover/all') return jsonResponse({ recipes })
    const one = recipes.find((r) => pathname === `/api/v1/discover/${r.id}`)
    if (one)
      return jsonResponse({
        ...one,
        missing: [],
        pickedAt: null,
        lines: [],
        steps: [{ text: 'Cook it.' }],
      })
    throw new TypeError('offline')
  })
  await db.meta.put({
    key: 'sync.household',
    value: '0190a1b2-0000-7000-8000-0000000000a1',
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

test('search: names before ingredients, typos allowed, cuisines count', () => {
  const titles = (q: string, category = '', sort: 'kitchen' | 'az' = 'kitchen') =>
    filterCatalogue(indexCatalogue(all), { q, category, sort }).map((r) => r.title)
  expect(titles('')).toEqual(['Chicken Congee', 'Beef Wellington', 'Paella', 'Tacos'])
  expect(titles('', '', 'az')).toEqual(['Beef Wellington', 'Chicken Congee', 'Paella', 'Tacos'])
  expect(titles('chicken')).toEqual(['Chicken Congee', 'Paella'])
  expect(titles('chiken congee')).toEqual(['Chicken Congee'])
  expect(titles('mexican')).toEqual(['Tacos'])
  expect(titles('', 'Seafood')).toEqual(['Paella'])
  expect(titles('xylophone')).toEqual([])
  expect(categoriesOf(all)).toEqual(['Beef', 'Chicken', 'Seafood'])
})

test('Cook → All recipes: filter, open one, and come back to the same list', async () => {
  const { router } = renderApp('/cook')
  const library = await screen.findByRole('list', { name: 'Library' })
  fireEvent.click(within(library).getByRole('link', { name: /All recipes/ }))
  expect(await screen.findByText('4 recipes')).toBeInTheDocument()
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search all recipes' }), {
    target: { value: 'paela' },
  })
  expect(await screen.findByText('1 recipe')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('link', { name: /Paella/ }))
  expect(await screen.findByRole('button', { name: /save to my recipes/i })).toBeInTheDocument()
  // It was never offered, so there is nothing to dismiss.
  expect(screen.queryByRole('button', { name: /dismiss/i })).toBeNull()
  fireEvent.click(screen.getByRole('link', { name: 'Back to All recipes' }))
  expect(await screen.findByRole('searchbox', { name: 'Search all recipes' })).toHaveValue('paela')
  expect(router.state.location.search).toBe('?show=all&q=paela')
})

test('Show more, and switching to My recipes', async () => {
  recipes = Array.from({ length: 50 }, (_, i) => item(i + 1, `Dish ${i + 1}`))
  renderApp('/cook/recipes?show=all')
  const list = await screen.findByRole('list', { name: 'All recipes' })
  expect(within(list).getAllByRole('link')).toHaveLength(40)
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  await waitFor(() => expect(within(list).getAllByRole('link')).toHaveLength(50))
  fireEvent.click(screen.getByRole('radio', { name: 'My recipes' }))
  expect(await screen.findByText(/No saved recipes yet/)).toBeInTheDocument()
})
