import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useState } from 'react'
import { db } from '../../offline/db'
import { cachedStaples, refreshStaples } from '../recipes/match/staples'
import { today } from '../inventory/dates'
import { type Demand, demand } from './logic/demand'
import { type Derived, derive, missedEntries } from './logic/derive'
import { type ListDiff, listDiff, type PlanItem } from './logic/listDiff'
import { nextBoundary } from './logic/slots'
import type { PlanEntry } from './logic/types'
import { DEFAULT_PREFS, type PlanWorld } from './logic/world'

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
  world: PlanWorld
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

export async function loadPlan(now: Date): Promise<PlanData> {
  const [entries, lists] = await Promise.all([
    db.plan_entry.toArray(),
    db.shopping_list.orderBy('sort').toArray(),
  ])
  const listItems = await db.shopping_item.toArray()
  const listId = lists[0]?.id
  const mine = listItems.filter((i) => i.listId === listId) as PlanItem[]
  // Nothing planned and no row of the plan left on the list: load nothing else.
  const idle = !entries.length && !mine.some((i) => i.planManaged)

  const all = <T>(q: () => Promise<T[]>): Promise<T[]> => (idle ? Promise.resolve([]) : q())
  const [meals, prefs, sessions, recipes, stock, locations, products, ingredients, categories] =
    await Promise.all([
      db.meal.toArray(),
      db.plan_pref.toArray(),
      all(() => db.cook_session.toArray()),
      all(() => db.recipe.toArray()),
      all(() => db.stock_item.toArray()),
      all(() => db.location.toArray()),
      all(() => db.product.toArray()),
      all(() => db.ingredient.toArray()),
      all(() => db.category.toArray()),
    ])
  const [stats, staples] = await Promise.all([
    all(() => db.product_stat.toArray()),
    cachedStaples(),
  ])
  const versionIds = recipes.flatMap((r) => (r.currentVersionId ? [r.currentVersionId] : []))
  const versions = (await db.recipe_version.bulkGet(versionIds)).filter((v) => !!v)
  const timesBought = new Map<string, number>()
  for (const s of stats)
    timesBought.set(s.productId, (timesBought.get(s.productId) ?? 0) + s.timesBought)

  const world: PlanWorld = {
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
  const derived = derive(entries, sessions, stock, locations, now, HORIZON)
  const needs = demand(world, derived, now)
  const missed = missedEntries(entries, derived.cooked, now)
  const diff = listDiff(world, needs, mine, entries, new Set(missed.map((e) => e.id)))
  return { today: today(now), now, entries, world, derived, demand: needs, diff, missed }
}

/** The plan, loaded once from the replica; undefined while loading. */
export function usePlan(): PlanData | undefined {
  const now = usePlanClock()
  useEffect(() => void refreshStaples(), [])
  return useLiveQuery(() => loadPlan(now), [now])
}
