import { format, rat } from '../../lib/units'
import type {
  CaptureLine,
  Category,
  Location,
  LocationKind,
  Product,
  StockItem,
} from '../../offline/replica'
import { homeLocation, type PlaceContext } from '../inventory/place'
import { planSplit } from '../inventory/split'
import { itemId, partId, productId } from './ids'

/**
 * What "Add N items" will do, line by line. Pure, so the review list, the optimistic commit and the
 * tests share it. Mirrors `internal/capture/commit.go` (included, amountOf, location).
 */

export type Amount = {
  amountKind: StockItem['amountKind']
  quantity?: string
  unit?: string
  portions?: number
  level?: StockItem['level']
}

export type PlanPart = { id: string; quantity?: string; portions?: number }

export type PlanEntry = {
  line: CaptureLine
  /** The product the stock is of: picked, an existing one with the same name, or new. */
  productId: string
  /** Set when the commit creates the product (from the line's name). */
  newProduct?: { id: string; name: string; ingredientId: string | null }
  name: string
  locationId: string
  amount: Amount
  itemId: string
  /** Portions the pack is cut into (empty when it isn't split). */
  parts: PlanPart[]
  /** Where the portions go. */
  partsLocationId: string
}

export type PlanContext = {
  products: Map<string, Product>
  locations: Location[]
  categories: Map<string, Category>
  /** Ingredient id → its category: a product made here takes it (as the server does). */
  ingredientCategories?: Map<string, string | null>
  /** Where things usually go (with this user's picks); without it, product and category kinds. */
  places?: PlaceContext
}

export type CommitPlan = {
  entries: PlanEntry[]
  /** Stock items the commit adds (split parts count one each). */
  count: number
}

/** The user kept the line, it is food, and it has a product or a name to make one from. */
export function included(l: CaptureLine): boolean {
  if (l.state !== 'proposed' && l.state !== 'needs_you') return false
  if (l.kind === 'not_food') return false
  return !!l.productId || !!l.name?.trim()
}

const sorted = (locs: Location[]) =>
  [...locs].sort((a, b) => a.sort - b.sort || a.createdAt.localeCompare(b.createdAt))

/** The line's own location, else one of the same kind, else `kind`'s first, else the first. */
export function lineLocation(
  locations: Location[],
  want: string | null | undefined,
  kind: LocationKind | null | undefined,
): Location | undefined {
  const locs = sorted(locations)
  const own = want ? locs.find((l) => l.id === want) : undefined
  return own ?? (kind ? locs.find((l) => l.kind === kind) : undefined) ?? locs[0]
}

const times = (q: string, n: number) => {
  const r = rat(q)
  return r && n > 1 ? format({ n: r.n * BigInt(n), d: r.d }) : q
}

/**
 * What a line adds: its own amount (count × qty), else the product's usual one, else count × 1 ea.
 * A rough level starts as the line says, else full.
 */
export function lineAmount(l: CaptureLine, product?: Product): Amount {
  const count = Math.max(l.count || 1, 1)
  switch (l.amountKind) {
    case 'level':
      return { amountKind: 'level', level: l.level ?? 'full' }
    case 'portions': {
      const q = l.qty && !l.unit ? Number.parseInt(l.qty, 10) : 0
      return { amountKind: 'portions', portions: q > 0 ? q * count : count }
    }
    default: {
      let qty = l.qty ?? undefined
      let unit = l.unit ?? undefined
      if (!qty && !unit) {
        qty = product?.defaultQty ?? undefined
        unit = product?.defaultUnit ?? undefined
      }
      return { amountKind: 'exact', quantity: times(qty ?? '1', count), unit: unit ?? 'ea' }
    }
  }
}

/**
 * The parts a split cuts: given amounts, else the amount shared equally. A split that doesn't fit
 * the amount is left out and the line is added whole, as the server does.
 */
export function splitParts(l: CaptureLine, amount: Amount): PlanPart[] {
  const n = l.split?.parts ?? 0
  if (n < 2 || amount.amountKind === 'level') return []
  const given = l.split?.amounts?.length === n ? l.split.amounts : undefined
  const exact = amount.amountKind === 'exact'
  if (given && !exact && given.some((g) => !/^\d+$/.test(g))) return []
  const plan = planSplit(
    {
      amountKind: amount.amountKind,
      quantity: exact ? (amount.quantity ?? null) : null,
      unit: exact ? (amount.unit ?? null) : null,
      portions: exact ? null : (amount.portions ?? null),
    },
    n,
    given ? given.map((g) => (exact ? { quantity: g } : { portions: Number(g) })) : null,
  )
  if (!plan.ok) return []
  return plan.parts.map((part, i) => ({ id: partId(l.id, i + 1), ...part }))
}

/** Products by lower-cased name, brand-less first: what the server's exact-name match finds. */
function byName(products: Map<string, Product>): Map<string, Product> {
  const out = new Map<string, Product>()
  const all = [...products.values()].sort(
    (a, b) => Number(!!a.brand) - Number(!!b.brand) || a.createdAt.localeCompare(b.createdAt),
  )
  for (const p of all) {
    const k = p.name.trim().toLowerCase()
    if (!out.has(k)) out.set(k, p)
  }
  return out
}

export function commitPlan(lines: CaptureLine[], ctx: PlanContext): CommitPlan {
  const named = byName(ctx.products)
  const made = new Map<string, NonNullable<PlanEntry['newProduct']>>()
  const entries: PlanEntry[] = []
  let count = 0
  for (const line of [...lines].sort((a, b) => a.n - b.n)) {
    if (!included(line)) continue
    let product = line.productId ? ctx.products.get(line.productId) : undefined
    let newProduct: PlanEntry['newProduct']
    let reused: PlanEntry['newProduct']
    if (!product && !line.productId && line.name) {
      const key = line.name.trim().toLowerCase()
      product = named.get(key)
      reused = made.get(key)
      if (!product && !reused) {
        newProduct = {
          id: productId(line.id),
          name: line.name.trim(),
          ingredientId: line.ingredientId,
        }
        made.set(key, newProduct) // a later line with this name reuses it (EnsureProduct)
      }
    }
    if (!product && !newProduct && !reused) continue // the picked product is gone: the server skips it too
    const categoryId =
      product?.categoryId ??
      ((newProduct ?? reused)?.ingredientId
        ? ctx.ingredientCategories?.get((newProduct ?? reused)?.ingredientId as string)
        : null)
    const places = ctx.places ?? {
      locations: ctx.locations,
      ingredients: new Map(),
      categories: ctx.categories,
      picks: new Map(),
    }
    const own = line.locationId ? ctx.locations.find((l) => l.id === line.locationId) : undefined
    const loc =
      own ??
      homeLocation(
        {
          id: product?.id ?? '',
          ingredientId: product?.ingredientId ?? (newProduct ?? reused)?.ingredientId ?? null,
          categoryId: categoryId ?? null,
          defaultLocationKind: product?.defaultLocationKind ?? null,
        },
        places,
      )
    if (!loc) continue
    const amount = lineAmount(line, product)
    const parts = splitParts(line, amount)
    const partsLoc = line.split?.location_id
      ? lineLocation(ctx.locations, line.split.location_id, null)
      : loc
    entries.push({
      line,
      productId: product?.id ?? (newProduct ?? reused)?.id ?? '',
      newProduct,
      name: product?.name ?? (newProduct ?? reused)?.name ?? line.raw,
      locationId: loc.id,
      amount,
      itemId: itemId(line.id),
      parts,
      partsLocationId: (partsLoc ?? loc).id,
    })
    count += parts.length || 1
  }
  return { entries, count }
}
