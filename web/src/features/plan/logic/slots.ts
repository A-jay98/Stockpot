import { addDays, today } from '../../inventory/dates'
import type { PlanEntry, Slot } from './types'

/** Slot order and time rules (architecture-meal-planning §5). */

export const SLOTS: Slot[] = ['breakfast', 'lunch', 'dinner']

/** Which rows a day shows: `quiet` keeps breakfast and lunch hidden until filled. */
export const ROWS_MODE: 'quiet' | 'all' = 'quiet'

/** Local hour at which a slot of today is over; dinner lasts until midnight. */
const ENDS: Record<Slot, number> = { breakfast: 11, lunch: 15, dinner: 24 }

export const slotKey = (date: string, slot: Slot) => `${date}|${slot}`

export const compareSlots = (
  a: { date: string; slot: Slot },
  b: { date: string; slot: Slot },
): number => a.date.localeCompare(b.date) || SLOTS.indexOf(a.slot) - SLOTS.indexOf(b.slot)

export const compareEntries = (a: PlanEntry, b: PlanEntry) =>
  compareSlots(a, b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)

/** A slot that is over isn't offered, auto planned or shopped for. */
export function slotOver(date: string, slot: Slot, now: Date): boolean {
  const t = today(now)
  return date < t || (date === t && now.getHours() >= ENDS[slot])
}

/** The next moment a slot ends or the day changes. */
export function nextBoundary(now: Date): Date {
  const hour = [ENDS.breakfast, ENDS.lunch].find((h) => now.getHours() < h) ?? 24
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour)
}

/** `count` calendar days from `from`. */
export const daysFrom = (from: string, count: number): string[] =>
  Array.from({ length: count }, (_, i) => addDays(from, i))

export function visibleSlots(
  day: string,
  derived: { slots: Map<string, { entries: PlanEntry[]; leftoverOf?: PlanEntry }> },
  mode: 'quiet' | 'all' = ROWS_MODE,
): Slot[] {
  return SLOTS.filter((slot) => {
    if (mode === 'all' || slot === 'dinner') return true
    const s = derived.slots.get(slotKey(day, slot))
    return !!s && (s.entries.length > 0 || !!s.leftoverOf)
  })
}
