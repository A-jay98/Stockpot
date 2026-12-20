import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { adminMe, jsonResponse, renderApp } from '../../test-utils'
import { inviteCodeFrom } from './NoFamily'
import { browser, fetchMe, isSafeNext, lastMe, loginURL, type Me, pendingInvite } from './session'

type Route = (url: URL, init: Request) => Response | Promise<Response>
let routes: Record<string, Route>
let calls: { key: string; body: unknown }[]

const meta = (signIn: Record<string, unknown> = {}) =>
  jsonResponse({
    version: '0.1.0',
    tag: 'r7',
    commit: 'abc',
    serverTime: '2026-12-19T00:00:00Z',
    signIn: {
      configured: true,
      signupConfigured: true,
      accountUrl: 'https://id.test/settings/account',
      ...signIn,
    },
  })

beforeEach(() => {
  calls = []
  routes = {
    'GET /api/health': () =>
      jsonResponse({ status: 'ok', version: 'r7', commit: 'abc', builtAt: '', checks: {} }),
    'GET /api/v1/meta': () => meta(),
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (req: Request) => {
      const url = new URL(req.url)
      const key = `${req.method} ${url.pathname}`
      const text = req.method === 'GET' ? '' : await req.clone().text()
      calls.push({ key, body: text ? JSON.parse(text) : undefined })
      const route = routes[key]
      if (!route) return jsonResponse({ title: 'Not Found', status: 404, code: 'not_found' }, 404)
      return route(url, req)
    }),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  lastMe.set(null)
  pendingInvite.set(null)
})

const newcomer: Me = {
  ...adminMe,
  user: { ...adminMe.user, displayName: 'Sam', systemRole: 'user' },
  households: [],
  activeHouseholdId: undefined,
}

const inviteInfo = () =>
  jsonResponse({
    kind: 'join',
    householdName: 'Home',
    role: 'member',
    expiresAt: '2026-12-20T00:00:00Z',
  })

test('signed out: app screens send you to sign-in and remember where you were', async () => {
  const { router } = renderApp('/', { me: null })
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
  expect(router.state.location.pathname).toBe('/login')
  expect(new URLSearchParams(router.state.location.search).get('next')).toBe('/')
})

test('signed out: the admin panel asks for sign-in too', async () => {
  const { router } = renderApp('/admin/users', { me: null })
  await waitFor(() => expect(router.state.location.pathname).toBe('/login'))
})

test('the sign-in button goes to Pocket ID and back to where you were', async () => {
  renderApp('/login?next=%2Fkitchen', { me: null })
  const link = await screen.findByRole('link', { name: 'Sign in with Pocket ID' })
  expect(link).toHaveAttribute('href', '/api/v1/auth/login?returnTo=%2Fkitchen')
  expect(loginURL('/')).toBe('/api/v1/auth/login')
  expect(loginURL('//evil.test')).toBe('/api/v1/auth/login')
})

test('a failed sign-in comes back with an explanation', async () => {
  renderApp('/login?error=not_in_group', { me: null })
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Ask your Stockpot admin to add you to Stockpot in Pocket ID',
  )
})

test('without a Pocket ID client the sign-in button is off', async () => {
  routes['GET /api/v1/meta'] = () => meta({ configured: false, accountUrl: undefined })
  renderApp('/login', { me: null })
  expect(await screen.findByRole('alert')).toHaveTextContent("Sign-in isn't set up")
  expect(screen.getByRole('button', { name: 'Sign in with Pocket ID' })).toBeDisabled()
})

test('signed in with no family: start one', async () => {
  const user = userEvent.setup()
  routes['GET /api/v1/me'] = () => jsonResponse(newcomer)
  routes['POST /api/v1/households'] = () => jsonResponse(adminMe, 201)
  renderApp('/', { me: newcomer })
  expect(await screen.findByRole('heading', { name: 'Welcome, Sam' })).toBeInTheDocument()
  await user.type(screen.getByLabelText(/Family name/), 'The Parks')
  await user.click(screen.getByRole('button', { name: 'Start family' }))
  await waitFor(() =>
    expect(calls.find((c) => c.key === 'POST /api/v1/households')?.body).toEqual({
      name: 'The Parks',
    }),
  )
})

test('signed in with no family: paste an invite link', async () => {
  const user = userEvent.setup()
  routes['GET /api/v1/me'] = () => jsonResponse(newcomer)
  routes['POST /api/v1/invites/inspect'] = inviteInfo
  const { router } = renderApp('/', { me: newcomer })
  await user.type(
    await screen.findByLabelText(/Invite link/),
    'https://stockpot.jamadi.me/invite#code123',
  )
  await user.click(screen.getByRole('button', { name: 'Open invite' }))
  await waitFor(() => expect(router.state.location.pathname).toBe('/invite'))
  expect(router.state.location.hash).toBe('#code123')
  expect(inviteCodeFrom('  plain  ')).toBe('plain')
})

