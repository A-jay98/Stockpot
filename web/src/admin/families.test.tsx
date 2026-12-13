import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { adminMe, jsonResponse, renderApp } from '../test-utils'
import type { AdminFamily } from './users-api'

const family = (over: Partial<AdminFamily>): AdminFamily => ({
  id: 'f1',
  name: 'Parks',
  createdAt: '2026-12-01T10:00:00Z',
  disabled: false,
  lastActiveAt: '2026-12-12T10:00:00Z',
  members: [
    {
      id: 'u1',
      displayName: 'Ben',
      role: 'owner',
      status: 'active',
      joinedAt: '2026-12-01T10:00:00Z',
    },
    {
      id: 'u2',
      displayName: 'Ana',
      role: 'member',
      status: 'pending',
      joinedAt: '2026-12-02T10:00:00Z',
    },
  ],
  pendingInvites: 1,
  kitchenItems: 12,
  listItems: 4,
  recipes: 3,
  ...over,
})

afterEach(() => vi.unstubAllGlobals())

test('families: people, activity, pause after confirming, family invites', async () => {
  const ue = userEvent.setup()
  const calls: { key: string; body: unknown }[] = []
  vi.stubGlobal('fetch', async (req: Request) => {
    const path = new URL(req.url).pathname.replace(/^\/api/, '')
    const key = `${req.method} ${path}`
    calls.push({ key, body: req.method === 'GET' ? undefined : await req.clone().json() })
    if (key === 'GET /v1/me') return jsonResponse(adminMe)
    if (key === 'GET /v1/admin/families')
      return jsonResponse([
        family({}),
        family({ id: adminMe.activeHouseholdId as string, name: 'Home', members: [] }),
      ])
    if (key === 'PATCH /v1/admin/families/f1') return new Response(null, { status: 204 })
    if (key === 'GET /v1/admin/households') return jsonResponse([])
    if (key === 'POST /v1/invites')
      return jsonResponse({ invite: {}, code: 'c', url: 'https://stockpot.example/invite#c' }, 201)
    return jsonResponse({ title: 'Not Found', status: 404 }, 404)
  })
  renderApp('/admin/families')
  const table = await screen.findByRole('table', { name: 'Families' })
  const parks = (await within(table).findByText('Parks')).closest('tr') as HTMLElement
  expect(within(parks).getByText('Ben')).toBeInTheDocument()
  expect(within(parks).getByText('2 of 5, 1 invited')).toBeInTheDocument()
  expect(within(parks).getByText('12 · 4 · 3')).toBeInTheDocument()
  // Your own household can't be paused.
  const home = within(table).getByText('Home').closest('tr') as HTMLElement
  expect(within(home).queryByRole('button', { name: /Pause/ })).toBeNull()

  await ue.click(within(parks).getByRole('button', { name: /Pause/ }))
  await ue.click(await screen.findByRole('button', { name: 'Pause family' }))
  await waitFor(() =>
    expect(calls.find((c) => c.key === 'PATCH /v1/admin/families/f1')?.body).toEqual({
      disabled: true,
    }),
  )

  await ue.click(screen.getByRole('button', { name: /Invite a family/ }))
  await ue.click(await screen.findByRole('button', { name: 'Create invite' }))
  await waitFor(() =>
    expect(calls.find((c) => c.key === 'POST /v1/invites')?.body).toEqual({
      kind: 'family',
      role: 'owner',
    }),
  )
})
