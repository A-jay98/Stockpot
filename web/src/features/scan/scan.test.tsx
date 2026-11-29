import 'fake-indexeddb/auto'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, renderHook, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import '../catalog/commands'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import { jsonResponse } from '../../test-utils'
import { barcodeKey } from './commands'
import { createDedupe } from './detect'
import { Scanner } from './Scanner'
import { useBarcode } from './useBarcode'

let online = true
let calls: string[] = []

beforeEach(() => {
  online = true
  calls = []
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.stubGlobal('fetch', async (req: Request) => {
    calls.push(new URL(req.url).pathname)
    if (req.url.includes('/v1/barcodes/04006381333931')) {
      return jsonResponse({
        code: {
          raw: '04006381333931',
          kind: 'gtin',
          key: '04006381333931',
          display: '4 006381 333931',
        },
        source: 'off',
        status: 'found',
        info: { name: 'Pencils', categories: [] },
        suggestion: { name: 'Pencils', confidence: 0 },
      })
    }
    if (req.url.includes('/v1/barcodes/')) {
      return jsonResponse({
        code: { raw: 'x', kind: 'gtin', key: 'x', display: 'x' },
        source: 'off',
        status: 'not_found',
      })
    }
    throw new TypeError('offline')
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

function wrapper({ children }: { children: ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>
}

const milk = '0190a1b2-0000-7000-8000-000000000001'
const cream = '0190a1b2-0000-7000-8000-000000000002'

async function products() {
  await dispatch('catalog.product.create', { id: milk, name: 'Milk 2%' })
  await dispatch('catalog.product.create', { id: cream, name: 'Cream' })
}

describe('barcode link reducers', () => {
  test('link stores the parsed key, relinking moves the code, unlink removes it', async () => {
    await products()
    await dispatch('catalog.barcode.link', { id: 'l1', productId: milk, code: '068700115202' })
    expect((await db.product_barcode.get('l1'))?.code).toBe('00068700115202')
    await dispatch('catalog.barcode.link', { id: 'l2', productId: cream, code: '00068700115202' })
    expect((await db.product_barcode.toArray()).map((r) => [r.id, r.productId])).toEqual([
      ['l2', cream],
    ])
    await dispatch('catalog.barcode.unlink', { id: 'l2' })
    expect(await db.product_barcode.count()).toBe(0)
  })

  test('keys match the server normalization', () => {
    expect(barcodeKey('store-local:212345')).toBe('store-local:212345')
    expect(barcodeKey('212345012994')).toBe('00212345012994') // keys are not re-parsed
    expect(barcodeKey('123456')).toBe('123456') // a Code 128 tag stays text
    expect(() => barcodeKey('4006381333932')).toThrow()
    expect(() => barcodeKey('store-local:12345')).toThrow()
    expect(barcodeKey('4006381333931')).toBe('04006381333931')
  })
})

describe('useBarcode', () => {
  test('a remembered code answers from the replica, without the server', async () => {
    await products()
    await dispatch('catalog.barcode.link', { id: 'l1', productId: milk, code: '068700115202' })
    online = false
    const { result } = renderHook(() => useBarcode({ raw: '0068700115202', format: 'ean_13' }), {
      wrapper,
    })
    await waitFor(() => expect(result.current.status).toBe('known'))
    expect(result.current.status === 'known' && result.current.product.name).toBe('Milk 2%')
    expect(calls.filter((c) => c.includes('barcodes'))).toEqual([])
  })

  test('an unknown code asks the server when online', async () => {
    const { result } = renderHook(() => useBarcode({ raw: '4006381333931' }), { wrapper })
    await waitFor(() => expect(result.current.status).toBe('found'))
    expect(calls).toContain('/api/v1/barcodes/04006381333931')
    const r2 = renderHook(() => useBarcode({ raw: '96385074', format: 'ean_8' }), { wrapper })
    await waitFor(() =>
      expect(r2.result.current).toMatchObject({ status: 'unknown', reason: 'not_found' }),
    )
  })

  test('offline, store labels and bad codes need the user', async () => {
    online = false
    const off = renderHook(() => useBarcode({ raw: '4006381333931' }), { wrapper })
    await waitFor(() =>
      expect(off.result.current).toMatchObject({ status: 'unknown', reason: 'offline' }),
    )
    online = true
    const label = renderHook(() => useBarcode({ raw: '212345012994' }), { wrapper })
    await waitFor(() =>
      expect(label.result.current).toMatchObject({ status: 'unknown', reason: 'store_label' }),
    )
    const bad = renderHook(() => useBarcode({ raw: '4006381333932' }), { wrapper })
    expect(bad.result.current).toEqual({ status: 'invalid', error: 'check_digit' })
    expect(calls.filter((c) => c.includes('barcodes'))).toEqual([])
  })
})

describe('Scanner', () => {
  test('without a camera it takes a typed code', async () => {
    // jsdom has no camera API at all.
    const onCode = vi.fn()
    const user = userEvent.setup()
    render(<Scanner onCode={onCode} />)
    expect(await screen.findByText(/No camera here/)).toBeInTheDocument()
    await user.type(screen.getByLabelText('Barcode number'), '0 68700-11520 2{Enter}')
    expect(onCode).toHaveBeenCalledWith('068700115202', '')
  })

  test('camera permission denied falls back to typing', async () => {
    const getUserMedia = vi.fn(async () => {
      throw new DOMException('no', 'NotAllowedError')
    })
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia },
      configurable: true,
    })
    render(<Scanner onCode={() => {}} />)
    expect(await screen.findByText(/may not use the camera/)).toBeInTheDocument()
    expect(screen.getByLabelText('Barcode number')).toBeInTheDocument()
    expect(getUserMedia).toHaveBeenCalledWith(
      expect.objectContaining({
        video: expect.objectContaining({ facingMode: { ideal: 'environment' } }),
      }),
    )
    Reflect.deleteProperty(navigator, 'mediaDevices')
  })

  test('the same code within 2 s counts once', () => {
    let t = 0
    const fresh = createDedupe(2000, () => t)
    expect(fresh('a')).toBe(true)
    t = 500
    expect(fresh('a')).toBe(false)
    expect(fresh('b')).toBe(true)
    t = 2000
    expect(fresh('b')).toBe(false) // seen at 500, still in view: extended to 2000
    t = 4100
    expect(fresh('b')).toBe(true)
  })
})
