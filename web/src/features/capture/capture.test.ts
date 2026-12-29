import 'fake-indexeddb/auto'
import { v5 } from 'uuid'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { StockpotDB } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { CaptureLine, Category, Location, Product } from '../../offline/replica'
import './commands'
import { eventId, itemId, partId, productId } from './ids'
import { commitPlan, lineAmount, type PlanContext } from './plan'
import { suggestedParts } from './review/LineSheet'
import { keepsLabel } from './review/shelf'

const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const base = { householdId: HH, createdAt: '2026-11-01T00:00:00Z', updatedAt: '', rev: 1 }

const location = (id: string, kind: Location['kind'], sort: number): Location => ({
  ...base,
  id,
  name: kind[0]?.toUpperCase() + kind.slice(1),
  kind,
  sort,
})
const product = (id: string, extra: Partial<Product> = {}): Product => ({
  ...base,
  id,
  name: id,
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
  matchSource: 'rule',
  matchConfidence: 1,
  enrichState: 'done',
  enrichAttempts: 0,
  offCode: null,
  note: null,
  ...extra,
})
let n = 0
const line = (extra: Partial<CaptureLine> = {}): CaptureLine => ({
  ...base,
  id: `0190a1b2-0000-7000-8000-${String(++n).padStart(12, '0')}`,
  captureId: 'cap',
  n,
  raw: '',
  name: null,
  qty: null,
  unit: null,
  count: 1,
  priceCents: null,
  kind: 'food',
  productId: null,
  ingredientId: null,
  matchSource: 'none',
  matchConfidence: null,
  locationId: null,
  expiresOn: null,
  expiryKind: null,
  amountKind: 'exact',
  split: null,
  state: 'proposed',
  stockItemIds: [],
  shoppingItemId: null,
  barcode: null,
  ...extra,
})

const fridge = location('l-fridge', 'fridge', 0)
const freezer = location('l-freezer', 'freezer', 1)
const pantry = location('l-pantry', 'pantry', 2)
const frozenCat: Category = {
  ...base,
  id: 'c-frozen',
  slug: 'frozen',
  name: 'Frozen',
  icon: null,
  sort: 1,
  defaultLocationKind: 'freezer',
}

const ctx = (products: Product[] = []): PlanContext => ({
  products: new Map(products.map((p) => [p.id, p])),
  locations: [pantry, freezer, fridge],
  categories: new Map([[frozenCat.id, frozenCat]]),
})

describe('ids', () => {
  test('match the server (uuidv5 with the line or item id as namespace)', () => {
    const l = '0190a1b2-0000-7000-8000-000000000001'
    expect(itemId(l)).toBe(v5('capture.item', l))
    expect(partId(l, 2)).toBe(v5('capture.part.2', l))
    expect(productId(l)).toBe(v5('capture.product', l))
    expect(eventId(itemId(l), 'undo')).toBe(v5('capture.undo', itemId(l)))
  })
})

