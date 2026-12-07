import { useQuery } from '@tanstack/react-query'
import { api, unwrap } from '../api/client'
import type { components } from '../api/schema'
import { adminKeys } from './api'

export type AdminBarcodes = components['schemas']['AdminBarcodes']
export type AdminBarcodeVote = components['schemas']['AdminBarcodeVote']

export function useAdminBarcodes() {
  return useQuery({
    queryKey: [...adminKeys.all, 'barcodes'] as const,
    queryFn: () => unwrap(api.GET('/v1/admin/barcodes')),
    refetchInterval: 30_000,
  })
}

export function useAdminBarcodeVotes() {
  return useQuery({
    queryKey: [...adminKeys.all, 'barcodes', 'votes'] as const,
    queryFn: () =>
      unwrap(api.GET('/v1/admin/barcodes/votes', { params: { query: { limit: 100 } } })),
  })
}
