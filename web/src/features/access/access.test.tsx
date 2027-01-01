import { readFileSync } from 'node:fs'
import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { adminMe, jsonResponse, renderApp } from '../../test-utils'
import type { Access, AccessOverview } from './api'
import { brief } from './scopes'
import { deviceScript } from './script'
import { lastUsed } from './when'

const me = { ...adminMe, publicApi: true }
const [home, cabin] = me.households.map((h) => h.householdId) as [string, string]
const KEY = 'stockpot_key_TESTONLYnotarealkey'

const screenApp: Access = {
  id: 'a1',
  kind: 'oauth',
  name: 'Hallway screen',
  scopes: ['kitchen:read', 'list:read'],
  householdId: home,
  householdName: 'Home',
  clientId: 'hallway',
  createdAt: '2026-12-12T10:00:00Z',
  canAllow: false,
}
const button: Access = {
  id: 'k1',
  kind: 'key',
  name: 'Kitchen button',
  scopes: ['list:add'],
  householdId: home,
  householdName: 'Home',
  createdAt: '2026-12-20T10:00:00Z',
  expiresAt: '2099-01-02T12:00:00Z',
  canAllow: false,
}
const overview: AccessOverview = {
  items: [screenApp, button],
  publicApi: true,
  staticKeys: true,
  apiUrl: 'https://stockpot.example.com/api/public/v1',
  resource: 'https://stockpot.example.com/api/public',
  signInServer: 'https://id.example.com',
  devicePage: 'https://id.example.com/device',
  scriptClientId: 'scripts-sample',
}

type Call = { call: string; body: unknown }

/** A server that keeps the overview and applies what the screens ask for. */
function mockApi(start: Partial<AccessOverview> = {}, create?: () => Response) {
  let state = { ...overview, ...start }
  const calls: Call[] = []
  const change = (id: string, patch: Partial<Access>) => {
    const next = { ...(state.items.find((a) => a.id === id) as Access), ...patch }
    state = { ...state, items: state.items.map((a) => (a.id === id ? next : a)) }
    if (next.kind === 'key' && next.endedAt)
      state = { ...state, items: state.items.filter((a) => a.id !== id) }
    return jsonResponse(next)
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname.replace(/^\/api/, '')
      const call = `${req.method} ${path}`
      const body = req.method === 'GET' ? undefined : await req.json().catch(() => undefined)
      const id = path.split('/')[4] ?? ''
      if (call === 'GET /v1/me') return jsonResponse(me)
      if (call === 'GET /v1/me/api-access') return jsonResponse(state)
      if (path.startsWith('/v1/me/api-')) calls.push({ call, body })
      if (call === 'POST /v1/me/api-keys')
        return create?.() ?? jsonResponse({ key: KEY, access: button }, 201)
      if (path.endsWith('/end'))
        return change(id, { endedAt: '2027-01-01T00:00:00Z', canAllow: true })
      if (path.endsWith('/allow')) return change(id, { endedAt: undefined, canAllow: false })
      if (req.method === 'PATCH') return change(id, body as Partial<Access>)
      return jsonResponse({ title: 'Not Found', status: 404 }, 404)
    }),
  )
  return calls
}

beforeEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('with the public API off', () => {
  test('Settings has no row and every route goes back to Settings', async () => {
    mockApi()
    for (const path of ['', '/connect', '/new-key', '/guide', '/a1']) {
      const { router, unmount } = renderApp(`/settings/apps${path}`)
      await waitFor(() => expect(router.state.location.pathname).toBe('/settings'))
      expect(screen.queryByText('Connected apps')).not.toBeInTheDocument()
      unmount()
    }
  })
})

describe('Connected apps', () => {
  test('lists apps and keys, and says keys aren’t recommended', async () => {
    mockApi()
    renderApp('/settings', { me })
    await userEvent.click(await screen.findByRole('link', { name: /Connected apps/ }))
    const apps = await screen.findByRole('region', { name: 'Signed in with J ID' })
    expect(within(apps).getByRole('link')).toHaveTextContent(
      'Hallway screenSee the List and 1 more · Not yet',
    )
    const keys = screen.getByRole('region', { name: /Static keys/ })
    expect(keys).toHaveTextContent('Not recommended')
    expect(within(keys).getByRole('link', { name: /Kitchen button/ })).toHaveTextContent(
      /Add to the List · until .*2099/,
    )
  })

  test('says so when there is nothing yet and when an admin turned keys off', async () => {
    mockApi({ items: [], staticKeys: false })
    renderApp('/settings/apps', { me })
    expect(await screen.findByText(/Nothing yet/)).toBeInTheDocument()
    expect(screen.getByText('An admin has turned static keys off.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Create a static key' })).not.toBeInTheDocument()
  })

  test('says it needs a connection when offline, and offers a retry on an error', async () => {
    mockApi()
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    const first = renderApp('/settings/apps', { me })
    expect(await screen.findByText(/need a connection/)).toBeInTheDocument()
    first.unmount()
    online.mockReturnValue(true)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ title: 'Broken', status: 500 }, 500)),
    )
    renderApp('/settings/apps', { me })
    expect(await screen.findByText('Broken')).toBeInTheDocument()
    mockApi()
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('Hallway screen')).toBeInTheDocument()
  })
})

