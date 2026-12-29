import 'fake-indexeddb/auto'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type {
  Category,
  Ingredient,
  Location,
  Product,
  ProductStat,
  ShoppingList,
  Store,
} from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'
import { ProductPicker } from '../catalog/ProductPicker'

beforeEach(() => {
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline')
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

const base = {
  householdId: 'h',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  rev: 1,
}
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString()

async function seed() {
  const cat: Category = {
    ...base,
    id: 'cat-fruit',
    householdId: null,
    slug: 'produce-fruit',
    name: 'Fruit',
    icon: null,
    sort: 1,
  }
  const dairy: Category = {
    ...base,
    id: 'cat-dairy',
    householdId: null,
    slug: 'dairy-eggs',
    name: 'Dairy & eggs',
    icon: null,
    sort: 2,
  }
  const costco: Store = { ...base, id: 'store-costco', name: 'Costco', sort: 1, color: null }
  const fridge: Location = { ...base, id: 'loc-fridge', name: 'Fridge', kind: 'fridge', sort: 1 }
  const list: ShoppingList = { ...base, id: 'list-1', name: 'Groceries', sort: 0 }
  const product = (id: string, name: string, extra: Partial<Product> = {}): Product => ({
    ...base,
    id,
    name,
    brand: null,
    ingredientId: null,
    extraIngredientIds: [],
    categoryId: 'cat-fruit',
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
  const stat = (
    productId: string,
    storeId: string | null,
    extra: Partial<ProductStat> = {},
  ): ProductStat => ({
    ...base,
    id: `${productId}-${storeId}`,
    productId,
    storeId,
    timesBought: 5,
    lastBoughtAt: daysAgo(20),
    typicalQty: '2',
    typicalUnit: 'lb',
    medianIntervalDays: 10,
    lastQty: '2',
    ...extra,
  })
  await db.category.bulkPut([cat, dairy])
  await db.store.put(costco)
  await db.location.put(fridge)
  await db.shopping_list.put(list)
  await db.product.bulkPut([
    product('p-mand', 'Mandarins', { brand: 'Kirkland', defaultStoreId: 'store-costco' }),
    product('p-milk', 'Milk', { categoryId: 'cat-dairy' }),
  ])
  // Mandarins are bought at Costco about every 10 days, last 20 days ago: overdue.
  await db.product_stat.bulkPut([stat('p-mand', 'store-costco'), stat('p-mand', null)])
}

test('typing a typo and pressing Enter fills the whole item from history', async () => {
  await seed()
  const onPick = vi.fn()
  const user = userEvent.setup()
  render(<ProductPicker context="shopping" onPick={onPick} />)
  await user.type(screen.getByLabelText('Item name'), 'manderins{Enter}')
  expect(onPick).toHaveBeenCalledWith({
    productId: 'p-mand',
    name: 'Mandarins',
    brand: 'Kirkland',
    storeIds: ['store-costco'],
    categoryId: 'cat-fruit',
    qty: '2',
    unit: 'lb',
  })
})

test('the ghost completion is accepted with Tab or a tap', async () => {
  await seed()
  const onPick = vi.fn()
  const user = userEvent.setup()
  render(<ProductPicker context="shopping" onPick={onPick} />)
  const input = screen.getByLabelText('Item name')
  await user.type(input, 'mand')
  expect(await screen.findByRole('button', { name: 'Accept completion' })).toHaveTextContent(
    'arins',
  )
  await user.keyboard('{Tab}')
  expect(onPick).toHaveBeenCalledTimes(1)
  expect(onPick.mock.calls[0]?.[0]).toMatchObject({
    productId: 'p-mand',
    storeIds: ['store-costco'],
  })

  await user.type(input, 'mand')
  await user.click(await screen.findByRole('button', { name: 'Accept completion' }))
  expect(onPick).toHaveBeenCalledTimes(2)
})

test('unmatched text is added as typed, with a leading quantity', async () => {
  await seed()
  const onPick = vi.fn()
  const user = userEvent.setup()
  render(<ProductPicker context="shopping" onPick={onPick} />)
  await user.type(screen.getByLabelText('Item name'), '3 dragon fruit{Enter}')
  expect(onPick).toHaveBeenCalledWith({
    name: 'dragon fruit',
    asTyped: true,
    storeIds: [],
    qty: '3',
    qtyTyped: true,
  })
})

test('an empty list offers the usual ones: an overdue item goes on with its usual store and quantity with its usual store and quantity, then disappear', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await seed()
  const chip = await screen.findByRole('button', { name: 'Mandarins' })
  expect(
    within(screen.getByRole('region', { name: 'Nothing on the list' })).getByRole('button', {
      name: 'Mandarins',
    }),
  ).toBe(chip)
  await user.click(chip)
  await waitFor(async () =>
    expect((await db.outbox.toArray()).map((r) => r.type)).toEqual(['shopping.item.add']),
  )
  const sent = (await db.outbox.toArray())[0]?.payload
  expect(sent).toMatchObject({
    listId: 'list-1',
    productId: 'p-mand',
    qty: '2',
    unit: 'lb',
    storeIds: ['store-costco'],
    origin: 'staple',
  })
  expect(await screen.findByText('Mandarins · Kirkland')).toBeInTheDocument()
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Nothing on the list' })).not.toBeInTheDocument(),
  )
})

test('a tick puts the item straight into the kitchen, and Undo takes it back', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await seed()
  await user.type(await screen.findByLabelText('Item name'), 'milk{Enter}')
  await user.click(await screen.findByRole('checkbox', { name: 'Check Milk' }))
  await waitFor(async () =>
    expect((await db.outbox.toArray()).map((r) => r.type)).toEqual([
      'shopping.item.add',
      'shopping.item.check',
      'shopping.item.delete',
    ]),
  )
  await waitFor(() => expect(screen.queryByRole('checkbox')).not.toBeInTheDocument())
  // Offline, the stock item exists locally at once, so nothing vanishes before the next sync.
  const stock = await db.stock_item.toArray()
  expect(stock).toHaveLength(1)
  expect(stock[0]).toMatchObject({
    productId: 'p-milk',
    locationId: 'loc-fridge',
    source: 'shopping',
  })
  expect(screen.getByText('Milk put away in Fridge')).toBeInTheDocument()
  // The toast region takes clicks one render after its first toast appears.
  const undo = screen.getByRole('button', { name: 'Undo' })
  await waitFor(() =>
    expect(undo.closest('[role="region"]')).not.toHaveStyle({ pointerEvents: 'none' }),
  )
  await user.click(undo)
  expect(await screen.findByRole('checkbox', { name: 'Check Milk' })).not.toBeChecked()
  expect(await db.stock_item.count()).toBe(0)
})

test('a typed-in item gets a product when added, offline too', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await seed()
  await db.location.put({ ...base, id: 'loc-pantry', name: 'Pantry', kind: 'pantry', sort: 3 })
  await user.type(await screen.findByLabelText('Item name'), 'Quince{Enter}')
  await user.click(await screen.findByRole('checkbox', { name: 'Check Quince' }))
  // Nothing says where quince goes, so it asks before putting it away.
  const ask = await screen.findByRole('dialog', { name: 'Where does Quince go?' })
  await user.click(within(ask).getByRole('button', { name: 'Add to inventory' }))
  await waitFor(async () => expect(await db.stock_item.count()).toBe(1))
  const add = (await db.outbox.toArray())[0]?.payload as { productId: string }
  // The add proposes the product id; the server creates it under that id.
  expect(add.productId).toBeTruthy()
  expect(await db.product.get(add.productId)).toMatchObject({ name: 'Quince', rev: 0 })
  expect((await db.stock_item.toArray())[0]?.productId).toBe(add.productId)
})

