import type {
  CookSession,
  Location,
  PlanEntry,
  PlanSlot,
  StockItem,
} from '../../../offline/replica'
import { addDays, daysBetween, today } from '../../inventory/dates'
import { isLive } from '../../recipes/match/rank'
import { compareEntries, daysFrom, SLOTS, slotKey, slotOver } from './slots'

/** Leftovers fill slots at most this many days after the cook. */
export const LEFTOVER_DAYS = 4

export type DerivedSlot = {
  date: string
  slot: PlanSlot
  /** Two phones can plan one slot offline: both show. */
  entries: PlanEntry[]
  /** The cook whose leftovers fill this otherwise empty slot. */
  leftoverOf?: PlanEntry
}

export type Derived = {
  /** By `slotKey`. */
  slots: Map<string, DerivedSlot>
  /** Entry id → meals nothing uses (times `people` = spare portions). */
  spare: Map<string, number>
  /** Entry id → the live cook session that did it. */
  cooked: Map<string, CookSession>
}

export function cookedEntries(sessions: CookSession[]): Map<string, CookSession> {
  const out = new Map<string, CookSession>()
  for (const s of sessions) if (s.planEntryId && !s.undoneAt) out.set(s.planEntryId, s)
  return out
}

/** Cook session id → portions of it still in the house, freezer excluded. */
function portionsLeft(stock: StockItem[], locations: Location[]): Map<string, number> {
  const freezers = new Set(locations.filter((l) => l.kind === 'freezer').map((l) => l.id))
  const out = new Map<string, number>()
  for (const it of stock) {
    if (!it.cookSessionId || it.amountKind !== 'portions' || !isLive(it)) continue
    if (it.locationId && freezers.has(it.locationId)) continue
    out.set(it.cookSessionId, (out.get(it.cookSessionId) ?? 0) + (it.portions ?? 0))
  }
  return out
}

/**
 * What each slot shows. Slots are walked in order with one leftover pool; `horizonDays` counts
 * from today.
 */
export function derive(
  entries: PlanEntry[],
  sessions: CookSession[],
  stock: StockItem[],
  locations: Location[],
  now: Date,
  horizonDays: number,
): Derived {
  const t = today(now)
  const cooked = cookedEntries(sessions)
  const left = portionsLeft(stock, locations)
  const bySlot = new Map<string, PlanEntry[]>()
  let first = t
  for (const e of [...entries].sort(compareEntries)) {
    const key = slotKey(e.date, e.slot)
    const list = bySlot.get(key)
    if (list) list.push(e)
    else bySlot.set(key, [e])
    if (e.date < first) first = e.date
  }

  const slots = new Map<string, DerivedSlot>()
  const spare = new Map<string, number>()
  type Pool = { cook: PlanEntry; meals: number; slot: PlanSlot; from: string }
  let pool: Pool | undefined
  const waste = (id: string, meals: number) => {
    if (meals > 0) spare.set(id, (spare.get(id) ?? 0) + meals)
  }

  const days = daysBetween(first, addDays(t, horizonDays))
  for (const date of daysFrom(first, days))
    for (const slot of SLOTS) {
      const key = slotKey(date, slot)
      const here = bySlot.get(key) ?? []
      const out: DerivedSlot = { date, slot, entries: here }
      slots.set(key, out)
      for (const e of here) {
        if (e.kind !== 'cook') continue
        const session = cooked.get(e.id)
        let meals = e.span - 1
        if (session) {
          const portions = left.get(session.id) ?? 0
          meals = portions > 0 ? Math.max(1, Math.round(portions / e.people)) : 0
        }
        if (meals <= 0) continue
        if (e.span === 1 && pool && pool.meals > 0) {
          waste(e.id, meals)
          continue
        }
        if (pool) waste(pool.cook.id, pool.meals)
        pool = { cook: e, meals, slot: e.leftoverSlot ?? e.slot, from: session?.cookedOn ?? date }
      }
      if (
        here.length === 0 &&
        pool &&
        pool.meals > 0 &&
        pool.slot === slot &&
        date >= t &&
        daysBetween(pool.from, date) <= LEFTOVER_DAYS
      ) {
        out.leftoverOf = pool.cook
        pool.meals--
      }
    }
  if (pool) waste(pool.cook.id, pool.meals)
  return { slots, spare, cooked }
}

/**
 * Yesterday's lunch and dinner cooks nobody marked as cooked, newest first: the "Did you cook it?"
 * question (§7). After a day it goes away.
 */
export function missedEntries(
  entries: PlanEntry[],
  cooked: Map<string, CookSession>,
  now: Date,
): PlanEntry[] {
  const yesterday = addDays(today(now), -1)
  return entries
    .filter(
      (e) =>
        e.kind === 'cook' && e.slot !== 'breakfast' && e.date === yesterday && !cooked.has(e.id),
    )
    .sort(compareEntries)
    .reverse()
}

/** Entries whose list rows stay: the missed ones, and today's lunch until it is asked about. */
export function waitingEntries(
  entries: PlanEntry[],
  cooked: Map<string, CookSession>,
  now: Date,
): Set<string> {
  const lunch = entries.filter(
    (e) =>
      e.kind === 'cook' &&
      e.slot === 'lunch' &&
      e.date === today(now) &&
      slotOver(e.date, e.slot, now) &&
      !cooked.has(e.id),
  )
  return new Set([...missedEntries(entries, cooked, now), ...lunch].map((e) => e.id))
}
