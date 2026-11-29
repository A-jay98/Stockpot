import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { api, unwrap } from '../../api/client'
import { ApiError } from '../../api/problem'
import type { components } from '../../api/schema'
import { db } from '../../offline/db'
import { resetReplica, syncNow } from '../../offline/sync'
import { createPasskey, getPasskey } from './webauthn'

export type Me = components['schemas']['Me']
type CeremonyStart = components['schemas']['CeremonyStart']

export const meKey = ['me'] as const

const LAST_ME = 'stockpot.me'

/**
 * The account this device last saw signed in, so the app still opens offline (or while the
 * server is down) with the local replica. Cleared on a 401 and on sign-out.
 */
export const lastMe = {
  /** Bumped by every forget, so a /v1/me answer that was already in flight can't restore it. */
  generation: 0,
  get(): Me | null {
    try {
      const raw = localStorage.getItem(LAST_ME)
      const me = raw ? (JSON.parse(raw) as Partial<Me>) : null
      return me?.user?.id && me.user.status ? (me as Me) : null
    } catch {
      return null
    }
  },
  set(me: Me | null) {
    if (!me) this.generation++
    try {
      if (me) localStorage.setItem(LAST_ME, JSON.stringify(me))
      else localStorage.removeItem(LAST_ME)
    } catch {
      // storage unavailable (private mode): offline start just isn't possible
    }
  },
}

/** Fetches /v1/me. A failure to reach the server answers with the last known account. */
export async function fetchMe(): Promise<Me | null> {
  const generation = lastMe.generation
  try {
    const me = await unwrap(api.GET('/v1/me'))
    if (lastMe.generation === generation) lastMe.set(me)
    return me
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      lastMe.set(null)
      return null
    }
    const unreachable = !(e instanceof ApiError) || e.status >= 500
    const known = unreachable ? lastMe.get() : null
    if (known) return known
    throw e
  }
}

/** Stores a freshly signed-in (or switched) account for this session and for offline starts. */
export function setMe(qc: QueryClient, me: Me) {
  lastMe.set(me)
  qc.setQueryData(meKey, me)
}

/** The signed-in account, or null when there is no session. */
export function useMe() {
  // 'always': offline, the query still runs and answers from the last known account.
  return useQuery({ queryKey: meKey, queryFn: fetchMe, staleTime: 30_000, networkMode: 'always' })
}

export function useSetupStatus() {
  return useQuery({ queryKey: ['setup'], queryFn: () => unwrap(api.GET('/v1/setup')) })
}

/** Runs a passkey enrolment (begin → browser prompt → finish) and stores the new session. */
export async function enroll(
  begin: () => Promise<CeremonyStart>,
  finish: (body: components['schemas']['CeremonyFinish']) => Promise<Me>,
) {
  const start = await begin()
  const credential = await createPasskey(start.options)
  return finish({ ceremonyId: start.ceremonyId, credential, name: deviceLabel() })
}

export async function signInWithPasskey(): Promise<Me> {
  const start = await unwrap(api.POST('/v1/auth/login/begin'))
  const credential = await getPasskey(start.options)
  return unwrap(
    api.POST('/v1/auth/login/finish', { body: { ceremonyId: start.ceremonyId, credential } }),
  )
}

/** Where a freshly signed-in user goes. */
export function homeFor(me: Me, next?: string | null) {
  if (me.user.status === 'pending') return '/pending'
  return isSafeNext(next) ? next : '/'
}

/** Only same-origin paths: rejects //host, /\\host and anything absolute. */
export function isSafeNext(next?: string | null): next is string {
  if (!next?.startsWith('/') || next.startsWith('//') || next.startsWith('/\\')) return false
  try {
    return new URL(next, window.location.origin).origin === window.location.origin
  } catch {
    return false
  }
}

export function useSignOut() {
  const qc = useQueryClient()
  const navigate = useNavigate()
  return useMutation({
    mutationFn: async () => {
      // Push what's queued first; signing out wipes the replica and the outbox.
      await syncNow().catch(() => undefined)
      const unsynced = await db.outbox.count()
      if (
        unsynced > 0 &&
        !window.confirm(`${unsynced} change(s) haven't synced and will be lost. Sign out anyway?`)
      )
        throw new Error('cancelled')
      return unwrap(api.POST('/v1/auth/logout'))
    },
    onSettled: (_data, error) => {
      if (error?.message === 'cancelled') return
      void resetReplica() // the replica is the previous user's data
      lastMe.set(null)
      qc.clear()
      void navigate('/login', { replace: true })
    },
  })
}

export function useSwitchHousehold() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (householdId: string) => {
      await syncNow().catch(() => undefined) // commands are household-bound; flush before leaving
      return unwrap(api.PUT('/v1/me/household', { body: { householdId } }))
    },
    onSuccess: (me) => {
      // Everything household-scoped is stale now (useReplicaSync clears the replica).
      qc.clear()
      setMe(qc, me)
    },
  })
}

/** A default passkey label from the platform, e.g. "iPhone" or "Mac". */
export function deviceLabel() {
  const ua = navigator.userAgent
  for (const [re, name] of [
    [/iPhone/, 'iPhone'],
    [/iPad/, 'iPad'],
    [/Android/, 'Android'],
    [/Mac OS X/, 'Mac'],
    [/Windows/, 'Windows'],
    [/Linux/, 'Linux'],
  ] as const) {
    if (re.test(ua)) return name
  }
  return 'Passkey'
}
