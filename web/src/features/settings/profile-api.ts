import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'

export type Session = components['schemas']['Session']

const sessionsKey = ['me', 'sessions'] as const

export function useSessions() {
  return useQuery({ queryKey: sessionsKey, queryFn: () => unwrap(api.GET('/v1/me/sessions')) })
}

export function useRevokeSession() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(api.DELETE('/v1/me/sessions/{sessionId}', { params: { path: { sessionId: id } } })),
    onSettled: () => qc.invalidateQueries({ queryKey: sessionsKey }),
  })
}

const browsers: [RegExp, string][] = [
  [/Edg\//, 'Edge'],
  [/Firefox\//, 'Firefox'],
  [/Chrome\//, 'Chrome'],
  [/Safari\//, 'Safari'],
]
const platforms: [RegExp, string][] = [
  [/iPhone/, 'iPhone'],
  [/iPad/, 'iPad'],
  [/Android/, 'Android'],
  [/Mac OS X/, 'Mac'],
  [/Windows/, 'Windows'],
  [/Linux/, 'Linux'],
]

/** "Safari on iPhone" from a user agent; falls back to whichever part is known. */
export function describeAgent(ua: string) {
  const browser = browsers.find(([re]) => re.test(ua))?.[1]
  const platform = platforms.find(([re]) => re.test(ua))?.[1]
  if (browser && platform) return `${browser} on ${platform}`
  return browser ?? platform ?? 'Unknown device'
}
