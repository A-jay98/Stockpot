/**
 * Row types of the local replica: the server's synced tables with camelCase
 * fields (architecture-m1 §3). Decimals are strings, timestamps ISO strings,
 * dates `YYYY-MM-DD`. Nested JSON (`shelfLife`) keeps the server's keys.
 */

type Base = {
  id: string
  /** null for global catalog rows. */
  householdId: string | null
  createdAt: string
  updatedAt: string
  rev: number
}

export type LocationKind = 'fridge' | 'freezer' | 'pantry' | 'other'
export type ShelfLife = {
  fridge?: number
  freezer?: number
  pantry?: number
  opened_fridge?: number
  thawed_fridge?: number
  /** 1 = doesn't expire (detergent), 0 = does (overrides a broader 1). */
  no_expiry?: 0 | 1
}

export type Category = Base & {
  slug: string
  name: string
  icon: string | null
  sort: number
  /** Where things of this category usually go. Absent on rows pulled before it existed. */
  defaultLocationKind?: LocationKind | null
}

export type Ingredient = Base & {
  slug: string
  name: string
  plural: string | null
  parentId: string | null
  categoryId: string | null
  icon: string | null
  aliases: string[]
  shelfLife: ShelfLife
  defaultUnit: string | null
  source: 'seed' | 'household' | 'llm' | 'admin'
  /** Where it usually goes when that differs from its category's default ("rice": pantry). */
  defaultLocationKind?: LocationKind | null
  /** Cross-dimension conversions, `{ea: '150 g'}`. Absent on rows pulled before M2. */
  conversions?: Conversions
}

/** Unit code → amount in a mass or volume unit, e.g. `{ea: '150 g', cup: '185 g'}`. */
export type Conversions = Record<string, string>

/** A store's logo from the background search: offered (`pending`), then accepted or rejected. */
export type StoreLogoState = 'pending' | 'accepted' | 'rejected' | 'none'

export type Store = Base & {
  name: string
  sort: number
  color: string | null
  /** The phone's time zone when it was added. Absent on rows pulled before logos. */
  region?: string | null
  /** null: not looked for yet. */
  logoState?: StoreLogoState | null
  /** Blob ref of the found logo (PNG on white). */
  logoBlob?: string | null
  /** Width ÷ height of logoBlob. */
  logoAspect?: number | null
  /** Where the logo came from ("Wikipedia: Farm Boy", a website). */
  logoSource?: string | null
}
export type Location = Base & { name: string; kind: LocationKind; sort: number }

export type Product = Base & {
  name: string
  brand: string | null
  ingredientId: string | null
  extraIngredientIds: string[]
  categoryId: string | null
  icon: string | null
  defaultStoreId: string | null
  defaultQty: string | null
  defaultUnit: string | null
  package: string | null
  defaultLocationKind: LocationKind | null
  shelfLife: ShelfLife | null
  matchSource: 'none' | 'rule' | 'llm' | 'user' | 'barcode'
  matchConfidence: number | null
  enrichState: 'pending' | 'done' | 'failed' | 'skipped'
  enrichAttempts: number
  offCode: string | null
  note: string | null
  conversions?: Conversions
  /** Set on leftover products ("Leftover chili"): one per recipe. */
  recipeId?: string | null
  /** Set on leftovers of a meal without a recipe: one per meal. */
  mealId?: string | null
  /** Its prices aren't compared with other products of its ingredient. Absent on older rows. */
  priceApart?: boolean
  /** Front image from Open Food Facts (a blob ref), used when no food icon fits. Absent before M3. */
  imageBlob?: string | null
}

export type ProductBarcode = Base & { productId: string; code: string }

export type ProductStat = Base & {
  productId: string
  storeId: string | null
  timesBought: number
  lastBoughtAt: string | null
  typicalQty: string | null
  typicalUnit: string | null
  medianIntervalDays: number | null
  lastQty: string | null
}

export type StockLevel = 'full' | 'most' | 'half' | 'low' | 'almost_out'

export type StockItem = Base & {
  productId: string
  locationId: string | null
  amountKind: 'exact' | 'portions' | 'level'
  quantity: string | null
  unit: string | null
  portions: number | null
  level: StockLevel | null
  low: boolean
  expiresOn: string | null
  /** `none`: it doesn't expire (no date, no freezing or opening effect). */
  expiryKind: 'use_by' | 'best_before' | 'estimated' | 'none' | null
  openedOn: string | null
  thawedOn: string | null
  frozenOn: string | null
  source: 'manual' | 'shopping' | 'capture' | 'cook' | 'split'
  parentItemId: string | null
  note: string | null
  cookSessionId?: string | null
  /** The capture line that added it (receipt, typed list, scan). */
  captureLineId?: string | null
}

