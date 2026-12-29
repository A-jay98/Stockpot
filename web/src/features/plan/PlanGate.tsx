import { Navigate, Outlet } from 'react-router'
import { useMealPlanning } from './flag'

/** The plan's routes go to Cook while meal planning is off. */
export function PlanGate() {
  return useMealPlanning() ? <Outlet /> : <Navigate to="/cook" replace />
}
