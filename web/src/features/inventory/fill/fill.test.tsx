import 'fake-indexeddb/auto'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { db } from '../../../offline/db'
import type { Category, Ingredient, Location, Product, ProductStat } from '../../../offline/replica'
import { adminMe, renderApp } from '../../../test-utils'
import {
  type Added,
  type FillStep,
  fillSteps,
  matchTiles,
  shelfTiles,
  type TileContext,
  tileTap,
} from './steps'

const HH = adminMe.activeHouseholdId as string
const base = { householdId: HH, createdAt: '2026-11-01T00:00:00Z', updatedAt: '', rev: 1 }

const loc = (id: string, name: string, kind: Location['kind'], sort: number): Location => ({
  ...base,
  id,
  name,
  kind,
  sort,
})
const ing = (
  id: string,
  slug: string,
  name: string,
  over: Partial<Ingredient> = {},
): Ingredient => ({
  ...base,
  householdId: null as unknown as string,
  id,
  slug,
  name,
  plural: null,
  parentId: null,
  categoryId: null,
  icon: null,
  aliases: [],
  shelfLife: {},
  defaultUnit: null,
  source: 'seed',
  ...over,
})
const cat = (id: string, slug: string, kind: Category['defaultLocationKind']): Category =>
  ({ ...base, id, slug, name: slug, icon: null, sort: 0, defaultLocationKind: kind }) as Category
const prod = (id: string, name: string, over: Partial<Product> = {}): Product => ({
  ...base,
  id,
  name,
  brand: null,
  ingredientId: null,
  extraIngredientIds: [],
  categoryId: null,
  icon: null,
  defaultStoreId: null,
  defaultQty: null,
  defaultUnit: null,
  package: null,
  defaultLocationKind: null,
  shelfLife: null,
  matchSource: 'none',
  matchConfidence: null,
  enrichState: 'done',
  enrichAttempts: 0,
  offCode: null,
  note: null,
  ...over,
})

describe('steps', () => {
  test('shelves map to the household places; spices go to the pantry unless named', () => {
    const fridge = loc('f', 'Fridge', 'fridge', 1)
    const pantry = loc('p', 'Pantry', 'pantry', 3)
    expect(fillSteps([pantry, fridge]).map((s) => [s.id, s.location.id])).toEqual([
      ['fridge', 'f'],
      ['pantry', 'p'],
      ['spices', 'p'],
    ])
    const rack = loc('r', 'Spice rack', 'pantry', 4)
    expect(
      fillSteps([fridge, pantry, rack, loc('z', 'Freezer', 'freezer', 2)]).map((s) => [
        s.id,
        s.location.id,
      ]),
    ).toEqual([
      ['fridge', 'f'],
      ['freezer', 'z'],
      ['pantry', 'p'],
      ['spices', 'r'],
    ])
    expect(fillSteps([])).toEqual([])
    // Whole words only, and never a fridge: a "Condiment fridge" or a "Foil drawer" isn't a spice rack.
    expect(
      fillSteps([
        loc('c', 'Condiment fridge', 'fridge', 1),
        loc('d', 'Foil drawer', 'pantry', 2),
      ]).map((s) => [s.id, s.location.id]),
    ).toEqual([
      ['fridge', 'c'],
      ['pantry', 'd'],
      ['spices', 'd'],
    ])
  })

  test('tiles: what the household buys for that shelf first, then seeds it does not cover', () => {
    const dairy = cat('c-dairy', 'dairy-eggs', 'fridge')
    const spices = cat('c-sp', 'spices-condiments', 'pantry')
    const milk = ing('i-milk', 'milk', 'Milk', { categoryId: dairy.id })
    const egg = ing('i-egg', 'egg', 'Egg', { categoryId: dairy.id })
    const products = [
      prod('p-oat', 'Oat milk', { ingredientId: milk.id }),
      prod('p-skyr', 'Skyr', { categoryId: dairy.id }),
      prod('p-cumin', 'Cumin', { categoryId: spices.id }),
      prod('p-never', 'Kefir', { categoryId: dairy.id }),
    ]
    const stat = (productId: string, times: number): ProductStat =>
      ({
        productId,
        storeId: null,
        timesBought: times,
        lastBoughtAt: '2026-12-01T00:00:00Z',
      }) as ProductStat
    const ctx: TileContext = {
      products,
      stats: [stat('p-oat', 2), stat('p-skyr', 9), stat('p-cumin', 4)],
      ingredients: new Map([milk, egg].map((i) => [i.id, i])),
      ingredientsBySlug: new Map([milk, egg].map((i) => [i.slug, i])),
      categories: new Map([dairy, spices].map((c) => [c.id, c])),
      now: Date.parse('2026-12-10T00:00:00Z'),
    }
    const [fridge, , spicesStep] = fillSteps([
      loc('f', 'Fridge', 'fridge', 1),
      loc('p', 'Pantry', 'pantry', 3),
    ]) as [FillStep, FillStep, FillStep]
    const tiles = shelfTiles(fridge, ctx)
    // Skyr (bought most) then Oat milk; the Milk seed is covered by Oat milk's ingredient.
    expect(tiles.slice(0, 3).map((t) => t.label)).toEqual(['Skyr', 'Oat milk', 'Eggs'])
    expect(tiles.some((t) => t.label === 'Milk')).toBe(false)
    expect(tiles.some((t) => t.label === 'Cumin')).toBe(false) // a spice, not a fridge thing
    expect(tiles.length).toBe(12)
    // The seed adds its ingredient by the ingredient's own name.
    expect(tiles[2]?.picked).toMatchObject({ ingredientId: 'i-egg', name: 'Egg' })
    expect(shelfTiles(spicesStep, ctx)[0]?.label).toBe('Cumin')
    expect(matchTiles(tiles, 'eg').map((t) => t.label)).toEqual(['Eggs'])
    // With the shelf's own products fixed (none here), new purchases don't reshuffle the tiles.
    expect(
      shelfTiles(fridge, ctx, [])
        .slice(0, 2)
        .map((t) => t.label),
    ).toEqual(['Milk', 'Eggs'])
  })

  test('a tap adds, a second tap takes back what that tile added', () => {
    const entry: Added = { key: 'i:egg', stockId: 's1', name: 'Egg', step: 'fridge', via: 'tile' }
    expect(tileTap([], 'i:egg')).toEqual({ op: 'add' })
    expect(tileTap([entry], 'i:egg')).toEqual({ op: 'remove', entry })
    // A searched item never turns a tile on.
    expect(tileTap([{ ...entry, via: 'search' }], 'i:egg')).toEqual({ op: 'add' })
  })
})