describe('commitPlan', () => {
  test('counts split parts and leaves out skipped, not-food and unnamed lines', () => {
    const lines = [
      line({
        name: 'Ground beef',
        qty: '2',
        unit: 'kg',
        split: { parts: 4, location_id: 'l-freezer' },
      }),
      line({ name: 'Milk', qty: '2', unit: 'l' }),
      line({ raw: 'BAG FEE', kind: 'not_food', state: 'skipped' }),
      line({ name: 'Cilantro', state: 'skipped' }),
      line({ raw: 'SC CHIPS ??', state: 'needs_you' }),
    ]
    const plan = commitPlan(lines, ctx())
    expect(plan.entries.map((e) => e.name)).toEqual(['Ground beef', 'Milk'])
    expect(plan.count).toBe(5)
    const beef = plan.entries[0]
    expect(beef?.parts.map((p) => p.quantity)).toEqual(['0.5', '0.5', '0.5', '0.5'])
    expect(beef?.partsLocationId).toBe('l-freezer')
    expect(beef?.parts[0]?.id).toBe(partId(lines[0]?.id ?? '', 1))
  })

  test('given split amounts are used as they are', () => {
    const l = line({
      name: 'Beef',
      qty: '2',
      unit: 'kg',
      split: { parts: 3, amounts: ['0.8', '0.7', '0.5'] },
    })
    expect(commitPlan([l], ctx()).entries[0]?.parts.map((p) => p.quantity)).toEqual([
      '0.8',
      '0.7',
      '0.5',
    ])
  })

  test('a split that does not fit is left out and the line goes in whole', () => {
    const over = line({
      name: 'Pork',
      qty: '1',
      unit: 'kg',
      split: { parts: 2, amounts: ['0.8', '0.7'] },
    })
    const one = line({ name: 'Stew', amountKind: 'portions', split: { parts: 2 } })
    const plan = commitPlan([over, one], ctx())
    expect(plan.entries.map((e) => e.parts.length)).toEqual([0, 0])
    expect(plan.count).toBe(2)
  })

  test('a new product takes its ingredient category for the location', () => {
    const l = line({ name: 'Frozen peas', ingredientId: 'i-peas' })
    const c = { ...ctx(), ingredientCategories: new Map([['i-peas', 'c-frozen']]) }
    expect(commitPlan([l], c).entries[0]?.locationId).toBe('l-freezer')
  })

  test('a named line uses the household product of that name, else a new product under the derived id', () => {
    const milk = product('p-milk', { name: 'Milk 2%' })
    const a = line({ name: 'milk 2%' })
    const b = line({ name: 'Oat milk', ingredientId: 'i-oat' })
    const [ea, eb] = commitPlan([a, b], ctx([milk])).entries
    expect(ea?.productId).toBe('p-milk')
    expect(ea?.newProduct).toBeUndefined()
    expect(eb?.newProduct).toEqual({ id: productId(b.id), name: 'Oat milk', ingredientId: 'i-oat' })
  })

  test('a picked product that is gone is skipped, like the server', () => {
    expect(commitPlan([line({ productId: 'p-gone' })], ctx()).count).toBe(0)
  })

  test('location: own, else the product kind, else frozen category, else the first', () => {
    const fries = product('p-fries', { categoryId: 'c-frozen' })
    const beans = product('p-beans', { defaultLocationKind: 'pantry' })
    const plan = commitPlan(
      [
        line({ productId: 'p-fries' }),
        line({ productId: 'p-beans' }),
        line({ productId: 'p-beans', locationId: 'l-fridge' }),
        line({ name: 'Eggs' }),
      ],
      ctx([fries, beans]),
    )
    expect(plan.entries.map((e) => e.locationId)).toEqual([
      'l-freezer',
      'l-pantry',
      'l-fridge',
      'l-fridge',
    ])
  })
})

describe('lineAmount', () => {
  test('count multiplies the quantity; no amount takes the product default, else 1 ea', () => {
    expect(lineAmount(line({ qty: '540', unit: 'ml', count: 2 }))).toEqual({
      amountKind: 'exact',
      quantity: '1080',
      unit: 'ml',
    })
    expect(lineAmount(line({}), product('p', { defaultQty: '2', defaultUnit: 'l' }))).toEqual({
      amountKind: 'exact',
      quantity: '2',
      unit: 'l',
    })
    expect(lineAmount(line({ count: 3 }))).toEqual({
      amountKind: 'exact',
      quantity: '3',
      unit: 'ea',
    })
    expect(lineAmount(line({ amountKind: 'level' }))).toEqual({
      amountKind: 'level',
      level: 'full',
    })
    expect(lineAmount(line({ amountKind: 'portions', qty: '4' }))).toEqual({
      amountKind: 'portions',
      portions: 4,
    })
  })
})

test('helpers: split suggestion and shelf-life wording', () => {
  expect(suggestedParts('2', 'kg')).toBe(4)
  expect(suggestedParts('750', 'g')).toBe(2)
  expect(suggestedParts('1', 'l')).toBe(2)
  expect(keepsLabel(2)).toBe('use within 2 days')
  expect(keepsLabel(120)).toBe('good for 4 months')
})

