import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, unwrap } from '../api/client'
import type { components } from '../api/schema'
import { adminKeys } from './api'

export type Photos = components['schemas']['AdminPhotos']

const key = () => [...adminKeys.all, 'photos'] as const

export function usePhotos() {
  return useQuery({
    queryKey: key(),
    queryFn: () => unwrap(api.GET('/v1/admin/photos')),
    refetchInterval: 15_000,
  })
}

export function useCheckPhotos() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => unwrap(api.POST('/v1/admin/photos/run')),
    // The job starts within a second or two and is usually quick.
    onSuccess: () => setTimeout(() => void qc.invalidateQueries({ queryKey: key() }), 2_000),
  })
}
