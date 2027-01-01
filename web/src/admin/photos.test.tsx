import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { jsonResponse, renderApp } from '../test-utils'
import type { Photos } from './photos-api'

const run = {
  startedAt: '2027-01-02T04:00:00Z',
  finishedAt: '2027-01-02T04:00:02Z',
  storedFiles: 1204,
  storedBytes: 96_000_000,
  unusedPhotos: 3,
  unusedBytes: 1_200_000,
  deleted: 2,
  freedBytes: 800_000,
  uses: [{ use: 'Receipts', photos: 12, bytes: 5_000_000 }],
}
const status: Photos = {
  enabled: true,
  graceDays: 30,
  nextDeleteAt: '2027-01-20T04:00:00Z',
  runs: [
    {
      ...run,
      id: '3d6f0a2e-0000-4000-8000-000000000002',
      storedFiles: 0,
      uses: [],
      error: 'blob walk: disk trouble',
    },
    { ...run, id: '3d6f0a2e-0000-4000-8000-000000000001' },
  ],
}

function mockApi(photos: Photos) {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (req: Request) => {
      const call = `${req.method} ${new URL(req.url).pathname.replace(/^\/api/, '')}`
      calls.push(call)
      if (call === 'GET /v1/admin/photos') return jsonResponse(photos)
      if (call === 'POST /v1/admin/photos/run') return new Response(null, { status: 202 })
      if (call === 'GET /v1/admin/settings')
        return jsonResponse({
          items: ['flag.photo_cleanup', 'flag.backups'].map((key) => ({
            key,
            kind: 'bool',
            scope: 'system',
            description: `About ${key}`,
            secret: false,
            isSet: false,
            default: true,
            value: true,
          })),
        })
      return jsonResponse({ title: 'Not Found', status: 404 }, 404)
    }),
  )
  return calls
}

afterEach(() => vi.unstubAllGlobals())

test('shows the last good count, a failed check and only photo settings', async () => {
  const calls = mockApi(status)
  renderApp('/admin/photos')
  expect(await screen.findByRole('alert')).toHaveTextContent('disk trouble')
  expect(screen.getByRole('region', { name: 'Stored' })).toHaveTextContent('1,204 files')
  expect(screen.getByRole('region', { name: 'Unused' })).toHaveTextContent('3 photos')
  expect(screen.getByRole('region', { name: 'Next deletion' })).toHaveTextContent('30 days')
  expect(screen.getByRole('table', { name: 'Used by' })).toHaveTextContent('Receipts')
  expect(within(screen.getByRole('table', { name: 'Checks' })).getAllByRole('row')).toHaveLength(3)
  expect(await screen.findByText('About flag.photo_cleanup')).toBeInTheDocument()
  expect(screen.queryByText('About flag.backups')).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Check now' }))
  expect(calls).toContain('POST /v1/admin/photos/run')
})

test('says when the cleanup is off and nothing was checked yet', async () => {
  mockApi({ enabled: false, graceDays: 30, runs: [] })
  renderApp('/admin/photos')
  expect(await screen.findByText('No checks yet.')).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Next deletion' })).toHaveTextContent('Off')
})
