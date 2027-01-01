import { Navigate, Outlet } from 'react-router'
import { usePublicApi } from './flag'

/** Connected apps' routes go to Settings while the public API is off. */
export function AccessGate() {
  return usePublicApi() ? <Outlet /> : <Navigate to="/settings" replace />
}
