import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createMemoryRouter, RouterProvider, useLocation } from 'react-router'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { dispatch, pendingCommands } from '../../offline/outbox'
import { jsonResponse, renderApp } from '../../test-utils'
import { Toaster } from '../../ui'
import { byName } from './match'
import { RecipeFinder } from './slots/RecipeFinder'
import { SuggestItems } from './slots/SuggestItems'
import './commands'

const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const MEAL = '0190a1b2-0000-7000-8000-00000000meal'

let calls: Request[] = []
let ai = true

beforeEach(async () => {
  calls = []
  ai = true
  vi.stubGlobal('fetch', async (req: Request) => {
    calls.push(req.clone())
    if (!req.url.includes('/v1/meals/')) throw new TypeError('offline')
    if (!ai)
      return jsonResponse(
        { type: 'about:blank', title: 'Service Unavailable', status: 503, code: 'llm_unavailable' },
        503,
        'application/problem+json',
      )
    return req.url.endsWith('/key-items')
      ? jsonResponse({ items: [{ name: 'Pasta' }, { name: 'Cheddar' }] })
      : jsonResponse({
          recipes: [
            {
              title: 'Quick mac',
              subtitle: 'one pan',
              totalMinutes: 25,
              ingredients: ['250 g macaroni'],
              steps: ['Boil.'],
            },
          ],
        })
  })
  await db.meta.put({ key: 'sync.household', value: HH })
  await dispatch('meal.create', { id: MEAL, name: 'Mac and cheese' })
})

afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

function Where() {
  return <output>{JSON.stringify(useLocation())}</output>
}

/** A slot on its own, as the meal sheet will show it. */
async function show(slot: typeof RecipeFinder | typeof SuggestItems) {
  const meal = await db.meal.get(MEAL)
  if (!meal) throw new Error('no meal')
  const Slot = slot
  const router = createMemoryRouter([
    { path: '/', element: <Slot meal={meal} entryId="e" /> },
    { path: '*', Component: Where },
  ])
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
      <Toaster />
    </QueryClientProvider>,
  )
  return router
}

const bodies = () => Promise.all(calls.filter((c) => c.method === 'POST').map((c) => c.json()))
const items = async () => (await db.meal.get(MEAL))?.keyItems.map((i) => i.name)

test('suggested key items are added once, with Undo', async () => {
  await dispatch('meal.item.add', { mealId: MEAL, item: { id: 'a', name: 'pasta' } })
  await show(SuggestItems)
  await userEvent.click(screen.getByRole('button', { name: 'Suggest key items' }))
  await screen.findByText('Added cheddar.')
  expect(await items()).toEqual(['pasta', 'Cheddar'])
  expect(await bodies()).toEqual([{ name: 'Mac and cheese' }])
  // Not userEvent: the toast viewport can still have pointer-events off for a moment.
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
  await waitFor(async () => expect(await items()).toEqual(['pasta']))
})

test('without AI, suggesting says so', async () => {
  ai = false
  await show(SuggestItems)
  await userEvent.click(screen.getByRole('button', { name: 'Suggest key items' }))
  await screen.findByText("AI isn't available right now. Add the items yourself.")
  expect(await items()).toEqual([])
})

test('Find one: an own recipe by that name is attached', async () => {
  await dispatch('recipe.create', {
    id: 'r1',
    versionId: 'v1',
    sourceKind: 'manual',
    title: 'Macaroni cheese',
    subtitle: null,
    tags: [],
    servings: null,
    totalMinutes: null,
    ingredients: [],
    steps: [],
    notes: null,
  })
  await show(RecipeFinder)
  await userEvent.click(screen.getByRole('button', { name: 'Find one' }))
  expect(calls.filter((c) => c.url.includes('/v1/meals/'))).toHaveLength(0)
  await userEvent.click(await screen.findByRole('button', { name: /Macaroni cheese/ }))
  await waitFor(async () => expect((await db.meal.get(MEAL))?.recipeId).toBe('r1'))
})

test('an AI suggestion opens the editor prefilled, saving nothing', async () => {
  const router = await show(RecipeFinder)
  await userEvent.click(screen.getByRole('button', { name: 'Find one' }))
  await userEvent.click(screen.getByRole('button', { name: 'Suggest two recipes' }))
  await userEvent.click(await screen.findByRole('button', { name: /Quick mac/ }))
  expect(router.state.location.pathname).toBe('/recipes/new')
  expect(router.state.location.state).toMatchObject({
    mealId: MEAL,
    draft: { title: 'Quick mac', minutes: '25', ingredients: '250 g macaroni' },
  })
  expect(await db.recipe.count()).toBe(0)
})

test('Describe it without AI keeps the words in the notes', async () => {
  ai = false
  const router = await show(RecipeFinder)
  await userEvent.click(screen.getByRole('button', { name: 'Describe it' }))
  await userEvent.type(screen.getByRole('textbox'), 'Boil, then bake.')
  await userEvent.click(screen.getByRole('button', { name: 'Turn into a recipe' }))
  await waitFor(() => expect(router.state.location.pathname).toBe('/recipes/new'))
  expect(router.state.location.state).toEqual({
    mealId: MEAL,
    draft: { title: 'Mac and cheese', notes: 'Boil, then bake.' },
  })
})

test('closing Describe it while it thinks stays put', async () => {
  let answer: (r: Response) => void = () => {}
  vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => (answer = resolve)))
  const router = await show(RecipeFinder)
  await userEvent.click(screen.getByRole('button', { name: 'Describe it' }))
  await userEvent.type(screen.getByRole('textbox'), 'Boil.')
  await userEvent.click(screen.getByRole('button', { name: 'Turn into a recipe' }))
  await userEvent.click(screen.getByRole('button', { name: 'Close' }))
  answer(jsonResponse({ recipes: [] }))
  await new Promise((r) => setTimeout(r, 50))
  expect(router.state.location.pathname).toBe('/')
})

test('saving a draft attaches it to the meal', async () => {
  const { router } = renderApp('/cook')
  await router.navigate('/recipes/new', { state: { mealId: MEAL, draft: { title: 'Quick mac' } } })
  await screen.findByText('For Mac and cheese. Saving adds this recipe to it.')
  await userEvent.click(screen.getByRole('button', { name: 'Save recipe' }))
  await waitFor(async () => expect((await db.meal.get(MEAL))?.recipeId).toBeTruthy())
})

test('the import page says which meal it is for and sends it', async () => {
  renderApp(`/cook/import?meal=${MEAL}`)
  await screen.findByText(/For Mac and cheese\./)
  await userEvent.type(screen.getByRole('textbox'), 'https://example.com/mac')
  await userEvent.click(screen.getByRole('button', { name: 'Import recipe' }))
  await waitFor(async () => {
    const cmd = (await pendingCommands()).find((c) => c.type === 'recipe.import.create')
    expect(cmd?.payload).toMatchObject({ mealId: MEAL })
  })
})

test('recipes go by a meal name', () => {
  const r = (title: string) => ({ title })
  const all = [r('Chicken soup'), r('Chicken curry'), r('Beef stew'), r('Thai green curry')]
  expect(byName('Chicken curry', all).map((x) => x.title)).toEqual([
    'Chicken curry',
    'Chicken soup',
    'Thai green curry',
  ])
  expect(byName('Pancakes', all)).toEqual([])
})
