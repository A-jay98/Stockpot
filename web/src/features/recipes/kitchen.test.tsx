import 'fake-indexeddb/auto'
import { fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type { RecipeLine } from '../../offline/replica'
import { jsonResponse, renderApp } from '../../test-utils'
import { addDays, today } from '../inventory/dates'

const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const base = {
  householdId: HH,
  createdAt: '2026-11-01T12:00:00Z',
  updatedAt: '2026-11-01T12:00:00Z',
  rev: 1,
}
let calls: Request[] = []
let staples: string[] | null = null

beforeEach(async () => {
  calls = []
  staples = null
  vi.stubGlobal('fetch', async (req: Request) => {
    calls.push(req)
    if (req.url.endsWith('/v1/recipes/staples') && staples) return jsonResponse({ slugs: staples })
    if (req.url.endsWith('/v1/recipes/ideas'))
      return jsonResponse(
        { type: 'about:blank', title: 'Service Unavailable', status: 503, code: 'llm_unavailable' },
        503,
        'application/problem+json',
      )
    throw new TypeError('offline')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
  await seedKitchen()
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

const ing = (id: string, parentId: string | null = null) => ({
  ...base,
  householdId: null,
  id,
  slug: id,
  name: id,
  plural: null,
  parentId,
  categoryId: null,
  icon: null,
  aliases: [],
  shelfLife: {},
  defaultUnit: null,
  source: 'seed' as const,
})

const product = (id: string, name: string, ingredientId: string) => ({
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
  matchSource: 'rule' as const,
  matchConfidence: 1,
  enrichState: 'done' as const,
  enrichAttempts: 0,
  offCode: null,
  note: null,
})

const stock = (id: string, productId: string, quantity: string, expiresOn: string | null) => ({
  ...base,
  id,
  productId,
  locationId: null,
  amountKind: 'exact' as const,
  quantity,
  unit: 'ea',
  portions: null,
  level: null,
  low: false,
  expiresOn,
  expiryKind: null,
  openedOn: null,
  thawedOn: null,
  frozenOn: null,
  source: 'manual' as const,
  parentItemId: null,
  note: null,
})

const line = (
  id: string,
  raw: string,
  name: string,
  ingredient_id?: string,
  more = {},
): RecipeLine => ({
  line_id: id,
  raw,
  name,
  optional: false,
  staple: false,
  ...(ingredient_id ? { ingredient_id } : {}),
  ...more,
})

async function seedKitchen() {
  const now = today()
  await db.ingredient.bulkPut([
    ing('chicken'),
    ing('chicken-thigh', 'chicken'),
    ing('cilantro'),
    ing('greek-yogurt'),
    ing('coconut-milk'),
    ing('onion'),
    ing('rice'),
    ing('water'),
  ])
  await db.product.bulkPut([
    product('p-thigh', 'Chicken thighs', 'chicken-thigh'),
    product('p-cil', 'Cilantro', 'cilantro'),
    product('p-yog', 'Greek yogurt', 'greek-yogurt'),
    product('p-onion', 'Yellow onions', 'onion'),
    product('p-rice', 'Basmati', 'rice'),
    product('p-coco', 'Coconut milk', 'coconut-milk'),
  ])
  await db.stock_item.bulkPut([
    stock('s-thigh', 'p-thigh', '800', addDays(now, 1)),
    stock('s-cil', 'p-cil', '1', addDays(now, 2)),
    stock('s-yog', 'p-yog', '1', addDays(now, 12)),
    stock('s-onion', 'p-onion', '0', null),
  ])
  await db.substitution.put({
    ...base,
    householdId: null,
    id: 'sub-1',
    ingredientId: 'coconut-milk',
    uses: [
      { ingredient_id: 'greek-yogurt', ratio: 0.5 },
      { ingredient_id: 'water', ratio: 0.25 },
    ],
    note: 'Use Greek yogurt thinned with water.',
    recipeId: null,
    source: 'seed',
  })
  await db.recipe.put({
    ...base,
    id: 'curry',
    title: 'Chicken curry',
    subtitle: null,
    sourceKind: 'manual',
    sourceUrl: null,
    sourceLang: null,
    currentVersionId: 'curry-v1',
    servings: 4,
    totalMinutes: 45,
    coverBlob: null,
    tags: [],
    saved: true,
    ideaExpiresAt: null,
    cookedCount: 0,
    lastCookedAt: null,
    importId: null,
  })
  await db.recipe_version.put({
    ...base,
    id: 'curry-v1',
    recipeId: 'curry',
    n: 1,
    parentVersionId: null,
    origin: 'manual',
    changeSummary: null,
    title: 'Chicken curry',
    servings: 4,
    totalMinutes: 45,
    ingredients: [
      line('l1', '800 g chicken thighs', 'chicken thighs', 'chicken'),
      line('l2', '1 can coconut milk', 'coconut milk', 'coconut-milk', { qty: '1', unit: 'can' }),
      line('l3', '1 bunch cilantro', 'cilantro', 'cilantro'),
      line('l4', '2 onions', 'onions', 'onion', { qty: '2', unit: 'ea' }),
      line('l5', '1 cup basmati rice', 'basmati rice', 'rice', { qty: '1', unit: 'cup' }),
      line('l6', '1 pinch saffron', 'saffron'),
      line('l7', 'salt to taste', 'salt', undefined, { optional: true }),
    ],
    steps: [],
    notes: null,
    original: null,
    originalVersionId: null,
    createdBy: null,
  })
}

test('kitchen tab ranks recipes with what is in stock, soon chips and the first swap', async () => {
  renderApp('/cook/kitchen')
  expect(await screen.findByRole('link', { name: 'Chicken curry' })).toBeInTheDocument()
  expect(screen.getByText(/^2 of 6/)).toBeInTheDocument()
  expect(screen.getByText('Chicken thighs, tomorrow')).toBeInTheDocument()
  expect(screen.getByText('Cilantro, 2 days')).toBeInTheDocument()
  expect(
    screen.getByText('No coconut milk? Use Greek yogurt thinned with water.'),
  ).toBeInTheDocument()
  expect(screen.getByText(/Your library/)).toBeInTheDocument()

  // The assistant is down: the manual path is explained, nothing breaks.
  fireEvent.click(screen.getByRole('button', { name: /More ideas/ }))
  expect(await screen.findByText(/The assistant is unavailable right now/)).toBeInTheDocument()
})

test('kitchen cards show the cover photo, or the tile without one', async () => {
  const ref = 'a'.repeat(64)
  renderApp('/cook/kitchen')
  await screen.findByRole('link', { name: 'Chicken curry' })
  expect(document.querySelector('article img')).toBeNull()

  await db.recipe.update('curry', { coverBlob: ref })
  await vi.waitFor(() =>
    expect(document.querySelector('article img')?.getAttribute('src')).toContain(`${ref}?w=256`),
  )
})

test("the household's staples are skipped, not the defaults", async () => {
  staples = ['water', 'rice']
  renderApp('/cook/kitchen')
  // Rice is a staple here: 2 of 5 instead of 2 of 6.
  expect(await screen.findByText(/^2 of 5/)).toBeInTheDocument()
  expect((await db.meta.get('recipes.staples'))?.value).toEqual(['water', 'rice'])
})

test('missing to list adds missing lines with products and the recipe, once', async () => {
  await db.shopping_list.put({ ...base, id: 'list-1', name: 'Groceries', sort: 10 })
  renderApp('/recipes/curry')
  const button = await screen.findByRole('button', { name: 'Missing to list (3)' })
  fireEvent.click(button)
  expect(await screen.findByText('Added 3 to Groceries')).toBeInTheDocument()
  const items = await db.shopping_item.toArray()
  const byText = Object.fromEntries(items.map((i) => [i.text, i]))
  expect(Object.keys(byText).sort()).toEqual(['Basmati', 'Yellow onions', 'saffron'])
  expect(byText['Yellow onions']).toMatchObject({
    productId: 'p-onion',
    qty: '2',
    unit: 'ea',
    recipeId: 'curry',
    listId: 'list-1',
  })
  expect(byText.Basmati).toMatchObject({ productId: 'p-rice', qty: '1', unit: 'cup' })
  // A line with no product gets a new one named after it (the server creates it).
  expect(byText.saffron).toMatchObject({ qty: null, recipeId: 'curry' })
  expect(byText.saffron?.productId).toBeTruthy()
  expect((await db.product.get(byText.saffron?.productId ?? ''))?.name).toBe('saffron')

  // A second tap adds nothing: they're already open on the list.
  fireEvent.click(screen.getByRole('button', { name: 'Missing to list (3)' }))
  expect(await screen.findByText('Already on Groceries')).toBeInTheDocument()
  expect(await db.shopping_item.count()).toBe(3)

  // The shopping list says why they're there.
  renderApp('/')
  expect((await screen.findAllByText(/Recipe: Chicken curry/)).length).toBeGreaterThan(0)
})

const idea = async (id: string, title: string, cookedCount = 0) => {
  const curry = await db.recipe.get('curry')
  const v = await db.recipe_version.get('curry-v1')
  if (!curry || !v) throw new Error('seed missing')
  await db.recipe.put({
    ...curry,
    id,
    title,
    sourceKind: 'idea',
    saved: false,
    ideaExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    currentVersionId: `${id}-v1`,
    cookedCount,
  })
  await db.recipe_version.put({ ...v, id: `${id}-v1`, recipeId: id, origin: 'idea', title })
}

test('an unsaved idea can be dismissed, and "Clear ideas" removes the uncooked rest', async () => {
  await idea('i1', 'Chicken pilaf')
  await idea('i2', 'Chicken soup')
  await idea('i3', 'Cooked once', 1)
  renderApp('/cook/kitchen')
  expect(await screen.findByRole('link', { name: 'Chicken pilaf' })).toBeInTheDocument()

  const card = screen.getByRole('link', { name: 'Chicken pilaf' }).closest('article')
  if (!card) throw new Error('no card')
  fireEvent.click(within(card).getByRole('button', { name: /Dismiss/ }))
  await vi.waitFor(() => expect(screen.queryByRole('link', { name: 'Chicken pilaf' })).toBeNull())
  const queued = await db.outbox.toArray()
  expect(queued.map((c) => [c.type, c.payload])).toEqual([['recipe.delete', { id: 'i1' }]])

  fireEvent.click(screen.getByRole('button', { name: /Clear ideas/ }))
  await vi.waitFor(() => expect(screen.queryByRole('link', { name: 'Chicken soup' })).toBeNull())
  // The cooked idea and the saved recipe stay.
  expect(screen.getByRole('link', { name: 'Cooked once' })).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Chicken curry' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /Clear ideas/ })).toBeNull()
})

test('Cook: the Tonight hero needs 70% in stock and something urgent', async () => {
  renderApp('/cook')
  await screen.findByRole('heading', { name: 'Cook' })
  // 2 of 6 in stock: no hero, and too much missing for "Missing a couple".
  expect(screen.queryByRole('article', { name: 'Tonight' })).not.toBeInTheDocument()
  expect(screen.queryByRole('list', { name: 'Missing a couple' })).not.toBeInTheDocument()

  await db.stock_item.bulkPut([
    stock('s-onion', 'p-onion', '3', null),
    stock('s-rice', 'p-rice', '2', null),
    stock('s-coco', 'p-coco', '1', null),
  ])
  const hero = await screen.findByRole('article', { name: 'Tonight' })
  expect(within(hero).getByRole('link', { name: 'Chicken curry' })).toHaveAttribute(
    'href',
    '/recipes/curry',
  )
  expect(within(hero).getByText('Have 5 of 6')).toBeInTheDocument()
  expect(
    within(hero).getByText(/45 min · uses chicken thighs and cilantro before they turn/),
  ).toBeInTheDocument()
  expect(within(hero).getByRole('link', { name: /Cook this/ })).toHaveAttribute(
    'href',
    '/recipes/curry/cook',
  )
  // Only one pick: no "Another".
  expect(within(hero).queryByRole('button', { name: 'Another' })).toBeNull()

  // Saffron goes on the List: the hero says so.
  await db.shopping_list.put({ ...base, id: 'list-1', name: 'Groceries', sort: 10 })
  await db.shopping_item.put(listItem('i-saf', 'list-1', 'saffron'))
  expect(await within(hero).findByText('Saffron is already on the List')).toBeInTheDocument()
})

const listItem = (id: string, listId: string, text: string) => ({
  ...base,
  id,
  listId,
  text,
  productId: null,
  qty: null,
  unit: null,
  categoryId: null,
  storeIds: [],
  note: null,
  sort: 10,
  checkedAt: null,
  checkedBy: null,
  stockItemId: null,
})

test('Cook: "Missing a couple" adds the missing lines for the recipe, then shows On List', async () => {
  await db.shopping_list.put({ ...base, id: 'list-1', name: 'Groceries', sort: 10 })
  await db.stock_item.bulkPut([
    stock('s-onion', 'p-onion', '3', null),
    stock('s-rice', 'p-rice', '2', null),
  ])
  renderApp('/cook')
  const section = await screen.findByRole('list', { name: 'Missing a couple' })
  expect(within(section).getByText('Missing saffron')).toBeInTheDocument()
  fireEvent.click(within(section).getByRole('button', { name: 'Add 1 to List for Chicken curry' }))
  expect(await within(section).findByText('On List')).toBeInTheDocument()
  expect(await screen.findByText('1 added to Groceries for Chicken curry')).toBeInTheDocument()
  const items = await db.shopping_item.toArray()
  expect(items).toHaveLength(1)
  expect(items[0]).toMatchObject({ text: 'saffron', recipeId: 'curry', listId: 'list-1' })
})

test('Cook: one idea with Dismiss, the library links, and old tab links', async () => {
  await idea('i1', 'Chicken pilaf')
  const { router } = renderApp('/cook')
  const section = await screen.findByRole('list', { name: 'Idea for what’s left' })
  expect(within(section).getByRole('link', { name: /Chicken pilaf/ })).toHaveAttribute(
    'href',
    '/recipes/i1',
  )
  fireEvent.click(within(section).getByRole('button', { name: 'Dismiss idea Chicken pilaf' }))
  await vi.waitFor(() =>
    expect(screen.queryByRole('list', { name: 'Idea for what’s left' })).toBeNull(),
  )
  expect((await db.outbox.toArray()).map((c) => [c.type, c.payload])).toEqual([
    ['recipe.delete', { id: 'i1' }],
  ])
  // No idea left: ask for one (the assistant is down here, so it explains).
  fireEvent.click(screen.getByRole('button', { name: /Get an idea/ }))
  expect(
    (await screen.findAllByText(/The assistant is unavailable right now/)).length,
  ).toBeGreaterThan(0)

  const library = screen.getByRole('list', { name: 'Library' })
  expect(within(library).getByRole('link', { name: /All recipes/ })).toHaveAttribute(
    'href',
    '/cook/recipes',
  )
  expect(within(library).getByRole('link', { name: /Import/ })).toHaveAttribute(
    'href',
    '/cook/import',
  )
  expect(within(library).getByRole('link', { name: /Cooked lately/ })).toHaveAttribute(
    'href',
    '/cook/cooked',
  )

  await router.navigate('/cook?tab=saved')
  await vi.waitFor(() => expect(router.state.location.pathname).toBe('/cook/recipes'))
  expect(await screen.findByRole('heading', { name: 'All recipes' })).toBeInTheDocument()
})

test('Cook → Cooked lately lists cooked recipes, latest first', async () => {
  await db.recipe.update('curry', { cookedCount: 2, lastCookedAt: new Date().toISOString() })
  renderApp('/cook/cooked')
  expect(await screen.findByRole('link', { name: /Chicken curry/ })).toBeInTheDocument()
  expect(screen.getByText('Today · Cooked 2 times')).toBeInTheDocument()
})
