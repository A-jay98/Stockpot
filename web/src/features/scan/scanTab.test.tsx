import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import '../catalog/commands'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import { jsonResponse } from '../../test-utils'
import { barcodeId } from '../capture/ids'
import { ScanTab } from '../capture/slots/ScanTab'
import { hitOf, scanLine } from './scanLine'

const T = '2026-11-20T10:00:00Z'
const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const milk = '0190a1b2-0000-7000-8000-000000000001'
const fridge = '0190a1b2-0000-7000-8000-0000000000f1'
const freezer = '0190a1b2-0000-7000-8000-0000000000f2'

beforeEach(async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => true)
  // No camera in jsdom: the scanner shows the typed-code form.
  Reflect.deleteProperty(navigator, 'mediaDevices')
  vi.stubGlobal('fetch', async (req: Request) => {
    if (req.url.includes('/v1/barcodes/04006381333931'))
      return jsonResponse({
        code: { raw: '04006381333931', kind: 'gtin', key: '04006381333931', display: 'x' },
        source: 'off',
        provider: 'off',
        status: 'found',
        info: { name: 'Pencils', qty: '12', unit: 'ea', categories: [] },
        suggestion: { name: 'Pencils', confidence: 0.4, locationHint: 'pantry' },
      })
    if (req.url.includes('/v1/barcodes/'))
      return jsonResponse({
        code: { raw: 'x', kind: 'gtin', key: 'x', display: 'x' },
        source: 'off',
        status: 'not_found',
      })
    throw new TypeError('offline')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
  const base = { householdId: HH, createdAt: T, updatedAt: T, rev: 1 }
  await db.location.bulkPut([
    { ...base, id: fridge, name: 'Fridge', kind: 'fridge', sort: 10 },
    { ...base, id: freezer, name: 'Freezer', kind: 'freezer', sort: 20 },
  ])
  await dispatch('catalog.product.create', { id: milk, name: 'Milk 2%' })
  await dispatch('catalog.barcode.link', { id: 'link', productId: milk, code: '068700115202' })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

function renderTab() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/capture?tab=scan']}>
        <Routes>
          <Route path="/capture" element={<ScanTab />} />
          <Route path="/captures/:id" element={<p>Review page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

async function type(code: string) {
  const user = userEvent.setup()
  const field = await screen.findByLabelText('Barcode number')
  await user.clear(field)
  await user.type(field, code)
  await user.click(screen.getByRole('button', { name: 'Look up' }))
  return user
}

describe('Scan tab', () => {
  test('known code, then an Open Food Facts one: one barcode capture, committed on Add', async () => {
    renderTab()
    const user = await type('068700115202')
    await screen.findByText('Milk 2%')
    expect(screen.getByText("You've bought this before")).toBeInTheDocument()
    await user.click(screen.getByRole('radio', { name: 'Freezer' }))
    await user.click(screen.getByRole('button', { name: '+3 days' }))
    await user.click(screen.getByRole('button', { name: /Add & scan next/ }))

    await waitFor(async () => expect(await db.capture_line.count()).toBe(1))
    const [c] = await db.capture.toArray()
    if (!c) throw new Error('no capture')
    expect(c.kind).toBe('barcode')
    const [l] = await db.capture_line.toArray()
    expect(l).toMatchObject({
      productId: milk,
      barcode: '00068700115202',
      locationId: freezer,
      matchSource: 'memory',
      expiryKind: 'best_before',
    })
    expect(await screen.findByText('1 scanned item')).toBeInTheDocument()

    await type('4006381333931')
    await screen.findByText('Pencils, 12 ea')
    expect(screen.getByText('From Open Food Facts')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Add' }))

    await screen.findByText('Review page')
    expect((await db.capture.get(c.id))?.status).toBe('committed')
    const lines = await db.capture_line.where('captureId').equals(c.id).sortBy('n')
    expect(lines.map((x) => x.state)).toEqual(['added', 'added'])
    expect(lines[1] ?? {}).toMatchObject({
      name: 'Pencils',
      qty: '12',
      unit: 'ea',
      matchSource: 'barcode',
    })
    expect(await db.stock_item.count()).toBe(2)
    // The new product's code is remembered, under the id the server derives.
    const second = lines[1]
    if (!second) throw new Error('no second line')
    const learned = await db.product_barcode.get(barcodeId(second.id))
    expect(learned).toMatchObject({ code: '04006381333931', productId: second.productId })
  })

  test('an unknown code is named with the product picker', async () => {
    renderTab()
    const user = await type('96385074')
    const name = await screen.findByText('Name it')
    expect(name).toBeInTheDocument()
    expect(screen.getByText(/None of the product databases know this one/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Item name'), 'Rye bread{Enter}')
    await screen.findByText('New product: remembered for this code')
    await user.click(screen.getByRole('button', { name: /Add & scan next/ }))
    await waitFor(async () => expect(await db.capture_line.count()).toBe(1))
    const [l] = await db.capture_line.toArray()
    expect(l).toMatchObject({ name: 'Rye bread', productId: null, barcode: '00000096385074' })
  })
})

test('the same new product scanned twice makes one product, linked to its code', async () => {
  renderTab()
  for (let i = 0; i < 2; i++) {
    const user = await type('4006381333931')
    await screen.findByText('Pencils, 12 ea')
    await user.click(screen.getByRole('button', { name: /Add & scan next/ }))
    await waitFor(async () => expect(await db.capture_line.count()).toBe(i + 1))
  }
  await userEvent.setup().click(await screen.findByRole('button', { name: 'Done' }))
  await screen.findByText('Review page')
  const pencils = (await db.product.toArray()).filter((p) => p.name === 'Pencils')
  expect(pencils).toHaveLength(1)
  expect(
    await db.stock_item
      .where('productId')
      .equals(pencils[0]?.id ?? '')
      .count(),
  ).toBe(2)
  const links = await db.product_barcode.where('code').equals('04006381333931').toArray()
  expect(links.map((l) => l.productId)).toEqual([pencils[0]?.id])
})

test('leaving the tab commits what was scanned', async () => {
  const { unmount } = renderTab()
  const user = await type('068700115202')
  await screen.findByText('Milk 2%')
  await user.click(screen.getByRole('button', { name: /Add & scan next/ }))
  await waitFor(async () => expect(await db.capture_line.count()).toBe(1))
  unmount()
  await waitFor(async () => expect((await db.capture.toArray())[0]?.status).toBe('committed'))
  expect(await db.stock_item.count()).toBe(1)
})

describe('scan lines', () => {
  test('a GS1 net weight and date beat the package size', () => {
    const state = {
      status: 'found' as const,
      code: {
        raw: '(01)09501101530003(17)261001(3102)001250',
        kind: 'gs1' as const,
        key: '09501101530003',
        gtin: '09501101530003',
        display: '09501101530003',
        expiresOn: '2026-10-01',
        expiryKind: 'use_by' as const,
        qty: '12.5',
        unit: 'kg',
      },
      lookup: {
        code: { raw: '', kind: 'gtin' as const, key: '09501101530003', display: '' },
        source: 'cache' as const,
        status: 'found' as const,
        info: { name: 'Beef', qty: '1', unit: 'kg', categories: [] },
        suggestion: { name: 'Beef', confidence: 0.9 },
      },
    }
    const hit = hitOf(state, new Map())
    expect(hit).toMatchObject({ qty: '12.5', unit: 'kg', source: 'barcode' })
    if (!hit) return
    expect(scanLine('l1', state, hit, fridge, { on: '2026-10-01', kind: 'use_by' })).toMatchObject({
      name: 'Beef',
      qty: '12.5',
      unit: 'kg',
      expiryKind: 'use_by',
    })
  })
})
