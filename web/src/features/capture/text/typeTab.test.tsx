import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import '../../catalog/commands'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import { jsonResponse } from '../../../test-utils'
import { TypeTab } from '../slots/TypeTab'

const T = '2026-11-20T10:00:00Z'
const HH = '0190a1b2-0000-7000-8000-0000000000a1'
const milk = '0190a1b2-0000-7000-8000-000000000001'
const cilantro = '0190a1b2-0000-7000-8000-000000000c01'
const crackers = '0190a1b2-0000-7000-8000-000000000c02'
const fridge = '0190a1b2-0000-7000-8000-0000000000f1'
const pantry = '0190a1b2-0000-7000-8000-0000000000f3'

let asked: string[][] = []

beforeEach(async () => {
  asked = []
  vi.stubGlobal('fetch', async (req: Request) => {
    if (!navigator.onLine) throw new TypeError('offline')
    if (req.url.endsWith('/v1/capture/options')) return jsonResponse({ voice: false })
    if (req.url.endsWith('/v1/capture/parse-text')) {
      const body = (await req.json()) as { lines: string[] }
      asked.push(body.lines)
      return jsonResponse({
        items: body.lines.flatMap((l, index) =>
          /zorbo/i.test(l)
            ? [
                {
                  index,
                  name: 'Zorbo crackers',
                  ingredientId: crackers,
                  locationKind: 'pantry',
                  source: 'llm',
                  confidence: 0.7,
                },
              ]
            : [],
        ),
      })
    }
    throw new TypeError('unexpected')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
  const base = { householdId: HH, createdAt: T, updatedAt: T, rev: 1 }
  await db.location.bulkPut([
    { ...base, id: fridge, name: 'Fridge', kind: 'fridge', sort: 10 },
    { ...base, id: pantry, name: 'Pantry', kind: 'pantry', sort: 30 },
  ])
  const ing = {
    ...base,
    householdId: null,
    plural: null,
    parentId: null,
    categoryId: null,
    icon: null,
    aliases: [],
    shelfLife: {},
    defaultUnit: null,
    source: 'seed' as const,
  }
  await db.ingredient.bulkPut([
    { ...ing, id: cilantro, slug: 'cilantro', name: 'Cilantro', aliases: ['coriander'] },
    { ...ing, id: crackers, slug: 'crackers', name: 'Crackers' },
  ])
  await dispatch('catalog.product.create', { id: milk, name: 'Milk 2%' })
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
      <MemoryRouter initialEntries={['/capture?tab=type']}>
        <Routes>
          <Route path="/capture" element={<TypeTab />} />
          <Route path="/captures/:id" element={<p>Review page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const online = (on: boolean) => vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => on)

describe('Type tab', () => {
  test('online: matches on the phone, asks the server about the rest, adds in one commit', async () => {
    online(true)
    renderTab()
    const user = userEvent.setup()
    await user.type(
      screen.getByLabelText('What did you get?'),
      '2L milk, cilantro use by friday, zorbo crackers,',
    )
    expect(await screen.findByText('We understood 3 items')).toBeInTheDocument()
    expect(await screen.findByText(/guessed by AI/, {}, { timeout: 3000 })).toBeInTheDocument()
    // Only the name nothing matched went to the server.
    expect(asked).toEqual([['Zorbo crackers']])

    await user.click(screen.getByRole('button', { name: 'Add 3 items' }))
    await screen.findByText('Review page')
    const [c] = await db.capture.toArray()
    expect(c).toMatchObject({ kind: 'text', status: 'committed' })
    const lines = (await db.capture_line.toArray()).sort((a, b) => a.n - b.n)
    expect(lines.map((l) => [l.ingredientId, l.name, l.matchSource])).toEqual([
      [null, null, 'memory'],
      [cilantro, 'Cilantro', 'rule'],
      [crackers, 'Zorbo crackers', 'llm'],
    ])
    expect(lines[0]?.productId).toBe(milk)
    // The others became new products for their ingredient.
    const made = await db.product.get(lines[2]?.productId ?? '')
    expect(made).toMatchObject({ name: 'Zorbo crackers', ingredientId: crackers })
    expect(lines[0]).toMatchObject({ qty: '2', unit: 'l', state: 'added' })
    expect(lines[1]?.expiresOn).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(lines[2]).toMatchObject({ locationId: pantry })
    expect(await db.stock_item.count()).toBe(3)
    expect(screen.queryByLabelText('Hold to dictate')).toBeNull()
  })

  test('offline: unknown names are added as typed, nothing is sent', async () => {
    online(false)
    renderTab()
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('What did you get?'), 'some zorbo crackers, 2 kg')
    expect(await screen.findByText('We understood 2 items')).toBeInTheDocument()
    expect(screen.getByText(/Offline: items are matched on this phone/)).toBeInTheDocument()
    // "2 kg" names nothing: it waits for the user and isn't counted.
    await user.click(screen.getByRole('button', { name: 'Add 1 item' }))
    await screen.findByText('Review page')
    expect(asked).toEqual([])
    const lines = (await db.capture_line.toArray()).sort((a, b) => a.n - b.n)
    expect(lines.map((l) => [l.name, l.matchSource, l.amountKind, l.state])).toEqual([
      ['Zorbo crackers', 'none', 'level', 'added'],
      [null, 'none', 'exact', 'needs_you'],
    ])
    const [item] = await db.stock_item.toArray()
    expect(item).toMatchObject({ amountKind: 'level', level: 'full' })
  })

  test('a left-out line is saved skipped; tapping a line opens the review', async () => {
    online(false)
    renderTab()
    const user = userEvent.setup()
    await user.type(screen.getByLabelText('What did you get?'), 'milk, half a bottle of olive oil')
    await user.click(await screen.findByRole('button', { name: 'Include Milk 2%' }))
    expect(screen.getByRole('button', { name: 'Add 1 item' })).toBeInTheDocument()
    await user.click(screen.getByText('Olive oil'))
    await screen.findByText('Review page')
    const [c] = await db.capture.toArray()
    expect(c?.status).toBe('review')
    const lines = (await db.capture_line.toArray()).sort((a, b) => a.n - b.n)
    expect(lines.map((l) => [l.state, l.level ?? null])).toEqual([
      ['skipped', null],
      ['proposed', 'half'],
    ])
  })
})
