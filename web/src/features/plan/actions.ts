import { v7 } from 'uuid'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { PlanEntry, PlanNoteKind, PlanSlot } from '../../offline/replica'
import { dismissToast, toast } from '../../ui'
import './commands'
import { when } from './labels'
import { DEFAULT_PREFS } from './logic/world'

/** Every change to the plan says what happened and can be undone. */

let last: number | undefined

export function say(title: string, undo?: () => Promise<unknown>) {
  // Only the newest change is offered back: an older Undo could overwrite it.
  if (last !== undefined) dismissToast(last)
  last = toast({
    title,
    tone: 'success',
    action: undo && { label: 'Undo', onClick: () => void undo() },
  })
}

export type What =
  | { kind: 'cook'; title: string; mealId?: string; recipeId?: string }
  | { kind: 'note'; title: string; noteKind: PlanNoteKind; stockItemId?: string }

export const planPrefs = async () => (await db.plan_pref.toArray())[0] ?? DEFAULT_PREFS

/** Puts a removed entry back as it was. Adding its own id again revives it. */
async function restore(e: PlanEntry) {
  await dispatch('plan.entry.add', {
    id: e.id,
    date: e.date,
    slot: e.slot,
    kind: e.kind,
    title: e.title,
    ...(e.mealId ? { mealId: e.mealId } : {}),
    ...(e.recipeId ? { recipeId: e.recipeId } : {}),
    ...(e.noteKind ? { noteKind: e.noteKind } : {}),
    ...(e.stockItemId ? { stockItemId: e.stockItemId } : {}),
    span: e.span,
    people: e.people,
    ...(e.leftoverSlot ? { leftoverSlot: e.leftoverSlot } : {}),
  })
  if (Object.keys(e.keyState).length)
    await dispatch('plan.entry.update', { id: e.id, keyState: e.keyState })
}

const inSlot = async (date: string, slot: PlanSlot) =>
  (await db.plan_entry.where('date').equals(date).toArray()).filter((e) => e.slot === slot)

/** The entries of a slot that may be replaced or swapped: a cooked one is history. */
async function replaceable(date: string, slot: PlanSlot) {
  const done = new Set(
    (await db.cook_session.toArray()).flatMap((s) => (s.undoneAt ? [] : [s.planEntryId])),
  )
  return (await inSlot(date, slot)).filter((e) => !done.has(e.id))
}

/**
 * Plans something in a slot, in place of what was there. `message` can add to the toast's text.
 * Returns the new entry's id.
 */
export async function planInto(
  date: string,
  slot: PlanSlot,
  what: What,
  today: string,
  message?: (entry: PlanEntry) => Promise<string>,
): Promise<string> {
  const prefs = await planPrefs()
  const replaced = await replaceable(date, slot)
  const id = v7()
  for (const e of replaced) await dispatch('plan.entry.remove', { id: e.id })
  await dispatch('plan.entry.add', {
    id,
    date,
    slot,
    span: what.kind === 'cook' && slot === 'dinner' ? prefs.dinnerSpan : 1,
    people: prefs.people,
    ...what,
  })
  const entry = await db.plan_entry.get(id)
  const extra = entry && message ? await message(entry) : ''
  const lead =
    what.kind === 'note'
      ? `${what.title}, ${when(date, slot, today)}.`
      : `${what.title} planned for ${when(date, slot, today)}.`
  say(extra ? `${lead} ${extra}` : lead, async () => {
    await dispatch('plan.entry.remove', { id })
    for (const e of replaced) await restore(e)
  })
  return id
}

export async function removeEntry(e: PlanEntry, title: string, message = `${title} removed.`) {
  await dispatch('plan.entry.remove', { id: e.id })
  say(message, () => restore(e))
}

/** Moves an entry; what was in the new slot takes its old one. */
export async function moveEntry(
  e: PlanEntry,
  to: { date: string; slot: PlanSlot },
  title: string,
  today: string,
) {
  if (e.date === to.date && e.slot === to.slot) return
  const other = (await replaceable(to.date, to.slot)).find((x) => x.id !== e.id)
  const swap = other ? { swapId: other.id } : {}
  await dispatch('plan.entry.move', { id: e.id, ...to, ...swap })
  say(`${title} moved to ${when(to.date, to.slot, today)}.`, () =>
    dispatch('plan.entry.move', { id: e.id, date: e.date, slot: e.slot, ...swap }),
  )
}

export async function setCovers(e: PlanEntry, span: number) {
  if (span < 1 || span > 4) return
  await dispatch('plan.entry.update', { id: e.id, span })
  say(span === 1 ? 'Covers just this meal.' : `Covers ${span} meals.`, () =>
    dispatch('plan.entry.update', { id: e.id, span: e.span }),
  )
}

export async function setPeople(e: PlanEntry, people: number) {
  if (people < 1 || people > 12) return
  await dispatch('plan.entry.update', { id: e.id, people })
  say(`Cooking for ${people}.`, () => dispatch('plan.entry.update', { id: e.id, people: e.people }))
}

export async function setLeftoverSlot(e: PlanEntry, leftoverSlot: 'lunch' | 'dinner') {
  await dispatch('plan.entry.update', { id: e.id, leftoverSlot })
  say(`Leftovers for ${leftoverSlot}.`, () =>
    dispatch('plan.entry.update', { id: e.id, leftoverSlot: e.leftoverSlot }),
  )
}

/** The tap on a key item that overrules the Kitchen. */
export async function setKeyState(
  e: PlanEntry,
  item: { id: string; name: string },
  state: 'have' | 'need',
) {
  await dispatch('plan.entry.update', { id: e.id, keyState: { [item.id]: state } })
  say(`${item.name}: ${state}.`, () =>
    dispatch('plan.entry.update', {
      id: e.id,
      keyState: { [item.id]: e.keyState[item.id] ?? null },
    }),
  )
}

/** Another meal or recipe in the same slot. */
export async function swapEntry(e: PlanEntry, to: Extract<What, { kind: 'cook' }>) {
  // The server takes no unknown fields, and an update has no `kind`.
  const { kind: _, ...meal } = to
  await dispatch('plan.entry.update', { id: e.id, ...meal })
  say(`Swapped to ${to.title}.`, async () => {
    const old = e.mealId ? await db.meal.get(e.mealId) : await db.recipe.get(e.recipeId ?? '')
    // An update refuses a deleted recipe; reviving the entry takes it.
    if (!old) {
      await dispatch('plan.entry.remove', { id: e.id })
      return restore(e)
    }
    await dispatch('plan.entry.update', {
      id: e.id,
      title: e.title,
      ...(e.mealId ? { mealId: e.mealId } : { recipeId: e.recipeId as string }),
    })
    if (Object.keys(e.keyState).length)
      await dispatch('plan.entry.update', { id: e.id, keyState: e.keyState })
  })
}

/** "Use plan": the suggested cooks at once, with one Undo. */
export async function addPlan(
  entries: ({
    date: string
    slot: PlanSlot
    title: string
    span: number
    people: number
  } & ({ mealId: string } | { recipeId: string }))[],
) {
  const ids: string[] = []
  for (const e of entries) {
    const id = v7()
    ids.push(id)
    await dispatch('plan.entry.add', { id, kind: 'cook', ...e })
  }
  say('Plan saved.', async () => {
    for (const id of ids) await dispatch('plan.entry.remove', { id })
  })
}
