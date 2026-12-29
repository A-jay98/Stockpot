import type { PlanEntry } from '../../offline/replica'
import { addDays } from '../inventory/dates'
import { type DemandLine, entryDemand } from './logic/demand'
import { Pantry } from './logic/pantry'
import { thawNeeded } from './logic/thaw'
import { type PlanWorld, resolveEntry } from './logic/world'
import type { PlanData } from './types'

/** What an entry is called now: a renamed recipe or meal shows its new name. */
export function entryTitle(w: PlanWorld | undefined, e: PlanEntry): string {
  if (!w || e.kind === 'note') return e.title
  const name = e.recipeId ? w.recipes.get(e.recipeId)?.title : w.meals.get(e.mealId ?? '')?.name
  return name ?? e.title
}

/** An entry's ingredient lines or key items against the Kitchen. */
export function entryLines(plan: PlanData, e: PlanEntry): DemandLine[] {
  if (!plan.world || e.kind !== 'cook') return []
  const known = plan.demand.entries.get(e.id)
  if (known) return known.lines
  // Over or cooked already: measured on its own, as of today.
  const date = e.date < plan.today ? plan.today : e.date
  return entryDemand(plan.world, Pantry.of(plan.world), { ...e, date }).lines
}

export const missingNames = (lines: DemandLine[]) =>
  lines.filter((l) => l.status === 'buy').map((l) => l.name.toLowerCase())

export function minutesOf(w: PlanWorld | undefined, e: PlanEntry): number | null {
  if (!w || e.kind !== 'cook') return null
  const { recipe, version } = resolveEntry(w, e)
  return version?.totalMinutes ?? recipe?.totalMinutes ?? null
}

/** What has to come out of the freezer for an entry, and on which day; null when nothing does. */
export function thawOf(plan: PlanData, e: PlanEntry): { name: string; day: string } | null {
  const w = plan.world
  if (!w || e.kind !== 'cook' || e.date <= plan.today) return null
  if (!thawNeeded(w, e, plan.derived.cooked.has(e.id))) return null
  const freezers = new Set(w.locations.filter((l) => l.kind === 'freezer').map((l) => l.id))
  const line = entryLines(plan, e).find(
    (l) => l.items.length && l.items.every((i) => freezers.has(i.locationId ?? '')),
  )
  return { name: line?.name ?? 'Something', day: addDays(e.date, -1) }
}
