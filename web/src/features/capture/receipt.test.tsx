import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { CaptureAdmin } from './slots/CaptureAdmin'
import '../catalog/commands'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { Capture, CaptureLine } from '../../offline/replica'
import { jsonResponse } from '../../test-utils'
import { ReceiptReview } from '../receipts/ReceiptReview'
import { CapturesPage } from './CapturesPage'
import { ReceiptTab } from './slots/ReceiptTab'

const savePhoto = vi.hoisted(() => vi.fn())
vi.mock('../../lib/photos', async (orig) => ({
  ...(await orig<typeof import('../../lib/photos')>()),
  savePhoto,
}))

const T = '2026-11-28T18:00:00Z'
const freezer = '0190a1b2-0000-7000-8000-0000000000f2'

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => true)
  vi.stubGlobal('fetch', async (req: Request) => {
    const path = new URL(req.url).pathname
    if (path === '/api/v1/admin/capture')
      return jsonResponse({
        receipts: true,
        llm: true,
        mode: 'vision',
        vision: false,
        last24h: { review: 2 },
        last14d: { review: 2, failed: 1 },
        kinds: { receipt: 3 },
        failures: [
          {
            id: '0190a1b2-0000-7000-8000-0000000000c1',
            household: 'Home',
            kind: 'receipt',
            status: 'failed',
            code: 'llm_bad_output',
            detail: "This receipt couldn't be read.",
            attempts: 3,
            photos: 1,
            lines: 0,
            matched: 0,
            updatedAt: T,
          },
        ],
        recent: [],
        ocr: { available: true, version: '5.5.0', langs: ['eng', 'fra'] },
        aliases: 12,
      })
    if (path === '/api/v1/admin/settings') return jsonResponse({ items: [] })
    if (path === '/api/v1/admin/barcodes')
      return jsonResponse({
        lookups: 0,
        memory: 0,
        cache: 0,
        off: 0,
        found: 0,
        notFound: 0,
        errors: 0,
        offCalls24h: 0,
        cached: 0,
        providers: { off: 2, opf: 1 },
        votedCodes: 1,
        disputedCodes: 1,
      })
    if (path === '/api/v1/admin/barcodes/votes')
      return jsonResponse({
        codes: [
          {
            code: '00037000127864',
            display: '0 37000 12786 4',
            households: 3,
            lastVotedAt: '2026-12-01T10:00:00Z',
            answers: [
              { name: 'Gain detergent', votes: 2 },
              { name: 'Paper towels', votes: 1 },
            ],
            lookupStatus: 'found',
            lookupName: 'Detergent',
            provider: 'opf',
          },
        ],
      })
    throw new TypeError('offline')
  })
  try {
    localStorage.clear()
  } catch {}
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  savePhoto.mockReset()
  await Promise.all(db.tables.map((t) => t.clear()))
})

function wrap({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter>{children}</MemoryRouter>
    </QueryClientProvider>
  )
}

const file = (n: string) => new File([n], `${n}.jpg`, { type: 'image/jpeg' })

describe('Receipt tab', () => {
  test('takes up to 3 photos at 2560 px, reads them and follows the read', async () => {
    savePhoto.mockImplementation(async (f: File) => f.name.slice(0, 1).repeat(64))
    render(<ReceiptTab />, { wrapper: wrap })
    await userEvent.upload(screen.getByLabelText('Choose photos'), [
      file('a'),
      file('b'),
      file('c'),
      file('d'),
    ])
    await screen.findByText('Read receipt (3 photos)')
    expect(savePhoto).toHaveBeenCalledWith(expect.any(File), { maxSide: 2560 })
    await userEvent.click(screen.getByLabelText('Remove photo 3'))
    await userEvent.click(screen.getByText('Read receipt (2 photos)'))

    // The click handler dispatches asynchronously; wait for the optimistic row.
    const c = await waitFor(async () => {
      const [row] = await db.capture.toArray()
      if (!row) throw new Error('not created yet')
      return row
    })
    expect(c).toMatchObject({
      kind: 'receipt',
      status: 'queued',
      blobRefs: ['a'.repeat(64), 'b'.repeat(64)],
    })
    await screen.findByText('Waiting to be read…')

    // The server hands it back: say why, offer typing and a retake.
    await db.capture.update(c?.id ?? '', {
      status: 'needs_input',
      error: { code: 'not_a_receipt', detail: "That doesn't look like a receipt." },
    })
    await screen.findByText("That doesn't look like a receipt.")
    expect(screen.queryByText('Read it again')).toBeNull() // the same photo won't help

    // Reading was off: the same photos can be read once it is on.
    await db.capture.update(c?.id ?? '', {
      error: { code: 'receipt_off', detail: 'Reading receipts is turned off.' },
    })
    await userEvent.click(await screen.findByText('Read it again'))
    await screen.findByText('Waiting to be read…')
    expect(await db.capture.get(c?.id ?? '')).toMatchObject({ status: 'queued', error: null })
    await db.capture.update(c?.id ?? '', { status: 'needs_input', error: null })
    await screen.findByText('Type the items instead')
    expect(screen.getByText('Type the items instead').closest('a')).toHaveAttribute(
      'href',
      '/capture',
    )
    await userEvent.click(screen.getByText('Retake photo'))
    await screen.findByText('Read receipt')
    expect((await db.capture.get(c?.id ?? ''))?.status).toBe('cancelled')
  })
})

