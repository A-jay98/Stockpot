import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, unwrap } from '../api/client'
import { type AccessOverview, accessKey } from '../features/access/api'
import { meKey } from '../features/auth/session'
import { adminKeys, useSaveSetting } from './api'

const key = [...adminKeys.all, 'api-access'] as const

/** Everyone's apps and keys, with the addresses and switches. Never a key itself. */
export function useAdminAccess() {
  return useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET('/v1/admin/api-access')),
  })
}

/** Ends anyone's app or key, or lets an app back in. */
export function useAdminChangeAccess() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, allow }: { id: string; allow: boolean }) => {
      const params = { path: { accessId: id } }
      return allow
        ? unwrap(api.POST('/v1/admin/api-access/{accessId}/allow', { params }))
        : unwrap(api.POST('/v1/admin/api-access/{accessId}/end', { params }))
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: key }),
        qc.invalidateQueries({ queryKey: accessKey }), // it may be the admin's own
        qc.invalidateQueries({ queryKey: [...adminKeys.all, 'audit'] }),
      ]),
  })
}

export type Switch = 'publicApi' | 'staticKeys'
const flags: Record<Switch, string> = {
  publicApi: 'flag.public_api',
  staticKeys: 'flag.static_keys',
}

/** The two switches. They are ordinary flags, so they also show in Settings & flags. */
export function useAccessSwitch() {
  const qc = useQueryClient()
  const save = useSaveSetting()
  return useMutation({
    mutationFn: ({ name, on }: { name: Switch; on: boolean }) =>
      save.mutateAsync({ key: flags[name], value: on }),
    onSuccess: (_s, { name, on }) => {
      qc.setQueryData<AccessOverview>(key, (old) => old && { ...old, [name]: on })
      void qc.invalidateQueries({ queryKey: accessKey })
      void qc.invalidateQueries({ queryKey: meKey }) // Me.publicApi shows or hides Connected apps
    },
  })
}
