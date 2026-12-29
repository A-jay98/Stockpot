import type { Product, ProductStat, ShoppingItem } from '../../../offline/replica'
import { unitFromWord } from '../../catalog/suggest/units'
import { scaleLine } from '../scale'
import type { Kitchen, RankedRecipe } from './rank'

/** A shopping line "Missing to list" would add. */
export type MissingItem = {
  lineId: string
  text: string
  /** The household's product for it; absent means a new product named `text`. */
  productId?: string
  /** The line's ingredient, for a new product. */
  ingredientId?: string
  qty?: string
  unit?: string
}

const norm = (s: string) => s.trim().toLowerCase()

/** Whether product's ingredient (or an extra one) is the wanted ingredient or a kind of it. */
function satisfies(k: Pick<Kitchen, 'ingredients'>, p: Product, want: string): boolean {
  for (const own of [p.ingredientId, ...p.extraIngredientIds]) {
    const seen = new Set<string>()
    for (let id: string | null | undefined = own; id && !seen.has(id); ) {
      if (id === want) return true
      seen.add(id)
      id = k.ingredients.get(id)?.parentId
    }
  }
  return false
}

/** The open list item that already covers a line: a product of its ingredient, or the same name. */
export function onListFor(
  k: Pick<Kitchen, 'ingredients'>,
  line: { ingredient_id?: string; name: string },
  byId: Map<string, Product>,
  open: ShoppingItem[],
): ShoppingItem | undefined {
  const want = line.ingredient_id
  return open.find((i) => {
    if (i.checkedAt) return false
    const p = i.productId ? byId.get(i.productId) : undefined
    if (want && p && satisfies(k, p, want)) return true
    return norm(p?.name ?? i.text) === norm(line.name)
  })
}

/** Names of the recipe's missing lines that are already open on the list. */
export function missingOnList(
  k: Kitchen,
  r: RankedRecipe,
  products: Product[],
  open: ShoppingItem[],
): string[] {
  const byId = new Map(products.map((p) => [p.id, p]))
  return r.lines
    .filter((m) => m.status === 'missing' && onListFor(k, m.line, byId, open))
    .map((m) => m.line.name)
}

/** The household's product for an ingredient: the one bought most often. */
export function usualProduct(
  k: Pick<Kitchen, 'ingredients'>,
  want: string,
  products: Product[],
  bought: Map<string, number>,
): Product | undefined {
  return products
    .filter((p) => !p.recipeId && !p.mealId && satisfies(k, p, want))
    .sort(
      (a, b) => (bought.get(b.id) ?? 0) - (bought.get(a.id) ?? 0) || a.name.localeCompare(b.name),
    )[0]
}

/**
 * The missing lines of a recipe as shopping items: scaled by factor, matched to the household's
 * product for that ingredient (the one bought most often), and skipping lines already open on the
 * list (same product, a product of that ingredient, or the same text). Two lines for the same
 * product, ingredient or name add one item (the first line's amount).
 */
export function missingItems(
  k: Kitchen,
  r: RankedRecipe,
  products: Product[],
  stats: ProductStat[],
  open: ShoppingItem[],
  factor = 1,
): MissingItem[] {
  const bought = new Map<string, number>()
  for (const s of stats) bought.set(s.productId, (bought.get(s.productId) ?? 0) + s.timesBought)
  const byId = new Map(products.map((p) => [p.id, p]))
  const out: MissingItem[] = []
  const added = new Set<string>()
  for (const m of r.lines) {
    if (m.status !== 'missing') continue
    const want = m.line.ingredient_id
    if (onListFor(k, m.line, byId, open)) continue
    const product = want ? usualProduct(k, want, products, bought) : undefined
    const key = product ? `p:${product.id}` : want ? `i:${want}` : `t:${norm(m.line.name)}`
    if (added.has(key)) continue
    added.add(key)
    const matched = m.line.ingredient_id ? k.ingredients.get(m.line.ingredient_id) : undefined
    // The same slug-aware classification the recipe page shows.
    const line = scaleLine(m.line, factor, matched?.slug)
    const unit = line.unit ? unitFromWord(line.unit) : undefined
    const item: MissingItem = { lineId: m.line.line_id, text: product?.name ?? m.line.name }
    if (product) item.productId = product.id
    else if (want) item.ingredientId = want
    // An amount is only useful with a unit the list knows ("1 bunch" has none): the item then
    // goes on without a quantity rather than with a bare number.
    if (line.qty && unit) {
      item.qty = line.qty_max ?? line.qty
      item.unit = unit
    }
    out.push(item)
  }
  return out
}
