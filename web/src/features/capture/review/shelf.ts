import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../../offline/db'
import type { LocationKind, Product } from '../../../offline/replica'
import { chainDays } from '../../inventory/estimate'
import { buildChain } from '../../inventory/foodRules'

/** Days a product (or a not-yet-created one with this ingredient) keeps in a location kind. */
export function useShelfDays(
  src: Pick<Product, 'ingredientId' | 'categoryId' | 'shelfLife'> | undefined,
  kind: LocationKind | undefined,
): number | undefined {
  return useLiveQuery(
    async () => {
      if (!src || !kind) return undefined
      const key = kind === 'fridge' ? 'fridge' : kind === 'freezer' ? 'freezer' : 'pantry'
      return chainDays(await buildChain(db, src), key)
    },
    [src?.ingredientId, src?.categoryId, src?.shelfLife, kind],
    undefined,
  )
}

/** "good for 4 months", "use within 2 days". */
export function keepsLabel(days: number): string {
  if (days <= 6) return `use within ${days} ${days === 1 ? 'day' : 'days'}`
  if (days < 28) {
    const w = Math.round(days / 7)
    return `good for ${w} ${w === 1 ? 'week' : 'weeks'}`
  }
  if (days < 360) {
    const m = Math.round(days / 30)
    return `good for ${m} ${m === 1 ? 'month' : 'months'}`
  }
  const y = Math.round(days / 365)
  return `good for ${y} ${y === 1 ? 'year' : 'years'}`
}
