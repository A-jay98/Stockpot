import type { Product, ProductStat, ShoppingItem } from '../../offline/replica'
import { frecency } from '../catalog/suggest'

/** How many quick-add chips the empty field shows. */
export const QUICK_MAX = 8

type Bought = { product: Product; times: number; last: number | null }

function bought(products: Product[], stats: ProductStat[]): Bought[] {
  const byId = new Map(products.map((p) => [p.id, p]))
  const out = new Map<string, Bought>()
  for (const s of stats) {
    const product = byId.get(s.productId)
    if (!product || s.timesBought <= 0) continue
    const b = out.get(product.id) ?? { product, times: 0, last: null }
    b.times += s.timesBought
    const at = s.lastBoughtAt ? Date.parse(s.lastBoughtAt) : null
    if (at !== null && (b.last === null || at > b.last)) b.last = at
    out.set(product.id, b)
  }
  return [...out.values()]
}

/**
 * "You often buy" (+ on the List): the household's products by frecency, leaving out what is
 * already open on the list.
 */
export function oftenBought(
  products: Product[],
  stats: ProductStat[],
  onList: ShoppingItem[],
  now = Date.now(),
): Product[] {
  const open = new Set(onList.flatMap((i) => (!i.checkedAt && i.productId ? [i.productId] : [])))
  return bought(products, stats)
    .filter((b) => !open.has(b.product.id))
    .map((b) => ({ b, score: frecency(b.times, b.last, now) }))
    .sort((x, y) => y.score - x.score || x.b.product.name.localeCompare(y.b.product.name))
    .slice(0, QUICK_MAX)
    .map(({ b }) => b.product)
}

/** "Bought lately" (+ on the Kitchen): the most recently bought products first. */
export function boughtLately(products: Product[], stats: ProductStat[]): Product[] {
  return bought(products, stats)
    .filter((b) => b.last !== null)
    .sort((x, y) => (y.last ?? 0) - (x.last ?? 0) || x.product.name.localeCompare(y.product.name))
    .slice(0, QUICK_MAX)
    .map((b) => b.product)
}
