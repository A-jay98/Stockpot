import { useMe } from '../auth/session'

/** Whether the public API is switched on; known offline from the last seen account. */
export function usePublicApi(): boolean {
  return useMe().data?.publicApi === true
}
