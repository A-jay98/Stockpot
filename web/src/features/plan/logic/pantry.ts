import { cmpR, convert, div, format, mul, type Rat, rat, subR } from '../../../lib/units'
import type { Product, RecipeLine, StockItem } from '../../../offline/replica'
import { byExpiry, conversionSets, matchingItems } from '../../cook/plan'
import { isLive } from '../../recipes/match/rank'
import { mealKey } from '../keys'
import type { PlanWorld } from './world'

/**
 * A virtual copy of the Kitchen that planned cooks take from, so a second cook can't count the same
 * onions. Ticked list items not put away yet count as stock.
 */

export type Need = { qty: Rat; unit: string }

/** The result of asking the pantry for a line. */
export type Got = {
  status: 'have' | 'buy' | 'check'
  /** What is missing (buy) or what can't be verified (check), in the line's unit. */
  missing?: Need
  /** A check that starts ticked: the stock is low. */
  ticked?: boolean
  /** Only stock that expires before the day exists. */
  late?: boolean
  /** Stock items that serve the line. */
  items: StockItem[]
}

/** What a line asks for, as the pantry matches it. */
export type Wanted = Pick<RecipeLine, 'name'> & { ingredient_id?: string; product_id?: string }

const ZERO: Rat = { n: 0n, d: 1n }

/** The amount an item holds, in its own unit; null when it can't be known. */
function held(it: StockItem): Need | null {
  if (it.amountKind === 'portions')
    return { qty: rat(String(it.portions ?? 0)) ?? ZERO, unit: 'portion' }
  if (it.amountKind === 'exact' && it.quantity !== null) {
    const qty = rat(it.quantity)
    if (qty) return { qty, unit: it.unit ?? 'ea' }
  }
  return null
}

type Index = {
  live: StockItem[]
  /** Product name key → live items, for lines without an ingredient. */
  byName: Map<string, StockItem[]>
  byIngredient: Map<string, StockItem[]>
  staples: Set<string>
}

const isLeftover = (p: Product) => !!(p.recipeId || p.mealId)

function index(w: PlanWorld): Index {
  const ticked: StockItem[] = w.listItems.flatMap((i) => {
    if (!i.checkedAt || i.stockItemId || !i.productId) return []
    return [
      {
        id: `list:${i.id}`,
        productId: i.productId,
        amountKind: i.qty ? 'exact' : 'level',
        quantity: i.qty,
        unit: i.unit,
        portions: null,
        level: i.qty ? null : 'full',
        low: false,
        expiresOn: i.expiresOn ?? null,
        createdAt: i.createdAt,
      } as StockItem,
    ]
  })
  const live = [...w.stock, ...ticked]
    .filter((s) => {
      const p = w.products.get(s.productId)
      return p && !isLeftover(p) && isLive(s)
    })
    .sort(byExpiry)
  const byName = new Map<string, StockItem[]>()
  for (const it of live) {
    const key = mealKey((w.products.get(it.productId) as Product).name)
    const list = byName.get(key)
    if (list) list.push(it)
    else byName.set(key, [it])
  }
  const slugs = new Set(w.staples)
  const staples = new Set<string>()
  for (const i of w.ingredients.values()) {
    let cur: typeof i | undefined = i
    for (let n = 0; cur && n < 12; n++) {
      if (slugs.has(cur.slug)) {
        staples.add(i.id)
        break
      }
      cur = cur.parentId ? w.ingredients.get(cur.parentId) : undefined
    }
  }
  return { live, byName, byIngredient: new Map(), staples }
}

export class Pantry {
  private constructor(
    private w: PlanWorld,
    private ix: Index,
    /** Item id → what is left of its amount, once something was taken. */
    private left: Map<string, Rat>,
  ) {}

  static of(w: PlanWorld): Pantry {
    return new Pantry(w, index(w), new Map())
  }

  /** A copy to try something on without touching this one. */
  fork(): Pantry {
    return new Pantry(this.w, this.ix, new Map(this.left))
  }

  isStaple(ingredientId: string | undefined): boolean {
    return !!ingredientId && this.ix.staples.has(ingredientId)
  }

  /** Every live item that could serve this, used up or not. */
  private matches(want: Wanted): StockItem[] {
    if (want.ingredient_id) {
      let found = this.ix.byIngredient.get(want.ingredient_id)
      if (!found) {
        found = matchingItems(want.ingredient_id, this.ix.live, this.w)
        this.ix.byIngredient.set(want.ingredient_id, found)
      }
      if (found.length) return found
    }
    if (want.product_id) {
      const found = this.ix.live.filter((i) => i.productId === want.product_id)
      if (found.length) return found
    }
    return this.ix.byName.get(mealKey(want.name)) ?? []
  }

  private remaining(it: StockItem): Need | null {
    const h = held(it)
    const left = this.left.get(it.id)
    return h && left ? { qty: left, unit: h.unit } : h
  }

  /** Stock left that is still good on `date`. */
  private usable(want: Wanted, date: string): { items: StockItem[]; late: boolean } {
    const some = (i: StockItem) => (this.left.get(i.id)?.n ?? 1n) > 0n
    const good = (i: StockItem) => some(i) && (!i.expiresOn || i.expiresOn >= date)
    const all = this.matches(want)
    let items = all.filter(good)
    // The nearer match is used up or expires first: a broader one still serves ("chicken").
    const id = want.ingredient_id
    if (!items.length && all.length && id && this.w.ingredients.get(id)?.parentId)
      items = matchingItems(id, this.ix.live.filter(good), this.w)
    return { items, late: items.length === 0 && all.some(some) }
  }

  /** A key item: is there any? Takes nothing. */
  has(want: Wanted, date: string): Got {
    const { items, late } = this.usable(want, date)
    return items.length ? { status: 'have', items } : { status: 'buy', late, items }
  }

  /** A recipe line: takes what it can, soonest expiry first. */
  take(line: RecipeLine, need: Need | null, date: string): Got {
    const want = { name: line.name, ingredient_id: line.ingredient_id }
    const { items, late } = this.usable(want, date)
    if (!items.length) return { status: 'buy', missing: need ?? undefined, late, items }
    if (!need) return { status: 'have', items }

    let rest = need.qty
    const used: StockItem[] = []
    let rough: StockItem | undefined
    let unknown = false
    for (const it of items) {
      if (rest.n <= 0n) break
      if (it.amountKind === 'level') {
        if (it.level === 'full' && !it.low) return { status: 'have', items: [...used, it] }
        rough ??= it
        continue
      }
      const has = this.remaining(it)
      const want = has && convert(rest, need.unit, has.unit, ...conversionSets(it, line, this.w))
      if (!has || !want || want.n === 0n) {
        unknown = true
        continue
      }
      used.push(it)
      if (cmpR(want, has.qty) <= 0) {
        this.left.set(it.id, subR(has.qty, want))
        rest = ZERO
      } else {
        this.left.set(it.id, ZERO)
        rest = mul(rest, div(subR(want, has.qty), want))
      }
    }
    if (rest.n <= 0n) return { status: 'have', items: used }
    const missing = { qty: rest, unit: need.unit }
    if (rough || unknown)
      return {
        status: 'check',
        missing,
        ticked: !!rough && (rough.low || rough.level === 'low' || rough.level === 'almost_out'),
        items: rough ? [...used, rough] : used,
      }
    return { status: 'buy', missing, items: used }
  }
}

/** A rational as a short decimal string. */
export const decimal = (r: Rat) => format(r, 3)