export type StockEvent = Base & {
  stockItemId: string
  kind:
    | 'add'
    | 'consume'
    | 'discard'
    | 'move'
    | 'adjust'
    | 'open'
    | 'thaw'
    | 'freeze'
    | 'split'
    | 'low'
  delta: string | null
  unit: string | null
  fromLocationId: string | null
  toLocationId: string | null
  reason: string | null
  actorId: string | null
  commandId: string | null
  cookSessionId?: string | null
  captureId?: string | null
}

export type ShoppingList = Base & { name: string; sort: number }

export type ShoppingItem = Base & {
  listId: string
  productId: string | null
  text: string
  qty: string | null
  unit: string | null
  categoryId: string | null
  storeIds: string[]
  note: string | null
  sort: number
  checkedAt: string | null
  checkedBy: string | null
  stockItemId: string | null
  /** The recipe the item is for ("Recipe: Chicken curry"). */
  recipeId?: string | null
  /** Shopping trip it was ticked in (shopping mode). */
  tripId?: string | null
  /** Best before picked while scanning in the store; put-away uses it. */
  expiresOn?: string | null
  /** The member who added it (server: from the session). Null for old items. */
  addedBy?: string | null
  /** The connected app or key that added it, by name. Null when added in the app. */
  addedVia?: string | null
  /** Why it's on the list; absent on rows synced before the column existed. */
  origin?: ShoppingOrigin
  /** The stock item that ran low or out (origin low/out). */
  originStockId?: string | null
  /** What a row added from the meal plan stands for (`i:<ingredient>`, `p:<product>`, `n:<name>`). */
  planKey?: string | null
  /** The plan entries the row is for. Absent on rows synced before meal planning. */
  planEntryIds?: string[]
  /** Added from the plan and not edited since, so a later review may change or remove it. */
  planManaged?: boolean
}

export type ShoppingOrigin = 'manual' | 'recipe' | 'low' | 'out' | 'staple' | 'capture' | 'plan'

export type RecipeSourceKind = 'manual' | 'url' | 'instagram' | 'photo' | 'text' | 'idea'

export type Recipe = Base & {
  title: string
  subtitle: string | null
  sourceKind: RecipeSourceKind
  sourceUrl: string | null
  /** BCP 47; null = English. */
  sourceLang: string | null
  currentVersionId: string | null
  servings: number | null
  totalMinutes: number | null
  coverBlob: string | null
  tags: string[]
  saved: boolean
  ideaExpiresAt: string | null
  cookedCount: number
  lastCookedAt: string | null
  importId: string | null
  /** The public recipe this was added from; absent on rows synced before the column existed. */
  copiedFrom?: string | null
}

/**
 * One structured ingredient line (architecture-m2 §3). Nested JSON keeps the server's snake_case
 * keys. Lines the client has not synced yet carry only `line_id`, `raw` and `name` (= raw).
 */
export type RecipeLine = {
  line_id: string
  group?: string
  raw: string
  qty?: string
  qty_max?: string
  unit?: string
  name: string
  note?: string
  optional: boolean
  staple: boolean
  ingredient_id?: string
  match_confidence?: number
}

export type RecipeStep = { text: string; minutes?: number | null }

export type RecipeOriginal = {
  lang: string
  title: string
  ingredients: string[]
  /** Imports store steps as `{ text, minutes }`; older rows may hold plain strings. */
  steps: (string | RecipeStep)[]
  notes?: string | null
}

export type RecipeVersion = Base & {
  recipeId: string
  n: number
  parentVersionId: string | null
  origin: 'import' | 'manual' | 'chat' | 'restore' | 'idea'
  changeSummary: string | null
  title: string
  servings: number | null
  totalMinutes: number | null
  ingredients: RecipeLine[]
  steps: RecipeStep[]
  notes: string | null
  original: RecipeOriginal | null
  originalVersionId: string | null
  createdBy: string | null
}

export type RecipePhoto = Base & {
  recipeId: string
  cookSessionId: string | null
  blobRef: string
  takenOn: string | null
  caption: string | null
  createdBy: string | null
}

