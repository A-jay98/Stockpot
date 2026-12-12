import { useSyncExternalStore } from 'react'
import type { ShoppingItem, ShoppingTrip, Store } from '../../offline/replica'
import { lastMe } from '../auth/session'
import { firstName, type Member } from './members'

/**
 * "Show when I'm shopping" (architecture-ux-aplus §7, §8). The opt-in lives on the server
 * (membership, `shopping.presence.set`); this device keeps a copy so the toggle and a trip started
 * offline follow it. Each trip carries the opt-in as `shared`, so other members see only trips
 * their shopper chose to share.
 */

type Stored = { on: boolean; at: number }

/** A local change wins over the server's answer for this long (it may not have synced yet). */
const LOCAL_WINS_MS = 2 * 60_000

const keyOf = () => {
  const me = lastMe.get()
  return me ? `stockpot.presence.${me.activeHouseholdId ?? 'none'}.${me.user.id}` : null
}

const listeners = new Set<() => void>()

function read(): Stored | null {
  const key = keyOf()
  if (!key) return null
  try {
    const raw = localStorage.getItem(key)
    const v: unknown = raw ? JSON.parse(raw) : null
    return v && typeof v === 'object' && 'on' in v ? (v as Stored) : null
  } catch {
    return null
  }
}

function write(v: Stored) {
  const key = keyOf()
  if (!key) return
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    // storage unavailable: the toggle shows the server's value next time
  }
  for (const l of listeners) l()
}

export const sharePresence = {
  /** Whether this user shares their trips (off by default). */
  get: (): boolean => read()?.on ?? false,
  /** The user flipped the toggle here. */
  set: (on: boolean) => write({ on, at: Date.now() }),
  /** What the server says (the members list), unless a change made here is still on its way. */
  adopt(on: boolean, now = Date.now()) {
    const cur = read()
    if (cur && (cur.on === on || now - cur.at < LOCAL_WINS_MS)) return
    write({ on, at: 0 })
  },
}

/** The toggle's value, live. */
export function useSharePresence(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    sharePresence.get,
  )
}

/** Another member's shared trip, as the List's summary row says it. */
export type Shopper = { tripId: string; userId: string; name: string; store?: Store; ticked: number }

/** Other members shopping now who opted in: open, shared trips that aren't mine. */
export function shoppersNow(
  trips: ShoppingTrip[],
  meId: string | undefined,
  members: Map<string, Member>,
  stores: Map<string, Store>,
  items: ShoppingItem[],
): Shopper[] {
  return trips
    .filter((t) => !t.finishedAt && t.shared && t.userId !== meId && members.has(t.userId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map((t) => ({
      tripId: t.id,
      userId: t.userId,
      name: firstName(members.get(t.userId)?.displayName ?? ''),
      store: t.storeId ? stores.get(t.storeId) : undefined,
      ticked: items.filter((i) => i.tripId === t.id && i.checkedAt).length,
    }))
}

/** "Sam is shopping at Lidl now". */
export const shopperText = (s: Shopper) =>
  s.store ? `${s.name} is shopping at ${s.store.name} now` : `${s.name} is shopping now`

/** "Sam can see you're shopping", for my shared trip; null when nobody else is in the household. */
export function watchText(members: Member[], meId: string | undefined): string | null {
  const others = members.filter((m) => m.id !== meId).map((m) => firstName(m.displayName))
  if (others.length === 0) return null
  if (others.length === 1) return `${others[0]} can see you're shopping`
  if (others.length === 2) return `${others[0]} and ${others[1]} can see you're shopping`
  return `${others.length} others can see you're shopping`
}
