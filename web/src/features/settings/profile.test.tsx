import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { jsonResponse, renderApp } from '../../test-utils'
import { setColourfulIcons } from '../../ui/food-icons/preference'
import { describeAgent, type Session } from './profile-api'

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

afterEach(() => {
  vi.unstubAllGlobals()
  setColourfulIcons(true)
})

const here: Session = {
  id: '0190a1b2-0000-7000-8000-00000000c001',
  createdAt: '2026-11-23T00:00:00Z',
  lastSeenAt: '2026-11-29T00:00:00Z',
  expiresAt: '2026-12-29T00:00:00Z',
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1',
  current: true,
}
const other: Session = {
  ...here,
  id: '0190a1b2-0000-7000-8000-00000000c002',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36',
  current: false,
}

test('colourful food icons are on by default and toggled from Settings', async () => {
  localStorage.clear()
  mockApi({ 'GET /v1/notifications': () => jsonResponse({ items: [], unread: 0 }) })
  renderApp('/settings')
  const toggle = await screen.findByRole('switch', { name: 'Colourful food icons' })
  expect(toggle).toHaveAttribute('aria-checked', 'true')
  await userEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  expect(localStorage.getItem('stockpot.colourfulFoodIcons')).toBe('0')
  await userEvent.click(toggle)
  expect(localStorage.getItem('stockpot.colourfulFoodIcons')).toBeNull()
  expect(screen.getByRole('link', { name: /Profile/ })).toHaveAttribute('href', '/settings/profile')
})

test('profile: name and passkeys link to Pocket ID; sign out another device', async () => {
  let sessions = [here, other]
  mockApi({
    'GET /v1/notifications': () => jsonResponse({ items: [], unread: 0 }),
    'GET /v1/meta': () =>
      jsonResponse({
        version: '0.1.0',
        tag: 'r7',
        commit: 'abc',
        serverTime: '2026-12-19T00:00:00Z',
        signIn: {
          configured: true,
          signupConfigured: true,
          accountUrl: 'https://id.test/settings/account',
        },
      }),
    'GET /v1/me/sessions': () => jsonResponse(sessions),
    [`DELETE /v1/me/sessions/${other.id}`]: () => {
      sessions = [here]
      return new Response(null, { status: 204 })
    },
  })
  const user = userEvent.setup()
  renderApp('/settings/profile')

  const account = await screen.findByRole('region', { name: 'Account' })
  expect(within(account).getByRole('heading', { name: 'AJ' })).toBeInTheDocument()
  expect(await within(account).findByRole('link', { name: 'Open Pocket ID' })).toHaveAttribute(
    'href',
    'https://id.test/settings/account',
  )
  expect(screen.queryByLabelText('Display name')).not.toBeInTheDocument()

  const devices = await screen.findByRole('region', { name: 'Signed-in devices' })
  expect(within(devices).getByText('This device')).toBeInTheDocument()
  expect(within(devices).getByText('Chrome on Windows')).toBeInTheDocument()
  await user.click(within(devices).getByRole('button', { name: 'Sign out' }))
  await waitFor(() =>
    expect(within(devices).queryByText('Chrome on Windows')).not.toBeInTheDocument(),
  )
})

test('describeAgent names browser and platform', () => {
  expect(describeAgent(here.userAgent)).toBe('Safari on iPhone')
  expect(describeAgent(other.userAgent)).toBe('Chrome on Windows')
  expect(describeAgent('curl/8')).toBe('Unknown device')
})

test('admin panel has a visible way back to the app', async () => {
  mockApi({})
  renderApp('/admin/audit')
  const back = await screen.findAllByRole('link', { name: 'Back to app' })
  expect(back.length).toBeGreaterThan(0)
  for (const l of back) expect(l).toHaveAttribute('href', '/')
})