test('invited and new to Pocket ID: a signup link, and the invite is kept for later', async () => {
  const user = userEvent.setup()
  const go = vi.spyOn(browser, 'go').mockImplementation(() => undefined)
  routes['POST /api/v1/invites/inspect'] = inviteInfo
  routes['POST /api/v1/invites/signup'] = () =>
    jsonResponse({ url: 'https://id.test/st/tok', expiresAt: '2026-12-20T00:00:00Z' })
  renderApp('/invite#abc', { me: null })
  expect(await screen.findByRole('heading', { name: 'Join Home' })).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Create an account' }))
  await waitFor(() => expect(go).toHaveBeenCalledWith('https://id.test/st/tok'))
  expect(calls.find((c) => c.key === 'POST /api/v1/invites/signup')?.body).toEqual({ code: 'abc' })
  expect(pendingInvite.get()).toBe('abc')
})

test('invited with a Pocket ID account: sign in and come back to the invite', async () => {
  const user = userEvent.setup()
  const go = vi.spyOn(browser, 'go').mockImplementation(() => undefined)
  routes['POST /api/v1/invites/inspect'] = inviteInfo
  renderApp('/invite#abc', { me: null })
  await user.click(await screen.findByRole('button', { name: 'I have a Pocket ID account' }))
  expect(go).toHaveBeenCalledWith('/api/v1/auth/login?returnTo=%2Finvite')
  expect(pendingInvite.get()).toBe('abc')
})

test('back from Pocket ID with an invite to finish: join it', async () => {
  const user = userEvent.setup()
  pendingInvite.set('abc')
  routes['GET /api/v1/me'] = () => jsonResponse(newcomer)
  routes['POST /api/v1/invites/inspect'] = inviteInfo
  routes['POST /api/v1/invites/join'] = () => jsonResponse(adminMe)
  const { router } = renderApp('/', { me: newcomer })
  await user.click(await screen.findByRole('button', { name: 'Join as Sam' }))
  await waitFor(() =>
    expect(calls.find((c) => c.key === 'POST /api/v1/invites/join')?.body).toEqual({ code: 'abc' }),
  )
  await waitFor(() => expect(router.state.location.pathname).toBe('/'))
  expect(pendingInvite.get()).toBeNull()
})

test('a used invite is forgotten', async () => {
  pendingInvite.set('old')
  routes['POST /api/v1/invites/inspect'] = () =>
    jsonResponse(
      {
        title: 'Gone',
        status: 410,
        code: 'invite_invalid',
        detail: 'This invite is invalid, used or expired.',
      },
      410,
      'application/problem+json',
    )
  renderApp('/invite', { me: newcomer })
  expect(await screen.findByRole('alert')).toHaveTextContent('invalid, used or expired')
  await waitFor(() => expect(pendingInvite.get()).toBeNull())
})

test('switching household from the account sheet', async () => {
  const user = userEvent.setup()
  const cabin = adminMe.households[1]?.householdId ?? ''
  let sent: unknown
  routes['PUT /api/v1/me/household'] = async (_u, req) => {
    sent = await req.json()
    return jsonResponse({ ...adminMe, activeHouseholdId: cabin })
  }
  renderApp('/')
  await user.click(screen.getAllByRole('button', { name: 'Account' })[0] as HTMLElement)
  await user.click(await screen.findByRole('radio', { name: 'Cabin' }))
  await waitFor(() => expect(sent).toEqual({ householdId: cabin }))
  expect(await screen.findByRole('radio', { name: 'Cabin' })).toHaveAttribute(
    'aria-checked',
    'true',
  )
})

test('sign-in only returns to same-origin paths', () => {
  expect(isSafeNext('/?x=1')).toBe(true)
  for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'evil', '', null]) {
    expect(isSafeNext(bad)).toBe(false)
  }
})

test('the last known account opens the app when the server is out of reach', async () => {
  routes['GET /api/v1/me'] = () => jsonResponse(adminMe)
  await expect(fetchMe()).resolves.toEqual(adminMe)
  expect(lastMe.get()).toEqual(adminMe)

  // Offline (fetch rejects) and server errors answer with it.
  routes['GET /api/v1/me'] = () => {
    throw new TypeError('Failed to fetch')
  }
  await expect(fetchMe()).resolves.toEqual(adminMe)
  routes['GET /api/v1/me'] = () => jsonResponse({ title: 'Bad Gateway', status: 502 }, 502)
  await expect(fetchMe()).resolves.toEqual(adminMe)

  // Other client errors still surface.
  routes['GET /api/v1/me'] = () => jsonResponse({ title: 'Forbidden', status: 403 }, 403)
  await expect(fetchMe()).rejects.toThrow()

  // A 401 means signed out: the account is forgotten.
  routes['GET /api/v1/me'] = () =>
    jsonResponse({ title: 'Unauthorized', status: 401, code: 'unauthenticated' }, 401)
  await expect(fetchMe()).resolves.toBeNull()
  expect(lastMe.get()).toBeNull()
})

test('offline with no account seen yet, the session check fails as before', async () => {
  routes['GET /api/v1/me'] = () => {
    throw new TypeError('Failed to fetch')
  }
  await expect(fetchMe()).rejects.toThrow('Failed to fetch')
})

test('signing out wins over a /v1/me answer already in flight', async () => {
  let answer: ((r: Response) => void) | undefined
  routes['GET /api/v1/me'] = () =>
    new Promise<Response>((r) => {
      answer = r
    })
  const pending = fetchMe()
  await waitFor(() => expect(answer).toBeDefined())
  lastMe.set(null) // sign-out
  answer?.(jsonResponse(adminMe))
  await expect(pending).resolves.toEqual(adminMe)
  expect(lastMe.get()).toBeNull()
})
