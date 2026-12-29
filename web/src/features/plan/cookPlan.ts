import { db } from '../../offline/db'
import type { PlanEntry, PlanSlot } from '../../offline/replica'
import { addDays, daysBetween, today } from '../inventory/dates'
import { cookedEntries, derive } from './logic/derive'
import { compareEntries } from './logic/slots'
import { resolveEntry } from './logic/world'

/** What the cook pages read from the plan (architecture-meal-planning §6). */

/** How far ahead a planned recipe counts when it is cooked without coming from the plan. */
const AHEAD = 7

/**
 * The entry a cook of this recipe is for: the one asked for, else the recipe's first one from
 * today on. Never one that is cooked already or has since been swapped for something else.
 */
export async function plannedEntry(
  recipeId: string,
  asked: string | null,
  now = new Date(),
): Promise<PlanEntry | undefined> {
  const t = today(now)
  const [entries, sessions, meals] = await Promise.all([
    asked
      ? db.plan_entry.where('id').equals(asked).toArray()
      : db.plan_entry.where('date').between(t, addDays(t, AHEAD), true, true).toArray(),
    db.cook_session.toArray(),
    db.meal.toArray(),
  ])
  const cooked = cookedEntries(sessions)
  const byId = new Map(meals.map((m) => [m.id, m]))
  return entries
    .filter(
      (e) =>
        e.kind === 'cook' &&
        !cooked.has(e.id) &&
        (e.recipeId ?? byId.get(e.mealId ?? '')?.recipeId) === recipeId,
    )
    .sort(compareEntries)[0]
}

/** Whether nothing is planned in a slot, so a cooked entry can move there. */
export async function slotFree(date: string, slot: PlanSlot): Promise<boolean> {
  return (
    (await db.plan_entry
      .where('date')
      .equals(date)
      .filter((e) => e.slot === slot)
      .count()) === 0
  )
}

export type Leftovers = {
  /** The first slot the plan fills with them. */
  date?: string
  /** Portions the plan has no slot for. */
  spare: number
}

/** Where the plan puts an entry's leftovers, with the entry cooked on `on`. */
export async function plannedLeftovers(
  entry: PlanEntry,
  on: string,
  now = new Date(),
): Promise<Leftovers> {
  const [entries, sessions, stock, locations] = await Promise.all([
    db.plan_entry.toArray(),
    db.cook_session.toArray(),
    db.stock_item.toArray(),
    db.location.toArray(),
  ])
  // Cooked after its day, the leftovers count from then. A caller that moves the entry says so
  // with its date.
  const moved = on > entry.date ? on : entry.date
  const plan = entries.map((e) => (e.id === entry.id ? { ...e, date: moved } : e))
  const horizon = Math.max(0, daysBetween(today(now), moved)) + AHEAD
  const d = derive(plan, sessions, stock, locations, now, horizon)
  const first = [...d.slots.values()].find((s) => s.leftoverOf?.id === entry.id)
  return { date: first?.date, spare: (d.spare.get(entry.id) ?? 0) * entry.people }
}

/** Whether an entry has a recipe to cook from; without one it is cooked from its key items. */
export async function entryRecipe(e: PlanEntry) {
  const [meals, recipes] = await Promise.all([db.meal.toArray(), db.recipe.toArray()])
  return resolveEntry(
    {
      meals: new Map(meals.map((m) => [m.id, m])),
      recipes: new Map(recipes.map((r) => [r.id, r])),
      versions: new Map(),
    },
    e,
  )
}

/** "Thursday", "today" or "tomorrow". */
export function dayName(date: string, now = new Date()): string {
  const n = daysBetween(today(now), date)
  if (n === 0) return 'today'
  if (n === 1) return 'tomorrow'
  return new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { weekday: 'long' })
}

/** `?on=` of a cook page: a date or "yesterday"; anything else is today. */
export function cookedOn(on: string | null, now = new Date()): string {
  const t = today(now)
  if (on === 'yesterday') return addDays(t, -1)
  return on && /^\d{4}-\d{2}-\d{2}$/.test(on) && on <= t && daysBetween(on, t) <= 60 ? on : t
}
