import type { PlanEntry, StockItem } from '../../../offline/replica'
import { matchingItems } from '../../cook/plan'
import { isLive } from '../../recipes/match/rank'
import { mealKey } from '../keys'
import { type PlanWorld, resolveEntry } from './world'

/**
 * Whether something must come out of the freezer for this entry. The Go side mirrors it; both run
 * `internal/plan/testdata/thaw.json`.
 */

const THAWS = new Set(['meat', 'seafood'])

export const thawNeeded = (w: PlanWorld, e: PlanEntry, cooked = false): boolean =>
  thawItems(w, e, cooked).length > 0

/** What must come out, by name. */
export function thawItems(w: PlanWorld, e: PlanEntry, cooked = false): string[] {
  if (e.kind === 'note') return e.noteKind === 'freezer' ? [e.title] : []
  if (cooked) return []
  const { meal, recipe, version } = resolveEntry(w, e)
  const lines: { name: string; ingredient_id?: string; product_id?: string }[] =
    recipe && version
      ? version.ingredients.filter((l) => !l.optional && !l.staple)
      : (meal?.keyItems ?? []).filter((k) => e.keyState[k.id] !== 'need')
  // Leftovers of a meal are not an ingredient (matchingItems only leaves out a recipe's).
  const live = w.stock.filter((s) => isLive(s) && !w.products.get(s.productId)?.mealId)
  const freezers = new Set(w.locations.filter((l) => l.kind === 'freezer').map((l) => l.id))
  const frozen = (s: StockItem) => !!s.locationId && freezers.has(s.locationId)

  const out = lines.filter((l) => {
    let items = matchingItems(l.ingredient_id, live, w)
    if (!items.length)
      items = live.filter((s) => {
        const p = w.products.get(s.productId)
        return (
          p && !p.recipeId && (s.productId === l.product_id || mealKey(p.name) === mealKey(l.name))
        )
      })
    const thaws = (s: StockItem) => {
      const p = w.products.get(s.productId)
      const own = l.ingredient_id ? w.ingredients.get(l.ingredient_id) : undefined
      const category =
        own?.categoryId ??
        w.ingredients.get(p?.ingredientId ?? '')?.categoryId ??
        p?.categoryId ??
        ''
      return THAWS.has(w.categories.get(category)?.slug ?? '')
    }
    return (
      items.some((s) => frozen(s) && thaws(s)) &&
      !items.some((s) => !frozen(s) && (!s.expiresOn || s.expiresOn >= e.date))
    )
  })
  return [...new Set(out.map((l) => l.name.trim()))]
}

/** The reminder's one line, as the alerts job words it. */
export function thawText(names: string[]): string {
  if (names.length > 1) return `Take ${names.length} things out to thaw, for tomorrow`
  const [name = ''] = names
  return `Take the ${name.charAt(0).toLowerCase()}${name.slice(1)} out to thaw, for tomorrow`
}
