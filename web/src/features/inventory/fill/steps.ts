import type {
  Category,
  Ingredient,
  Location,
  LocationKind,
  Product,
  ProductStat,
} from '../../../offline/replica'
import type { PickedItem } from '../../catalog/picked'
import { frecency } from '../../catalog/suggest/engine'
import { homeKind } from '../place'

/**
 * Fill your kitchen (architecture-ux-aplus §5): four shelves, each mapped to one of the household's
 * places. Spices & oils go to a place named for them when there is one, else the pantry.
 */

export type StepId = 'fridge' | 'freezer' | 'pantry' | 'spices'

/** A seed quick add: a catalog ingredient by slug, shown under a friendlier label. */
export type SeedTile = { slug: string; label: string }

type StepDef = {
  id: StepId
  title: string
  kind: Exclude<LocationKind, 'other'>
  seeds: SeedTile[]
}

const t = (slug: string, label: string): SeedTile => ({ slug, label })

/** Static, Canada-sensible starters per shelf. Slugs are seed ingredients (catalog/seed). */
const STEP_DEFS: StepDef[] = [
  {
    id: 'fridge',
    title: 'Fridge',
    kind: 'fridge',
    seeds: [
      t('milk', 'Milk'),
      t('egg', 'Eggs'),
      t('butter', 'Butter'),
      t('cheese', 'Cheese'),
      t('yogurt', 'Yogurt'),
      t('chicken', 'Chicken'),
      t('spinach', 'Spinach'),
      t('carrot', 'Carrots'),
      t('lemon', 'Lemons'),
      t('apple', 'Apples'),
      t('mushroom', 'Mushrooms'),
      t('sausage', 'Sausages'),
    ],
  },
  {
    id: 'freezer',
    title: 'Freezer',
    kind: 'freezer',
    seeds: [
      t('peas', 'Peas'),
      t('ground-beef', 'Ground beef'),
      t('fish', 'Fish fillets'),
      t('berries', 'Berries'),
      t('bread', 'Bread'),
      t('ice-cream', 'Ice cream'),
      t('frozen-pizza', 'Pizza'),
      t('chicken-breast', 'Chicken breasts'),
      t('frozen-vegetables', 'Mixed veg'),
      t('waffles', 'Waffles'),
      t('shrimp', 'Shrimp'),
      t('corn', 'Corn'),
    ],
  },
  {
    id: 'pantry',
    title: 'Pantry',
    kind: 'pantry',
    seeds: [
      t('rice', 'Rice'),
      t('pasta', 'Pasta'),
      t('flour', 'Flour'),
      t('oats', 'Oats'),
      t('lentils', 'Lentils'),
      t('canned-tomatoes', 'Canned tomatoes'),
      t('onion', 'Onions'),
      t('potato', 'Potatoes'),
      t('coffee', 'Coffee'),
      t('tea', 'Tea'),
      t('peanut-butter', 'Peanut butter'),
      t('chickpeas', 'Chickpeas'),
    ],
  },
  {
    id: 'spices',
    title: 'Spices & oils',
    kind: 'pantry',
    seeds: [
      t('olive-oil', 'Olive oil'),
      t('vegetable-oil', 'Vegetable oil'),
      t('salt', 'Salt'),
      t('black-pepper', 'Pepper'),
      t('cumin', 'Cumin'),
      t('turmeric', 'Turmeric'),
      t('paprika', 'Paprika'),
      t('cinnamon', 'Cinnamon'),
      t('chili-powder', 'Chili powder'),
      t('vinegar', 'Vinegar'),
      t('soy-sauce', 'Soy sauce'),
      t('maple-syrup', 'Maple syrup'),
    ],
  },
]

/** Categories that belong on the Spices & oils shelf rather than the pantry's. */
const SPICE_CATEGORIES = new Set(['spices-condiments', 'oils-sauces'])
const SPICE_PLACE = /\b(spices?|oils?|condiments?)\b/i
/** A cupboard-like place named for spices or oils (never a fridge or freezer). */
const spicePlace = (l: Location) =>
  l.kind !== 'fridge' && l.kind !== 'freezer' && SPICE_PLACE.test(l.name)

export type FillStep = {
  id: StepId
  title: string
  /** Where this shelf's items go. */
  location: Location
  seeds: SeedTile[]
}

const bySort = (locs: Location[]) =>
  [...locs].sort((a, b) => a.sort - b.sort || a.createdAt.localeCompare(b.createdAt))

/**
 * The shelves this household can fill, in order. A shelf whose kind of place the household
 * doesn't have is left out (no freezer, no Freezer step); Spices & oils prefers a cupboard
 * named for them, else the pantry.
 */
export function fillSteps(locations: Location[]): FillStep[] {
  const locs = bySort(locations)
  const out: FillStep[] = []
  for (const d of STEP_DEFS) {
    const location =
      d.id === 'spices'
        ? (locs.find(spicePlace) ?? locs.find((l) => l.kind === 'pantry'))
        : (locs.find((l) => l.kind === d.kind && !spicePlace(l)) ??
          locs.find((l) => l.kind === d.kind))
    if (location) out.push({ id: d.id, title: d.title, location, seeds: d.seeds })
  }
  return out
}

/** A quick-add tile: what tapping it adds. */
export type Tile = { key: string; label: string; icon: string | null; picked: PickedItem }

/** How many tiles a shelf shows (four rows of three). */
export const TILE_MAX = 12
/** At most this many of them come from what the household buys. */
const OWN_MAX = 6

