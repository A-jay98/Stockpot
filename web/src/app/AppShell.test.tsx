import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { jsonResponse, renderApp } from '../test-utils'

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      jsonResponse({ status: 'ok', version: 'r7', commit: 'abc', builtAt: '', checks: {} }),
    ),
  )
})
afterEach(() => {
  vi.unstubAllGlobals()
})

const tabNames = (nav: HTMLElement) =>
  [...nav.querySelectorAll('a, button')].map(
    (el) => el.getAttribute('aria-label') ?? el.textContent,
  )

test('tab bar is List · Kitchen · + · Cook · More, List first', () => {
  renderApp('/')
  const tabs = screen.getByRole('navigation', { name: 'Tabs' })
  expect(tabNames(tabs)).toEqual(['List', 'Kitchen', 'Add to List', 'Cook', 'More'])
  expect(within(tabs).getByRole('link', { name: 'List' })).toHaveAttribute('aria-current', 'page')
  expect(screen.getByRole('heading', { name: 'List', level: 1 })).toBeInTheDocument()
  // The sidebar (wide screens) has the same order.
  const side = screen.getByRole('navigation', { name: 'Main' })
  expect(tabNames(side).slice(0, 5)).toEqual(['Add to List', 'List', 'Kitchen', 'Cook', 'More'])
})

test('+ follows the tab: Kitchen adds to Kitchen, everything else to the List', async () => {
  const user = userEvent.setup()
  renderApp('/kitchen')
  const tabs = screen.getByRole('navigation', { name: 'Tabs' })
  expect(within(tabs).getByText('to Kitchen')).toBeInTheDocument()
  await user.click(within(tabs).getByRole('button', { name: 'Add to Kitchen' }))
  const sheet = await screen.findByRole('dialog', { name: 'Add' })
  expect(within(sheet).getByRole('radio', { name: 'To Kitchen' })).toBeChecked()
  await user.click(within(sheet).getByRole('button', { name: 'Done' }))

  await user.click(within(tabs).getByRole('link', { name: 'Cook' }))
  expect(within(tabs).getByText('to List')).toBeInTheDocument()
  await user.click(within(tabs).getByRole('button', { name: 'Add to List' }))
  expect(
    within(await screen.findByRole('dialog', { name: 'Add' })).getByRole('radio', {
      name: 'To List',
    }),
  ).toBeChecked()
})

test('tabs navigate, and sub-pages keep their tab current', async () => {
  const user = userEvent.setup()
  const { router } = renderApp('/')
  const tabs = screen.getByRole('navigation', { name: 'Tabs' })
  await user.click(within(tabs).getByRole('link', { name: 'Kitchen' }))
  expect(router.state.location.pathname).toBe('/kitchen')
  expect(screen.getByRole('heading', { name: 'Kitchen', level: 1 })).toBeInTheDocument()
  await user.click(within(tabs).getByRole('link', { name: 'More' }))
  expect(screen.getByRole('heading', { name: 'More', level: 1 })).toBeInTheDocument()
  await user.click(screen.getByRole('link', { name: /Stores & walking order/ }))
  expect(router.state.location.pathname).toBe('/settings/stores')
  expect(within(tabs).getByRole('link', { name: 'More' })).toHaveAttribute('aria-current', 'page')
})

test('recipe pages belong to the Cook tab', () => {
  renderApp('/recipes/r-1')
  const tabs = screen.getByRole('navigation', { name: 'Tabs' })
  expect(within(tabs).getByRole('link', { name: 'Cook' })).toHaveAttribute('aria-current', 'page')
})

test('More has the account sheet with the server version', async () => {
  const user = userEvent.setup()
  renderApp('/more')
  await user.click(screen.getByRole('button', { name: /Theme, household/ }))
  expect(await screen.findByText('Server r7')).toBeInTheDocument()
})

test('says so when the server is down', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('offline')
    }),
  )
  const user = userEvent.setup()
  renderApp('/more')
  await user.click(screen.getByRole('button', { name: /Theme, household/ }))
  expect(await screen.findByText('Server unreachable')).toBeInTheDocument()
})

test.each([
  ['/shopping', '/', ''],
  ['/inventory?show=soon', '/kitchen', '?show=soon'],
  ['/inventory/s-1', '/kitchen/s-1', ''],
  ['/recipes?tab=saved', '/cook', '?tab=saved'],
  ['/recipes/import?url=x', '/cook/import', '?url=x'],
  ['/add?tab=scan', '/capture', '?tab=scan'],
  ['/add/captures/c-1', '/captures/c-1', ''],
])('old path %s redirects to %s', async (from, pathname, search) => {
  const { router } = renderApp(from)
  await waitFor(() => expect(router.state.location.pathname).toBe(pathname))
  expect(router.state.location.search).toBe(search)
  // Replaced, not pushed: Back doesn't bounce into the redirect again.
  expect(router.state.historyAction).toBe('REPLACE')
})

test('admin route group renders its own layout', async () => {
  renderApp('/admin/audit')
  expect(await screen.findByRole('navigation', { name: 'Admin' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'Audit log' })).toBeInTheDocument()
})

test('unknown paths show not found', () => {
  renderApp('/nope')
  expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
})
