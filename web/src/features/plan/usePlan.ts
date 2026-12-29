import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useState } from 'react'
import { db } from '../../offline/db'
import type { PlanEntry } from '../../offline/replica'
import { today } from '../inventory/dates'
import { cachedStaples, refreshStaples } from '../recipes/match/staples'
import { type Demand, demand } from './logic/demand'
import { type Derived, derive, missedEntries, waitingEntries } from './logic/derive'
import { type ListDiff, listDiff } from './logic/listDiff'
import { nextBoundary } from './logic/slots'
import { DEFAULT_PREFS, emptyWorld, type PlanWorld } from './logic/world'

/** The current time, renewed when a slot ends, the day changes or the app comes back. */
export function usePlanClock(): Date {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const tick = () => setNow(new Date())
    const timer = setTimeout(tick, nextBoundary(now).getTime() - Date.now() + 1000)
    // Timers sleep with the phone.
    const wake = () => document.visibilityState === 'visible' && tick()
    document.addEventListener('visibilitychange', wake)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [now])
  return now
}

export type PlanData = {
  today: string
  now: Date
  entries: PlanEntry[]
  /** Undefined with nothing planned: use `usePlanWorld` to rank or auto plan. */
  world?: PlanWorld
  derived: Derived
  demand: Demand
  /** Against the default list. */
  diff: ListDiff
  /** Yesterday's uncooked lunches and dinners, newest first. */
  missed: PlanEntry[]
}

/** How far ahead slots are derived: this week and the one after, plus a day. */
const HORIZON = 15

const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]))

/** Everything the logic reads. Ranking and auto planning need it even with an empty plan. */
export async function loadWorld(): Promise<PlanWorld> {
  const [entries, meals, prefs, sessions, recipes, stock, locations, listItems] = await Promise.all(
    [
      db.plan_entry.toArray(),
      db.meal.toArray(),
      db.plan_pref.toArray(),
      db.cook_session.toArray(),
      db.recipe.toArray(),
      db.stock_item.toArray(),
      db.location.toArray(),
      db.shopping_item.toArray(),
    ],
  )
  const [products, ingredients, categories, stats, staples] = await Promise.all([
    db.product.toArray(),
    db.ingredient.toArray(),
    db.category.toArray(),
    db.product_stat.toArray(),
    cachedStaples(),
  ])
  const versionIds = recipes.flatMap((r) => (r.currentVersionId ? [r.currentVersionId] : []))
  const versions = (await db.recipe_version.bulkGet(versionIds)).filter((v) => !!v)
  const timesBought = new Map<string, number>()
  for (const s of stats)
    timesBought.set(s.productId, (timesBought.get(s.productId) ?? 0) + s.timesBought)
  return {
    entries,
    sessions,
    meals: byId(meals),
    recipes: byId(recipes),
    versions: byId(versions),
    stock,
    locations,
    listItems,
    products: byId(products),
    ingredients: byId(ingredients),
    categories: byId(categories),
    timesBought,
    staples,
    prefs: prefs[0] ?? DEFAULT_PREFS,
  }
}

export async function loadPlan(now: Date): Promise<PlanData> {
  const [entries, lists] = await Promise.all([
    db.plan_entry.toArray(),
    db.shopping_list.orderBy('sort').toArray(),
  ])
  const listId = lists[0]?.id
  const items = listId ? await db.shopping_item.where('listId').equals(listId).toArray() : []
  // Nothing planned and no row of the plan left on the list: load nothing else.
  const world = entries.length || items.some((i) => i.planManaged) ? await loadWorld() : undefined
  const w = world ?? emptyWorld()
  const derived = derive(entries, w.sessions, w.stock, w.locations, now, HORIZON)
  const needs = demand(w, derived, now)
  const diff = listDiff(w, needs, items, entries, waitingEntries(entries, derived.cooked, now))
  const missed = missedEntries(entries, derived.cooked, now)
  return { today: today(now), now, entries, world, derived, demand: needs, diff, missed }
}

/**
 * The plan, loaded once from the replica; undefined while loading. `enabled` false (meal
 * planning off) loads nothing.
 */
export function usePlan(enabled = true): PlanData | undefined {
  const now = usePlanClock()
  useEffect(() => void (enabled && refreshStaples()), [enabled])
  return useLiveQuery(async () => (enabled ? loadPlan(now) : undefined), [now, enabled])
}

/** The full data, for suggestions: the Add sheet and "Plan it for me". */
export function usePlanWorld(): PlanWorld | undefined {
  useEffect(() => void refreshStaples(), [])
  return useLiveQuery(loadWorld)
}
