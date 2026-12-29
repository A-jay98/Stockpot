import type { StockpotDB } from '../../offline/db'
import type { dispatch as Dispatch } from '../../offline/outbox'
import type { PlanEntry, PlanSlot, StockItem } from '../../offline/replica'
import { byExpiry } from '../cook/plan'
import { isLive } from '../recipes/match/rank'
import { cookedEntries } from './logic/derive'

/** Eating portions that are already cooked (architecture-meal-planning §6). */

export type Portions = {
  /** Portions items to take from, soonest expiry first. */
  items: StockItem[]
  people: number
  /** The freezer note being eaten; its place is taken by the eaten one. */
  note?: PlanEntry
}

/** What "Ate it" would take, or null when there is nothing left to eat. */
export async function portionsToEat(
  db: StockpotDB,
  { entryId, cookEntryId }: { entryId?: string; cookEntryId?: string },
): Promise<Portions | null> {
  const has = (it: StockItem) => it.amountKind === 'portions' && !!it.portions && isLive(it)
  if (cookEntryId) {
    const cook = await db.plan_entry.get(cookEntryId)
    if (!cook) return null
    const session = cookedEntries(await db.cook_session.toArray()).get(cook.id)
    if (!session) return null
    const freezers = new Set(
      (await db.location.filter((l) => l.kind === 'freezer').toArray()).map((l) => l.id),
    )
    const items = (await db.stock_item.toArray())
      .filter(
        (it) => it.cookSessionId === session.id && has(it) && !freezers.has(it.locationId ?? ''),
      )
      .sort(byExpiry)
    return items.length ? { items, people: cook.people } : null
  }
  const note = entryId ? await db.plan_entry.get(entryId) : undefined
  if (note?.noteKind !== 'freezer' || !note.stockItemId) return null
  const item = await db.stock_item.get(note.stockItemId)
  return item && has(item) ? { items: [item], people: note.people, note } : null
}

/**
 * Takes the portions off the Kitchen and notes the meal as eaten. Using up an item goes through
 * use_up, which (unlike consume) can be undone once nothing is left.
 */
export async function ateIt(
  dispatch: typeof Dispatch,
  { items, people, note }: Portions,
  at: { date: string; slot: PlanSlot },
  id: () => string,
): Promise<{ portions: number; undo: () => Promise<void> }> {
  const undo: (() => Promise<unknown>)[] = []
  let left = people
  for (const it of items) {
    if (left <= 0) break
    const n = Math.min(left, it.portions ?? 0)
    left -= n
    const eventId = id()
    if (n === it.portions) {
      await dispatch('inventory.stock.use_up', { id: it.id, eventId })
      undo.push(() =>
        dispatch('inventory.stock.restore', { id: it.id, eventId: id(), of: eventId }),
      )
    } else {
      await dispatch('inventory.stock.consume', { id: it.id, eventId, portions: n })
      undo.push(() =>
        dispatch('inventory.stock.restock', { id: it.id, eventId: id(), portions: n }),
      )
    }
  }
  if (note) await dispatch('plan.entry.remove', { id: note.id })
  const eaten = id()
  await dispatch('plan.entry.add', {
    id: eaten,
    ...at,
    kind: 'note',
    noteKind: 'leftovers_eaten',
    title: 'Leftovers, eaten',
    span: 1,
    people,
  })
  return {
    portions: people - left,
    undo: async () => {
      await dispatch('plan.entry.remove', { id: eaten })
      if (note)
        await dispatch('plan.entry.add', {
          id: note.id,
          date: note.date,
          slot: note.slot,
          kind: 'note',
          noteKind: 'freezer',
          title: note.title,
          stockItemId: note.stockItemId,
          span: 1,
          people: note.people,
        })
      for (const u of undo) await u()
    },
  }
}
