import 'fake-indexeddb/auto'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { db } from '../../offline/db'
import { adminMe, jsonResponse, renderApp } from '../../test-utils'
import { lastMe } from '../auth/session'

const HH = adminMe.activeHouseholdId as string
let calls: { url: string; body: unknown }[] = []

beforeEach(async () => {
  calls = []
  vi.stubGlobal('fetch', async (req: Request) => {
    const body = req.method === 'POST' ? await req.json() : undefined
    calls.push({ url: req.url, body })
    if (req.url.endsWith('/v1/invites'))
      return jsonResponse(
        { invite: {}, code: 'c', url: 'https://stockpot.example/invite#code' },
        201,
      )
    if (req.url.endsWith('/v1/reports')) return jsonResponse({ id: 'r1' }, 201)
    throw new TypeError('offline')
  })
  await db.meta.put({ key: 'sync.household', value: HH })
})

afterEach(async () => {
  localStorage.clear()
  vi.unstubAllGlobals()
  await Promise.all(db.tables.map((t) => t.clear()))
})

test('More lists every section; Admin only for admins', async () => {
  renderApp('/more')
  for (const label of ['Household · Home', 'Capture', 'Shopping', 'App'])
    expect(screen.getByRole('region', { name: label })).toBeInTheDocument()
  expect(
    within(screen.getByRole('region', { name: 'App' })).getByRole('link', { name: /Admin/ }),
  ).toHaveAttribute('href', '/admin')
  expect(screen.getByRole('link', { name: /Quick add history/ })).toHaveAttribute(
    'href',
    '/captures',
  )
})

test('members see no Admin and cannot invite', () => {
  renderApp('/more', {
    me: {
      ...adminMe,
      user: { ...adminMe.user, systemRole: 'user' },
      households: [{ householdId: HH, name: 'Home', role: 'member', disabled: false }],
    },
  })
  expect(
    within(screen.getByRole('region', { name: 'App' })).queryByRole('link', { name: /Admin/ }),
  ).toBeNull()
  // Members can't invite; the row says who can.
  expect(screen.getByText('Ask the household’s owner')).toBeInTheDocument()
})

test('Invite someone makes a member invite link for this household', async () => {
  const user = userEvent.setup()
  renderApp('/more')
  await user.click(screen.getByRole('button', { name: /Invite someone/ }))
  await user.type(await screen.findByLabelText(/Who is it for/), 'Sam')
  await user.click(screen.getByRole('button', { name: 'Create invite link' }))
  expect(
    await screen.findByDisplayValue('https://stockpot.example/invite#code'),
  ).toBeInTheDocument()
  expect(calls.find((c) => c.url.endsWith('/v1/invites'))?.body).toEqual({
    householdId: HH,
    role: 'member',
    note: 'Sam',
  })
})

test('Report a problem: pick one of your items, then report it', async () => {
  await db.product.put({
    householdId: HH,
    createdAt: '2026-11-01T12:00:00Z',
    updatedAt: '2026-11-01T12:00:00Z',
    rev: 1,
    id: 'p-salt',
    name: 'Salt',
    brand: null,
    ingredientId: null,
    extraIngredientIds: [],
    categoryId: null,
    icon: null,
    defaultStoreId: null,
    defaultQty: null,
    defaultUnit: null,
    package: null,
    defaultLocationKind: null,
    shelfLife: null,
    matchSource: 'rule',
    matchConfidence: 1,
    enrichState: 'done',
    enrichAttempts: 0,
    offCode: null,
    note: null,
  })
  const user = userEvent.setup()
  renderApp('/more')
  await user.click(screen.getByRole('button', { name: /Report a problem/ }))
  const field = await screen.findByLabelText('Item to report')
  await user.type(field, 'Salt')
  await user.click(
    within(await screen.findByRole('list', { name: 'Suggestions' })).getByRole('button', {
      name: /^Salt/,
    }),
  )
  await user.click(await screen.findByRole('button', { name: 'Send report' }))
  await waitFor(() =>
    expect(calls.find((c) => c.url.endsWith('/v1/reports'))?.body).toEqual({
      kind: 'wrong_unit',
      source: 'product',
      subjectId: 'p-salt',
    }),
  )
})

test('Show when I’m shopping is a live switch, not a dimmed placeholder row', async () => {
  lastMe.set(adminMe) // as after sign-in; the opt-in is kept per household and user
  const user = userEvent.setup()
  renderApp('/more')
  const toggle = screen.getByRole('switch', { name: 'Show when I’m shopping' })
  expect(toggle.closest('.opacity-60')).toBeNull()
  expect(toggle).toHaveAttribute('aria-checked', 'false')
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-checked', 'true')
  await waitFor(async () =>
    expect((await db.outbox.toArray()).map((o) => o.type)).toContain('shopping.presence.set'),
  )
})
