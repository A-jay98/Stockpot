import { cmpR, rat } from '../../../lib/units'
import type { ShoppingItem } from '../../../offline/replica'
import { onListFor, usualProduct } from '../../recipes/match/missing'
import type { Demand, Total } from './demand'
import type { PlanEntry } from './types'
import type { PlanWorld } from './world'

/** How the default list differs from what the plan needs. Nothing here changes the list. */

/** The plan's columns of a list item. */
export type PlanItem = ShoppingItem & {
  planKey?: string | null
  planEntryIds?: string[]
  planManaged?: boolean
}

export type ListDiff = {
  add: Total[]
  change: { item: PlanItem; total: Total }[]
  remove: PlanItem[]
  /** Needed and on the list by someone's own hand. Shown, never changed. */
  covered: { item: PlanItem; total: Total }[]
  /** For the user to decide; doesn't count as being behind. */
  check: Total[]
}

export const behind = (d: ListDiff) => d.add.length + d.change.length + d.remove.length

const sameAmount = (i: PlanItem, t: Total) => {
  if (!i.qty || !t.qty) return !i.qty === !t.qty
  const a = rat(i.qty)
  const b = rat(t.qty)
  return !!a && !!b && cmpR(a, b) === 0 && (i.unit ?? 'ea') === (t.unit ?? 'ea')
}

const sameIds = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x) => b.includes(x))

/**
 * `items` are the default list's. `waiting` are entries still asking "Did you cook it?": their
 * rows stay until that is answered.
 */
export function listDiff(
  w: PlanWorld,
  demand: Demand,
  items: PlanItem[],
  entries: PlanEntry[],
  waiting: ReadonlySet<string> = new Set(),
): ListDiff {
  const out: ListDiff = { add: [], change: [], remove: [], covered: [], check: [] }
  const live = new Set(entries.map((e) => e.id))
  const managed = new Map<string, PlanItem>()
  for (const i of items) {
    if (i.checkedAt || !i.planManaged || !i.planKey) continue
    if (managed.has(i.planKey)) out.remove.push(i)
    else managed.set(i.planKey, i)
  }
  const products = [...w.products.values()]
  const open = items.filter((i) => !i.checkedAt && !(i.planManaged && i.planKey))

  for (const t of demand.totals.values()) {
    if (t.status === 'have') continue
    const mine = managed.get(t.key)
    if (mine) {
      // A row that now only needs checking stays as it is.
      if (t.status === 'buy' && (!sameAmount(mine, t) || !sameIds(mine.planEntryIds ?? [], t.entryIds)))
        out.change.push({ item: mine, total: t })
      continue
    }
    const hand =
      open.find((i) => i.planKey === t.key || (t.productId && i.productId === t.productId)) ??
      (onListFor(w, { ingredient_id: t.ingredientId, name: t.name }, w.products, open) as
        | PlanItem
        | undefined)
    if (hand) out.covered.push({ item: hand, total: t })
    else if (t.status === 'check') out.check.push(t)
    else {
      const productId =
        t.productId ??
        (t.ingredientId
          ? usualProduct(w, t.ingredientId, products, w.timesBought)?.id
          : undefined)
      out.add.push({ ...t, productId })
    }
  }

  for (const [key, item] of managed) {
    const t = demand.totals.get(key)
    if (t && t.status !== 'have') continue
    if ((item.planEntryIds ?? []).some((id) => live.has(id) && waiting.has(id))) continue
    out.remove.push(item)
  }
  return out
}
