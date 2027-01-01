import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import type { Access, AccessOverview } from '../features/access/api'
import { adminMe, jsonResponse, renderApp } from '../test-utils'

const item = (over: Partial<Access>): Access => ({
  id: 'a1',
  kind: 'oauth',
  name: 'Hallway screen',
  scopes: ['list:read'],
  householdId: 'h1',
  householdName: 'Home',
  clientId: 'hallway',
  userName: 'AJ',
  createdAt: '2026-12-12T10:00:00Z',
  canAllow: false,
  ...over,
})
const key = item({
  id: 'k1',
  kind: 'key',
  name: 'Siri',
  userName: 'Sam',
  clientId: undefined,
  expiresAt: '2099-01-01T00:00:00Z',
})

const setting = (k: string) => ({
  key: k,
  kind: 'string',
  scope: 'system',
  description: `About ${k}`,
  secret: false,
  isSet: false,
  default: '',
  value: '',
})

function mockApi(items: Access[]) {
  const state: AccessOverview = {
    items,
    publicApi: true,
    staticKeys: true,
    apiUrl: 'https://stockpot.example.com/api/public/v1',
    resource: 'https://stockpot.example.com/api/public',
  }
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname.replace(/^\/api/, '')
      const call = `${req.method} ${path}`
      if (call === 'GET /v1/me') return jsonResponse(adminMe)
      if (call === 'GET /v1/admin/api-access') return jsonResponse(state)
      if (call === 'GET /v1/admin/settings')
        return jsonResponse({ items: ['api.script_client_id', 'llm.model'].map(setting) })
      if (req.method === 'PUT') {
        const { value } = (await req.json()) as { value: boolean }
        calls.push(`${call} ${value}`)
        if (path.endsWith('static_keys')) state.staticKeys = value
        else state.publicApi = value
        return jsonResponse({ ...setting(path.split('/').at(-1) ?? ''), value })
      }
      if (req.method === 'POST') {
        calls.push(call)
        return jsonResponse(items[0])
      }
      return jsonResponse({ title: 'Not Found', status: 404 }, 404)
    }),
  )
  return calls
}

afterEach(() => vi.unstubAllGlobals())

test('turning static keys off asks first, and on again doesn’t', async () => {
  const user = userEvent.setup()
  const calls = mockApi([item({}), key])
  renderApp('/admin/api')
  const toggle = await screen.findByRole('switch', { name: 'Static keys' })
  await user.click(toggle)
  const ask = screen.getByRole('dialog', { name: 'Turn static keys off?' })
  expect(ask).toHaveTextContent('1 works now')
  await user.click(within(ask).getByRole('button', { name: 'Cancel' }))
  expect(calls).toEqual([])

  await user.click(toggle)
  await user.click(screen.getByRole('button', { name: 'Turn off' }))
  const row = await screen.findByRole('button', { name: /Siri/ })
  await waitFor(() => expect(row).toHaveTextContent('Off'))
  expect(screen.getByRole('button', { name: /Hallway screen/ })).toHaveTextContent('On')
  await user.click(toggle)
  await waitFor(() => expect(row).toHaveTextContent('On'))
  expect(calls).toEqual([
    'PUT /v1/admin/settings/flag.static_keys false',
    'PUT /v1/admin/settings/flag.static_keys true',
  ])
})

test('ends anyone’s key after asking, and allows an app again', async () => {
  const user = userEvent.setup()
  const calls = mockApi([item({ endedAt: '2027-01-01T00:00:00Z', canAllow: true }), key])
  renderApp('/admin/api')
  await user.click(await screen.findByRole('button', { name: /Siri/ }))
  await user.click(screen.getByRole('button', { name: 'Revoke key' }))
  const ask = screen.getByRole('dialog', { name: 'Revoke Siri?' })
  await user.click(within(ask).getByRole('button', { name: 'Revoke key' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(await screen.findByText('Key revoked')).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: /Hallway screen.*Disconnected/ }))
  await user.click(screen.getByRole('button', { name: 'Allow again' }))
  await waitFor(() =>
    expect(calls).toEqual([
      'POST /v1/admin/api-access/k1/end',
      'POST /v1/admin/api-access/a1/allow',
    ]),
  )
})

test('shows the setup addresses and only the API’s settings', async () => {
  mockApi([])
  renderApp('/admin/api')
  expect(await screen.findByText('Nothing is connected yet.')).toBeInTheDocument()
  expect(screen.getByText('https://stockpot.example.com/api/public')).toBeInTheDocument()
  expect(await screen.findByText('About api.script_client_id')).toBeInTheDocument()
  expect(screen.queryByText('About llm.model')).not.toBeInTheDocument()
})
