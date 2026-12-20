import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router'
import { api, unwrap } from '../../api/client'
import { ApiError } from '../../api/problem'
import type { components } from '../../api/schema'
import { db } from '../../offline/db'
import { resetReplica, syncNow } from '../../offline/sync'

export type Me = components['schemas']['Me']
export type SignInInfo = components['schemas']['SignInInfo']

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

/** How sign-in is set up on the server (Pocket ID), from /v1/meta. */
export function useSignInInfo() {
  return useQuery({
    queryKey: ['meta'],
    queryFn: () => unwrap(api.GET('/v1/meta')),
    select: (m) => m.signIn,
    staleTime: 5 * 60_000,
  })
}

/**
 * Where the sign-in button goes: Stockpot's login endpoint, which redirects to Pocket ID and
 * back to `next` (a same-origin path) once signed in.
 */
export function loginURL(next?: string | null) {
  const n = isSafeNext(next) && next !== '/' ? `?returnTo=${encodeURIComponent(next)}` : ''
  return `/api/v1/auth/login${n}`
}

/** Full navigations out of the app (to Pocket ID); tests replace `go`. */
export const browser = {
  go(url: string) {
    window.location.assign(url)
  },
}

/** Leaves the app for Pocket ID (a full navigation, not a router push). */
export function goToSignIn(next?: string | null) {
  browser.go(loginURL(next))
}

const PENDING_INVITE = 'stockpot.pendingInvite'

/**
 * An invite opened before signing in (or signing up at Pocket ID), kept so the invite page can
 * finish it once they come back signed in. Its code never goes into a URL the server sees.
 */
export const pendingInvite = {
  get(): string | null {
    try {
      return localStorage.getItem(PENDING_INVITE)
    } catch {
      return null
    }
  },
  set(code: string | null) {
    try {
      if (code) localStorage.setItem(PENDING_INVITE, code)
      else localStorage.removeItem(PENDING_INVITE)
    } catch {
      // storage unavailable (private mode): they open the link again instead
    }
  },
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
      pendingInvite.set(null)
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
