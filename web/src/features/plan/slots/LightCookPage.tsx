import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, Check } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router'
import { v7 } from 'uuid'
import { Page } from '../../../app/Page'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import type {
  Location,
  Meal,
  MealKeyItem,
  PlanEntry,
  Product,
  ShoppingList,
  StockItem,
} from '../../../offline/replica'
import { Button, cn, Stepper, Switch, toast } from '../../../ui'
import { byExpiry, matchingItems } from '../../cook/plan'
import '../../cook/commands'
import { Row, StorePortions, storeEntries, useStoreSplit } from '../../cook/StorePortions'
import { isLive } from '../../recipes/match/rank'
import { cookedOn, entryRecipe, plannedLeftovers } from '../cookPlan'
import { mealKey } from '../keys'
import { cookedEntries } from '../logic/derive'

/** A key item and the stock it would finish: the first to expire. */
type Key = { item: MealKeyItem; stock: StockItem; regular: boolean }

type Data = {
  entry: PlanEntry
  meal: Meal
  cooked: boolean
  keys: Key[]
  locations: Location[]
  list: ShoppingList | undefined
  leftover: Product | undefined
}

type Loaded = (Data & { on: string }) | { recipeId: string; entry: PlanEntry; on: string }

async function load(entryId: string, on: string): Promise<Loaded | null> {
  const entry = await db.plan_entry.get(entryId)
  if (entry?.kind !== 'cook') return null
  const { meal, recipe } = await entryRecipe(entry)
  if (recipe) return { recipeId: recipe.id, entry, on }
  if (!meal) return null
  const [stock, products, ingredients, stats, locations, lists, sessions] = await Promise.all([
    db.stock_item.toArray(),
    db.product.toArray(),
    db.ingredient.toArray(),
    db.product_stat.toArray(),
    db.location.toArray(),
    db.shopping_list.orderBy('sort').toArray(),
    db.cook_session.toArray(),
  ])
  const byId = new Map(products.map((p) => [p.id, p]))
  const catalog = {
    products: byId,
    ingredients: new Map(ingredients.map((i) => [i.id, i])),
    timesBought: new Map<string, number>(),
  }
  for (const s of stats)
    catalog.timesBought.set(
      s.productId,
      (catalog.timesBought.get(s.productId) ?? 0) + s.timesBought,
    )
  const live = stock.filter(isLive)
  const taken = new Set<string>()
  const keys = meal.keyItems.flatMap((item) => {
    let found = matchingItems(item.ingredient_id, live, catalog)
    if (!found.length)
      found = live
        .filter((s) => {
          const p = byId.get(s.productId)
          return (
            p &&
            !p.recipeId &&
            !p.mealId &&
            (p.id === item.product_id || mealKey(p.name) === mealKey(item.name))
          )
        })
        .sort(byExpiry)
    const first = found.find((s) => !taken.has(s.id))
    if (!first) return []
    taken.add(first.id)
    const regular = (catalog.timesBought.get(first.productId) ?? 0) >= 2
    return [{ item, stock: first, regular }]
  })
  return {
    on,
    entry,
    meal,
    cooked: cookedEntries(sessions).has(entry.id),
    keys,
    locations: locations.sort((a, b) => a.sort - b.sort),
    list: lists[0],
    leftover: products.find((p) => p.mealId === meal.id),
  }
}

/** "I cooked this" for a meal that has only key items (architecture-meal-planning §6). */
export function LightCookPage() {
  const { entryId = '' } = useParams()
  const [params] = useSearchParams()
  const on = cookedOn(params.get('on'))
  const data = useLiveQuery(() => load(entryId, on), [entryId, on])
  const back = (
    <Button asChild variant="secondary" size="icon" aria-label="Back to Cook">
      <Link to="/cook">
        <ArrowLeft aria-hidden />
      </Link>
    </Button>
  )
  const note = (text: string) => (
    <Page title="I cooked this" actions={back}>
      <p className="t-body-sm m-0 text-ink-muted">{text}</p>
    </Page>
  )
  const [saving, setSaving] = useState(false)
  if (data === undefined) return <Page title="I cooked this" actions={back} />
  if (data === null) return note("This meal isn't planned any more.")
  // A recipe was attached: cook from its ingredients instead.
  if ('recipeId' in data)
    return (
      <Navigate
        replace
        to={`/recipes/${data.recipeId}/cook?${new URLSearchParams({ plan: data.entry.id, on })}`}
      />
    )
  if (data.cooked && !saving) return note('Already marked as cooked.')
  return <LightSheet key={data.entry.id} data={data} back={back} onSave={() => setSaving(true)} />
}

