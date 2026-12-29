import type { StockItem } from '../../../offline/replica'
import { matchingItems } from '../../cook/plan'
import { isLive } from '../../recipes/match/rank'
import { nameKey } from './keys'
import type { PlanEntry } from './types'
import { type PlanWorld, resolveEntry } from './world'

/**
 * Whether something must come out of the freezer for this entry. The Go side mirrors it; both run
 * `internal/plan/testdata/thaw.json`.
 */

const THAWS = new Set(['meat', 'seafood'])

export function thawNeeded(w: PlanWorld, e: PlanEntry, cooked = false): boolean {
  if (e.kind === 'note') return e.noteKind === 'freezer'
  if (cooked) return false
  const { meal, recipe, version } = resolveEntry(w, e)
  const lines: { name: string; ingredient_id?: string; product_id?: string }[] =
    recipe && version
      ? version.ingredients.filter((l) => !l.optional && !l.staple)
      : (meal?.keyItems ?? []).filter((k) => e.keyState[k.id] !== 'need')
  const live = w.stock.filter(isLive)
  const freezers = new Set(w.locations.filter((l) => l.kind === 'freezer').map((l) => l.id))
  const frozen = (s: StockItem) => !!s.locationId && freezers.has(s.locationId)

  return lines.some((l) => {
    let items = matchingItems(l.ingredient_id, live, w)
    if (!items.length)
      items = live.filter((s) => {
        const p = w.products.get(s.productId)
        return (
          p &&
          !p.recipeId &&
          (s.productId === l.product_id || nameKey(p.name) === nameKey(l.name))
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
}
