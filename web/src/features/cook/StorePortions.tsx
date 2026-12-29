import { Refrigerator, Snowflake } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { db } from '../../offline/db'
import type { Location } from '../../offline/replica'
import { Stepper } from '../../ui'
import { addDays } from '../inventory/dates'
import { estimate } from '../inventory/estimate'
import { buildChain } from '../inventory/foodRules'
import { dayName, type Leftovers } from '../plan/cookPlan'

/**
 * How many portions of a cook go in the fridge and freezer. The fridge gets what the freezer
 * doesn't, less the portions eaten now (`eaten`, from the plan).
 */
export function useStoreSplit(made: number, eaten: number) {
  const [toFridge, setToFridge] = useState<number | null>(null)
  const [freezerN, setToFreezer] = useState(0)
  const toFreezer = Math.min(freezerN, made)
  const fridgeN = Math.max(0, Math.min(toFridge ?? made - eaten - toFreezer, made - toFreezer))
  return { made, fridgeN, toFreezer, setToFridge, setToFreezer }
}

export type StoreSplit = ReturnType<typeof useStoreSplit>

type Props = {
  split: StoreSplit
  fridge: Location | undefined
  freezer: Location | undefined
  /** Cooked on. */
  on: string
  /** For a planned cook: the portions eaten now and where the rest go. */
  plan?: { people: number; leftovers: Leftovers | undefined }
}

export function StorePortions({ split, fridge, freezer, on, plan }: Props) {
  const { made, fridgeN, toFreezer, setToFridge, setToFreezer } = split
  const eatBy = useEatBy(fridge, freezer, on)
  const stored = fridgeN + toFreezer
  const unstored = made - stored
  const forDay = fridgeN > 0 ? plan?.leftovers?.date : undefined
  const spare = Math.max(0, (plan?.leftovers?.spare ?? 0) - toFreezer)
  return (
    <>
      <h2 className="m-0 px-0.5 text-[17px] font-semibold">Store the portions</h2>
      <section
        aria-label="Store the portions"
        className="flex flex-col gap-3.5 rounded-lg bg-surface p-4 shadow-card"
      >
        {fridge ? (
          <Row
            label={
              <span className="flex items-center gap-2 [&_svg]:size-5">
                <Refrigerator aria-hidden /> {fridge.name}
              </span>
            }
            hint={
              forDay
                ? `For ${dayName(forDay)}, from the plan`
                : plan && fridgeN > 0
                  ? 'Not planned yet'
                  : undefined
            }
            control={
              <Stepper
                label={`portions in the ${fridge.name.toLowerCase()}`}
                value={String(fridgeN)}
                onMinus={() => setToFridge(Math.max(0, fridgeN - 1))}
                onPlus={() => setToFridge(Math.min(made - toFreezer, fridgeN + 1))}
              />
            }
          />
        ) : null}
        {freezer ? (
          <Row
            label={
              <span className="flex items-center gap-2 [&_svg]:size-5">
                <Snowflake aria-hidden /> {freezer.name}
              </span>
            }
            control={
              <Stepper
                label={`portions in the ${freezer.name.toLowerCase()}`}
                value={String(toFreezer)}
                onMinus={() => setToFreezer(Math.max(0, toFreezer - 1))}
                onPlus={() => setToFreezer(Math.min(made, toFreezer + 1))}
              />
            }
          />
        ) : null}
        {freezer && spare > 0 ? (
          <p className="t-body-sm m-0 text-ink-muted">
            <b className="text-ink">{spare} spare</b>: the plan has no meal for{' '}
            {spare === 1 ? 'it' : 'them'}, so the {freezer.name.toLowerCase()} is a good place.
          </p>
        ) : null}
        <p className="t-body-sm m-0 text-ink-muted">
          {unstored > 0 ? (
            <>
              <b className="text-ink">{unstored} not stored</b> (not tracked).{' '}
            </>
          ) : null}
          {fridgeN > 0 && eatBy.fridge
            ? `${fridge?.name} portions: eat by ${dayLabel(eatBy.fridge)}. `
            : ''}
          {toFreezer > 0 && eatBy.freezer
            ? `${freezer?.name} portions keep until ${dayLabel(eatBy.freezer)}.`
            : ''}
        </p>
      </section>
    </>
  )
}

/** The `store` of a cook command. */
export function storeEntries(
  split: StoreSplit,
  fridge: Location | undefined,
  freezer: Location | undefined,
  id: () => string,
) {
  return (
    [
      [fridge, split.fridgeN],
      [freezer, split.toFreezer],
    ] as const
  ).flatMap(([location, portions]) =>
    location && portions > 0
      ? [{ stockItemId: id(), eventId: id(), locationId: location.id, portions }]
      : [],
  )
}

export function Row({
  label,
  hint,
  control,
}: {
  label: ReactNode
  hint?: string
  control: ReactNode
}) {
  return (
    <div className="flex items-center justify-between gap-2.5">
      <span className="min-w-0">
        <b>{label}</b>
        {hint ? <span className="t-body-sm block text-ink-muted">{hint}</span> : null}
      </span>
      {control}
    </div>
  )
}

function dayLabel(d: string): string {
  return new Date(`${d}T12:00:00`).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  })
}

/** Eat-by dates for leftovers, from the leftovers food rule (fridge 4 d, freezer 90 d). */
function useEatBy(fridge: Location | undefined, freezer: Location | undefined, on: string) {
  const [dates, setDates] = useState<{ fridge?: string; freezer?: string }>({})
  useEffect(() => {
    let live = true
    void (async () => {
      const cat = await db.category.filter((c) => c.slug === 'leftovers').first()
      const chain = await buildChain(db, {
        ingredientId: null,
        categoryId: cat?.id ?? null,
        shelfLife: null,
      })
      const f = fridge ? estimate(chain, 'add', 'fridge', on) : null
      const z = freezer ? estimate(chain, 'add', 'freezer', on) : null
      if (live) setDates({ fridge: f ?? addDays(on, 4), freezer: z ?? addDays(on, 90) })
    })()
    return () => {
      live = false
    }
  }, [fridge, freezer, on])
  return dates
}
