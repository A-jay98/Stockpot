import { v7 as uuidv7 } from 'uuid'
import type { CommandPayloads } from '../../offline/commands'
import type { PlanEntry, Product, ProductStat, ShoppingItem } from '../../offline/replica'
import { usualPick } from '../catalog/suggest'
import { amountLabel } from '../inventory/status'
import { productNamed } from '../shopping/items'
import type { Total } from './logic/demand'
import { behind } from './logic/listDiff'
import type { PlanData } from './usePlan'
import { weekday } from './when'

/** "Shop for the plan": the sheet's lines and the commands its choices make. */

type Apply = CommandPayloads['plan.list.apply']
type Add = NonNullable<Apply['adds']>[number]

/** "300 g", "2". */
export const planAmount = (qty: string | null | undefined, unit: string | null | undefined) => {
  if (!qty) return ''
  return unit && unit !== 'ea' ? `${qty} ${unit}` : qty
}

const names = new Intl.ListFormat('en', { type: 'conjunction' })

/** Whether a line starts ticked, and what toggling it did. */
export const ticked = (toggled: ReadonlySet<string>, id: string, byDefault = true) =>
  toggled.has(id) !== byDefault

/** What the kitchen already has of a need, when it can be said in one unit. */
function inStock(plan: PlanData, t: Total): string {
  let have = 0
  let unit: string | undefined
  for (const id of t.entryIds) {
    for (const l of plan.demand.entries.get(id)?.lines ?? []) {
      if (l.key !== t.key || !l.need) continue
      if (unit && unit !== l.need.unit) return ''
      unit = l.need.unit
      const value = (r: { n: bigint; d: bigint }) => Number(r.n) / Number(r.d)
      const missing = l.status === 'have' ? 0 : l.missing ? value(l.missing.qty) : null
      if (missing === null) return ''
      have += value(l.need.qty) - missing
    }
  }
  return have > 0 ? planAmount(String(Math.round(have * 10) / 10), unit) : ''
}

/** "Shakshuka (Thu) and Curry (Sat), have 1, yours expires first". */
export function reason(plan: PlanData, t: Total): string {
  const meals = t.entryIds.flatMap((id) => {
    const e = plan.demand.entries.get(id)?.entry
    return e ? [`${e.title} (${weekday(e.date)})`] : []
  })
  const have = inStock(plan, t)
  return [names.format(meals), have && `have ${have}`, t.late && 'yours expires first']
    .filter(Boolean)
    .join(', ')
}

/** "Half full, plan needs 300 g" for a line to check. */
export function checkText(plan: PlanData, t: Total): string {
  const rough = t.entryIds
    .flatMap((id) => plan.demand.entries.get(id)?.lines ?? [])
    .find((l) => l.key === t.key && l.status === 'check')
  const item = rough?.items.at(-1)
  const needs = planAmount(t.needQty, t.needUnit)
  return [item && amountLabel(item), needs && `plan needs ${needs}`].filter(Boolean).join(', ')
}

/** The line under the sheet: what there is enough of, and what is already on the list. */
export function haveNote(plan: PlanData): string {
  const have = [...plan.demand.totals.values()]
    .filter((t) => t.status === 'have')
    .map((t) => t.name.toLowerCase())
  const listed = plan.diff.covered.map((c) => c.total.name.toLowerCase())
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  return [
    have.length ? `You have ${names.format(have)}.` : '',
    listed.length ? `${cap(names.format(listed))} already on the List.` : '',
  ]
    .filter(Boolean)
    .join(' ')
}

/** The sheet's button. */
export function buttonLabel(plan: PlanData, toggled: ReadonlySet<string>): string {
  const { add, change, remove, check } = plan.diff
  const adding =
    add.filter((t) => ticked(toggled, t.key)).length +
    change.filter((c) => ticked(toggled, c.item.id)).length +
    check.filter((t) => ticked(toggled, t.key, t.ticked)).length
  const removing = remove.filter((i) => ticked(toggled, i.id)).length
  if (adding)
    return removing ? `Add ${adding} to List, remove ${removing}` : `Add ${adding} to List`
  if (removing) return `Remove ${removing}`
  return behind(plan.diff) ? 'Leave the List as it is' : 'Nothing to buy'
}

export type ShopContext = {
  listId: string
  products: Product[]
  stats: ProductStat[]
}