describe('reducers', () => {
  const db = new StockpotDB('capture-test')
  beforeEach(async () => {
    await db.open()
    await db.meta.put({ key: 'sync.household', value: HH })
    await db.location.bulkPut([fridge, freezer, pantry])
    await db.shopping_list.put({ ...base, id: 'list', name: 'Groceries', sort: 0 })
  })
  afterEach(() => db.delete())

  const create = async (lines: object[]) => {
    await dispatch('capture.create', { id: 'cap-1', kind: 'text', lines: lines as never }, db)
  }

  test('create, fix a line, commit with split and tick, then undo', async () => {
    await db.product.put(product('p-milk', { name: 'Milk' }))
    await db.shopping_item.put({
      ...base,
      id: 'si-milk',
      listId: 'list',
      productId: 'p-milk',
      text: 'Milk',
      qty: null,
      unit: null,
      categoryId: null,
      storeIds: [],
      note: null,
      sort: 0,
      checkedAt: null,
      checkedBy: null,
      stockItemId: null,
    })
    const beef = '0190a1b2-0000-7000-8000-00000000b001'
    const milk = '0190a1b2-0000-7000-8000-00000000b002'
    const chips = '0190a1b2-0000-7000-8000-00000000b003'
    await create([
      { id: beef, raw: 'LN GRND BEEF 2KG', name: 'Ground beef', qty: '2', unit: 'kg' },
      { id: milk, raw: 'MILK', productId: 'p-milk', qty: '2', unit: 'l' },
      { id: chips, raw: 'SC CHIPS ??' },
    ])
    expect((await db.capture.get('cap-1'))?.summary).toMatchObject({
      lines: 3,
      needs_you: 1,
      matched: 1,
    })
    expect((await db.capture_line.get(chips))?.state).toBe('needs_you')

    await dispatch(
      'capture.line.update',
      { id: beef, split: { parts: 4, locationId: 'l-freezer' } },
      db,
    )
    await dispatch(
      'capture.commit',
      { id: 'cap-1', lines: [beef, milk, chips], tickList: true },
      db,
    )

    const parts = await db.stock_item.where('productId').equals(productId(beef)).toArray()
    expect(parts.map((p) => [p.quantity, p.locationId]).sort()).toEqual(
      Array(4).fill(['0.5', 'l-freezer']),
    )
    expect(await db.stock_item.get(itemId(beef))).toBeUndefined() // the pack is shared out
    const beefLine = await db.capture_line.get(beef)
    expect(beefLine?.state).toBe('added')
    expect(beefLine?.stockItemIds).toHaveLength(4)
    expect((await db.shopping_item.get('si-milk'))?.stockItemId).toBe(itemId(milk))
    expect((await db.capture.get('cap-1'))?.status).toBe('committed')
    expect((await db.capture_line.get(chips))?.state).toBe('needs_you')

    // A replay after a pull changes nothing.
    await dispatch('capture.commit', { id: 'cap-1', lines: [beef, milk], tickList: true }, db)
    expect(await db.stock_item.count()).toBe(5)

    // Someone used the milk: undo keeps it.
    const milkItem = await db.stock_item.get(itemId(milk))
    await dispatch(
      'inventory.stock.consume',
      { id: itemId(milk), eventId: 'ev-used', quantity: '1' },
      db,
    )
    expect(milkItem).toBeDefined()
    await dispatch('capture.undo', { id: 'cap-1' }, db)
    expect(await db.stock_item.count()).toBe(1)
    expect((await db.capture.get('cap-1'))?.summary.kept).toEqual([itemId(milk)])
    expect((await db.shopping_item.get('si-milk'))?.checkedAt).not.toBeNull()
  })

  test('cancel and line.add', async () => {
    const a = '0190a1b2-0000-7000-8000-00000000c001'
    await create([{ id: a, raw: 'eggs', name: 'Eggs' }])
    await dispatch('capture.line.add', { id: 'l-2', captureId: 'cap-1', raw: 'MISSED' }, db)
    const added = await db.capture_line.get('l-2')
    expect(added?.n).toBe(2)
    expect(added?.state).toBe('needs_you')
    await dispatch('capture.cancel', { id: 'cap-1' }, db)
    expect((await db.capture.get('cap-1'))?.status).toBe('cancelled')
  })

  test('delete drops a pending capture and its lines, never a committed one', async () => {
    const a = '0190a1b2-0000-7000-8000-00000000d001'
    await create([{ id: a, raw: 'eggs', name: 'Eggs' }])
    await dispatch('capture.delete', { id: 'cap-1' }, db)
    expect(await db.capture.get('cap-1')).toBeUndefined()
    expect(await db.capture_line.get(a)).toBeUndefined()

    await create([{ id: a, raw: 'eggs', name: 'Eggs' }])
    const c = await db.capture.get('cap-1')
    if (!c) throw new Error('no capture')
    await db.capture.put({ ...c, status: 'committed', summary: { added: 1 } })
    await dispatch('capture.delete', { id: 'cap-1' }, db)
    expect(await db.capture.get('cap-1')).toBeDefined()
  })
})
