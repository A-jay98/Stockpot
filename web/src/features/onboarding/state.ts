import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'
import {
  latestWhatsNewId,
  type TipId,
  TOUR_VERSION,
  type TourCard,
  tips,
  tourCards,
  type WhatsNewEntry,
  whatsNew,
} from './registry'

export type Onboarding = components['schemas']['Onboarding']
type Update = components['schemas']['OnboardingUpdate']

export const onboardingKey = ['onboarding'] as const

export function useOnboardingState() {
  return useQuery({
    queryKey: onboardingKey,
    queryFn: () => unwrap(api.GET('/v1/me/onboarding')),
    staleTime: 5 * 60_000,
  })
}

/** Merges into the server state. The cache updates first and is kept on error, so a dismiss sticks offline for this session. */
export function useUpdateOnboarding() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: Update) => unwrap(api.PATCH('/v1/me/onboarding', { body })),
    // Run (and update the cache) right away even when offline; a failed save only costs a repeat hint later.
    networkMode: 'always',
    onMutate: (body) => {
      qc.setQueryData<Onboarding>(onboardingKey, (o) => (o ? merge(o, body) : o))
    },
    onSuccess: (data) => qc.setQueryData(onboardingKey, data),
  })
}

export function merge(o: Onboarding, up: Update): Onboarding {
  const seen: Record<string, number> = {}
  for (const [k, v] of Object.entries(o.seen)) {
    if (!(up.resetTips && k.startsWith('tip.'))) seen[k] = v
  }
  for (const [k, v] of Object.entries(up.seen ?? {})) seen[k] = Math.max(seen[k] ?? 0, v)
  const w = up.whatsNewSeen
  return {
    ...o,
    new: false,
    seen,
    whatsNewSeen: w && w > o.whatsNewSeen ? w : o.whatsNewSeen,
  }
}

/** Cards of the tour this person still has to see: all of it, or only cards added since the version they saw. */
export function dueTourCards(o: Onboarding): TourCard[] {
  const v = o.seen.welcome ?? 0
  return v >= TOUR_VERSION ? [] : tourCards.filter((c) => v === 0 || c.since > v)
}

/** Unread What's new. Nothing until someone has done the welcome tour: the tour covers it. */
export function unreadWhatsNew(o: Onboarding): WhatsNewEntry[] {
  if ((o.seen.welcome ?? 0) === 0) return []
  return whatsNew.filter((e) => e.id > o.whatsNewSeen)
}

export function tipDue(o: Onboarding, id: TipId): boolean {
  if (dueTourCards(o).length > 0 || (o.seen[id] ?? 0) > 0) return false
  return !(o.knownUntil && tips[id].added <= o.knownUntil)
}

/** What finishing (or skipping) the tour saves. A first tour also marks every What's new read. */
export function tourDone(o: Onboarding): Update {
  return (o.seen.welcome ?? 0) === 0
    ? { seen: { welcome: TOUR_VERSION }, whatsNewSeen: latestWhatsNewId }
    : { seen: { welcome: TOUR_VERSION } }
}

// --- the tour can be replayed from Settings ------------------------------------------

let replaying = false
const tourListeners = new Set<() => void>()
const emitTour = () => {
  for (const l of tourListeners) l()
}

export function replayTour() {
  replaying = true
  emitTour()
}

export function endReplay() {
  replaying = false
  emitTour()
}

export function useReplaying() {
  return useSyncExternalStore(
    (l) => {
      tourListeners.add(l)
      return () => tourListeners.delete(l)
    },
    () => replaying,
    () => replaying,
  )
}

// --- one tip at a time: the first mounted due tip shows, the rest wait ------------

let queue: TipId[] = []
const tipListeners = new Set<() => void>()
const emitTips = () => {
  for (const l of tipListeners) l()
}

export function enqueueTip(id: TipId) {
  if (!queue.includes(id)) queue = [...queue, id]
  emitTips()
  return () => {
    queue = queue.filter((t) => t !== id)
    emitTips()
  }
}

export function useTipTurn(): TipId | undefined {
  return useSyncExternalStore(
    (l) => {
      tipListeners.add(l)
      return () => tipListeners.delete(l)
    },
    () => queue[0],
    () => queue[0],
  )
}
