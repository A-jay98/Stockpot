import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'
import { deviceLabel, meKey } from '../auth/session'
import { createPasskey } from '../auth/webauthn'

export type Passkey = components['schemas']['Passkey']
export type Session = components['schemas']['Session']

const passkeysKey = ['me', 'passkeys'] as const
const sessionsKey = ['me', 'sessions'] as const

export function useUpdateDisplayName() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (displayName: string) => unwrap(api.PATCH('/v1/me', { body: { displayName } })),
    onSuccess: (me) => qc.setQueryData(meKey, me),
  })
}

export function usePasskeys() {
  return useQuery({ queryKey: passkeysKey, queryFn: () => unwrap(api.GET('/v1/me/passkeys')) })
}

/** Runs the add-passkey ceremony: server options → browser prompt → store. */
export function useAddPasskey() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async () => {
      const start = await unwrap(api.POST('/v1/me/passkeys/begin'))
      const credential = await createPasskey(start.options)
      await unwrap(
        api.POST('/v1/me/passkeys/finish', {
          body: { ceremonyId: start.ceremonyId, credential, name: deviceLabel() },
        }),
      )
    },
    onSettled: () => qc.invalidateQueries({ queryKey: passkeysKey }),
  })
}

export function useRenamePasskey() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) =>
      unwrap(
        api.PATCH('/v1/me/passkeys/{passkeyId}', {
          params: { path: { passkeyId: id } },
          body: { name },
        }),
      ),
    onSettled: () => qc.invalidateQueries({ queryKey: passkeysKey }),
  })
}

export function useRemovePasskey() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (id: string) =>
      unwrap(api.DELETE('/v1/me/passkeys/{passkeyId}', { params: { path: { passkeyId: id } } })),
    onSettled: () => qc.invalidateQueries({ queryKey: passkeysKey }),
  })
}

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
