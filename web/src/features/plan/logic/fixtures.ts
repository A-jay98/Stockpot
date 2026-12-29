/** Test fixtures: a small world with short ids. */
import type {
  CookSession,
  Ingredient,
  Meal,
  MealKeyItem,
  PlanEntry,
  PlanSlot,
  Product,
  Recipe,
  RecipeLine,
  RecipeVersion,
  StockItem,
} from '../../../offline/replica'
import { DEFAULT_STAPLES } from '../../recipes/match/rank'
import type { PlanItem } from './listDiff'
import { DEFAULT_PREFS, type PlanWorld } from './world'

/** A Tuesday morning. */
export const NOW = new Date(2026, 2, 10, 9, 0)
/** `day(0)` is NOW's date. */
export const day = (n: number) => new Date(Date.UTC(2026, 2, 10 + n)).toISOString().slice(0, 10)

const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]))

export const entry = (
  id: string,
  offset: number,
  more: Partial<PlanEntry> = {},
  slot: PlanSlot = 'dinner',
): PlanEntry =>
  ({
    id,
    date: day(offset),
    slot,
    kind: 'cook',
    title: id,
    mealId: null,
    recipeId: null,
    noteKind: null,
    stockItemId: null,
    span: 1,
    leftoverSlot: null,
    people: 2,
    keyState: {},
    declinedKeys: [],
    createdAt: '2026-03-01T00:00:00Z',
    ...more,
  }) as PlanEntry

export const ingredient = (id: string, more: Partial<Ingredient> = {}) =>
  ({ id, slug: id, name: id, parentId: null, categoryId: null, ...more }) as Ingredient

export const product = (id: string, more: Partial<Product> = {}) =>
  ({
    id,
    name: id,
    ingredientId: id,
    extraIngredientIds: [],
    categoryId: null,
    recipeId: null,
    ...more,
  }) as Product

/** `amount`: a decimal quantity with a unit, a level, or a number of portions. */
export const stock = (
  id: string,
  productId: string,
  amount: string | number = 'full',
  more: Partial<StockItem> = {},
): StockItem => {
  const [q, unit] = String(amount).split(' ')
  const exact = typeof amount === 'string' && /^\d/.test(amount)
  const portions = typeof amount === 'number'
  return {
    id,
    productId,
    locationId: null,
    amountKind: portions ? 'portions' : exact ? 'exact' : 'level',
    quantity: exact ? (q as string) : null,
    unit: exact ? (unit ?? 'ea') : null,
    portions: portions ? amount : null,
    level: !exact && !portions ? (amount as StockItem['level']) : null,
    low: false,
    expiresOn: null,
    createdAt: '2026-03-01T00:00:00Z',
    ...more,
  } as StockItem
}

/** "300 g chicken" style: `line('chicken', '300 g')`. */
export const line = (id: string, amount?: string, more: Partial<RecipeLine> = {}): RecipeLine => {
  const [qty, unit] = amount?.split(' ') ?? []
  return {
    line_id: id,
    raw: id,
    name: id,
    qty,
    unit,
    optional: false,
    staple: false,
    ingredient_id: id,
    ...more,
  }
}

export const recipe = (
  id: string,
  lines: RecipeLine[],
  more: Partial<Recipe> = {},
  servings: number | null = 4,
) => ({
  recipe: {
    id,
    title: id,
    currentVersionId: `v-${id}`,
    servings,
    totalMinutes: null,
    tags: [],
    saved: true,
    cookedCount: 0,
    lastCookedAt: null,
    ...more,
  } as unknown as Recipe,
  version: {
    id: `v-${id}`,
    recipeId: id,
    servings,
    totalMinutes: more.totalMinutes ?? null,
    ingredients: lines,
  } as unknown as RecipeVersion,
})

export const meal = (id: string, keys: (string | MealKeyItem)[] = [], recipeId?: string) =>
  ({
    id,
    name: id,
    recipeId: recipeId ?? null,
    keyItems: keys.map((k) => (typeof k === 'string' ? { id: k, name: k, ingredient_id: k } : k)),
  }) as Meal

export const session = (id: string, planEntryId: string, cookedOn: string) =>
  ({ id, planEntryId, cookedOn, undoneAt: null }) as unknown as CookSession

export const item = (id: string, more: Partial<PlanItem> = {}): PlanItem =>
  ({
    id,
    listId: 'list',
    productId: null,
    text: id,
    qty: null,
    unit: null,
    checkedAt: null,
    stockItemId: null,
    createdAt: '2026-03-01T00:00:00Z',
    ...more,
  }) as PlanItem

export type Parts = Partial<
  Pick<PlanWorld, 'entries' | 'sessions' | 'stock' | 'listItems' | 'locations' | 'prefs'>
> & {
  meals?: Meal[]
  recipes?: ReturnType<typeof recipe>[]
  products?: Product[]
  ingredients?: Ingredient[]
}

export function world(p: Parts = {}): PlanWorld {
  const recipes = p.recipes ?? []
  // Every ingredient a line or stock item mentions exists, with a product of the same id.
  const names = new Set([
    ...recipes.flatMap((r) => r.version.ingredients.flatMap((l) => l.ingredient_id ?? [])),
    ...(p.stock ?? []).map((s) => s.productId),
    // Key items given as a bare name are of that ingredient.
    ...(p.meals ?? []).flatMap((m) =>
      m.keyItems.flatMap((k) => (k.id === k.ingredient_id ? [k.id] : [])),
    ),
  ])
  const ingredients = byId([...[...names].map((n) => ingredient(n)), ...(p.ingredients ?? [])])
  const products = byId([...[...names].map((n) => product(n)), ...(p.products ?? [])])
  return {
    entries: p.entries ?? [],
    sessions: p.sessions ?? [],
    meals: byId(p.meals ?? []),
    recipes: byId(recipes.map((r) => r.recipe)),
    versions: byId(recipes.map((r) => r.version)),
    stock: p.stock ?? [],
    locations: p.locations ?? [],
    listItems: p.listItems ?? [],
    products,
    ingredients,
    categories: new Map(),
    timesBought: new Map(),
    staples: DEFAULT_STAPLES,
    prefs: p.prefs ?? DEFAULT_PREFS,
  }
}
