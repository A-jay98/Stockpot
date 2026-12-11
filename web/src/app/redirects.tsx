import { Navigate, type Params, type RouteObject, useLocation, useParams } from 'react-router'

/** Replaces the current entry with `to(params)`, keeping the query string and hash. */
function Redirect({ to }: { to: (p: Params) => string }) {
  const params = useParams()
  const { search, hash } = useLocation()
  const target = to(params)
  // A target with its own query (`/capture?tab=scan`) keeps it; otherwise the old one carries over.
  return <Navigate replace to={target.includes('?') ? target + hash : target + search + hash} />
}

const move = (path: string, to: (p: Params) => string): RouteObject => ({
  path,
  element: <Redirect to={to} />,
})

/**
 * Old paths from before the A+ navigation (architecture-ux-aplus §1), so bookmarks, the
 * installed PWA's share target and links in old Telegram messages keep working.
 */
export const legacyRedirects: RouteObject[] = [
  move('shopping', () => '/'),
  move('inventory', () => '/kitchen'),
  move('inventory/:id', (p) => `/kitchen/${p.id}`),
  move('recipes', () => '/cook'),
  move('recipes/import', () => '/cook/import'),
  move('add', () => '/capture'),
  move('add/manual', () => '/capture/manual'),
  move('add/captures', () => '/captures'),
  move('add/captures/:id', (p) => `/captures/${p.id}`),
]
