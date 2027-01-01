import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { adminMe, jsonResponse, renderApp } from '../../test-utils'
import type { Notification, Preferences } from './api'

type Handler = (req: Request) => Response | Promise<Response>

function mockApi(routes: Record<string, Handler>) {
  const calls: { key: string; body: unknown }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (req: Request) => {
      const key = `${req.method} ${new URL(req.url).pathname.replace(/^\/api/, '')}`
      const text = await req.clone().text()
      calls.push({ key, body: text ? JSON.parse(text) : undefined })
      const h = routes[key]
      return h ? h(req) : jsonResponse({ title: 'Not Found', status: 404 }, 404)
    }),
  )
  return calls
}

afterEach(() => vi.unstubAllGlobals())

const digest: Notification = {
  id: '3d6f0a2e-0000-4000-8000-000000000001',
  householdId: '0190a1b2-0000-7000-8000-0000000000a1',
  kind: 'expiry_digest',
  title: '1 expired · 2 expiring soon',
  body: 'Expired\n• Milk (Fridge), yesterday',
  createdAt: '2026-11-27T13:00:00Z',
  read: false,
}

test('the bell shows unread count, lists the inbox and marks read', async () => {
  const calls = mockApi({
    'GET /v1/notifications': () => jsonResponse({ items: [digest], unread: 1 }),
    'POST /v1/notifications/read': () => new Response(null, { status: 204 }),
  })
  renderApp('/settings')
  const bell = await screen.findByRole('button', { name: 'Notifications, 1 unread' })
  await userEvent.click(bell)
  expect(await screen.findByText('1 expired · 2 expiring soon')).toBeInTheDocument()
  expect(screen.getByText(/Milk \(Fridge\), yesterday/)).toBeInTheDocument()

  await userEvent.click(screen.getByRole('button', { name: /1 expired/ }))
  await waitFor(() =>
    expect(calls.find((c) => c.key === 'POST /v1/notifications/read')?.body).toEqual({
      ids: [digest.id],
    }),
  )
  await userEvent.click(screen.getByRole('button', { name: 'Mark all read' }))
  await waitFor(() =>
    expect(calls.filter((c) => c.key === 'POST /v1/notifications/read').at(-1)?.body).toEqual({}),
  )
})

test('a key that runs out leads to the key', async () => {
  const id = '3d6f0a2e-0000-4000-8000-0000000000aa'
  const calls = mockApi({
    'GET /v1/notifications': () =>
      jsonResponse({
        items: [
          {
            ...digest,
            kind: 'api_key_expiring',
            title: '“Siri” stops working on January 15',
            body: 'Make a new one.',
            payload: { accessId: id },
          },
        ],
        unread: 1,
      }),
    'POST /v1/notifications/read': () => new Response(null, { status: 204 }),
  })
  const { router } = renderApp('/settings', { me: { ...adminMe, publicApi: true } })
  await userEvent.click(await screen.findByRole('button', { name: 'Notifications, 1 unread' }))
  await userEvent.click(await screen.findByRole('link', { name: /“Siri” stops working/ }))
  expect(router.state.location.pathname).toBe(`/settings/apps/${id}`)
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(calls.find((c) => c.key === 'POST /v1/notifications/read')?.body).toEqual({
    ids: [digest.id],
  })
})

const prefs: Preferences = {
  digestTime: '08:00',
  leadDays: 2,
  lowAlerts: true,
  thawAlerts: true,
}

test('preferences save, sending only what changed', async () => {
  const calls = mockApi({
    'GET /v1/notifications': () => jsonResponse({ items: [], unread: 0 }),
    'GET /v1/notifications/preferences': () => jsonResponse(prefs),
    'PUT /v1/notifications/preferences': (r) =>
      r.json().then((b) => jsonResponse({ ...prefs, ...b })),
  })
  renderApp('/settings/notifications')
  const days = await screen.findByLabelText(/Expiring soon means within/)
  expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
  await userEvent.clear(days)
  await userEvent.type(days, '5')
  await userEvent.click(screen.getByRole('switch', { name: 'Running low' }))
  await userEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() =>
    expect(calls.find((c) => c.key === 'PUT /v1/notifications/preferences')?.body).toEqual({
      leadDays: 5,
      lowAlerts: false,
    }),
  )
})
