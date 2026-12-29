import type { MealKeyItem, PlanEntry, PlanSlot, RecipeLine } from '../../../offline/replica'
import { daysBetween, today } from '../../inventory/dates'
import { entryDemand, openCooks } from './demand'
import { cookedEntries } from './derive'
import { Pantry } from './pantry'
import { compareSlots } from './slots'
import { suits } from './suits'
import { type PlanWorld, resolveEntry } from './world'

/** Something that could be planned. */
export type Candidate = {
  /** `mine`: a saved recipe. `discover`: from All recipes. */
  source: 'mine' | 'meal' | 'discover'
  /** Recipe, meal or discover id. */
  id: string
  title: string
  tags?: string[]
  category?: string
  minutes?: number | null
  servings?: number | null
  /** Undefined for All recipes entries whose ingredients aren't at hand. */
  lines?: RecipeLine[]
  keyItems?: MealKeyItem[]
  lastCookedAt?: string | null
}

export type Ranked = { candidate: Candidate; score: number; reasons: string[]; missing: string[] }

/** The household's own recipes and remembered meals. Old names nobody used are left out. */
export function ownCandidates(w: PlanWorld): Candidate[] {
  const out: Candidate[] = []
  const recipe = new Set<string>()
  for (const r of w.recipes.values()) {
    if (!r.saved) continue
    recipe.add(r.id)
    const v = r.currentVersionId ? w.versions.get(r.currentVersionId) : undefined
    out.push({
      source: 'mine',
      id: r.id,
      title: r.title,
      tags: r.tags,
      minutes: v?.totalMinutes ?? r.totalMinutes,
      servings: v?.servings ?? r.servings,
      lines: v?.ingredients ?? [],
      lastCookedAt: r.lastCookedAt,
    })
  }
  const cooked = new Set(w.sessions.map((s) => s.mealId))
  const planned = new Set(w.entries.map((e) => e.mealId))
  for (const m of w.meals.values()) {
    if (m.recipeId && recipe.has(m.recipeId)) continue
    if (!m.recipeId && !m.keyItems.length && !cooked.has(m.id) && !planned.has(m.id)) continue
    const last = w.sessions
      .filter((s) => s.mealId === m.id && !s.undoneAt)
      .map((s) => s.cookedOn)
      .sort()
      .at(-1)
    out.push({ source: 'meal', id: m.id, title: m.name, keyItems: m.keyItems, lastCookedAt: last })
  }
  return out
}

const list = (names: string[]) =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`

/** The recipe or meal ids an entry stands for. */
const idsOf = (w: PlanWorld, e: PlanEntry) =>
  [e.recipeId, e.mealId, resolveEntry(w, e).recipe?.id].filter(Boolean) as string[]

/** Slots each recipe and meal was planned or cooked in: every cooked entry is still planned. */
export function historyOf(w: PlanWorld): Map<string, Set<PlanSlot>> {
  const out = new Map<string, Set<PlanSlot>>()
  for (const e of w.entries)
    for (const id of idsOf(w, e)) out.set(id, (out.get(id) ?? new Set()).add(e.slot))
  return out
}

/** A candidate as an entry of a slot, to measure it. */
function trial(
  c: Candidate,
  date: string,
  slot: PlanSlot,
  people: number,
  span: number,
): PlanEntry {
  return {
    id: `try:${c.id}`,
    date,
    slot,
    kind: 'cook',
    title: c.title,
    mealId: c.source === 'meal' ? c.id : null,
    recipeId: c.source === 'meal' ? null : c.id,
    noteKind: null,
    stockItemId: null,
    span,
    leftoverSlot: null,
    people,
    keyState: {},
    declinedKeys: [],
    householdId: null,
    createdBy: null,
    createdAt: '',
    updatedAt: '',
    rev: 0,
  }
}

/** The world with just this candidate to resolve: All recipes ones aren't in the replica. */
function only(w: PlanWorld, c: Candidate): PlanWorld {
  if (c.source === 'meal') {
    const meal = { id: c.id, name: c.title, recipeId: null, keyItems: c.keyItems ?? [] } as never
    return { ...w, meals: new Map([[c.id, meal]]) }
  }
  const recipe = { id: c.id, currentVersionId: c.id } as never
  const version = { id: c.id, servings: c.servings, ingredients: c.lines ?? [] } as never
  return { ...w, recipes: new Map([[c.id, recipe]]), versions: new Map([[c.id, version]]) }
}

/** Longer than the weekday limit, on Monday to Thursday. */
export function tooLong(c: Candidate, date: string, w: Pick<PlanWorld, 'prefs'>): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  const max = w.prefs.weekdayMaxMinutes
  return day >= 1 && day <= 4 && max !== null && (c.minutes ?? 0) > max
}

/** Candidates for a slot, best first. */
export function rankFor(
  slot: { date: string; slot: PlanSlot },
  candidates: Candidate[],
  w: PlanWorld,
  now: Date,
): Ranked[] {
  // The Kitchen as the cooks before this slot leave it.
  const before = Pantry.of(w)
  for (const e of openCooks(w, { cooked: cookedEntries(w.sessions) }, now))
    if (compareSlots(e, slot) < 0) entryDemand(w, before, e)

  const taken = new Set<string>()
  if (slot.slot !== 'breakfast')
    for (const e of w.entries)
      if (e.kind === 'cook' && e.date >= today(now)) for (const id of idsOf(w, e)) taken.add(id)

  const history = historyOf(w)
  const span = slot.slot === 'dinner' ? w.prefs.dinnerSpan : 1

  const out: Ranked[] = []
  for (const c of candidates) {
    if (taken.has(c.id)) continue
    const e = trial(c, slot.date, slot.slot, w.prefs.people, span)
    const { lines } = entryDemand(only(w, c), before.fork(), e)
    const missing = lines.filter((l) => l.status === 'buy').map((l) => l.name.toLowerCase())
    const expiring = lines.filter(
      (l) =>
        l.status === 'have' &&
        l.items.some((i) => i.expiresOn && daysBetween(slot.date, i.expiresOn) <= 3),
    )
    const unknown = c.source === 'discover' && !c.lines
    const since = c.lastCookedAt ? daysBetween(c.lastCookedAt.slice(0, 10), slot.date) : null

    let score = unknown ? 0.5 : 1 - (lines.length ? missing.length / lines.length : 0)
    score += 0.5 * expiring.length
    if (since !== null && since < 14) score -= 0.4
    if (c.source === 'discover') score -= 0.15
    if (tooLong(c, slot.date, w)) score -= 2
    if (!suits(c, slot.slot, history.get(c.id))) score -= 3

    const reasons: string[] = []
    if (c.source === 'discover') reasons.push('New from All recipes')
    if (expiring.length) reasons.push(`Uses up ${list(expiring.map((l) => l.name.toLowerCase()))}`)
    if (!unknown) {
      if (!lines.length) reasons.push('Just a name')
      else if (!missing.length) reasons.push('Nothing to buy')
      else if (missing.length <= 2) reasons.push(`Needs ${list(missing)}`)
      else reasons.push(`Needs ${missing.length} things`)
    }
    if (since !== null && since > 20) reasons.push(`Not cooked for ${Math.round(since / 7)} weeks`)
    out.push({ candidate: c, score, reasons: reasons.slice(0, 2), missing })
  }
  return out.sort((a, b) => b.score - a.score || a.candidate.title.localeCompare(b.candidate.title))
}
