import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect } from 'react'
import { db } from '../../../offline/db'
import type { RecipeVersion } from '../../../offline/replica'
import { today } from '../../inventory/dates'
import { type MissingItem, missingItems, missingOnList } from './missing'
import {
  indexKitchen,
  isCandidate,
  type Kitchen,
  type RankedRecipe,
  rankRecipe,
  rankRecipes,
} from './rank'
import { cachedStaples, refreshStaples } from './staples'

async function loadKitchen(): Promise<Kitchen> {
  const [ingredients, products, stock, substitutions, stapleSlugs] = await Promise.all([
    db.ingredient.toArray(),
    db.product.toArray(),
    db.stock_item.toArray(),
    db.substitution.toArray(),
    cachedStaples(),
  ])
  return indexKitchen({ today: today(), ingredients, products, stock, substitutions, stapleSlugs })
}

/** Saved recipes and live ideas ranked by what's in the kitchen; undefined while loading. */
export function useRankedRecipes(): RankedRecipe[] | undefined {
  useEffect(() => void refreshStaples(), []) // the household may have changed its staples
  return useLiveQuery(async () => {
    const now = new Date().toISOString()
    const [k, recipes] = await Promise.all([
      loadKitchen(),
      db.recipe.filter((r) => isCandidate(r, now)).toArray(),
    ])
    const ids = recipes.flatMap((r) => (r.currentVersionId ? [r.currentVersionId] : []))
    const versions = new Map<string, RecipeVersion>()
    for (const v of await db.recipe_version.bulkGet(ids)) if (v) versions.set(v.id, v)
    return rankRecipes(k, recipes, versions)
  }, [])
}

/** One recipe version against the kitchen (any recipe, saved or not). */
export function useRecipeMatch(
  recipeId: string | undefined,
  versionId: string | undefined,
): { kitchen: Kitchen; ranked: RankedRecipe } | null | undefined {
  useEffect(() => void refreshStaples(), [])
  return useLiveQuery(async () => {
    if (!recipeId || !versionId) return null
    const [k, recipe, version] = await Promise.all([
      loadKitchen(),
      db.recipe.get(recipeId),
      db.recipe_version.get(versionId),
    ])
    if (!recipe || !version) return null
    return { kitchen: k, ranked: rankRecipe(k, recipe, version) }
  }, [recipeId, versionId])
}

/** The Cook tab's data: the ranking, plus what each recipe's "Add N" would still add. */
export type CookData = {
  kitchen: Kitchen
  ranked: RankedRecipe[]
  /** recipe id → missing lines not on the list yet (recipes with something missing only). */
  pending: Map<string, MissingItem[]>
  /** recipe id → names of missing lines already open on the list. */
  onList: Map<string, string[]>
}

export function useCookData(): CookData | undefined {
  useEffect(() => void refreshStaples(), [])
  return useLiveQuery(async () => {
    const now = new Date().toISOString()
    const [kitchen, recipes, products, stats, lists] = await Promise.all([
      loadKitchen(),
      db.recipe.filter((r) => isCandidate(r, now)).toArray(),
      db.product.toArray(),
      db.product_stat.toArray(),
      db.shopping_list.orderBy('sort').toArray(),
    ])
    const listId = lists[0]?.id
    const open = listId ? await db.shopping_item.where('listId').equals(listId).toArray() : []
    const ids = recipes.flatMap((r) => (r.currentVersionId ? [r.currentVersionId] : []))
    const versions = new Map<string, RecipeVersion>()
    for (const v of await db.recipe_version.bulkGet(ids)) if (v) versions.set(v.id, v)
    const ranked = rankRecipes(kitchen, recipes, versions)
    const pending = new Map<string, MissingItem[]>()
    const onList = new Map<string, string[]>()
    for (const r of ranked)
      if (r.missing > 0) {
        pending.set(r.recipe.id, missingItems(kitchen, r, products, stats, open))
        onList.set(r.recipe.id, missingOnList(kitchen, r, products, open))
      }
    return { kitchen, ranked, pending, onList }
  }, [])
}
