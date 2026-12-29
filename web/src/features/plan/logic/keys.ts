import { mealKey } from '../keys'

/** What one list row stands for. */
export const planKey = (x: { ingredient_id?: string; product_id?: string; name: string }) =>
  x.ingredient_id
    ? `i:${x.ingredient_id}`
    : x.product_id
      ? `p:${x.product_id}`
      : `n:${mealKey(x.name)}`
