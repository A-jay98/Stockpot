import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import { jsonResponse, onboardedState, renderApp } from '../../test-utils'
import { latestWhatsNewId, TOUR_VERSION, tourCards, whatsNew } from './registry'
import { dueTourCards, merge, type Onboarding, tipDue, tourDone, unreadWhatsNew } from './state'

const fresh: Onboarding = { seen: {}, whatsNewSeen: '', knownUntil: '', new: true }

function mockApi(onboarding: Onboarding) {
  const patches: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (req: Request) => {
      const path = new URL(req.url).pathname.replace(/^\/api/, '')
      if (path === '/v1/me/onboarding' && req.method === 'PATCH') {
        const body = await req.json()
        patches.push(body)
        return jsonResponse(merge(onboarding, body))
      }
      if (path === '/v1/notifications') return jsonResponse({ items: [], unread: 0 })
      return jsonResponse({ title: 'Not Found', status: 404 }, 404)
    }),
  )
  return patches
}

afterEach(() => vi.unstubAllGlobals())

test('rules: new users get the whole tour and no What’s new until it is done', () => {
  expect(dueTourCards(fresh)).toHaveLength(tourCards.length)
  expect(unreadWhatsNew(fresh)).toEqual([])
  expect(tipDue(fresh, 'tip.shopping.start')).toBe(false) // tour first
  expect(tourDone(fresh)).toEqual({
    seen: { welcome: TOUR_VERSION },
    whatsNewSeen: latestWhatsNewId,
  })
  const done = merge(fresh, tourDone(fresh))
  expect(dueTourCards(done)).toEqual([])
  expect(unreadWhatsNew(done)).toEqual([])
  expect(tipDue(done, 'tip.shopping.start')).toBe(true)
})

test('rules: existing users get What’s new and only tips for later features', () => {
  const existing: Onboarding = {
    seen: { welcome: 1 },
    whatsNewSeen: '',
    knownUntil: '2026-12-09',
    new: false,
  }
  expect(dueTourCards(existing)).toEqual([])
  expect(unreadWhatsNew(existing)).toEqual(whatsNew)
  expect(tipDue(existing, 'tip.shopping.start')).toBe(false)
  expect(tipDue({ ...existing, knownUntil: '2026-12-01' }, 'tip.shopping.start')).toBe(true)
  // Seen versions only go up; resetTips keeps the tour.
  const m = merge({ ...existing, seen: { welcome: 2, 'tip.a': 1 } }, { seen: { welcome: 1 } })
  expect(m.seen).toEqual({ welcome: 2, 'tip.a': 1 })
  expect(merge(m, { resetTips: true }).seen).toEqual({ welcome: 2 })
})

test('a new user sees the tour; skipping saves it as done', async () => {
  const patches = mockApi(fresh)
  renderApp('/', { onboarding: fresh })
  const tour = await screen.findByRole('dialog', { name: 'Welcome tour' })
  expect(within(tour).getByText('Welcome to Stockpot')).toBeInTheDocument()
  await userEvent.click(within(tour).getByRole('button', { name: 'Next' }))
  await userEvent.click(within(tour).getByRole('button', { name: 'Skip' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  expect(patches).toEqual([{ seen: { welcome: TOUR_VERSION }, whatsNewSeen: latestWhatsNewId }])
})

test('one tip at a time, and Got it saves it', async () => {
  const state = { ...onboardedState, knownUntil: '' }
  const patches = mockApi(state)
  renderApp('/shopping', { onboarding: state })
  const tip = await screen.findByRole('complementary', { name: 'Tip' })
  expect(within(tip).getByText('Shopping in the store?')).toBeInTheDocument()
  expect(screen.getAllByRole('complementary', { name: 'Tip' })).toHaveLength(1)
  await userEvent.click(within(tip).getByRole('button', { name: 'Got it' }))
  await waitFor(() =>
    expect(screen.queryByRole('complementary', { name: 'Tip' })).not.toBeInTheDocument(),
  )
  expect(patches).toEqual([{ seen: { 'tip.shopping.start': 1 } }])
})

test('unread What’s new counts on the bell and is read when opened', async () => {
  const title = whatsNew[0]?.title ?? ''
  const state = { ...onboardedState, whatsNewSeen: '' }
  const patches = mockApi(state)
  renderApp('/settings', { onboarding: state })
  const bell = await screen.findByRole('button', {
    name: `Notifications, ${whatsNew.length} unread`,
  })
  await userEvent.click(bell)
  expect(await screen.findByText(title)).toBeInTheDocument()
  await waitFor(() => expect(patches).toEqual([{ whatsNewSeen: latestWhatsNewId }]))
  // Still listed while the sheet is open.
  expect(screen.getByText(title)).toBeInTheDocument()
})

test('Settings replays the tour', async () => {
  mockApi(onboardedState)
  renderApp('/settings')
  await userEvent.click(await screen.findByRole('button', { name: /Replay the tour/ }))
  const tour = await screen.findByRole('dialog', { name: 'Welcome tour' })
  await userEvent.click(within(tour).getByRole('button', { name: 'Skip' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})
