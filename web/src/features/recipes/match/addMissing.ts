import { v7 as uuidv7 } from 'uuid'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import type { ShoppingList } from '../../../offline/replica'
import '../../shopping/commands'
import { type MissingItem, missingItems } from './missing'
import type { Kitchen, RankedRecipe } from './rank'

/** The household's list recipes add to: the first one, created when there is none. */
export async function defaultList(): Promise<ShoppingList | undefined> {
  const list = (await db.shopping_list.orderBy('sort').toArray())[0]
  if (list) return list
  const id = uuidv7()
  await dispatch('shopping.list.create', { id, name: 'Shopping', sort: 10 })
  return db.shopping_list.get(id)
}

/** What "Missing to list" would add now for this recipe (nothing when it's all on the list). */
export async function pendingMissing(
  kitchen: Kitchen,
  ranked: RankedRecipe,
  listId: string | undefined,
  factor = 1,
): Promise<MissingItem[]> {
  const [products, stats, open] = await Promise.all([
    db.product.toArray(),
    db.product_stat.toArray(),
    listId ? db.shopping_item.where('listId').equals(listId).toArray() : [],
  ])
  return missingItems(kitchen, ranked, products, stats, open, factor)
}

/**
 * Adds the recipe's missing ingredients to the default list, scaled by `factor` (see scale.ts),
 * each linked to the household's product for that ingredient and to the recipe.
 */
export async function addMissingToList(
  kitchen: Kitchen,
  ranked: RankedRecipe,
  factor = 1,
): Promise<{ list: ShoppingList; added: number } | undefined> {
  const list = await defaultList()
  if (!list) return undefined
  const items = await pendingMissing(kitchen, ranked, list.id, factor)
  const recipeId = ranked.recipe.id
  for (const it of items)
    await dispatch('shopping.item.add', {
      id: uuidv7(),
      listId: list.id,
      recipeId,
      origin: 'recipe',
      text: it.text,
      // Every item gets a product: the household's, or a new one with the line's ingredient.
      productId: it.productId ?? uuidv7(),
      ...(!it.productId && it.ingredientId ? { ingredientId: it.ingredientId } : {}),
      ...(it.qty && it.unit ? { qty: it.qty, unit: it.unit } : {}),
    })
  return { list, added: items.length }
}
