import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, unwrap } from '../../api/client'
import { ApiError } from '../../api/problem'
import type { components } from '../../api/schema'

type S = components['schemas']
export type Access = S['ApiAccess']
export type AccessOverview = S['ApiAccessOverview']
export type Scope = S['ApiScope']
export type NewKey = S['ApiKeyCreate']

export const accessKey = ['api-access'] as const

/** The user's apps and keys, with the addresses and switches. Never a key itself. */
export function useAccess() {
  return useQuery({
    queryKey: accessKey,
    queryFn: () => unwrap(api.GET('/v1/me/api-access')),
  })
}

export type AccessChange =
  | { do: 'update'; id: string; name?: string; householdId?: string }
  | { do: 'end'; id: string }
  | { do: 'allow'; id: string }

/** Renames, moves, ends or allows one app or key. */
export function useChangeAccess() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (c: AccessChange) => {
      const params = { path: { accessId: c.id } }
      if (c.do === 'end') return unwrap(api.POST('/v1/me/api-access/{accessId}/end', { params }))
      if (c.do === 'allow')
        return unwrap(api.POST('/v1/me/api-access/{accessId}/allow', { params }))
      const body = { name: c.name, householdId: c.householdId }
      return unwrap(api.PATCH('/v1/me/api-access/{accessId}', { params, body }))
    },
    onSuccess: (a) => {
      // A revoked key is gone from the list, as on the server.
      const gone = a.kind === 'key' && !!a.endedAt
      qc.setQueryData<AccessOverview>(
        accessKey,
        (old) =>
          old && {
            ...old,
            items: old.items.flatMap((x) => (x.id !== a.id ? [x] : gone ? [] : [a])),
          },
      )
    },
    onSettled: () => void qc.invalidateQueries({ queryKey: accessKey }),
  })
}

/**
 * Makes a static key. A plain call, not a mutation: TanStack Query keeps mutation results in its
 * cache, and the key may only live in the page that shows it.
 */
export const createKey = (body: NewKey) => unwrap(api.POST('/v1/me/api-keys', { body }))

/** Why createKey failed. Without an answer nobody knows whether the key was made. */
export const createKeyError = (e: unknown) =>
  e instanceof ApiError
    ? e.message
    : 'No answer from the server. The key may have been created: check Connected apps and revoke it there before you try again.'

export const errorText = (e: unknown) =>
  e instanceof ApiError ? e.message : 'Could not reach the server. Check your connection and retry.'
