import { addR, convert, div, mul, type Rat, rat } from '../../../lib/units'
import type { PlanEntry } from '../../../offline/replica'
import { factorFor, scaleLines } from '../../recipes/scale'
import type { Derived } from './derive'
import { planKey } from './keys'
import { decimal, type Got, type Need, Pantry } from './pantry'
import { compareEntries, slotOver } from './slots'
import { type PlanWorld, resolveEntry } from './world'

export type DemandLine = Got & {
  /** Recipe line id or key item id. */
  id: string
  key: string
  name: string
  ingredientId?: string
  productId?: string
  /** The whole amount asked for. */
  need?: Need
}

export type EntryDemand = { entry: PlanEntry; light: boolean; lines: DemandLine[] }

/** All entries' needs for one plan key. */
export type Total = {
  key: string
  name: string
  ingredientId?: string
  productId?: string
  status: 'have' | 'buy' | 'check'
  /** To buy (buy) or to verify (check), rounded up; absent when there is no amount. */
  qty?: string
  unit?: string
  /** The plan's whole need, for "plan needs 300 g". */
  needQty?: string
  needUnit?: string
  /** A check that starts ticked. */
  ticked: boolean
  late: boolean
  /** Entries that need it bought or checked, in plan order. */
  entryIds: string[]
}

export type Demand = {
  entries: Map<string, EntryDemand>
  totals: Map<string, Total>
  /** Stock item id → the first entry it serves. */
  stockFor: Map<string, string>
}

/** Uncooked cooks whose slot isn't over, in plan order. */
export const openCooks = (w: PlanWorld, derived: Pick<Derived, 'cooked'>, now: Date) =>
  w.entries
    .filter((e) => e.kind === 'cook' && !derived.cooked.has(e.id) && !slotOver(e.date, e.slot, now))
    .sort(compareEntries)

/** One entry's lines, taking from the pantry. */
export function entryDemand(w: PlanWorld, pantry: Pantry, e: PlanEntry): EntryDemand {
  const { meal, recipe, version } = resolveEntry(w, e)
  if (!recipe || !version) {
    const lines = (meal?.keyItems ?? []).map((k): DemandLine => {
      let got = pantry.has(k, e.date)
      const said = e.keyState[k.id]
      if (said === 'have') got = { status: 'have', items: got.items }
      if (said === 'need') got = { status: 'buy', items: [] }
      // A merged or deleted ingredient isn't repointed: fall back to the product or name.
      const ingredient = k.ingredient_id && w.ingredients.has(k.ingredient_id)
      return {
        ...got,
        id: k.id,
        key: planKey(ingredient ? k : { ...k, ingredient_id: undefined }),
        name: k.name,
        ingredientId: ingredient ? k.ingredient_id : undefined,
        productId: k.product_id,
      }
    })
    return { entry: e, light: true, lines }
  }
  const factor = factorFor(version.servings ?? recipe.servings, e.people * e.span)
  const scaled = scaleLines(version.ingredients, factor, (id) => w.ingredients.get(id)?.slug)
  const lines = scaled.flatMap((l): DemandLine[] => {
    if (l.optional || l.staple || pantry.isStaple(l.ingredient_id)) return []
    const qty = rat(l.qty_max ?? l.qty ?? '')
    const need = qty && qty.n > 0n ? { qty, unit: l.unit ?? 'ea' } : undefined
    return [
      {
        ...pantry.take(l, need ?? null, e.date),
        id: l.line_id,
        key: planKey(l),
        name: l.name,
        ingredientId: l.ingredient_id,
        need,
      },
    ]
  })
  return { entry: e, light: false, lines }
}

/** Units the list can show a quantity in. */
const LISTABLE = new Set(
  'g kg lb oz ml l tsp tbsp cup fl_oz ea pack bag can jar bottle box bunch head clove slice portion'.split(
    ' ',
  ),
)

