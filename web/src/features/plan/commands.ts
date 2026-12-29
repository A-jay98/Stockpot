import type { StockpotDB } from '../../offline/db'
import { registerReducer } from '../../offline/reducers'
import type { MealKeyItem, PlanEntry, PlanSlot } from '../../offline/replica'

/** Optimistic reducers for meals and the plan, mirroring `internal/plan`. All set fields. */

async function household(db: StockpotDB): Promise<string | null> {
  const v = (await db.meta.get('sync.household'))?.value
  return typeof v === 'string' ? v : null
}

async function base(db: StockpotDB, id: string, clientTime: string) {
  return {
    id,
    householdId: await household(db),
    createdAt: clientTime,
    updatedAt: clientTime,
    // Rows the server hasn't confirmed carry rev 0; a full re-pull purges them if rejected.
    rev: 0,
  }
}

type KeyItemInput = {
  id: string
  name: string
  ingredientId?: string | null
  productId?: string | null
}

const keyItem = (p: KeyItemInput): MealKeyItem => ({
  id: p.id,
  name: p.name.trim(),
  ...(p.ingredientId ? { ingredient_id: p.ingredientId } : {}),
  ...(p.productId ? { product_id: p.productId } : {}),
})

const capitalise = (s: string) => {
  const [first = '', ...rest] = s
  return first.toUpperCase() + rest.join('')
}

registerReducer('meal.create', async (db, p, { clientTime }) => {
  if (await db.meal.get(p.id)) return
  await db.meal.put({
    ...(await base(db, p.id, clientTime)),
    name: capitalise(p.name.trim()),
    recipeId: null,
    keyItems: (p.keyItems ?? []).map(keyItem),
  })
})

registerReducer('meal.item.add', async (db, p) => {
  const meal = await db.meal.get(p.mealId)
  if (!meal) return
  const item = keyItem(p.item)
  const at = meal.keyItems.findIndex((i) => i.id === item.id)
  const keyItems = at < 0 ? [...meal.keyItems, item] : meal.keyItems.with(at, item)
  await db.meal.put({ ...meal, keyItems })
})

registerReducer('meal.item.remove', async (db, p) => {
  const meal = await db.meal.get(p.mealId)
  if (meal) await db.meal.put({ ...meal, keyItems: meal.keyItems.filter((i) => i.id !== p.itemId) })
})

registerReducer('meal.set_recipe', async (db, p) => {
  await db.meal.update(p.mealId, { recipeId: p.recipeId })
})

registerReducer('plan.entry.add', async (db, p, { clientTime }) => {
  if (await db.plan_entry.get(p.id)) return
  const note = p.kind === 'note'
  await db.plan_entry.put({
    ...(await base(db, p.id, clientTime)),
    date: p.date,
    slot: p.slot,
    kind: p.kind,
    title: p.title.trim(),
    mealId: p.mealId ?? null,
    recipeId: p.recipeId ?? null,
    noteKind: p.noteKind ?? null,
    stockItemId: p.stockItemId ?? null,
    span: note ? 1 : p.span,
    leftoverSlot: note ? null : (p.leftoverSlot ?? null),
    people: p.people,
    keyState: {},
    declinedKeys: [],
    createdBy: null,
  })
})

registerReducer('plan.entry.update', async (db, p) => {
  const e = await db.plan_entry.get(p.id)
  if (!e) return
  const next: PlanEntry = { ...e, keyState: { ...e.keyState } }
  // A swap always clears, so replaying an earlier key tap before it leaves nothing behind.
  if (p.mealId || p.recipeId)
    Object.assign(next, {
      kind: 'cook',
      title: p.title?.trim() ?? e.title,
      mealId: p.mealId ?? null,
      recipeId: p.recipeId ?? null,
      noteKind: null,
      stockItemId: null,
      keyState: {},
      declinedKeys: [],
    } satisfies Partial<PlanEntry>)
  if (p.span != null) next.span = p.span
  if (p.people != null) next.people = p.people
  if (p.leftoverSlot !== undefined) next.leftoverSlot = p.leftoverSlot
  for (const [item, state] of Object.entries(p.keyState ?? {})) {
    if (state) next.keyState[item] = state
    else delete next.keyState[item]
  }
  if (next.kind === 'note') Object.assign(next, { span: 1, leftoverSlot: null })
  await db.plan_entry.put(next)
})

type Spot = { date: string; slot: PlanSlot }
/** Local only: the slot each swap vacated, by the command's client time, so a replay repeats it. */
type Moved = PlanEntry & { vacated?: Record<string, Spot> }

registerReducer('plan.entry.move', async (db, p, { clientTime }) => {
  const entry = (await db.plan_entry.get(p.id)) as Moved | undefined
  if (!entry) return
  const swap =
    p.swapId && p.swapId !== p.id
      ? ((await db.plan_entry.get(p.swapId)) as Moved | undefined)
      : undefined
  const to: Spot = { date: p.date, slot: p.slot }
  const moved = entry.date === to.date && entry.slot === to.slot
  const from =
    swap?.vacated?.[clientTime] ??
    entry.vacated?.[clientTime] ??
    (moved ? undefined : { date: entry.date, slot: entry.slot })
  const mark = (row: Moved) => (from ? { ...row.vacated, [clientTime]: from } : row.vacated)
  await db.plan_entry.put({ ...entry, ...to, vacated: mark(entry) } as Moved)
  if (swap && from) await db.plan_entry.put({ ...swap, ...from, vacated: mark(swap) } as Moved)
})

registerReducer('plan.entry.remove', async (db, p) => {
  await db.plan_entry.delete(p.id)
})

registerReducer('plan.prefs.set', async (db, p, { clientTime }) => {
  const id = await household(db)
  if (!id) return
  const prev = await db.plan_pref.get(id)
  await db.plan_pref.put({
    ...(prev ?? {
      ...(await base(db, id, clientTime)),
      people: 2,
      dinnerSpan: 2,
      weekdayMaxMinutes: 45,
    }),
    ...(p.people != null ? { people: p.people } : {}),
    ...(p.dinnerSpan != null ? { dinnerSpan: p.dinnerSpan } : {}),
    ...(p.weekdayMaxMinutes !== undefined ? { weekdayMaxMinutes: p.weekdayMaxMinutes } : {}),
  })
})
