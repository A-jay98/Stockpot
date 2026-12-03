import type {
  Category,
  ProductStat,
  ShoppingTrip,
  Store,
  StoreCategoryOrder,
} from '../../../offline/replica'
import { groupRows, type Row } from '../items'

/** Finished trips a store needs before its learned walking order is used (architecture-m3 §8). */
export const LEARNED_AFTER = 2

const DAY = 86_400_000
/** Purchase frecency halves every 30 days. */
const HALF_LIFE_DAYS = 30

/**
 * Stores for the "Start shopping" picker: ones with recent trips first (newest first), then by
 * how often and how lately things were bought there, then the household's own order.
 */
export function storeOrder(
  stores: Store[],
  trips: ShoppingTrip[],
  stats: ProductStat[],
  now = Date.now(),
): Store[] {
  const lastTrip = new Map<string, string>()
  for (const t of trips) {
    if (!t.storeId) continue
    const prev = lastTrip.get(t.storeId)
    if (!prev || t.startedAt > prev) lastTrip.set(t.storeId, t.startedAt)
  }
  const frecency = new Map<string, number>()
  for (const s of stats) {
    if (!s.storeId) continue
    const age = s.lastBoughtAt ? Math.max(0, (now - Date.parse(s.lastBoughtAt)) / DAY) : 365
    const score = s.timesBought * 0.5 ** (age / HALF_LIFE_DAYS)
    frecency.set(s.storeId, (frecency.get(s.storeId) ?? 0) + score)
  }
  return [...stores].sort((a, b) => {
    const ta = lastTrip.get(a.id) ?? ''
    const tb = lastTrip.get(b.id) ?? ''
    if (ta !== tb) return ta < tb ? 1 : -1
    const fa = frecency.get(a.id) ?? 0
    const fb = frecency.get(b.id) ?? 0
    if (fa !== fb) return fb - fa
    return a.sort - b.sort || a.name.localeCompare(b.name)
  })
}

/** The store to preselect: where this user last shopped, else the first in the picker's order. */
export function lastStore(ordered: Store[], trips: ShoppingTrip[], userId?: string) {
  const mine = trips
    .filter((t) => t.storeId && (!userId || t.userId === userId))
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
  const known = new Set(ordered.map((s) => s.id))
  return mine.find((t) => t.storeId && known.has(t.storeId))?.storeId ?? ordered[0]?.id ?? null
}

/**
 * Whether an open item belongs to the store being shopped: it lists the store, lists no store at
 * all, or its product has been bought there before.
 */
export function isHere(
  r: Row,
  storeId: string | null,
  boughtAt: Map<string, Set<string>>,
): boolean {
  if (!storeId || r.storeIds.length === 0 || r.storeIds.includes(storeId)) return true
  return !!r.productId && !!boughtAt.get(r.productId)?.has(storeId)
}

/** productId → stores it has been bought at (product_stat rows with a store). */
export function storesBought(stats: ProductStat[]): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>()
  for (const s of stats) {
    if (!s.storeId) continue
    const set = m.get(s.productId) ?? new Set<string>()
    set.add(s.storeId)
    m.set(s.productId, set)
  }
  return m
}

/**
 * Rows grouped by category in the store's walking order. A store with at least LEARNED_AFTER
 * finished trips uses its learned positions (unlearned categories follow in the household order,
 * uncategorised last); before that the household's category order applies.
 */
export function walkingGroups(
  rows: Row[],
  categories: Category[],
  order: StoreCategoryOrder[],
  finishedTrips: number,
) {
  const groups = groupRows(rows, 'type', categories, [])
  if (finishedTrips < LEARNED_AFTER || order.length === 0) return groups
  const pos = new Map(order.map((o) => [o.categoryId, o.position]))
  const base = new Map(groups.map((g, i) => [g.key, i]))
  const rank = (key: string) => pos.get(key) ?? Number.POSITIVE_INFINITY
  return [...groups].sort((a, b) => {
    if ((a.key === 'none') !== (b.key === 'none')) return a.key === 'none' ? 1 : -1
    const ra = rank(a.key)
    const rb = rank(b.key)
    if (ra !== rb) return ra - rb
    return (base.get(a.key) ?? 0) - (base.get(b.key) ?? 0)
  })
}

/** What a scanned product is on the list: an open item, one already in the cart, or neither. */
export type ListMatch =
  | { kind: 'open' | 'cart'; row: Row; by: 'product' | 'ingredient' }
  | { kind: 'none' }

/**
 * The list item a scanned product ticks: an open item with that product, else an open item of
 * the same ingredient (store-label milk ticks "Milk"), else the same in the cart.
 */
export function matchScan(
  rows: Row[],
  productId: string | null | undefined,
  ingredientId: string | null | undefined,
): ListMatch {
  const open = rows.filter((r) => !r.checkedAt)
  const cart = rows.filter((r) => r.checkedAt && !r.stockItemId)
  for (const [kind, list] of [
    ['open', open],
    ['cart', cart],
  ] as const) {
    const same = productId && list.find((r) => r.productId === productId)
    if (same) return { kind, row: same, by: 'product' }
    const like = ingredientId && list.find((r) => r.product?.ingredientId === ingredientId)
    if (like) return { kind, row: like, by: 'ingredient' }
  }
  return { kind: 'none' }
}