test('typed text picks the product it names, ignoring case and plurals', async () => {
  const { productNamed } = await import('./items')
  await seed()
  const products = await db.product.toArray()
  expect(productNamed(products, 'MILK')?.id).toBe('p-milk')
  expect(productNamed(products, 'milks')?.id).toBe('p-milk')
  // A branded product needs the exact name.
  expect(productNamed(products, 'mandarin')).toBeUndefined()
  expect(productNamed(products, 'mandarins')?.id).toBe('p-mand')
  // Chosen as a new item: only the very same name counts.
  expect(productNamed(products, 'MILK', true)?.id).toBe('p-milk')
  expect(productNamed(products, 'milks', true)).toBeUndefined()
})

const ingredient = (id: string, name: string, extra: Partial<Ingredient> = {}): Ingredient => ({
  ...base,
  id,
  householdId: null,
  slug: id,
  name,
  plural: null,
  parentId: null,
  categoryId: 'cat-dairy',
  icon: null,
  aliases: [],
  shelfLife: {},
  defaultUnit: null,
  source: 'seed',
  ...extra,
})

async function openList() {
  renderApp('/')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await seed()
}

const sent = async (type: string) =>
  (await db.outbox.toArray()).filter((r) => r.type === type).map((r) => r.payload)

test('a picked suggestion keeps its own name, shows the match and its icon', async () => {
  const user = userEvent.setup()
  await openList()
  await db.ingredient.bulkPut([
    ingredient('cheese', 'Cheese', { icon: 'cheese-wedge' }),
    ingredient('cream-cheese', 'Cream cheese', { parentId: 'cheese', aliases: ['philadelphia'] }),
  ])
  await user.type(await screen.findByLabelText('Item name'), 'philadelphia cheese{Enter}')
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(1))
  const [add] = (await sent('shopping.item.add')) as { productId: string; text: string }[]
  // Not "Philadelphia cheese": what was typed never becomes a learned name for the pick.
  expect(add).toMatchObject({ text: 'Cream cheese', ingredientId: 'cream-cheese' })
  expect(await db.product.get(add?.productId ?? '')).toMatchObject({
    name: 'Cream cheese',
    ingredientId: 'cream-cheese',
    matchSource: 'user',
  })
  const row = (await screen.findByRole('button', { name: /Cream cheese/ })) as HTMLElement
  // Not the dairy category's milk glass: the ingredient's parent icon.
  expect(row.querySelector('svg[data-icon]')?.getAttribute('data-icon')).toBe('cheese-wedge')
})