const capture: Capture = {
  id: '0190a1b2-0000-7000-8000-0000000000c2',
  householdId: null,
  createdAt: T,
  updatedAt: T,
  rev: 1,
  kind: 'receipt',
  status: 'review',
  blobRefs: [],
  inputText: null,
  storeId: null,
  storeText: 'NO FRILLS',
  purchasedAt: T,
  summary: { lines: 1, matched: 1 },
  error: null,
  attempts: 1,
  createdBy: null,
  committedAt: null,
  committedBy: null,
  undoneAt: null,
}

const beef: CaptureLine = {
  id: '0190a1b2-0000-7000-8000-0000000000d1',
  householdId: null,
  createdAt: T,
  updatedAt: T,
  rev: 1,
  captureId: capture.id,
  n: 1,
  raw: 'LN GRND BEEF 2KG',
  name: 'Ground beef, lean',
  qty: '2',
  unit: 'kg',
  count: 1,
  priceCents: 1799,
  kind: 'food',
  productId: null,
  ingredientId: null,
  matchSource: 'llm',
  matchConfidence: 0.9,
  locationId: null,
  expiresOn: null,
  expiryKind: null,
  amountKind: 'exact',
  split: { parts: 1, location_id: freezer, suggested: 4 },
  state: 'proposed',
  stockItemIds: [],
  shoppingItemId: null,
  barcode: null,
}

describe('receipt review', () => {
  test('a big pack offers a split, taken with one tap', async () => {
    await db.capture.put(capture)
    await db.capture_line.put(beef)
    render(<ReceiptReview capture={capture} lines={[beef]} />, { wrapper: wrap })
    await userEvent.click(
      await screen.findByRole('button', { name: 'Add Ground beef, lean to Kitchen' }),
    )
    await userEvent.click(await screen.findByText('Split into 4 portions'))
    await waitFor(async () =>
      expect((await db.capture_line.get(beef.id))?.split).toMatchObject({
        parts: 4,
        location_id: freezer,
      }),
    )
  })

  test('an unknown printed store can be added and set', async () => {
    await db.capture.put(capture)
    render(<ReceiptReview capture={capture} lines={[beef]} />, { wrapper: wrap })
    await userEvent.click(await screen.findByText('Add store “No Frills”'))
    await waitFor(async () => {
      const [s] = await db.store.toArray()
      expect(s?.name).toBe('No Frills')
      expect((await db.capture.get(capture.id))?.storeId).toBe(s?.id)
    })
  })

  test('capture.store.set leaves added captures alone', async () => {
    await db.capture.put({ ...capture, status: 'committed' })
    await dispatch('capture.store.set', { id: capture.id, storeId: freezer })
    expect((await db.capture.get(capture.id))?.storeId).toBeNull()
  })
})

test('Admin → Capture shows how receipts are read and what failed', async () => {
  render(<CaptureAdmin />, { wrapper: wrap })
  await screen.findByText('Tesseract OCR')
  expect(screen.getByText('tesseract 5.5.0 · eng+fra')).toBeInTheDocument()
  expect(screen.getByText('Unavailable')).toBeInTheDocument()
  expect(screen.getByText('llm_bad_output')).toBeInTheDocument()
  expect(screen.getByText('12')).toBeInTheDocument()
  // Barcode lookups by provider, and the vote tally.
  expect(
    await screen.findByText(/found in 7 days: Open Food Facts 2 · Open Products Facts 1/),
  ).toBeInTheDocument()
  const votes = await screen.findByRole('table', { name: 'Barcode votes' })
  expect(votes).toHaveTextContent('0 37000 12786 4')
  expect(votes).toHaveTextContent('Gain detergent (2)')
  expect(votes).toHaveTextContent('disputed')
  expect(votes).toHaveTextContent('Detergent (Open Products Facts)')
})

describe('Recent captures', () => {
  test('open ones can be deleted; done ones sit greyed under a collapsed header', async () => {
    const id = (n: number) => `0190a1b2-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`
    await db.capture.bulkPut([
      { ...capture, id: id(1), storeText: 'PENDING' },
      { ...capture, id: id(2), storeText: 'ADDED', status: 'committed', committedAt: T },
      { ...capture, id: id(3), storeText: 'DROPPED', status: 'cancelled' },
    ])
    render(<CapturesPage />, { wrapper: wrap })
    await screen.findByText('Receipt · PENDING')
    expect(screen.queryByText('Receipt · ADDED')).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Done · 2' }))
    const done = screen.getByRole('list', { name: 'Done' })
    expect(done.textContent).toContain('ADDED')
    // Added ones keep their record; the cancelled one can go.
    expect(screen.getAllByRole('button', { name: 'Delete receipt' })).toHaveLength(2)

    await userEvent.click(
      screen.getAllByRole('button', { name: 'Delete receipt' })[0] as HTMLElement,
    )
    await userEvent.click(await screen.findByRole('button', { name: 'Delete' }))
    await waitFor(async () => expect(await db.capture.get(id(1))).toBeUndefined())
    await screen.findByText('Nothing waiting for you.')
  })
})