export type CookSession = Base & {
  /** Null for a meal cooked without a recipe (`mealId` is set then). */
  recipeId: string | null
  mealId?: string | null
  /** The plan entry this cook was for. */
  planEntryId?: string | null
  versionId: string | null
  cookedOn: string
  cookedBy: string | null
  portionsMade: number
  stored: { location_id: string; portions: number; stock_item_id: string }[]
  uses: unknown[]
  subs: unknown[]
  leftoverProductId: string | null
  note: string | null
  undoneAt: string | null
}

export type RecipeImportStatus =
  | 'queued'
  | 'fetching'
  | 'parsing'
  | 'translating'
  | 'done'
  | 'failed'
  | 'needs_input'
  | 'waiting_quota'

export type RecipeImport = Base & {
  batchId: string | null
  kind: 'url' | 'instagram' | 'photo' | 'text'
  input: string | null
  blobRefs: string[]
  status: RecipeImportStatus
  error: { code?: string; detail?: string } | null
  recipeId: string | null
  attempts: number
  detectedLang: string | null
  /** The meal that gets the imported recipe. */
  mealId?: string | null
}

export type Substitution = Base & {
  /** The ingredient that is missing. */
  ingredientId: string
  uses: { ingredient_id: string; ratio: number; unit?: string; note?: string }[]
  note: string | null
  /** Recipe-specific answer (LLM), or null for a general swap. */
  recipeId: string | null
  source: 'seed' | 'llm' | 'user'
}

export type CaptureKind = 'receipt' | 'text' | 'voice' | 'barcode'
export type CaptureStatus =
  | 'queued'
  | 'reading'
  | 'matching'
  | 'review'
  | 'committed'
  | 'failed'
  | 'needs_input'
  | 'waiting_quota'
  | 'cancelled'

/** A capture's counts (snake_case jsonb, as the server writes it). */
export type CaptureSummary = {
  lines?: number
  matched?: number
  needs_you?: number
  skipped?: number
  /** Lines that changed the kitchen or the list; absent on captures from before it was counted. */
  added?: number
  total_cents?: number
  /** Lines skipped at commit because their product was deleted meanwhile. */
  gone?: string[]
  /** Items undo kept because they were used or changed since. */
  kept?: string[]
  /** What was picked per line when a receipt was last saved; undo offers it again. */
  picks?: Record<string, ReceiptPick>
}

export type ReceiptPick = {
  id: string
  action: 'price' | 'tick' | 'add' | 'amount'
  shoppingItemId?: string
  stockItemId?: string
  /** How many are for this kitchen; absent when it was all the receipt has. */
  count?: number
  qty?: string
  unit?: string
}

/** One way food came in (architecture-m3 §3): a receipt, a typed or dictated list, scans. */
export type Capture = Base & {
  kind: CaptureKind
  status: CaptureStatus
  blobRefs: string[]
  inputText: string | null
  storeId: string | null
  storeText: string | null
  purchasedAt: string | null
  summary: CaptureSummary
  error: { code?: string; detail?: string } | null
  attempts: number
  createdBy: string | null
  committedAt: string | null
  committedBy: string | null
  undoneAt: string | null
  /** A receipt snapped for a shopping trip: reviewed against what was ticked in it. */
  tripId?: string | null
}

/**
 * `capture_line.split` (snake_case jsonb). `suggested`: the receipt reader proposes cutting a big
 * meat or fish pack into that many portions; it applies once the user takes it (parts ≥ 2).
 */
export type CaptureSplit = {
  parts: number
  location_id?: string | null
  amounts?: string[]
  suggested?: number
}

/** `recorded`: a saved receipt's line kept for its price; it changed nothing else. */
export type CaptureLineState = 'proposed' | 'needs_you' | 'skipped' | 'added' | 'recorded'

export type CaptureLine = Base & {
  captureId: string
  n: number
  raw: string
  name: string | null
  qty: string | null
  unit: string | null
  count: number
  priceCents: number | null
  kind: 'food' | 'not_food' | 'unclear'
  productId: string | null
  ingredientId: string | null
  matchSource: 'memory' | 'barcode' | 'rule' | 'llm' | 'user' | 'none'
  matchConfidence: number | null
  locationId: string | null
  expiresOn: string | null
  expiryKind: 'use_by' | 'best_before' | null
  amountKind: StockItem['amountKind']
  /** How full a rough (level) line starts; null/absent is full. */
  level?: StockLevel | null
  split: CaptureSplit | null
  state: CaptureLineState
  stockItemIds: string[]
  shoppingItemId: string | null
  barcode: string | null
  /** What the line really cost, corrected by the user; the receipt's price otherwise. */
  paidCents?: number | null
  /** ok: an odd price the user confirmed; out: left out of the price history. */
  priceState?: 'ok' | 'out' | null
}

