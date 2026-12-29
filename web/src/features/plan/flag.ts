import { useMe } from '../auth/session'

/** Whether meal planning is switched on; known offline from the last seen account. */
export function useMealPlanning(): boolean {
  return useMe().data?.mealPlanning === true
}