async function seedBasmati(onList: boolean) {
  await db.ingredient.put(ingredient('rice', 'Rice', { categoryId: 'cat-fruit' }))
  await db.product.put({
    ...((await db.product.get('p-milk')) as Product),
    id: 'p-basmati',
    name: 'Basmati',
    ingredientId: 'rice',
  })
  if (!onList) return
  await db.shopping_item.put({
    ...base,
    id: 'item-basmati',
    listId: 'list-1',
    productId: 'p-basmati',
    text: 'Basmati',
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
}

test('picking an ingredient adds it by its name, not as another product matched to it', async () => {
  const user = userEvent.setup()
  await openList()
  await seedBasmati(false)
  await user.type(await screen.findByLabelText('Item name'), 'rice')
  await user.click(await screen.findByRole('button', { name: /^Rice/ }))
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(1))
  const [add] = (await sent('shopping.item.add')) as { productId: string }[]
  expect(add).toMatchObject({ text: 'Rice', ingredientId: 'rice' })
  expect(add?.productId).not.toBe('p-basmati')
})

test('the same ingredient already on the list asks first, and Add anyway adds it', async () => {
  const user = userEvent.setup()
  await openList()
  await seedBasmati(true)
  await user.type(await screen.findByLabelText('Item name'), 'rice')
  await user.click(await screen.findByRole('button', { name: /^Rice/ }))
  expect(await screen.findByText('Basmati is already on the list for Rice')).toBeInTheDocument()
  expect(await sent('shopping.item.add')).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Add anyway' }))
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(1))
  expect((await sent('shopping.item.add'))[0]).toMatchObject({ text: 'Rice', ingredientId: 'rice' })
})

test('a partial word picks the suggestion by its name', async () => {
  const user = userEvent.setup()
  await openList()
  await db.ingredient.put(ingredient('toothpaste', 'Toothpaste', { aliases: ['tooth paste'] }))
  await user.type(await screen.findByLabelText('Item name'), 'tooth')
  await user.click(await screen.findByRole('button', { name: /^Toothpaste/ }))
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(1))
  expect((await sent('shopping.item.add'))[0]).toMatchObject({
    text: 'Toothpaste',
    ingredientId: 'toothpaste',
  })
})

