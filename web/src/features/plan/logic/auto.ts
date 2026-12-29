import type { PlanEntry, PlanSlot } from '../../../offline/replica'
import { derive } from './derive'
import { type Candidate, historyOf, type Ranked, rankFor, tooLong } from './rank'
import { compareSlots, slotKey, slotOver } from './slots'
import { suits } from './suits'
import type { PlanWorld } from './world'

/** "Plan it for me": fills chosen empty slots by fixed rules. */

export type Draft = PlanEntry & { candidate: Candidate; reasons: string[] }

/** Reshuffle cycles through this many of the best candidates. */
const CHOICES = 4

type Slot = { date: string; slot: PlanSlot }

/**
 * What may be suggested for a slot next to the other drafts, best first: only what suits it, one
 * new recipe from All recipes per plan, dinners only, and no cook twice outside breakfast.
 */
export function choicesFor(
  s: Slot,
  world: PlanWorld,
  candidates: Candidate[],
  drafts: Draft[],
  now: Date,
): Ranked[] {
  const w = { ...world, entries: [...world.entries, ...drafts] }
  const newOne = drafts.some((d) => d.candidate.source === 'discover')
  const usable = candidates.filter(
    (c) =>
      (c.source !== 'discover' || (s.slot === 'dinner' && !newOne)) &&
      !(s.slot !== 'breakfast' && drafts.some((d) => d.candidate.id === c.id)),
  )
  const history = historyOf(w)
  return rankFor(s, usable, w, now).filter((r) =>
    suits(r.candidate, s.slot, history.get(r.candidate.id)),
  )
}

export function draftOf(s: Slot, pick: Ranked, world: PlanWorld, now: Date): Draft {
  const c = pick.candidate
  return {
    id: `draft:${slotKey(s.date, s.slot)}`,
    date: s.date,
    slot: s.slot,
    kind: 'cook',
    title: c.title,
    mealId: c.source === 'meal' ? c.id : null,
    recipeId: c.source === 'meal' ? null : c.id,
    noteKind: null,
    stockItemId: null,
    span: s.slot === 'dinner' ? world.prefs.dinnerSpan : 1,
    leftoverSlot: null,
    people: world.prefs.people,
    keyState: {},
    declinedKeys: [],
    householdId: null,
    createdBy: null,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
    rev: 0,
    candidate: c,
    reasons: pick.reasons,
  }
}

export function autoPlan({
  slots,
  world,
  candidates,
  now,
  skip = 0,
  kept = [],
}: {
  slots: Slot[]
  world: PlanWorld
  /** Own recipes and meals, plus All recipes ones when online. */
  candidates: Candidate[]
  now: Date
  skip?: number
  /** Drafts that stay through a reshuffle. */
  kept?: Draft[]
}): Draft[] {
  const drafts = [...kept]
  const horizon = 15
  for (const s of [...slots].sort(compareSlots)) {
    if (slotOver(s.date, s.slot, now)) continue
    const entries = [...world.entries, ...drafts]
    // Leftovers of earlier drafts fill slots as they do in the plan.
    const at = derive(
      entries,
      world.sessions,
      world.stock,
      world.locations,
      now,
      horizon,
    ).slots.get(slotKey(s.date, s.slot))
    if (at && (at.entries.length || at.leftoverOf)) continue
    const ranked = choicesFor(s, world, candidates, drafts, now)
    // The second dinner is the new one, if one fits: ranking alone would rarely reach it. Every
    // other Reshuffle leaves it to the ranking.
    const fresh = ranked.filter(
      (r) => r.candidate.source === 'discover' && !tooLong(r.candidate, s.date, world),
    )
    const turn = s.slot === 'dinner' && drafts.some((d) => d.slot === 'dinner')
    const from = turn && skip % 2 === 0 && fresh.length ? fresh : ranked
    const pick = from[skip % Math.min(CHOICES, from.length)]
    if (pick) drafts.push(draftOf(s, pick, world, now))
  }
  return drafts
}