const ceil = (r: Rat) => (r.n + r.d - 1n) / r.d

/** Rounded up to something one can buy: 50 g or ml, 0.1 kg or l, else whole. */
export function roundUp({ qty, unit }: Need): string {
  if (unit === 'g' || unit === 'ml') return String(ceil(div(qty, { n: 50n, d: 1n })) * 50n)
  if (['kg', 'l', 'lb', 'oz', 'cup', 'fl_oz', 'tsp', 'tbsp'].includes(unit))
    return decimal({ n: ceil(mul(qty, { n: 10n, d: 1n })), d: 10n })
  return String(ceil(qty))
}

type Sum = { amount?: Need; mixed: boolean }

function add(w: PlanWorld, sum: Sum, more: Need | undefined, ingredientId?: string) {
  if (!more || !LISTABLE.has(more.unit)) return
  if (!sum.amount) {
    sum.amount = more
    return
  }
  const sets = []
  for (
    let i = ingredientId ? w.ingredients.get(ingredientId) : undefined, n = 0;
    i && n < 12;
    n++
  ) {
    sets.push(i.conversions)
    i = i.parentId ? w.ingredients.get(i.parentId) : undefined
  }
  const v = convert(more.qty, more.unit, sum.amount.unit, ...sets)
  if (v) sum.amount = { unit: sum.amount.unit, qty: addR(sum.amount.qty, v) }
  else sum.mixed = true
}

function totals(w: PlanWorld, entries: Iterable<EntryDemand>): Map<string, Total> {
  type Acc = { total: Total; buy: Sum; check: Sum; need: Sum }
  const acc = new Map<string, Acc>()
  for (const { entry, lines } of entries)
    for (const l of lines) {
      // Somebody chose not to buy this for this entry.
      if (entry.declinedKeys.includes(l.key)) continue
      let a = acc.get(l.key)
      if (!a) {
        a = {
          total: {
            key: l.key,
            name: l.name,
            ingredientId: l.ingredientId,
            productId: l.productId,
            status: 'have',
            ticked: false,
            late: false,
            entryIds: [],
          },
          buy: { mixed: false },
          check: { mixed: false },
          need: { mixed: false },
        }
        acc.set(l.key, a)
      }
      const t = a.total
      add(w, a.need, l.need, l.ingredientId)
      if (l.status === 'have') continue
      if (!t.entryIds.includes(entry.id)) t.entryIds.push(entry.id)
      if (l.late) t.late = true
      if (l.status === 'buy') {
        t.status = 'buy'
        add(w, a.buy, l.missing, l.ingredientId)
      } else {
        if (t.status === 'have') t.status = 'check'
        if (l.ticked) t.ticked = true
        add(w, a.check, l.missing, l.ingredientId)
      }
    }
  const out = new Map<string, Total>()
  for (const [key, { total, buy, check, need }] of acc) {
    // Amounts that don't add up: keep the first unit's sum and have someone look.
    if (buy.mixed) {
      total.status = 'check'
      total.ticked = true
    }
    const amount = buy.amount ?? check.amount
    if (amount) {
      total.qty = roundUp(amount)
      total.unit = amount.unit
    }
    if (need.amount) {
      total.needQty = roundUp(need.amount)
      total.needUnit = need.amount.unit
    }
    out.set(key, total)
  }
  return out
}

export function demand(w: PlanWorld, derived: Pick<Derived, 'cooked'>, now: Date): Demand {
  const pantry = Pantry.of(w)
  const entries = new Map<string, EntryDemand>()
  const stockFor = new Map<string, string>()
  for (const e of openCooks(w, derived, now)) {
    const d = entryDemand(w, pantry, e)
    entries.set(e.id, d)
    for (const l of d.lines)
      for (const it of l.items) if (!stockFor.has(it.id)) stockFor.set(it.id, e.id)
  }
  return { entries, totals: totals(w, entries.values()), stockFor }
}