describe('page', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    Reflect.deleteProperty(navigator, 'mediaDevices') // typed-code form instead of a camera
    await db.meta.put({ key: 'sync.household', value: HH })
    await db.location.bulkPut([
      loc('l-fridge', 'Fridge', 'fridge', 1),
      loc('l-freezer', 'Freezer', 'freezer', 2),
      loc('l-pantry', 'Pantry', 'pantry', 3),
    ])
    await db.ingredient.bulkPut([ing('i-milk', 'milk', 'Milk'), ing('i-egg', 'egg', 'Egg')])
    await db.product.put(prod('p-jam', 'Strawberry jam'))
    await db.product_barcode.put({
      ...base,
      id: 'b-jam',
      productId: 'p-jam',
      code: '00068700115202',
    })
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await Promise.all(db.tables.map((t) => t.clear()))
  })

  const adds = async () =>
    (await db.outbox.toArray())
      .filter((r) => r.type === 'inventory.stock.add')
      .map((r) => r.payload)

  test('tiles toggle stock in and out of the shelf, then Done goes to the Kitchen', async () => {
    const user = userEvent.setup()
    renderApp('/kitchen/fill')
    expect(await screen.findByRole('heading', { name: 'Fridge', level: 1 })).toBeInTheDocument()
    expect(screen.getByText('1/4')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Eggs' }))
    expect(screen.getByRole('button', { name: 'Eggs', pressed: true })).toBeInTheDocument()
    await waitFor(async () => expect(await adds()).toHaveLength(1))
    expect((await adds())[0]).toMatchObject({
      locationId: 'l-fridge',
      amountKind: 'level',
      level: 'full',
      newProduct: { name: 'Egg', ingredientId: 'i-egg' },
    })

    // The add syncs and the new product gets bought stats: the tile stays put and stays on.
    const egg = (await adds())[0] as { newProduct: { id: string } }
    await db.product_stat.put({
      ...base,
      id: 'st-egg',
      productId: egg.newProduct.id,
      storeId: null,
      timesBought: 1,
      lastBoughtAt: new Date().toISOString(),
    } as ProductStat)
    await db.product.put(prod(egg.newProduct.id, 'Egg', { ingredientId: 'i-egg' }))
    await new Promise((r) => setTimeout(r, 50))
    expect(screen.getByRole('button', { name: 'Eggs', pressed: true })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Milk' }))
    await user.click(screen.getByRole('button', { name: 'Milk', pressed: true }))
    await waitFor(async () =>
      expect((await db.outbox.toArray()).map((r) => r.type)).toEqual([
        'inventory.stock.add',
        'inventory.stock.add',
        'inventory.stock.discard',
      ]),
    )
    expect(screen.getByRole('button', { name: 'Milk', pressed: false })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Next: Freezer' }))
    expect(await screen.findByRole('heading', { name: 'Freezer', level: 1 })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Next: Pantry' }))
    await user.click(screen.getByRole('button', { name: 'Next: Spices & oils' }))
    // Search or add: Enter adds exactly what was typed, on this shelf (the pantry).
    const field = screen.getByLabelText('Search or add')
    await user.type(field, 'sumac{Enter}')
    await waitFor(async () => expect(await adds()).toHaveLength(3))
    expect((await adds())[2]).toMatchObject({
      locationId: 'l-pantry',
      newProduct: { name: 'sumac' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Done · 2 items' }))
    expect(await screen.findByText('Kitchen filled · 2 items')).toBeInTheDocument()
  })

  test('scanner: a known code goes straight in with Undo; an unknown one is named once', async () => {
    const user = userEvent.setup()
    renderApp('/kitchen/fill')
    await user.click(await screen.findByRole('button', { name: /Scan barcodes/ }))
    const scanner = screen.getByRole('dialog', { name: 'Scanning into Fridge' })
    await user.type(within(scanner).getByLabelText('Barcode number'), '068700115202')
    await user.click(within(scanner).getByRole('button', { name: 'Look up' }))
    expect(await within(scanner).findByText('Strawberry jam')).toBeInTheDocument()
    await waitFor(async () => expect(await adds()).toHaveLength(1))
    expect((await adds())[0]).toMatchObject({ productId: 'p-jam', locationId: 'l-fridge' })
    expect(within(scanner).getByRole('button', { name: 'Done · 1' })).toBeInTheDocument()

    fireEvent.click(within(scanner).getByRole('button', { name: 'Undo' }))
    await waitFor(async () =>
      expect((await db.outbox.toArray()).map((r) => r.type)).toContain('inventory.stock.discard'),
    )
    expect(within(scanner).getByText('Nothing scanned on this shelf yet.')).toBeInTheDocument()

    // Unknown (offline, nobody to ask): name it, and the code is linked to what it became.
    await user.type(within(scanner).getByLabelText('Barcode number'), '4006381333931')
    await user.click(within(scanner).getByRole('button', { name: 'Look up' }))
    const name = await within(scanner).findByLabelText('Item name')
    await user.type(name, 'Pickled beets{Enter}')
    expect(await within(scanner).findByText('Pickled beets')).toBeInTheDocument()
    await waitFor(async () =>
      expect((await db.outbox.toArray()).map((r) => r.type)).toContain('catalog.barcode.link'),
    )
    const link = (await db.outbox.toArray()).find((r) => r.type === 'catalog.barcode.link')
    const added = (await adds()).at(-1) as { newProduct: { id: string; name: string } }
    expect(added.newProduct.name).toBe('Pickled beets')
    expect(link?.payload).toMatchObject({ productId: added.newProduct.id, code: '04006381333931' })

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog', { name: 'Scanning into Fridge' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Scan barcodes/ })).toHaveFocus()
    expect(screen.getByRole('list', { name: 'Scanned' })).toHaveTextContent('Pickled beets')
  })

  test('scanner: an unknown code named as a new item isn’t the plural-alike product', async () => {
    const user = userEvent.setup()
    await db.product.put(prod('p-pig', 'Pig in a blanket'))
    renderApp('/kitchen/fill')
    await user.click(await screen.findByRole('button', { name: /Scan barcodes/ }))
    const scanner = screen.getByRole('dialog', { name: 'Scanning into Fridge' })
    await user.type(within(scanner).getByLabelText('Barcode number'), '4006381333931')
    await user.click(within(scanner).getByRole('button', { name: 'Look up' }))
    await user.type(await within(scanner).findByLabelText('Item name'), 'Pigs in a blanket')
    await user.click(within(scanner).getByRole('button', { name: /New item, exactly as typed/ }))
    await waitFor(async () => expect(await adds()).toHaveLength(1))
    expect((await adds())[0]).toMatchObject({ newProduct: { name: 'Pigs in a blanket' } })
    expect((await adds())[0]).not.toHaveProperty('productId')
  })
})
