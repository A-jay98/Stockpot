import { useLiveQuery } from 'dexie-react-hooks'
import { db, type StockpotDB } from '../../offline/db'
import type {
  Category,
  Ingredient,
  Location,
  LocationKind,
  LocationPref,
  Product,
} from '../../offline/replica'
import { lastMe } from '../auth/session'

/**
 * Where things go when put away. Mirrors `internal/inventory/place.go`: the user's last pick for
 * the product, else its usual kind (product → ingredient, nearest first → category), else the
 * first location. "Other" falls back to a pantry when the household has no "other" spot.
 */

type Placeable = Pick<Product, 'id' | 'ingredientId' | 'categoryId' | 'defaultLocationKind'>

export type PlaceContext = {
  locations: Location[]
  ingredients: Map<string, Ingredient>
  categories: Map<string, Category>
  /** This user's picks, by product id. */
  picks: Map<string, string>
}

/** The kind of spot a product usually goes in, or null when nothing says. */
export function homeKind(
  p: Omit<Placeable, 'id'>,
  ingredients: Map<string, Ingredient>,
  categories: Map<string, Category>,
): LocationKind | null {
  if (p.defaultLocationKind) return p.defaultLocationKind
  let categoryId = p.categoryId
  let id = p.ingredientId
  for (let depth = 0; id && depth < 12; depth++) {
    const ing = ingredients.get(id)
    if (!ing) break
    if (ing.defaultLocationKind) return ing.defaultLocationKind
    categoryId ??= ing.categoryId
    id = ing.parentId
  }
  return (categoryId && categories.get(categoryId)?.defaultLocationKind) || null
}

const sorted = (locs: Location[]) =>
  [...locs].sort((a, b) => a.sort - b.sort || a.createdAt.localeCompare(b.createdAt))

/** The first location of `kind` ("other" falls back to a pantry), else the first. */
export function locationOfKind(
  locations: Location[],
  kind: LocationKind | null | undefined,
): Location | undefined {
  const locs = sorted(locations)
  return (
    (kind && locs.find((l) => l.kind === kind)) ||
    (kind === 'other' && locs.find((l) => l.kind === 'pantry')) ||
    locs[0]
  )
}

/** Where a product goes when nobody picked: see the file comment. */
export function homeLocation(
  p: Placeable | null | undefined,
  ctx: PlaceContext,
): Location | undefined {
  const pick = p ? ctx.picks.get(p.id) : undefined
  const own = pick ? ctx.locations.find((l) => l.id === pick) : undefined
  return (
    own ?? locationOfKind(ctx.locations, p ? homeKind(p, ctx.ingredients, ctx.categories) : null)
  )
}

const me = () => lastMe.get()?.user.id ?? null

/** Reads the context from the replica, for reducers and one-off picks. */
export async function placeContext(database: StockpotDB): Promise<PlaceContext> {
  const [locations, ingredients, categories, prefs] = await Promise.all([
    database.location.toArray(),
    database.ingredient.toArray(),
    database.category.toArray(),
    database.location_pref.toArray(),
  ])
  return toContext(locations, ingredients, categories, prefs, me())
}

function toContext(
  locations: Location[],
  ingredients: Ingredient[],
  categories: Category[],
  prefs: LocationPref[],
  user: string | null,
): PlaceContext {
  return {
    locations,
    ingredients: new Map(ingredients.map((i) => [i.id, i])),
    categories: new Map(categories.map((c) => [c.id, c])),
    // Newest wins: a local pick and the server's row for it can briefly both exist.
    picks: new Map(
      prefs
        .filter((p) => p.userId === user)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
        .map((p) => [p.productId, p.locationId]),
    ),
  }
}

/** The live context for screens; undefined while loading. */
export function usePlaceContext(): PlaceContext | undefined {
  return useLiveQuery(() => placeContext(db), [])
}

/** Records this user's pick optimistically (the server stores the same on put-away). */
export async function rememberPick(
  database: StockpotDB,
  productId: string,
  locationId: string,
  clientTime: string,
) {
  const user = me()
  if (!user) return
  const mine = (await database.location_pref.where('productId').equals(productId).toArray()).filter(
    (p) => p.userId === user,
  )
  if (mine.length === 0) {
    // rev 0: dropped once the outbox drains and the server's row arrives.
    await database.location_pref.put({
      id: `local-${user}-${productId}`,
      householdId: null,
      createdAt: clientTime,
      updatedAt: clientTime,
      rev: 0,
      userId: user,
      productId,
      locationId,
    })
  }
  for (const p of mine)
    await database.location_pref.put({ ...p, locationId, updatedAt: clientTime })
}
