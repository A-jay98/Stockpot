import type { PlanEntry, PlanSlot } from '../../../offline/replica'
import { cookedEntries, derive } from './derive'
import { type Candidate, rankFor } from './rank'
import { compareSlots, slotKey, slotOver } from './slots'
import { suits } from './suits'
import type { PlanWorld } from './world'

/** "Plan it for me": fills chosen empty slots by fixed rules. */

export type Draft = PlanEntry & { candidate: Candidate; reasons: string[] }

/** Reshuffle cycles through this many of the best candidates. */
const CHOICES = 4

export function autoPlan({
  slots,
  world,
  candidates,
  now,
  skip = 0,
  kept = [],
}: {
  slots: { date: string; slot: PlanSlot }[]
  world: PlanWorld
  /** Own recipes and meals, plus All recipes ones when online. */
  candidates: Candidate[]
  now: Date
  skip?: number
  /** Drafts that stay through a reshuffle. */
  kept?: Draft[]
}): Draft[] {
  const drafts = [...kept]
  const cooked = cookedEntries(world.sessions)
  const horizon = 15
  for (const s of [...slots].sort(compareSlots)) {
    if (slotOver(s.date, s.slot, now)) continue
    const w = { ...world, entries: [...world.entries, ...drafts] }
    // Leftovers of earlier drafts fill slots as they do in the plan.
    const at = derive(w.entries, w.sessions, w.stock, w.locations, now, horizon).slots.get(
      slotKey(s.date, s.slot),
    )
    if (at && (at.entries.length || at.leftoverOf)) continue
    const newOne = drafts.some((d) => d.candidate.source === 'discover')
    const usable = candidates.filter(
      (c) =>
        (c.source !== 'discover' || (s.slot === 'dinner' && !newOne)) &&
        !(s.slot !== 'breakfast' && drafts.some((d) => d.candidate.id === c.id)),
    )
    const history = new Map<string, Set<PlanSlot>>()
    for (const e of w.entries)
      for (const id of [e.recipeId, e.mealId])
        if (id && !cooked.has(e.id)) history.set(id, (history.get(id) ?? new Set()).add(e.slot))
    const ranked = rankFor(s, usable, w, now).filter((r) =>
      suits(r.candidate, s.slot, history.get(r.candidate.id)),
    )
    const pick = ranked[skip % Math.min(CHOICES, ranked.length)]
    if (!pick) continue
    const c = pick.candidate
    drafts.push({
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
    })
  }
  return drafts
}
