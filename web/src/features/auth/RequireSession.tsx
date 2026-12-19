import type { ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router'
import { NoFamily } from './NoFamily'
import { pendingInvite, useMe } from './session'

/**
 * Gate for signed-in screens: no session → sign-in; an invite opened before signing in →
 * back to it; no household (none yet, or paused) → the welcome screen. Admin-only screens add
 * their own guard.
 */
export function RequireSession({ children }: { children: ReactNode }) {
  const me = useMe()
  const { pathname, search } = useLocation()

  if (me.isPending) return <div aria-busy="true" className="min-h-dvh" />
  if (me.isError) throw me.error
  if (!me.data)
    return <Navigate to={`/login?next=${encodeURIComponent(pathname + search)}`} replace />
  // Back from signing in (or signing up) at Pocket ID with an invite to finish.
  if (pendingInvite.get()) return <Navigate to="/invite" replace />
  // Admin pages work without a household; everything else is household-scoped.
  if (!me.data.activeHouseholdId && !pathname.startsWith('/admin')) return <NoFamily me={me.data} />
  return children
}