test('the List’s paste button opens the + sheet’s paste mode; matches keep their own names', async () => {
  const user = userEvent.setup()
  await openList()
  await db.ingredient.put(ingredient('toothpaste', 'Toothpaste', { aliases: ['tooth paste'] }))
  await user.click(await screen.findByRole('button', { name: 'Paste a list' }))
  const sheet = await screen.findByRole('dialog', { name: 'Paste a list' })
  await user.type(within(sheet).getByRole('textbox'), 'tooth{Enter}2 mand, dragon fruit, toothpast')
  expect(screen.queryByRole('list', { name: 'Suggestions' })).not.toBeInTheDocument()
  await user.click(within(sheet).getByRole('button', { name: 'Review 4 items' }))
  const items = within(sheet).getByRole('list', { name: 'Items to add' })
  expect(
    within(items)
      .getAllByRole('listitem')
      .map((li) => li.textContent),
  ).toEqual([
    expect.stringMatching(/^Tooth.*Toothpaste/),
    expect.stringMatching(/^Mand.*Mandarins/),
    expect.stringMatching(/^Dragon fruitNew item/),
    expect.stringMatching(/^Toothpast.*Toothpaste/),
  ])
  // Add the first one as typed.
  await user.click(within(items).getByRole('button', { name: /^Add Tooth as a new item/ }))
  await user.click(within(sheet).getByRole('button', { name: 'Add 4 to List' }))
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(4))
  const adds = (await sent('shopping.item.add')) as { text: string; qty?: string }[]
  expect(adds).toMatchObject([
    { text: 'Tooth' },
    { text: 'Mandarins', qty: '2' },
    { text: 'Dragon fruit' },
    { text: 'Toothpaste', ingredientId: 'toothpaste' },
  ])
  expect(adds[0]).not.toHaveProperty('ingredientId')
})

test('an unsure LLM match asks, and Yes makes it the user match', async () => {
  const user = userEvent.setup()
  await openList()
  await db.ingredient.put(ingredient('cream-cheese', 'Cream cheese'))
  await db.product.update('p-milk', {
    name: 'Philly spread',
    ingredientId: 'cream-cheese',
    matchSource: 'llm',
    matchConfidence: 0.6,
  })
  await user.type(await screen.findByLabelText('Item name'), 'philly spread{Enter}')
  expect(await screen.findByText(/Is this/)).toHaveTextContent('Is this Cream cheese?')
  await user.click(screen.getByRole('button', { name: 'Yes' }))
  await waitFor(async () =>
    expect(await sent('catalog.product.set_ingredient')).toEqual([
      { id: 'p-milk', ingredientId: 'cream-cheese', extraIngredientIds: [] },
    ]),
  )
  await waitFor(() => expect(screen.queryByText(/Is this/)).not.toBeInTheDocument())
})

test('an item that never got a match says so instead of matching forever', async () => {
  const user = userEvent.setup()
  await openList()
  await db.product.update('p-milk', {
    name: 'Pigs in a blanket',
    ingredientId: null,
    matchSource: 'none',
    matchConfidence: null,
    enrichState: 'pending',
  })
  await user.type(await screen.findByLabelText('Item name'), 'pigs in a blanket{Enter}')
  const row = await screen.findByRole('button', { name: /Pigs in a blanket/ })
  expect(row).not.toHaveTextContent('Matching')
  await user.click(row)
  expect(await screen.findByText('No match')).toBeInTheDocument()
  expect(screen.getByText(/Recipes will look for “Pigs in a blanket” by name/)).toBeInTheDocument()
})

test('a confident match asks nothing', async () => {
  const user = userEvent.setup()
  await openList()
  await db.ingredient.put(ingredient('cream-cheese', 'Cream cheese'))
  await db.product.update('p-milk', {
    name: 'Philly spread',
    ingredientId: 'cream-cheese',
    matchSource: 'llm',
    matchConfidence: 0.95,
  })
  await user.type(await screen.findByLabelText('Item name'), 'philly spread{Enter}')
  expect(await screen.findByRole('button', { name: /Philly spread/ })).toHaveTextContent(
    'Cream cheese',
  )
  expect(screen.queryByText(/Is this/)).not.toBeInTheDocument()
})

test('a known item fills its last hand-picked unit, and a typed unit becomes the default', async () => {
  const user = userEvent.setup()
  await openList()
  // Usually bought by the lb, but last set by hand to a bag of 1.
  await db.product.update('p-mand', { defaultUnit: 'bag', defaultQty: '1' })
  await user.type(await screen.findByLabelText('Item name'), 'mandarins{Enter}')
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(1))
  expect((await sent('shopping.item.add'))[0]).toMatchObject({ qty: '1', unit: 'bag' })

  await user.type(screen.getByLabelText('Item name'), '2 l milk{Enter}')
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(2))
  expect((await sent('shopping.item.add'))[1]).toMatchObject({
    productId: 'p-milk',
    qty: '2',
    unit: 'l',
    rememberAmount: true,
  })
  expect(await db.product.get('p-milk')).toMatchObject({ defaultUnit: 'l', defaultQty: '2' })
  // A new item's typed unit is remembered too.
  await user.type(screen.getByLabelText('Item name'), '3 kg quince{Enter}')
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(3))
  expect((await sent('shopping.item.add'))[2]).toMatchObject({ unit: 'kg', rememberAmount: true })
})