function LightSheet({
  data,
  back,
  onSave,
}: {
  data: Data & { on: string }
  back: ReactNode
  onSave: () => void
}) {
  const { entry, meal, keys, locations, list, on } = data
  const navigate = useNavigate()
  const [chosen, setMade] = useState<number | null>(null)
  const made = chosen ?? Math.min(entry.people * entry.span, 100)
  const split = useStoreSplit(made, entry.people)
  const [finished, setFinished] = useState<Set<string>>(new Set())
  const [toList, setToList] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState(false)
  const leftovers = useLiveQuery(() => plannedLeftovers(entry, on), [entry, on])
  const fridge = locations.find((l) => l.kind === 'fridge')
  const freezer = locations.find((l) => l.kind === 'freezer')
  const stored = split.fridgeN + split.toFreezer
  const used = keys.filter((k) => finished.has(k.item.id))
  const wantsList = (k: Key) => toList[k.item.id] ?? k.regular

  const toggle = (id: string) =>
    setFinished((prev) => {
      const next = new Set(prev)
      if (!next.delete(id)) next.add(id)
      return next
    })

  async function submit() {
    setBusy(true)
    onSave()
    const session = v7()
    try {
      await dispatch('meal.cook', {
        id: session,
        mealId: meal.id,
        planEntryId: entry.id,
        cookedOn: on,
        portionsMade: made,
        leftoverProductId: stored > 0 ? (data.leftover?.id ?? v7()) : null,
        finished: used.map((k) => ({
          stockItemId: k.stock.id,
          eventId: v7(),
          toShopping: list && wantsList(k) ? { id: v7(), listId: list.id } : null,
        })),
        store: storeEntries(split, fridge, freezer, v7),
      })
    } finally {
      setBusy(false)
    }
    const parts = [
      'Cooked.',
      used.length ? `${used.map((k) => k.item.name).join(', ')} marked out.` : '',
      stored > 0 ? `${stored} ${stored === 1 ? 'portion' : 'portions'} stored.` : '',
    ].filter(Boolean)
    toast({
      title: parts.join(' '),
      tone: 'success',
      duration: 10000,
      action: { label: 'Undo', onClick: () => void dispatch('recipe.cook.undo', { id: session }) },
    })
    navigate('/cook')
  }

  return (
    <Page title="I cooked this" actions={back}>
      <section
        aria-label="Portions"
        className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card"
      >
        <div>
          <h2 className="t-title m-0 text-[20px]">{meal.name}</h2>
          {keys.length ? (
            <span className="t-body-sm text-ink-muted">
              No amounts here, so just tap what you finished.
            </span>
          ) : null}
        </div>
        {keys.length ? (
          <div className="flex flex-wrap gap-2">
            {keys.map(({ item }) => {
              const done = finished.has(item.id)
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={done}
                  className={cn(
                    'min-h-9 rounded-full border border-border px-3.5 text-[13.5px] font-medium',
                    done && 'border-brand bg-brand text-on-brand',
                  )}
                  onClick={() => toggle(item.id)}
                >
                  {item.name}
                  {done ? ', finished' : ''}
                </button>
              )
            })}
          </div>
        ) : null}
        {list
          ? used.map((k) => (
              <Row
                key={k.item.id}
                label={<span className="font-normal">Add {k.item.name} to the List</span>}
                control={
                  <Switch
                    aria-label={`Add ${k.item.name} to the shopping list`}
                    checked={wantsList(k)}
                    onCheckedChange={(v) => setToList((p) => ({ ...p, [k.item.id]: v }))}
                  />
                }
              />
            ))
          : null}
        <Row
          label="Portions made"
          control={
            <Stepper
              label="portions made"
              value={String(made)}
              onMinus={() => setMade(Math.max(1, made - 1))}
              onPlus={() => setMade(Math.min(100, made + 1))}
            />
          }
        />
      </section>

      <StorePortions
        split={split}
        fridge={fridge}
        freezer={freezer}
        on={on}
        plan={{ people: entry.people, leftovers }}
      />

      <div className="sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 -mx-4 border-t border-border bg-bg px-4 py-3 md:bottom-0 md:-mx-8 md:flex md:justify-end md:px-8">
        <Button block className="md:w-auto" disabled={busy} onClick={() => void submit()}>
          <Check aria-hidden />
          Save
        </Button>
      </div>
    </Page>
  )
}
