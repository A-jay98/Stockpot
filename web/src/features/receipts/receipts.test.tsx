import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import type {
  Capture,
  CaptureLine,
  Location,
  Product,
  ProductStat,
  ShoppingItem,
  StockEvent,
  StockItem,
} from '../../offline/replica'
import { adminMe, renderApp } from '../../test-utils'
import { itemId, reopenedId } from '../capture/ids'
import type { Row } from '../shopping/items'
import {
  amountText,
  boughtText,
  lastBought,
  money,
  purchases,
  type ReviewWorld,
  reviewRows,
  saveLines,
  saveText,
} from './logic'
import { ReceiptReview } from './ReceiptReview'

const T = '2026-12-12T17:00:00Z'
const base = { householdId: 'h', createdAt: T, updatedAt: T, rev: 1 }
const line = (id: string, n: number, extra: Partial<CaptureLine> = {}): CaptureLine => ({
  ...base,
  id,
  captureId: 'c1',
  n,
  raw: id.toUpperCase(),
  name: null,
  qty: null,
  unit: null,
  count: 1,
  priceCents: null,
  kind: 'food',
  productId: null,
  ingredientId: null,
  matchSource: 'rule',
  matchConfidence: 1,
  locationId: null,
  expiresOn: null,
  expiryKind: null,
  amountKind: 'exact',
  level: null,
  split: null,
  state: 'proposed',
  stockItemIds: [],
  shoppingItemId: null,
  barcode: null,
  ...extra,
})
const product = (id: string, name: string, extra: Partial<Product> = {}): Product => ({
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
const stock = (id: string, productId: string, quantity: string, unit: string): StockItem => ({
  ...base,
  id,
  productId,
  locationId: 'fridge',
  amountKind: 'exact',
  quantity,
  unit,
  portions: null,
  level: null,
  low: false,
  expiresOn: null,
  expiryKind: null,
  openedOn: null,
  thawedOn: null,
  frozenOn: null,
  source: 'shopping',
  parentItemId: null,
  note: null,
})
const item = (id: string, extra: Partial<ShoppingItem> = {}): ShoppingItem => ({
  ...base,
  id,
  listId: 'list-1',
  productId: null,
  text: id,
  qty: null,
  unit: null,
  categoryId: null,
  storeIds: [],
  note: null,
  sort: 10,
  checkedAt: null,
  checkedBy: null,
  stockItemId: null,
  ...extra,
})
const capture = (id: string, extra: Partial<Capture> = {}): Capture => ({
  ...base,
  id,
  kind: 'receipt',
  status: 'review',
  blobRefs: [],
  inputText: null,
  storeId: null,
  storeText: 'NO FRILLS',
  purchasedAt: T,
  summary: {},
  error: null,
  attempts: 1,
  createdBy: null,
  committedAt: null,
  committedBy: null,
  undoneAt: null,
  ...extra,
})

const milk = product('p-milk', 'Milk')
const butter = product('p-butter', 'Butter', { ingredientId: 'ing-butter' })
const salted = product('p-salted', 'Salted butter', { ingredientId: 'ing-butter' })
const chips = product('p-chips', 'Chips')
const world = (extra: Partial<ReviewWorld> = {}): ReviewWorld => ({
  products: new Map([milk, butter, salted, chips].map((p) => [p.id, p])),
  open: [],
  stock: new Map(),
  cart: new Map(),
  ...extra,
})
const ticked = { shoppingItemId: 'i-milk', stockItemIds: ['s-milk'] }

describe('review model', () => {
  test('ticked, on the list, not on it, left out', () => {
    const rows = reviewRows(
      [
        line('milk', 1, { productId: 'p-milk', ...ticked }),
        line('salted', 2, { productId: 'p-salted' }), // the list says butter: same ingredient
        line('chips', 3, { productId: 'p-chips' }),
        line('bag', 4, { kind: 'not_food', state: 'skipped' }),
      ],
      world({ open: [{ id: 'i-butter', productId: 'p-butter', title: 'Butter' }] }),
    )
    expect(rows.map((r) => [r.line.id, r.kind, r.item?.id])).toEqual([
      ['milk', 'ticked', undefined],
      ['salted', 'open', 'i-butter'],
      ['chips', 'extra', undefined],
      ['bag', 'other', undefined],
    ])
  })

  test('two of a thing on two lines are one row; the same product in another size is not', () => {
    const rows = reviewRows(
      [
        line('a', 1, { productId: 'p-chips', priceCents: 300 }),
        line('b', 2, { productId: 'p-chips', priceCents: 300, count: 2 }),
        line('big', 3, { productId: 'p-chips', priceCents: 700, qty: '500', unit: 'g' }),
      ],
      world(),
    )
    expect(rows.map((r) => [r.line.id, r.count, r.cents])).toEqual([
      ['a', 3, 600],
      ['big', 1, 700],
    ])
    expect(saveLines(rows, {})).toEqual([
      { id: 'a', action: 'price' },
      { id: 'b', action: 'price' },
      { id: 'big', action: 'price' },
    ])
  })

  test('a discount is on its item, not a row; one without an item is left out', () => {
    const off = (id: string, n: number, cents: number) =>
      line(id, n, { kind: 'not_food', state: 'skipped', priceCents: -cents })
    const two = { productId: 'p-chips', priceCents: 300 }
    const rows = reviewRows(
      [
        off('stray', 1, 50),
        line('a', 2, two),
        off('a-off', 3, 100),
        line('b', 4, two),
        off('b-off', 5, 100),
        line('milk', 6, { productId: 'p-milk', priceCents: 549 }),
      ],
      world(),
    )
    expect(rows.map((r) => [r.line.id, r.kind, r.cents, r.off])).toEqual([
      ['stray', 'other', -50, 0],
      ['a', 'extra', 400, 200],
      ['milk', 'extra', 549, 0],
    ])
  })

  test('the receipt’s amount is offered only where it differs and nothing happened since', () => {
    const l = line('milk', 1, { productId: 'p-milk', qty: '2', unit: 'l', ...ticked })
    const have = (q: string, u: string, changed = false) =>
      reviewRows(
        [l],
        world({ stock: new Map([['s-milk', { ...stock('s-milk', 'p-milk', q, u), changed }]]) }),
      )[0]
    expect(have('1', 'ea')?.receipt).toEqual({ qty: '2', unit: 'l' })
    expect(have('2.0', 'l')?.receipt).toBeUndefined()
    expect(have('1', 'ea', true)?.receipt).toBeUndefined()
    // No size printed: only a different number of pieces.
    const pieces = { ...l, qty: null, unit: null, count: 3 }
    const rows = (q: string, u: string) =>
      reviewRows([pieces], world({ cart: new Map([['i-milk', { qty: q, unit: u }]]) }))[0]?.receipt
    expect(rows('1', 'ea')).toEqual({ qty: '3', unit: 'ea' })
    expect(rows('3', 'ea')).toBeUndefined()
    expect(rows('2', 'l')).toBeUndefined()
  })

  test('nothing but list matches changes anything by default, and picks go out as picked', () => {
    const rows = reviewRows(
      [
        line('milk', 1, { productId: 'p-milk', qty: '2', unit: 'l', priceCents: 549, ...ticked }),
        line('butter', 2, { productId: 'p-butter', count: 2, priceCents: 1198 }),
        line('chips', 3, { productId: 'p-chips', qty: '1.2', unit: 'kg', priceCents: 900 }),
        line('mystery', 4, { state: 'needs_you', priceCents: 100 }),
      ],
      world({
        open: [{ id: 'i-butter', productId: 'p-butter', title: 'Butter' }],
        stock: new Map([['s-milk', { ...stock('s-milk', 'p-milk', '1', 'ea'), changed: false }]]),
      }),
    )
    expect(saveLines(rows, {})).toEqual([
      { id: 'milk', action: 'price' },
      { id: 'butter', action: 'tick', shoppingItemId: 'i-butter', count: 2 },
      { id: 'chips', action: 'price' },
      { id: 'mystery', action: 'price' },
    ])
    expect(saveText(rows, {})).toBe('Saves 4 prices · crosses off 1')
    const picks = {
      milk: { useReceipt: true },
      butter: { count: 1 },
      chips: { on: true, qty: '0.6' },
      mystery: { on: true }, // has no name: it can't be added
    }
    expect(saveLines(rows, picks)).toEqual([
      { id: 'milk', action: 'amount', stockItemId: 's-milk', qty: '2', unit: 'l' },
      { id: 'butter', action: 'tick', shoppingItemId: 'i-butter', count: 1 },
      { id: 'chips', action: 'add', qty: '0.6', unit: 'kg' },
      { id: 'mystery', action: 'price' },
    ])
    expect(saveText(rows, picks)).toBe(
      'Saves 4 prices · crosses off 1 · adds 1 to Kitchen · changes 1 amount',
    )
    expect(saveLines(rows, { butter: { on: false } })[1]).toEqual({ id: 'butter', action: 'price' })
  })

  test('texts', () => {
    expect([money(162), money(-100)]).toEqual(['$1.62', '-$1.00'])
    expect([amountText('2', 'ea'), amountText('2.50', 'kg'), amountText(null, 'kg')]).toEqual([
      '× 2',
      '2.5 kg',
      '',
    ])
    const l = (qty: string | null, unit: string | null, count: number) =>
      boughtText({ qty, unit, count })
    expect([l('454', 'g', 2), l('1.2', 'kg', 1), l(null, null, 3), l('1', 'ea', 1)]).toEqual([
      '2 × 454 g',
      '1.2 kg',
      '× 3',
      '',
    ])
  })
})

describe('purchases', () => {
  const caps = new Map(
    [
      capture('old', { status: 'committed', purchasedAt: '2026-11-01T17:00:00Z', storeId: 's1' }),
      capture('new', { status: 'committed', purchasedAt: T, storeId: 's2', undoneAt: T }),
      capture('open'),
    ].map((c) => [c.id, c]),
  )
  const l = (id: string, captureId: string, state: CaptureLine['state'], cents: number) =>
    line(id, 1, { captureId, state, priceCents: cents, productId: 'p-milk' })
  const list = purchases(
    ['p-milk'],
    [
      l('1', 'old', 'added', 500),
      l('2', 'new', 'recorded', 549),
      l('3', 'new', 'skipped', 1),
      l('4', 'open', 'proposed', 2),
      { ...l('5', 'new', 'recorded', 3), productId: 'p-chips' },
    ],
    caps,
  )
  const stat = (storeId: string | null, lastBoughtAt: string): ProductStat => ({
    ...base,
    id: `${storeId}`,
    productId: 'p-milk',
    storeId,
    timesBought: 2,
    lastBoughtAt,
    typicalQty: null,
    typicalUnit: null,
    medianIntervalDays: null,
    lastQty: null,
  })

  test('saved receipts only, newest first', () => {
    expect(list.map((p) => [p.line.id, p.cents])).toEqual([
      ['2', 549],
      ['1', 500],
    ])
  })

  test('last bought is the newest receipt, or a later tick', () => {
    expect(lastBought(list, [stat(null, '2026-12-12T18:30:00Z')])).toMatchObject({ cents: 549 })
    const later = '2026-12-20T18:00:00Z'
    expect(lastBought(list, [stat(null, later), stat('s1', later)])).toEqual({
      at: later,
      storeId: 's1',
      cents: null,
    })
    expect(lastBought([], [])).toBeNull()
  })
})

describe('screens', () => {
  // The stock it adds is named after the line.
  const butterLine = '0190a1b2-0000-7000-8000-00000000d001'
  const milkLine = '0190a1b2-0000-7000-8000-00000000d002'
  const chipsLine = '0190a1b2-0000-7000-8000-00000000d003'
  const fridge: Location = { ...base, id: 'fridge', name: 'Fridge', kind: 'fridge', sort: 1 }
  const sent = async () =>
    (await db.outbox.toArray())
      .filter((r) => r.type === 'capture.receipt.save')
      .map((r) => r.payload)

  beforeEach(async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    await db.meta.put({ key: 'sync.household', value: adminMe.activeHouseholdId })
    await db.location.put(fridge)
    await db.product.bulkPut([milk, butter, chips])
    await db.stock_item.put(stock('s-milk', 'p-milk', '1', 'ea'))
    await db.shopping_item.put(item('i-butter', { productId: 'p-butter' }))
    await db.capture.put(capture('c1'))
    await db.capture_line.bulkPut([
      line(milkLine, 1, { productId: 'p-milk', qty: '2', unit: 'l', priceCents: 549, ...ticked }),
      line(butterLine, 2, { productId: 'p-butter', count: 2, priceCents: 1198 }),
      line(chipsLine, 3, { productId: 'p-chips', priceCents: 399 }),
    ])
  })
  afterEach(async () => {
    vi.unstubAllGlobals()
    await Promise.all(db.tables.map((t) => t.clear()))
  })

  test('saving as offered leaves ticked and extra items alone and keeps their prices', async () => {
    const user = userEvent.setup()
    renderApp('/captures/c1')
    const mine = await screen.findByRole('region', { name: 'Already ticked' })
    expect(await within(mine).findByText('You have × 1')).toBeInTheDocument()
    expect(await screen.findByRole('region', { name: 'Not on your list' })).toHaveTextContent(
      'Chips',
    )
    const ask = await screen.findByRole('region', { name: 'Cross these off your list?' })
    // The receipt says two; one was for a friend.
    expect(within(ask).getByLabelText('Butter', { selector: 'output' })).toHaveTextContent('× 2')
    await user.click(within(ask).getByRole('button', { name: 'Less Butter' }))
    await user.click(screen.getByRole('button', { name: 'Save receipt' }))

    await waitFor(async () => expect(await sent()).toHaveLength(1))
    expect(await sent()).toEqual([
      {
        id: 'c1',
        lines: [
          { id: milkLine, action: 'price' },
          { id: butterLine, action: 'tick', shoppingItemId: 'i-butter', count: 1 },
          { id: chipsLine, action: 'price' },
        ],
      },
    ])
    // The optimistic replica: milk untouched, one butter in, no chips, the butter line still says 2.
    const items = await db.stock_item.toArray()
    expect(items.map((s) => [s.productId, s.quantity, s.unit]).sort()).toEqual([
      ['p-butter', '1', 'ea'],
      ['p-milk', '1', 'ea'],
    ])
    expect((await db.shopping_item.get('i-butter'))?.checkedAt).toBe(T)
    expect(await db.capture_line.get(butterLine)).toMatchObject({ state: 'added', count: 2 })
    expect(await db.capture_line.get(chipsLine)).toMatchObject({ state: 'recorded' })
    expect(await screen.findByText('1 line updated your Kitchen.')).toBeInTheDocument()

    await user.click(screen.getAllByRole('button', { name: 'Undo' })[0] as HTMLElement)
    await waitFor(async () =>
      expect((await db.stock_item.toArray()).map((s) => s.id)).toEqual(['s-milk']),
    )
    expect((await db.shopping_item.get('i-butter'))?.checkedAt).toBeNull()

    // Back in review with the same picks, and saving again puts it in once.
    expect(await screen.findByText('Receipt undone')).toBeInTheDocument()
    const again = await screen.findByRole('region', { name: 'Cross these off your list?' })
    expect(within(again).getByLabelText('Butter', { selector: 'output' })).toHaveTextContent('× 1')
    await user.click(screen.getByRole('button', { name: 'Save receipt' }))
    await waitFor(async () => expect(await sent()).toHaveLength(2))
    expect((await sent())[1]).toEqual({
      id: 'c1',
      lines: [
        { id: reopenedId(milkLine), action: 'price' },
        { id: reopenedId(butterLine), action: 'tick', shoppingItemId: 'i-butter', count: 1 },
        { id: reopenedId(chipsLine), action: 'price' },
      ],
    })
    expect(await db.stock_item.where('productId').equals('p-butter').count()).toBe(1)
  })

  test('undo from the list of receipts: what was used stays and isn’t added twice', async () => {
    const user = userEvent.setup()
    const added = itemId(butterLine)
    await db.capture.put(
      capture('c1', {
        status: 'committed',
        committedAt: new Date().toISOString(),
        summary: { lines: 3, added: 3 },
      }),
    )
    await db.stock_item.bulkPut([
      { ...stock(added, 'p-butter', '1', 'ea'), captureLineId: butterLine },
      { ...stock(itemId(chipsLine), 'p-chips', '1', 'ea'), captureLineId: chipsLine },
      stock('s-milk', 'p-milk', '2', 'l'), // was × 1 before the receipt
    ])
    const event = (id: string, stockItemId: string, extra: object) =>
      ({ ...base, id, stockItemId, delta: null, unit: null, reason: null, ...extra }) as StockEvent
    await db.stock_event.bulkPut([
      event('e1', added, { kind: 'add', captureId: 'c1' }),
      event('e2', added, { kind: 'consume' }),
      event('e3', itemId(chipsLine), { kind: 'add', captureId: 'c1' }),
      event('e4', 's-milk', { kind: 'add', delta: '1', unit: 'ea' }),
      event('e5', 's-milk', { kind: 'adjust', reason: 'receipt', captureId: 'c1' }),
    ])
    await db.capture_line.update(milkLine, { state: 'added' })
    await db.capture_line.update(butterLine, { state: 'added', stockItemIds: [added] })
    await db.capture_line.update(chipsLine, { state: 'added', stockItemIds: [itemId(chipsLine)] })

    const { router } = renderApp('/receipts')
    await user.click(await screen.findByRole('button', { name: 'Undo NO FRILLS' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/captures/c1'))
    expect(await screen.findByText(/1 item stays in your Kitchen/)).toBeInTheDocument()
    // Product names load on their own, so the row can show its receipt text first.
    await waitFor(() =>
      expect(screen.getByRole('region', { name: 'Still in your Kitchen' })).toHaveTextContent(
        'Butter',
      ),
    )
    expect(await db.stock_item.get('s-milk')).toMatchObject({ quantity: '1', unit: 'ea' })
    expect(await db.stock_item.get(itemId(chipsLine))).toBeUndefined()
    expect(await screen.findByRole('button', { name: 'Change Milk to 2 l' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    await user.click(screen.getByRole('button', { name: 'Save receipt' }))
    await waitFor(async () => expect(await sent()).toHaveLength(1))
    expect(await sent()).toEqual([
      {
        id: 'c1',
        lines: [
          {
            id: reopenedId(milkLine),
            action: 'amount',
            stockItemId: 's-milk',
            qty: '2',
            unit: 'l',
          },
          { id: reopenedId(chipsLine), action: 'add', count: 1 },
        ],
      },
    ])
  })

  test('undo says so when everything was used since', async () => {
    const user = userEvent.setup()
    await db.capture.put(capture('c1', { status: 'committed', committedAt: T }))
    await db.capture_line.bulkDelete([milkLine, chipsLine])
    await db.capture_line.update(butterLine, { state: 'added', stockItemIds: ['gone'] })
    renderApp('/captures/c1')
    const banner = (await screen.findByText('Receipt saved', { selector: 'b' })).closest('div')
    await user.click(within(banner as HTMLElement).getByRole('button', { name: 'Undo' }))
    expect((await screen.findAllByText('Nothing to undo')).length).toBeGreaterThan(0)
    expect((await db.capture.get('c1'))?.status).toBe('committed')
  })

  test('a discounted item shows what was paid, in review and once saved', async () => {
    const user = userEvent.setup()
    await db.capture_line.put(
      line('chips-off', 4, { kind: 'not_food', state: 'skipped', priceCents: -100 }),
    )
    renderApp('/captures/c1')
    const extras = await screen.findByRole('region', { name: 'Not on your list' })
    await waitFor(() => expect(extras).toHaveTextContent('Was $3.99$2.99$1.00 off'))
    expect(screen.queryByRole('region', { name: 'Left out' })).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Save receipt' }))
    const saved = await screen.findByRole('list', { name: 'Receipt lines' })
    expect(within(saved).getAllByRole('listitem')).toHaveLength(3)
    expect(saved).toHaveTextContent('Was $3.99$2.99$1.00 off')
  })

  test('a ticked item takes the receipt’s amount only when asked', async () => {
    const user = userEvent.setup()
    renderApp('/captures/c1')
    await user.click(await screen.findByRole('button', { name: 'Change Milk to 2 l' }))
    await user.click(await screen.findByRole('button', { name: 'Cross off Butter' }))
    await user.click(screen.getByRole('button', { name: 'Save receipt' }))
    await waitFor(async () =>
      expect(await db.stock_item.get('s-milk')).toMatchObject({ quantity: '2', unit: 'l' }),
    )
    expect((await db.shopping_item.get('i-butter'))?.checkedAt).toBeNull()
  })

  test('Finish trip: the cart goes in as ticked, then the receipt does what was picked', async () => {
    const user = userEvent.setup()
    const items = [
      item('i-milk', { productId: 'p-milk', qty: '1', unit: 'ea' }),
      item('i-butter', { productId: 'p-butter', qty: '1', unit: 'ea' }),
      item('i-lemon', { text: 'Lemons' }),
    ].map((i) => ({ ...i, checkedAt: T }))
    await db.shopping_item.bulkPut(items)
    const cart = items.map((i) => {
      const p = [milk, butter].find((x) => x.id === i.productId) ?? null
      return { ...i, title: p?.name ?? i.text, product: p } as unknown as Row
    })
    const lines = [
      line('milk', 1, { productId: 'p-milk', qty: '2', unit: 'l', shoppingItemId: 'i-milk' }),
      line('butter', 2, { productId: 'p-butter', count: 3, shoppingItemId: 'i-butter' }),
      line('chips', 3, { productId: 'p-chips' }),
    ]
    let done = 0
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <ReceiptReview
            capture={capture('c1')}
            lines={lines}
            trip={{
              rows: cart,
              choose: () => ({
                locationId: 'fridge',
                expiresOn: '',
                noExpiry: false,
                expiresAfterAll: false,
              }),
              products: [milk, butter, chips],
              onDone: (n) => {
                done = n
              },
            }}
          />
        </QueryClientProvider>
      </MemoryRouter>,
    )
    expect(screen.getByText('Not on the receipt, put away as ticked: Lemons.')).toBeInTheDocument()
    // Three butters on the receipt, one ticked: offered, not picked.
    expect(await screen.findByRole('button', { name: 'Change Butter to × 3' })).toHaveAttribute(
      'aria-pressed',
      'false',
    )
    await user.click(await screen.findByRole('button', { name: 'Change Milk to 2 l' }))
    await user.click(screen.getByRole('button', { name: 'Put away 3 and save receipt' }))
    await waitFor(() => expect(done).toBe(3))

    const checks = (await db.outbox.toArray())
      .filter((r) => r.type === 'shopping.item.check')
      .map((r) => r.payload as { id: string; inventory: { stockItemId: string } })
    expect(checks.map((c) => c.id)).toEqual(['i-milk', 'i-butter', 'i-lemon'])
    expect(await sent()).toEqual([
      {
        id: 'c1',
        lines: [
          {
            id: 'milk',
            action: 'amount',
            stockItemId: checks[0]?.inventory.stockItemId,
            qty: '2',
            unit: 'l',
          },
          { id: 'butter', action: 'price' },
          { id: 'chips', action: 'price' },
        ],
      },
    ])
  })

  test('Receipts lists every receipt; an item shows its last receipt and prices', async () => {
    const user = userEvent.setup()
    await db.capture.bulkPut([
      capture('c1', {
        status: 'committed',
        committedAt: T,
        blobRefs: ['a'.repeat(64)],
        summary: { lines: 3, total_cents: 2146, added: 0 },
      }),
      capture('c0', { purchasedAt: '2026-11-02T17:00:00Z', storeText: 'COSTCO' }),
      capture('retaken', { status: 'cancelled', storeText: 'BLURRY' }),
    ])
    await db.capture_line.update(butterLine, { state: 'recorded' })
    const { router } = renderApp('/receipts')
    expect(await screen.findByRole('region', { name: 'December 2026' })).toHaveTextContent('$21.46')
    expect(screen.getByRole('region', { name: 'November 2026' })).toHaveTextContent('Check it')
    expect(screen.queryByText('BLURRY')).toBeNull()

    await user.click(screen.getByRole('link', { name: /NO FRILLS/ }))
    await user.click(await screen.findByRole('link', { name: /Butter/ }))
    expect(router.state.location.pathname).toBe('/products/p-butter/purchases')
    const last = await screen.findByRole('region', { name: 'Last bought' })
    expect(last).toHaveTextContent('Dec 12, 2026 · $11.98')
    expect(screen.getByRole('region', { name: 'Prices paid' })).toHaveTextContent('$5.99 each')
    await user.click(within(last).getByRole('button', { name: 'Open receipt photo 1' }))
    expect(await screen.findByRole('dialog', { name: 'Receipt photo' })).toBeInTheDocument()
  })

  test('an item compares brands and stores, and a price can be fixed or split off', async () => {
    const user = userEvent.setup()
    const at = (id: string, purchasedAt: string, storeText: string) =>
      capture(id, { status: 'committed', committedAt: T, purchasedAt, storeText })
    await db.capture.bulkPut([
      at('r1', '2026-10-05T17:00:00Z', 'NO FRILLS'),
      at('r2', '2026-11-10T17:00:00Z', 'COSTCO'),
      at('r3', '2026-12-12T17:00:00Z', 'NO FRILLS'),
    ])
    const paid = (id: string, captureId: string, n: number, cents: number, extra = {}) =>
      line(id, n, {
        captureId,
        priceCents: cents,
        state: 'recorded',
        productId: 'p-butter',
        qty: '454',
        unit: 'g',
        ...extra,
      })
    await db.product.put({ ...salted, brand: 'Kirkland' })
    await db.capture_line.bulkPut([
      paid('a', 'r1', 1, 599),
      paid('b', 'r2', 1, 1089, { productId: 'p-salted', qty: '908' }),
      paid('c', 'r3', 1, 649),
      paid('d', 'r3', 2, -100, { productId: null, state: 'skipped', kind: 'not_food' }),
    ])
    renderApp('/products/p-butter/purchases')

    // The last price paid, with the money off taken off.
    expect((await screen.findAllByText('$1.21 per 100 g'))[0]).toHaveClass('t-display')
    const stores = screen.getByRole('region', { name: 'Last price by store' })
    expect(within(stores).getAllByRole('button')[0]).toHaveTextContent(/COSTCO.*Cheapest/)
    expect(screen.getByRole('region', { name: 'Price over time' })).toBeInTheDocument()
    const list = screen.getByRole('region', { name: 'Prices paid' })
    expect(list).toHaveTextContent('$1.00 off')

    await user.click(within(list).getByRole('button', { name: /Oct 5, 2026/ }))
    const paidField = await screen.findByLabelText('Paid')
    await user.clear(paidField)
    await user.type(paidField, '4,99')
    await user.click(screen.getByRole('button', { name: 'Save' }))
    expect(await within(list).findByText('$4.99')).toBeInTheDocument()

    await user.click(screen.getByRole('switch', { name: 'Compare Kirkland Salted butter' }))
    await waitFor(() => expect(list).not.toHaveTextContent('COSTCO'))
    expect((await db.outbox.toArray()).map((r) => [r.type, r.payload])).toEqual([
      ['capture.price.fix', { id: 'a', paidCents: 499 }],
      ['catalog.product.update', { id: 'p-salted', priceApart: true }],
    ])
    expect(screen.getByRole('switch', { name: 'Compare Kirkland Salted butter' })).not.toBeChecked()
  })
})
