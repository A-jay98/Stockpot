/** A name as two phones would type it: NFKC, lowercase, trimmed, single spaces. */
export const nameKey = (name: string) =>
  name.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')

/** What one list row stands for. */
export const planKey = (x: { ingredient_id?: string; product_id?: string; name: string }) =>
  x.ingredient_id
    ? `i:${x.ingredient_id}`
    : x.product_id
      ? `p:${x.product_id}`
      : `n:${nameKey(x.name)}`