/** The new list row for a total: a product of the household, else a new one. */
function addFor(ctx: ShopContext, t: Total, planManaged: boolean): Add {
  const product = t.productId
    ? ctx.products.find((p) => p.id === t.productId)
    : productNamed(ctx.products, t.name)
  const usual = product
    ? usualPick(
        product,
        ctx.stats.filter((s) => s.productId === product.id),
      )
    : undefined
  return {
    id: uuidv7(),
    text: product?.name ?? t.name,
    productId: product?.id ?? uuidv7(),
    ...(!product && t.ingredientId ? { ingredientId: t.ingredientId } : {}),
    ...(t.qty ? { qty: t.qty, unit: t.unit } : {}),
    ...(usual?.categoryId ? { categoryId: usual.categoryId } : {}),
    ...(usual?.storeIds.length ? { storeIds: usual.storeIds } : {}),
    planKey: t.key,
    planEntryIds: t.entryIds,
    planManaged,
  }
}

/** Puts a removed row back as it was. */
const restore = (i: ShoppingItem): Add => ({
  id: uuidv7(),
  text: i.text,
  ...(i.productId ? { productId: i.productId } : {}),
  qty: i.qty,
  unit: i.unit,
  categoryId: i.categoryId,
  storeIds: i.storeIds,
  note: i.note,
  sort: i.sort,
  planKey: i.planKey as string,
  planEntryIds: i.planEntryIds ?? [],
  planManaged: true,
})

export type ShopCommands = {
  apply: Apply
  /** Puts the list and the declines back; undefined when the list didn't change. */
  undo?: {
    apply: Apply
    /** Removed rows, added again as they were (not through apply, which merges by key). */
    restores: Add[]
    /** Rows added to check: deleted unless ticked meanwhile. */
    deletes: string[]
  }
}

/**
 * What the sheet's choices do. An unticked buy is declined for its meals. An unticked change or
 * removal keeps the row as the user's own, which Undo leaves that way.
 */
export function shopCommands(
  plan: PlanData,
  ctx: ShopContext,
  toggled: ReadonlySet<string>,
): ShopCommands {
  const { add, change, remove, check } = plan.diff
  const adds: Add[] = []
  const unmanaged: string[] = []
  const changes: NonNullable<Apply['changes']> = []
  const revert: NonNullable<Apply['changes']> = []
  const removes: string[] = []
  const restored: Add[] = []
  const declined = new Map<PlanEntry, string[]>()
  const entries = new Map(plan.entries.map((e) => [e.id, e]))

  for (const t of add) {
    if (ticked(toggled, t.key)) {
      adds.push(addFor(ctx, t, true))
      continue
    }
    for (const id of t.entryIds) {
      const e = entries.get(id)
      if (e) declined.set(e, [...(declined.get(e) ?? e.declinedKeys), t.key])
    }
  }
  for (const t of check) {
    if (!ticked(toggled, t.key, t.ticked)) continue
    const row = addFor(ctx, t, false)
    adds.push(row)
    unmanaged.push(row.id)
  }
  for (const { item, total } of change) {
    if (!ticked(toggled, item.id)) {
      changes.push({ id: item.id, planManaged: false })
      continue
    }
    changes.push({
      id: item.id,
      ...(total.qty ? { qty: total.qty, unit: total.unit ?? null } : {}),
      planEntryIds: total.entryIds,
    })
    revert.push({
      id: item.id,
      qty: item.qty,
      unit: item.unit,
      planEntryIds: item.planEntryIds ?? [],
    })
  }
  for (const item of remove) {
    if (!ticked(toggled, item.id)) changes.push({ id: item.id, planManaged: false })
    else {
      removes.push(item.id)
      restored.push(restore(item))
    }
  }

  const apply: Apply = {
    listId: ctx.listId,
    adds,
    changes,
    removes,
    declines: [...declined].map(([e, keys]) => ({ entryId: e.id, keys })),
  }
  if (!adds.length && !revert.length && !removes.length && !declined.size) return { apply }
  return {
    apply,
    undo: {
      apply: {
        listId: ctx.listId,
        changes: revert,
        removes: adds.filter((a) => a.planManaged).map((a) => a.id),
        declines: [...declined.keys()].map((e) => ({ entryId: e.id, keys: e.declinedKeys })),
      },
      restores: restored,
      deletes: unmanaged,
    },
  }
}