export type TileContext = {
  products: Product[]
  stats: ProductStat[]
  /** Catalog, by id and by slug. */
  ingredients: Map<string, Ingredient>
  ingredientsBySlug: Map<string, Ingredient>
  categories: Map<string, Category>
  now?: number
}

/** The category of a product or ingredient: its own, else its nearest ancestor's. */
function categoryOf(
  p: Pick<Product, 'categoryId' | 'ingredientId'>,
  ingredients: Map<string, Ingredient>,
): string | null {
  if (p.categoryId) return p.categoryId
  let id = p.ingredientId
  for (let depth = 0; id && depth < 12; depth++) {
    const ing = ingredients.get(id)
    if (!ing) break
    if (ing.categoryId) return ing.categoryId
    id = ing.parentId
  }
  return null
}

/** Whether a household product belongs on this shelf. */
export function onShelf(step: Pick<FillStep, 'id'>, p: Product, ctx: TileContext): boolean {
  const cat = categoryOf(p, ctx.ingredients)
  const spice = !!cat && SPICE_CATEGORIES.has(ctx.categories.get(cat)?.slug ?? '')
  if (step.id === 'spices') return spice
  if (spice) return false
  return homeKind(p, ctx.ingredients, ctx.categories) === step.id
}

/**
 * A shelf's quick adds: what the household buys that goes there, by frecency, then the seed list
 * (minus what those already cover), up to {@link TILE_MAX}.
 */
export function shelfTiles(step: FillStep, ctx: TileContext, ownIds?: string[]): Tile[] {
  const own = ownIds
    ? ownIds.flatMap((id) => ctx.products.find((p) => p.id === id) ?? [])
    : shelfProducts(step, ctx)
  return withSeeds(step, ctx, own)
}

/**
 * What the household buys that goes on this shelf, by frecency (at most {@link OWN_MAX}). The page
 * takes these once per shelf: things added during the fill must not turn into new tiles under
 * the user's thumb.
 */
export function shelfProducts(step: FillStep, ctx: TileContext): Product[] {
  const now = ctx.now ?? Date.now()
  const byProduct = new Map<string, { times: number; last: number | null }>()
  for (const s of ctx.stats) {
    if (s.timesBought <= 0) continue
    const b = byProduct.get(s.productId) ?? { times: 0, last: null }
    b.times += s.timesBought
    const at = s.lastBoughtAt ? Date.parse(s.lastBoughtAt) : null
    if (at !== null && (b.last === null || at > b.last)) b.last = at
    byProduct.set(s.productId, b)
  }
  return ctx.products
    .flatMap((p) => {
      const b = byProduct.get(p.id)
      return b && onShelf(step, p, ctx) ? [{ p, score: frecency(b.times, b.last, now) }] : []
    })
    .sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name))
    .slice(0, OWN_MAX)
    .map(({ p }) => p)
}

function withSeeds(step: FillStep, ctx: TileContext, own: Product[]): Tile[] {
  const tiles: Tile[] = own.map((p) => ({
    key: `p:${p.id}`,
    label: p.name,
    icon: p.icon,
    picked: {
      productId: p.id,
      name: p.name,
      storeIds: [],
      ...(p.ingredientId ? { ingredientId: p.ingredientId } : {}),
      ...(p.categoryId ? { categoryId: p.categoryId } : {}),
    },
  }))
  const coveredIngredients = new Set(own.flatMap((p) => (p.ingredientId ? [p.ingredientId] : [])))
  const coveredNames = new Set(own.map((p) => p.name.toLowerCase()))
  for (const s of step.seeds) {
    if (tiles.length >= TILE_MAX) break
    const ing = ctx.ingredientsBySlug.get(s.slug)
    if (ing && coveredIngredients.has(ing.id)) continue
    if (
      coveredNames.has(s.label.toLowerCase()) ||
      (ing && coveredNames.has(ing.name.toLowerCase()))
    )
      continue
    tiles.push({
      key: `i:${s.slug}`,
      label: s.label,
      icon: ing?.icon ?? null,
      // The ingredient's own name: the product made for it is "Egg", found again as such.
      picked: ing
        ? {
            ingredientId: ing.id,
            name: ing.name,
            storeIds: [],
            ...(ing.categoryId ? { categoryId: ing.categoryId } : {}),
          }
        : { name: s.label, storeIds: [] },
    })
  }
  return tiles
}

/** Tiles whose label matches what is typed in the search field (all when it's empty). */
export function matchTiles(tiles: Tile[], query: string): Tile[] {
  const q = query.trim().toLowerCase()
  if (!q) return tiles
  return tiles.filter(
    (x) => x.label.toLowerCase().includes(q) || x.picked.name.toLowerCase().includes(q),
  )
}

/** One thing added during the fill, so it can be shown, counted and taken back. */
export type Added = {
  /** Tile key for a tapped tile; `search:`/`scan:` + stock id otherwise. */
  key: string
  stockId: string
  name: string
  step: StepId
  via: 'tile' | 'search' | 'scan'
  /** Pack size from a scan ("2 L"). */
  size?: string
}

/** Whether a tile is on (its item was added and not taken back). */
export const tileOn = (added: Added[], key: string) =>
  added.some((a) => a.via === 'tile' && a.key === key)

/** What tapping a tile does: add it, or take back what it added. */
export function tileTap(
  added: Added[],
  key: string,
): { op: 'add' } | { op: 'remove'; entry: Added } {
  const entry = added.find((a) => a.via === 'tile' && a.key === key)
  return entry ? { op: 'remove', entry } : { op: 'add' }
}

export const onStep = (added: Added[], step: StepId, via?: Added['via']) =>
  added.filter((a) => a.step === step && (!via || a.via === via))
