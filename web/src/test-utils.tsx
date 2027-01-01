import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { routes } from './app/router'
import { type Me, meKey } from './features/auth/session'
import { latestWhatsNewId } from './features/onboarding/registry'
import { type Onboarding, onboardingKey } from './features/onboarding/state'
import { Toaster } from './ui'

/** A signed-in admin who owns one household. */
export const adminMe: Me = {
  user: {
    id: '0190a1b2-0000-7000-8000-000000000001',
    displayName: 'AJ',
    status: 'active',
    systemRole: 'admin',
    createdAt: '2026-11-23T00:00:00Z',
  },
  households: [
    {
      householdId: '0190a1b2-0000-7000-8000-0000000000a1',
      name: 'Home',
      role: 'owner',
      disabled: false,
    },
    {
      householdId: '0190a1b2-0000-7000-8000-0000000000a2',
      name: 'Cabin',
      role: 'member',
      disabled: false,
    },
  ],
  activeHouseholdId: '0190a1b2-0000-7000-8000-0000000000a1',
  maxPeople: 5,
  mealPlanning: false,
  publicApi: false,
}

/** Someone who has done the tour, read What's new and gets no tips. */
export const onboardedState: Onboarding = {
  seen: { welcome: 1 },
  whatsNewSeen: latestWhatsNewId,
  knownUntil: '9999-12-31',
  new: false,
}

/**
 * Renders the real route tree at `path` with a fresh, retry-free query client.
 * `me` seeds the session (default: a signed-in admin; null: signed out); `onboarding`
 * seeds the tour/tips state (default: done, so no tour or tips get in the way).
 */
export function renderApp(
  path = '/',
  { me = adminMe, onboarding = onboardedState }: { me?: Me | null; onboarding?: Onboarding } = {},
) {
  const router = createMemoryRouter(routes, { initialEntries: [path] })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(meKey, me)
  queryClient.setQueryData(onboardingKey, onboarding)
  const result = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <Toaster />
    </QueryClientProvider>,
  )
  return { router, queryClient, ...result }
}

export function jsonResponse(body: unknown, status = 200, contentType = 'application/json') {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': contentType } })
}
