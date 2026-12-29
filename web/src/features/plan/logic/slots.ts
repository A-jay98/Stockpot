import type { PlanEntry, PlanSlot } from '../../../offline/replica'
import { addDays, today } from '../../inventory/dates'

/** PlanSlot order and time rules (architecture-meal-planning §5). */

export const SLOTS: PlanSlot[] = ['breakfast', 'lunch', 'dinner']

/** Which rows a day shows: `quiet` keeps breakfast and lunch hidden until filled. */
export const ROWS_MODE: 'quiet' | 'all' = 'quiet'

/** Local hour at which a slot of today is over; dinner lasts until midnight. */
const ENDS: Record<PlanSlot, number> = { breakfast: 11, lunch: 15, dinner: 24 }

export const slotKey = (date: string, slot: PlanSlot) => `${date}|${slot}`

export const compareSlots = (
  a: { date: string; slot: PlanSlot },
  b: { date: string; slot: PlanSlot },
): number => a.date.localeCompare(b.date) || SLOTS.indexOf(a.slot) - SLOTS.indexOf(b.slot)

export const compareEntries = (a: PlanEntry, b: PlanEntry) =>
  compareSlots(a, b) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)

/** A slot that is over isn't offered, auto planned or shopped for. */
export function slotOver(date: string, slot: PlanSlot, now: Date): boolean {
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
): PlanSlot[] {
  return SLOTS.filter((slot) => {
    if (mode === 'all' || slot === 'dinner') return true
    const s = derived.slots.get(slotKey(day, slot))
    return !!s && (s.entries.length > 0 || !!s.leftoverOf)
  })
}
