import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { dispatch, pendingCommands } from '../../offline/outbox'
import { jsonResponse, renderApp } from '../../test-utils'
import type { PublicRecipe } from './community'

const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const PUB = '0190a1b2-0000-7000-8000-00000000c001'

const pub: PublicRecipe = {
  id: PUB,
  title: 'Khoresh gheymeh',
  subtitle: 'Split pea stew',
  servings: 6,
  totalMinutes: 120,
  tags: ['persian'],
  author: 'Sam',
  publishedAt: '2026-12-12T10:00:00Z',
  lineCount: 2,
  mine: false,
  myCopyId: null,
  sourceUrl: null,
  ingredients: ['For the stew:', '500 g beef', 'fries'],
  steps: [{ text: 'Simmer.' }],
  notes: null,
}

let calls: Request[] = []
let published = false

beforeEach(async () => {
  calls = []
  published = false
  vi.stubGlobal('fetch', async (req: Request) => {
    calls.push(req)
    const url = new URL(req.url)
    if (url.pathname === '/api/v1/public-recipes') return jsonResponse({ recipes: [pub] })
    if (url.pathname === `/api/v1/public-recipes/${PUB}`) return jsonResponse(pub)
    if (url.pathname === '/api/v1/recipes/r1/public') {
      if (req.method === 'PUT') published = true
      if (req.method === 'DELETE') published = false
      return jsonResponse({
        published,
        publishedAt: published ? '2026-12-13T10:00:00Z' : null,
        copies: published ? 2 : 0,
      })
    }
    throw new TypeError('offline')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

test('Community lists public recipes and opens one', async () => {
  const { router } = renderApp('/cook/community')
  const link = await screen.findByRole('link', { name: /khoresh gheymeh/i })
  expect(screen.getByText(/by Sam/)).toBeInTheDocument()
  fireEvent.click(link)
  await waitFor(() => expect(router.state.location.pathname).toBe(`/cook/community/${PUB}`))
  expect(await screen.findByRole('heading', { name: 'Khoresh gheymeh' })).toBeInTheDocument()
  expect(screen.getByText('Shared by Sam')).toBeInTheDocument()
  expect(screen.getByText('500 g beef')).toBeInTheDocument()
})

test('Add to my recipes makes a copy that points back at the source', async () => {
  const { router } = renderApp(`/cook/community/${PUB}`)
  fireEvent.click(await screen.findByRole('button', { name: /add to my recipes/i }))
  await waitFor(() => expect(router.state.location.pathname).toMatch(/^\/recipes\/[\w-]+$/))
  const [cmd] = await pendingCommands()
  expect(cmd?.type).toBe('recipe.create')
  expect(cmd?.payload).toMatchObject({
    copiedFrom: PUB,
    title: 'Khoresh gheymeh',
    sourceKind: 'manual',
    ingredients: pub.ingredients,
    tags: ['persian'],
  })
  const id = router.state.location.pathname.split('/').at(-1) as string
  expect((await db.recipe.get(id))?.copiedFrom).toBe(PUB)
  expect(await screen.findByText('From Community')).toBeInTheDocument()
})

test('the recipe page switch publishes and unpublishes', async () => {
  await dispatch('recipe.create', {
    id: 'r1',
    versionId: 'v1',
    title: 'Curry',
    ingredients: ['1 onion'],
    steps: [],
  })
  renderApp('/recipes/r1')
  const sw = await screen.findByRole('switch', { name: /share with everyone/i })
  await waitFor(() => expect(sw).toBeEnabled())
  expect(sw).not.toBeChecked()
  fireEvent.click(sw)
  await waitFor(() => expect(sw).toBeChecked())
  expect(calls.some((r) => r.method === 'PUT' && r.url.endsWith('/v1/recipes/r1/public'))).toBe(
    true,
  )
  expect(await screen.findByText(/2 people have added it/)).toBeInTheDocument()
  fireEvent.click(sw)
  await waitFor(() => expect(sw).not.toBeChecked())
})
