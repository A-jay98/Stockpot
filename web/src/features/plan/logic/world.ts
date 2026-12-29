import type {
  Category,
  CookSession,
  Ingredient,
  Location,
  Meal,
  PlanEntry,
  PlanPref,
  Product,
  Recipe,
  RecipeVersion,
  ShoppingItem,
  StockItem,
} from '../../../offline/replica'

export type PlanPrefs = Pick<PlanPref, 'people' | 'dinnerSpan' | 'weekdayMaxMinutes'>

/** Everything the plan logic reads from the replica, loaded once. */
export type PlanWorld = {
  entries: PlanEntry[]
  sessions: CookSession[]
  meals: Map<string, Meal>
  recipes: Map<string, Recipe>
  /** By version id. */
  versions: Map<string, RecipeVersion>
  stock: StockItem[]
  locations: Location[]
  /** Items of every list. */
  listItems: ShoppingItem[]
  products: Map<string, Product>
  ingredients: Map<string, Ingredient>
  categories: Map<string, Category>
  timesBought: Map<string, number>
  /** Household staple slugs. */
  staples: string[]
  prefs: PlanPrefs
}

export const DEFAULT_PREFS: PlanPrefs = { people: 2, dinnerSpan: 2, weekdayMaxMinutes: 45 }

export const emptyWorld = (): PlanWorld => ({
  entries: [],
  sessions: [],
  meals: new Map(),
  recipes: new Map(),
  versions: new Map(),
  stock: [],
  locations: [],
  listItems: [],
  products: new Map(),
  ingredients: new Map(),
  categories: new Map(),
  timesBought: new Map(),
  staples: [],
  prefs: DEFAULT_PREFS,
})

/** The recipe behind an entry: its own, else its meal's. None means the entry is light. */
export function resolveEntry(
  w: Pick<PlanWorld, 'meals' | 'recipes' | 'versions'>,
  e: Pick<PlanEntry, 'recipeId' | 'mealId'>,
) {
  const meal = e.mealId ? w.meals.get(e.mealId) : undefined
  const id = e.recipeId ?? meal?.recipeId
  const recipe = id ? w.recipes.get(id) : undefined
  const version = recipe?.currentVersionId ? w.versions.get(recipe.currentVersionId) : undefined
  return { meal, recipe, version }
}