export type ShoppingTrip = Base & {
  storeId: string | null
  listId: string | null
  userId: string
  startedAt: string
  finishedAt: string | null
  /** The shopper opted in to "Show when I'm shopping": other members see this trip. */
  shared?: boolean
}

/** Learned walking order of a store: lower positions come first. */
export type StoreCategoryOrder = Base & { storeId: string; categoryId: string; position: number }

/** A user's last put-away spot for a product; the next put-away starts there. */
export type LocationPref = Base & { userId: string; productId: string; locationId: string }

export type PlanSlot = 'breakfast' | 'lunch' | 'dinner'
export type PlanNoteKind = 'eating_out' | 'takeaway' | 'freezer' | 'leftovers_eaten'

/** One of a meal's key items (snake_case jsonb, as the server writes it). */
export type MealKeyItem = {
  id: string
  name: string
  ingredient_id?: string
  product_id?: string
}

/** A remembered typed meal; `id` is `mealId(household, name)`. */
export type Meal = Base & { name: string; recipeId: string | null; keyItems: MealKeyItem[] }

/** One thing in one slot of the plan. Two entries may share a slot (two phones offline). */
export type PlanEntry = Base & {
  date: string
  slot: PlanSlot
  kind: 'cook' | 'note'
  /** Name when planned; shown if the recipe is deleted later. */
  title: string
  /** A cook entry has exactly one of `mealId` and `recipeId`. */
  mealId: string | null
  recipeId: string | null
  noteKind: PlanNoteKind | null
  /** `freezer` note: the portions to eat. */
  stockItemId: string | null
  /** Meals one cook covers, itself included (1-4). */
  span: number
  /** Slot the leftovers go to; null = the cook's own. */
  leftoverSlot: 'lunch' | 'dinner' | null
  people: number
  /** Key item id → the tap that overrules the Kitchen. */
  keyState: Record<string, 'have' | 'need'>
  /** Plan keys someone chose not to buy for this entry. */
  declinedKeys: string[]
  createdBy: string | null
}

/** One row per household (`id` = household id). No row means the defaults. */
export type PlanPref = Base & {
  people: number
  dinnerSpan: number
  /** null = any length. */
  weekdayMaxMinutes: number | null
}

/** Server table name → row type. Keep in step with `syncdb.Tables`. */
export type ReplicaTables = {
  category: Category
  ingredient: Ingredient
  store: Store
  location: Location
  product: Product
  product_barcode: ProductBarcode
  product_stat: ProductStat
  stock_item: StockItem
  stock_event: StockEvent
  shopping_list: ShoppingList
  shopping_item: ShoppingItem
  recipe: Recipe
  recipe_version: RecipeVersion
  recipe_photo: RecipePhoto
  cook_session: CookSession
  recipe_import: RecipeImport
  substitution: Substitution
  capture: Capture
  capture_line: CaptureLine
  shopping_trip: ShoppingTrip
  store_category_order: StoreCategoryOrder
  location_pref: LocationPref
  meal: Meal
  plan_entry: PlanEntry
  plan_pref: PlanPref
}

export type ReplicaTable = keyof ReplicaTables

export const replicaTables: ReplicaTable[] = [
  'category',
  'ingredient',
  'store',
  'location',
  'product',
  'product_barcode',
  'product_stat',
  'stock_item',
  'stock_event',
  'shopping_list',
  'shopping_item',
  'recipe',
  'recipe_version',
  'recipe_photo',
  'cook_session',
  'recipe_import',
  'substitution',
  'capture',
  'capture_line',
  'shopping_trip',
  'store_category_order',
  'location_pref',
  'meal',
  'plan_entry',
  'plan_pref',
]

const snake = /_([a-z])/g

/** `default_qty` → `defaultQty`, shallow: nested JSON keeps its keys. */
export function camelizeRow<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row))
    out[k.replace(snake, (_, c: string) => c.toUpperCase())] = v
  return out as T
}
