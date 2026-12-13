import 'fake-indexeddb/auto'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { adminMe, jsonResponse, renderApp } from '../../test-utils'
import type { Me } from './session'

const HH = adminMe.activeHouseholdId as string

type Handler = (req: Request) => Response | Promise<Response>
function mockApi(routes: Record<string, Handler>) {
  const calls: { key: string; body: unknown }[] = []
  vi.stubGlobal('fetch', async (req: Request) => {
    const path = new URL(req.url).pathname.replace(/^\/api/, '')
    const key = `${req.method} ${path}`
    calls.push({ key, body: req.method === 'GET' ? undefined : await req.clone().json() })
    const h = routes[key]
    return h ? h(req) : jsonResponse({ title: 'Not Found', status: 404 }, 404)
  })
  return calls
}

afterEach(async () => {
  localStorage.clear()
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

const owner: Me = {
  ...adminMe,
  user: { ...adminMe.user, systemRole: 'user' },
  households: [{ householdId: HH, name: 'Home', role: 'owner', disabled: false }],
}

test('a family invite asks for a family name; signed in, it creates the family', async () => {
  const user = userEvent.setup()
  const calls = mockApi({
    'POST /v1/invites/inspect': () =>
      jsonResponse({
        kind: 'family',
        householdName: '',
        role: 'owner',
        expiresAt: '2026-12-20T00:00:00Z',
      }),
    'POST /v1/invites/join': () => jsonResponse(adminMe),
  })
  renderApp('/invite#abc')
  expect(await screen.findByRole('heading', { name: 'Start your family' })).toBeInTheDocument()
  await user.type(screen.getByLabelText(/Family name/), 'The Parks')
  await user.click(screen.getByRole('button', { name: 'Create family' }))
  await waitFor(() =>
    expect(calls.find((c) => c.key === 'POST /v1/invites/join')?.body).toEqual({
      code: 'abc',
      familyName: 'The Parks',
    }),
  )
})

test('a paused family shows why instead of the app', async () => {
  mockApi({})
  renderApp('/', {
    me: {
      ...owner,
      households: [{ householdId: HH, name: 'Home', role: 'owner', disabled: true }],
      activeHouseholdId: undefined,
    },
  })
  expect(await screen.findByRole('heading', { name: 'Your family is paused' })).toBeInTheDocument()
})

test('owners see the room left and cannot invite past the cap', async () => {
  const user = userEvent.setup()
  await db.meta.put({ key: 'sync.household', value: HH })
  const pending = (id: string) => ({
    id,
    kind: 'join',
    householdId: HH,
    householdName: 'Home',
    role: 'member',
    note: '',
    createdBy: owner.user.id,
    createdByName: 'AJ',
    createdAt: '2026-12-13T00:00:00Z',
    expiresAt: '2026-12-20T00:00:00Z',
    status: 'pending',
  })
  mockApi({
    'GET /v1/household/members': () =>
      jsonResponse([
        { id: owner.user.id, displayName: 'AJ', role: 'owner', sharesShopping: false },
        { id: 'u2', displayName: 'Sam', role: 'member', sharesShopping: false },
      ]),
    'GET /v1/invites': () => jsonResponse([pending('i1'), pending('i2'), pending('i3')]),
  })
  renderApp('/more', { me: owner })
  await user.click(screen.getByRole('button', { name: /Invite someone/ }))
  expect(await screen.findByText(/2 of 5 people, 3 invited/)).toBeInTheDocument()
  expect(screen.getByText(/Your family is full/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Create invite link' })).toBeDisabled()
})