describe('one app or key', () => {
  test('an app moves household, is renamed, disconnected and allowed again', async () => {
    const user = userEvent.setup()
    const calls = mockApi()
    renderApp('/settings/apps/a1', { me })
    await user.click(await screen.findByRole('button', { name: 'Change household' }))
    await user.click(screen.getByRole('radio', { name: 'Cabin' }))
    expect(calls).toEqual([]) // arrow keys select too, so only Save moves it
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Rename' }))
    const sheet = screen.getByRole('dialog')
    expect(sheet).toHaveTextContent('someone in your household connects the same app')
    await user.clear(within(sheet).getByRole('textbox', { name: 'Name' }))
    await user.type(within(sheet).getByRole('textbox', { name: 'Name' }), ' Tablet {Enter}')
    expect(await screen.findByRole('heading', { name: 'Tablet' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Disconnect' }))
    await user.click(await screen.findByRole('button', { name: 'Allow again' }))
    expect(await screen.findByRole('button', { name: 'Disconnect' })).toBeInTheDocument()
    expect(calls).toEqual([
      { call: 'PATCH /v1/me/api-access/a1', body: { householdId: cabin } },
      { call: 'PATCH /v1/me/api-access/a1', body: { name: 'Tablet' } },
      { call: 'POST /v1/me/api-access/a1/end', body: undefined },
      { call: 'POST /v1/me/api-access/a1/allow', body: undefined },
    ])
  })

  test('an app an admin disconnected can’t be allowed here', async () => {
    mockApi({ items: [{ ...screenApp, endedAt: '2027-01-01T00:00:00Z' }] })
    renderApp('/settings/apps/a1', { me })
    expect(await screen.findByText(/only an admin can allow it again/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Allow again' })).not.toBeInTheDocument()
  })

  test('a key is revoked after asking, and leaves the list', async () => {
    const user = userEvent.setup()
    const calls = mockApi()
    const { router } = renderApp('/settings/apps/k1', { me })
    await user.click(await screen.findByRole('button', { name: 'Revoke key' }))
    expect(calls).toEqual([])
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Revoke key' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/apps'))
    expect(await screen.findByText('Key revoked')).toBeInTheDocument()
    expect(screen.queryByText('Kitchen button')).not.toBeInTheDocument()
  })
})

describe('a new static key', () => {
  const toForm = async (user: ReturnType<typeof userEvent.setup>) =>
    user.click(await screen.findByRole('button', { name: 'Create a static key anyway' }))

  test('warns first, points to J ID, and ticks nothing', async () => {
    const user = userEvent.setup()
    mockApi()
    renderApp('/settings/apps/new-key', { me })
    expect(await screen.findByText('Static keys aren’t recommended')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connect with J ID instead' })).toHaveAttribute(
      'href',
      '/settings/apps/connect',
    )
    await toForm(user)
    for (const box of screen.getAllByRole('checkbox')) expect(box).not.toBeChecked()
    expect(screen.getByRole('radio', { name: '90 days' })).toBeChecked()
    expect(screen.getByRole('button', { name: 'Create key' })).toBeDisabled()
    // Going back and forth warns again.
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('Static keys aren’t recommended')).toBeInTheDocument()
  })

  test('is shown once and kept nowhere', async () => {
    const user = userEvent.setup()
    const calls = mockApi()
    const { router, queryClient } = renderApp('/settings/apps/new-key', { me })
    await toForm(user)
    await user.type(screen.getByRole('textbox', { name: 'What is it for?' }), 'Button')
    await user.click(screen.getByRole('checkbox', { name: /Add to the List/ }))
    await user.click(screen.getByRole('radio', { name: 'Cabin' }))
    await user.click(screen.getByRole('button', { name: 'Create key' }))
    expect(await screen.findByText(KEY)).toBeInTheDocument()
    expect(calls[0]?.body).toEqual({
      name: 'Button',
      scopes: ['list:add'],
      householdId: cabin,
      expiresInDays: 90,
    })

    const stored = async () =>
      JSON.stringify([
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => [q.queryKey, q.state]),
        queryClient
          .getMutationCache()
          .getAll()
          .map((m) => m.state),
        router.state.location,
        { ...localStorage },
        { ...sessionStorage },
        history.state,
        await Promise.all(db.tables.map((t) => t.toArray())),
      ])
    expect(await stored()).not.toContain(KEY)

    await user.click(screen.getByRole('button', { name: 'Copy key' }))
    expect(await navigator.clipboard.readText()).toBe(KEY)
    await user.click(screen.getByRole('link', { name: 'Done' }))
    expect(await screen.findByRole('heading', { name: 'Connected apps' })).toBeInTheDocument()
    expect(document.body.innerHTML).not.toContain(KEY)
    expect(await stored()).not.toContain(KEY)
  })

  test('stays on screen when the connection drops', async () => {
    const user = userEvent.setup()
    mockApi()
    renderApp('/settings/apps/new-key', { me })
    await toForm(user)
    await user.type(screen.getByRole('textbox', { name: 'What is it for?' }), 'Button')
    await user.click(screen.getByRole('checkbox', { name: /Add to the List/ }))
    await user.click(screen.getByRole('button', { name: 'Create key' }))
    await screen.findByText(KEY)
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
    expect(await screen.findByText(/You're offline/)).toBeInTheDocument()
    expect(screen.getByText(KEY)).toBeInTheDocument()
    online.mockReturnValue(true)
    window.dispatchEvent(new Event('online')) // TanStack Query keeps track for later tests
  })

  test('a lost answer says the key may exist', async () => {
    const user = userEvent.setup()
    mockApi({}, () => {
      throw new TypeError('network')
    })
    renderApp('/settings/apps/new-key', { me })
    await toForm(user)
    await user.type(screen.getByRole('textbox', { name: 'What is it for?' }), 'Button')
    await user.click(screen.getByRole('checkbox', { name: /Add to the List/ }))
    await user.click(screen.getByRole('button', { name: 'Create key' }))
    expect(await screen.findByText(/may have been created/)).toBeInTheDocument()
  })

  test('a refusal keeps the form as it was', async () => {
    const user = userEvent.setup()
    mockApi({}, () =>
      jsonResponse({ title: 'Conflict', status: 409, detail: 'You already have 20 keys.' }, 409),
    )
    renderApp('/settings/apps/new-key', { me })
    await toForm(user)
    await user.type(screen.getByRole('textbox', { name: 'What is it for?' }), 'Button')
    await user.click(screen.getByRole('checkbox', { name: /Add to the List/ }))
    await user.click(screen.getByRole('button', { name: 'Create key' }))
    expect(await screen.findByText('You already have 20 keys.')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'What is it for?' })).toHaveValue('Button')
  })
})

describe('connecting', () => {
  test('gives an app its addresses, and a script the whole flow', async () => {
    const user = userEvent.setup()
    mockApi()
    renderApp('/settings/apps/connect', { me })
    await user.click(await screen.findByRole('button', { name: 'Copy API address' }))
    expect(await navigator.clipboard.readText()).toBe(overview.resource)
    await user.click(screen.getByRole('radio', { name: 'A script' }))
    expect(screen.getByText('scripts-sample')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Copy the whole script' }))
    const script = await navigator.clipboard.readText()
    expect(script).toContain("CLIENT='scripts-sample'")
    expect(script).toContain('grant_type=refresh_token')
  })

  test('a script needs the shared client to be set up', async () => {
    mockApi({ scriptClientId: undefined })
    renderApp('/settings/apps/connect', { me })
    await userEvent.click(await screen.findByRole('radio', { name: 'A script' }))
    expect(await screen.findByText(/An admin has to set that up first/)).toBeInTheDocument()
  })

  test('docs/public-api.md has the same script', () => {
    expect(readFileSync('../docs/public-api.md', 'utf8')).toContain(
      deviceScript({
        signInServer: 'https://id.example.com',
        resource: 'https://stockpot.example.com/api/public',
        clientId: 'your-client-id',
      }).whole,
    )
  })

  test('the script quotes what it is given', () => {
    const { setup } = deviceScript({ signInServer: 'x', resource: 'y', clientId: "a'$(id)" })
    expect(setup).toContain(`CLIENT='a'\\''$(id)'`)
  })

  test('the guide uses the real address', async () => {
    mockApi()
    renderApp('/settings/apps/guide', { me })
    expect(await screen.findByRole('region', { name: 'Request' })).toHaveTextContent(
      'curl https://stockpot.example.com/api/public/v1/list/items',
    )
  })
})

test('scopes and times in short', () => {
  expect(brief([])).toBe('No access')
  expect(brief(['list:add'])).toBe('Add to the List')
  const now = new Date('2027-01-02T12:00:00')
  const at = (s: string) => lastUsed(new Date(s).toISOString(), now)
  expect(lastUsed(undefined, now)).toBe('Not yet')
  expect(at('2027-01-02T11:59:00')).toBe('Just now')
  expect(at('2027-01-02T11:55:00')).toBe('5 minutes ago')
  expect(at('2027-01-02T08:14:00')).toMatch(/^Today, 0?8:14/)
  expect(at('2027-01-01T23:00:00')).toBe('Yesterday')
  expect(at('2026-12-12T12:00:00')).toMatch(/2026/)
})

describe('Add with Siri', () => {
  const siriShortcutUrl = 'https://www.icloud.com/shortcuts/sample'
  const make = () => screen.findByRole('button', { name: 'Make and copy key' })

  // Toasts of earlier tests may say the same.
  const copiedBadge = () => screen.findByText('Key copied', { selector: '[data-slot=badge]' })

  // jsdom has none, and user-event's clipboard doesn't wait for promised content.
  let copied: Promise<string> | undefined
  const allowCopy = () =>
    vi.spyOn(navigator.clipboard, 'write').mockImplementation(async ([item]) => {
      copied = item?.getType('text/plain').then((b) => b.text())
      await copied
    })
  beforeEach(() => {
    copied = undefined
    vi.stubGlobal(
      'ClipboardItem',
      class {
        constructor(private content: Record<string, Promise<Blob>>) {}
        getType = (type: string) => this.content[type]
      },
    )
  })

  test('makes a key that can only add to the List and copies it without showing it', async () => {
    const user = userEvent.setup()
    const calls = mockApi({ siriShortcutUrl })
    renderApp('/settings/apps', { me })
    await user.click(await screen.findByRole('link', { name: /Add with Siri/ }))
    expect(await screen.findByRole('link', { name: 'Open in Shortcuts' })).toHaveAttribute(
      'href',
      siriShortcutUrl,
    )
    const tap = await make()
    allowCopy()
    await user.click(tap)
    expect(await copiedBadge()).toBeInTheDocument()
    expect(calls).toEqual([
      {
        call: 'POST /v1/me/api-keys',
        body: { name: 'Siri', scopes: ['list:add'], householdId: home, expiresInDays: 365 },
      },
    ])
    expect(await copied).toBe(KEY)
    expect(document.body.innerHTML).not.toContain(KEY)
  })

  test('starts the copy in the tap itself, before the key is there', async () => {
    userEvent.setup()
    mockApi({ siriShortcutUrl })
    renderApp('/settings/apps/siri', { me })
    const tap = await make()
    const write = allowCopy()
    act(() => tap.click())
    expect(write).toHaveBeenCalledOnce()
    expect(await copiedBadge()).toBeInTheDocument()
  })

  test('shows the key with a copy button when the browser won’t copy it, also offline', async () => {
    const user = userEvent.setup()
    mockApi({ siriShortcutUrl })
    renderApp('/settings/apps/siri', { me })
    vi.stubGlobal('ClipboardItem', undefined)
    await user.click(await make())
    expect(await screen.findByTestId('static-key')).toHaveTextContent(KEY)
    expect(document.activeElement).toHaveTextContent('Copy it now.')
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    act(() => void window.dispatchEvent(new Event('offline')))
    expect(screen.getByTestId('static-key')).toHaveTextContent(KEY)
    await user.click(screen.getByRole('button', { name: 'Copy key' }))
    expect(await navigator.clipboard.readText()).toBe(KEY)
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true)
    act(() => void window.dispatchEvent(new Event('online')))
  })

  test('says why no key was made, and lets you try again', async () => {
    const user = userEvent.setup()
    mockApi({ siriShortcutUrl }, () => jsonResponse({ title: 'Too many keys', status: 409 }, 409))
    renderApp('/settings/apps/siri', { me })
    const tap = await make()
    allowCopy()
    await user.click(tap)
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many keys')
    expect(screen.queryByText('Key copied', { selector: '[data-slot=badge]' })).toBeNull()
    expect(await make()).toBeEnabled()
  })

  test('is hidden without a Shortcut link or while static keys are off', async () => {
    for (const [start, why] of [
      [{}, /An admin has to add the Shortcut first/],
      [{ siriShortcutUrl, staticKeys: false }, /an admin has turned static keys off/],
    ] as const) {
      mockApi(start)
      const list = renderApp('/settings/apps', { me })
      expect(await screen.findByText('Hallway screen')).toBeInTheDocument()
      expect(screen.queryByText('Add with Siri')).not.toBeInTheDocument()
      list.unmount()
      const page = renderApp('/settings/apps/siri', { me })
      expect(await screen.findByText(why)).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Make/ })).not.toBeInTheDocument()
      page.unmount()
    }
  })
})