test('the item sheet adds a store inline and remembers store and unit for next time', async () => {
  const user = userEvent.setup()
  await openList()
  await user.type(await screen.findByLabelText('Item name'), 'milk{Enter}')
  await user.click(await screen.findByRole('button', { name: /^Milk/ }))
  await user.click(await screen.findByRole('button', { name: 'New store' }))
  await user.type(screen.getByLabelText('Store name'), 'No Frills{Enter}')
  expect(await screen.findByRole('button', { name: 'No Frills', pressed: true })).toBeVisible()
  await user.selectOptions(screen.getByLabelText('Unit'), 'l')
  await user.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(async () => expect(await sent('catalog.product.update')).toHaveLength(1))
  const [store] = (await sent('catalog.store.create')) as { id: string; name: string }[]
  expect(store?.name).toBe('No Frills')
  expect((await sent('shopping.item.update'))[0]).toMatchObject({
    unit: 'l',
    storeIds: [store?.id],
  })
  expect((await sent('catalog.product.update'))[0]).toEqual({
    id: 'p-milk',
    defaultUnit: 'l',
    defaultQty: null,
    defaultStoreId: store?.id,
  })
})

test('an item is added in the unit it is bought in, and packages show as multiples', async () => {
  const user = userEvent.setup()
  await openList()
  await db.ingredient.bulkPut([
    ingredient('spice', 'Spice', { defaultUnit: 'jar' }),
    ingredient('salt', 'Salt', { parentId: 'spice', defaultUnit: 'bag' }),
    ingredient('sumac', 'Sumac', { parentId: 'spice' }),
  ])
  await user.type(await screen.findByLabelText('Item name'), 'salt{Enter}')
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(1))
  expect((await sent('shopping.item.add'))[0]).toMatchObject({ qty: '1', unit: 'bag' })
  // No unit of its own: the parent's.
  await user.type(screen.getByLabelText('Item name'), '3 sumac{Enter}')
  await waitFor(async () => expect(await sent('shopping.item.add')).toHaveLength(2))
  expect((await sent('shopping.item.add'))[1]).toMatchObject({ qty: '3', unit: 'jar' })

  await waitFor(() =>
    expect(screen.getAllByTestId('amount').map((a) => a.textContent)).toEqual(
      expect.arrayContaining(['bag', '3×jar']),
    ),
  )
})

/** Drag a row's content horizontally by dx pixels with pointer events. */
const swipe = (el: HTMLElement, dx: number) => {
  const target = el.closest('[data-swipe-offset]') as HTMLElement
  fireEvent.pointerDown(target, { pointerId: 1, clientX: 200, clientY: 10, button: 0 })
  for (let i = 1; i <= 4; i++)
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 200 + (dx * i) / 4, clientY: 10 })
  fireEvent.pointerUp(target, { pointerId: 1, clientX: 200 + dx, clientY: 10 })
}

test('swiping right puts an item in the cart; left offers one more and remove', async () => {
  const user = userEvent.setup()
  await openList()
  await user.type(await screen.findByLabelText('Item name'), 'milk{Enter}')
  const row = await screen.findByRole('button', { name: /^Milk/ })

  swipe(row, -100)
  await user.click(await screen.findByRole('button', { name: 'One more' }))
  await waitFor(async () => expect(await sent('shopping.item.update')).toHaveLength(1))
  expect((await sent('shopping.item.update'))[0]).toMatchObject({ qty: '2' })

  swipe(row, 150)
  await waitFor(async () => expect(await sent('shopping.item.check')).toHaveLength(1))
  // The drag did not open the item sheet.
  expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument()
})

test('a weighed item offers only remove when swiped left', async () => {
  const user = userEvent.setup()
  await openList()
  await user.type(await screen.findByLabelText('Item name'), '750 g ground beef{Enter}')
  const row = await screen.findByRole('button', { name: /^ground beef/i })
  swipe(row, -100)
  expect(await screen.findByRole('button', { name: 'Remove' })).toBeVisible()
  expect(screen.queryByRole('button', { name: 'One more' })).not.toBeInTheDocument()
})

