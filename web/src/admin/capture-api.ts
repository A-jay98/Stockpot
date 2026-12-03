import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, unwrap } from '../api/client'
import type { components } from '../api/schema'
import { adminKeys } from './api'

export type AdminCapture = components['schemas']['AdminCapture']
export type AdminCaptureItem = components['schemas']['AdminCaptureItem']

const key = () => [...adminKeys.all, 'capture'] as const

export function useAdminCapture() {
  return useQuery({
    queryKey: key(),
    queryFn: () => unwrap(api.GET('/v1/admin/capture')),
    refetchInterval: 15_000,
  })
}

export function useRetryCapture() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (captureId: string) =>
      unwrap(api.POST('/v1/admin/capture/{captureId}/retry', { params: { path: { captureId } } })),
    onSettled: () => void qc.invalidateQueries({ queryKey: key() }),
  })
}

export function useCaptureLog(captureId: string | null) {
  return useQuery({
    queryKey: [...key(), 'log', captureId] as const,
    queryFn: () =>
      unwrap(
        api.GET('/v1/admin/capture/{captureId}/log', {
          params: { path: { captureId: captureId ?? '' } },
        }),
      ),
    enabled: captureId !== null,
  })
}