test('with a store filter on, added items go to that store unless one is typed', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await seed()
  await db.store.put({ ...base, id: 'store-wm', name: 'Walmart', sort: 2, color: null })
  const filter = await screen.findByRole('group', { name: 'Store filter' })
  await user.click(await within(filter).findByRole('button', { name: /Walmart/ }))
  const input = screen.getByLabelText('Item name')
  // A new item, and one usually bought at Costco: both go to Walmart.
  await user.type(input, 'Quince{Enter}')
  await user.type(input, 'manderins{Enter}')
  await user.type(input, 'Figs costco{Enter}')
  await waitFor(async () => expect(await db.outbox.count()).toBe(3))
  const sent = (await db.outbox.toArray()).map((r) => r.payload as { storeIds?: string[] })
  expect(sent.map((p) => p.storeIds)).toEqual([['store-wm'], ['store-wm'], ['store-costco']])
})

test('put-away starts where things usually go, and detergent has no expiry', async () => {
  const user = userEvent.setup()
  renderApp('/')
  await waitFor(async () =>
    expect((await db.meta.get('sync.household'))?.value).toBe(adminMe.activeHouseholdId),
  )
  await seed()
  const pantry: Location = { ...base, id: 'loc-pantry', name: 'Pantry', kind: 'pantry', sort: 3 }
  const household: Category = {
    ...base,
    id: 'cat-household',
    householdId: null,
    slug: 'household',
    name: 'Household',
    icon: null,
    sort: 9,
    defaultLocationKind: 'other',
  }
  await db.location.put(pantry)
  await db.category.put(household)
  // برنج is only linked to rice; rice says pantry.
  await db.ingredient.put(
    ingredient('i-rice', 'Rice', { categoryId: null, defaultLocationKind: 'pantry' }),
  )
  await db.meta.put({
    key: 'foodRules',
    value: [{ subjectKind: 'category', subjectId: 'cat-household', shelfLife: { no_expiry: 1 } }],
  })
  const p = (id: string, name: string, extra: Partial<Product>) =>
    db.product.put({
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
      matchSource: 'rule',
      matchConfidence: 1,
      enrichState: 'done',
      enrichAttempts: 0,
      offCode: null,
      note: null,
      ...extra,
    })
  await p('p-rice', 'برنج', { ingredientId: 'i-rice' })
  await p('p-tide', 'Tide', { categoryId: 'cat-household' })
  // Already in the cart (ticked while shopping), waiting to be put away.
  for (const name of ['برنج', 'Tide']) {
    await user.type(await screen.findByLabelText('Item name'), `${name}{Enter}`)
    await screen.findByRole('checkbox', { name: `Check ${name}` })
  }
  await db.shopping_item.toCollection().modify({ checkedAt: base.createdAt })
  await user.click(await screen.findByRole('button', { name: 'Put away 2' }))
  // No "other" spot in this household: household goods fall back to the pantry.
  await waitFor(() =>
    expect(screen.getByRole('combobox', { name: 'Location for برنج' })).toHaveValue('loc-pantry'),
  )
  expect(screen.getByRole('combobox', { name: 'Location for Tide' })).toHaveValue('loc-pantry')
  await waitFor(() =>
    expect(screen.getByRole('switch', { name: "Tide doesn't expire" })).toBeChecked(),
  )
  expect(screen.getByRole('switch', { name: "برنج doesn't expire" })).not.toBeChecked()
  await user.click(await screen.findByRole('button', { name: 'Add to inventory' }))
  await waitFor(async () => expect(await db.stock_item.count()).toBe(2))
  const checks = (await db.outbox.toArray())
    .filter((r) => r.type === 'shopping.item.check')
    .map(
      (r) => (r.payload as { inventory?: { expiryKind?: string; locationId?: string } }).inventory,
    )
    .filter(Boolean)
  expect(checks).toEqual([
    expect.not.objectContaining({ expiryKind: 'none' }),
    expect.objectContaining({ expiryKind: 'none', locationId: 'loc-pantry' }),
  ])
  const tide = (await db.stock_item.toArray()).find((s) => s.productId === 'p-tide')
  expect(tide).toMatchObject({ expiresOn: null, expiryKind: 'none' })
})
