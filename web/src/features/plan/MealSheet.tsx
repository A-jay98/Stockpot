import { ChefHat, Shuffle, X } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { v7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { Meal, PlanEntry, PlanSlot } from '../../offline/replica'
import { Button, cn, Segmented, Sheet, SheetContent, Stepper, toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { ItemAutocomplete } from '../add/ItemAutocomplete'
import { useMe } from '../auth/session'
import type { PickedItem } from '../catalog/picked'
import { firstName, useMembers } from '../household/members'
import { useIngredientIcon } from '../recipes/look'
import {
  moveEntry,
  removeEntry,
  say,
  setCovers,
  setKeyState,
  setLeftoverSlot,
  setPeople,
  swapEntry,
} from './actions'
import { mealKey } from './keys'
import { andList, capitalise, plural, SLOT_NAMES, weekday, when } from './labels'
import type { DemandLine } from './logic/demand'
import { historyOf, ownCandidates, rankFor } from './logic/rank'
import { daysFrom, SLOTS, slotOver } from './logic/slots'
import { suits } from './logic/suits'
import { resolveEntry } from './logic/world'
import { EntryTile } from './parts'
import { AteItButton } from './slots/AteItButton'
import { RecipeFinder } from './slots/RecipeFinder'
import { SuggestItems } from './slots/SuggestItems'
import type { PlanData } from './types'
import { entryLines, entryTitle, missingNames, thawOf } from './view'

const MAX_KEY_ITEMS = 30

/** One planned entry: what it needs, what it covers, and moving or removing it. */
export function MealSheet({
  plan,
  entryId,
  onClose,
}: {
  plan: PlanData
  entryId: string | undefined
  onClose: () => void
}) {
  const entry = plan.entries.find((e) => e.id === entryId)
  return (
    <Sheet open={!!entry} onOpenChange={(open) => !open && onClose()}>
      {entry && <Body key={entry.id} plan={plan} e={entry} onClose={onClose} />}
    </Sheet>
  )
}

function Body({ plan, e, onClose }: { plan: PlanData; e: PlanEntry; onClose: () => void }) {
  const me = useMe().data
  const members = useMembers()
  const title = entryTitle(plan.world, e)
  const at = capitalise(when(e.date, e.slot, plan.today))
  const by = e.createdBy ?? me?.user.id
  const planner = members.find((m) => m.id === by)
  const session = plan.derived.cooked.get(e.id)

  const remove = (
    <Button
      variant="ghost"
      className="text-expired"
      onClick={() => {
        onClose()
        void removeEntry(e, title)
      }}
    >
      Remove from the plan
    </Button>
  )

  if (e.kind === 'note')
    return (
      <SheetContent title={title} description={`${at}. No cooking, nothing to buy.`}>
        {e.noteKind === 'freezer' && <AteItButton entryId={e.id} date={e.date} slot={e.slot} />}
        {remove}
      </SheetContent>
    )

  const heading = (
    <span className="flex items-center gap-3">
      <EntryTile world={plan.world} entry={e} size={26} />
      <span className="min-w-0">{title}</span>
    </span>
  )
  const description = planner ? `${at} · planned by ${firstName(planner.displayName)}` : at

  return (
    <SheetContent title={heading} description={description}>
      {session ? (
        <p className="t-body-sm m-0 text-ink-muted">Cooked.</p>
      ) : (
        <Planned plan={plan} e={e} title={title} onClose={onClose} />
      )}
      {remove}
    </SheetContent>
  )
}

function Planned({
  plan,
  e,
  title,
  onClose,
}: {
  plan: PlanData
  e: PlanEntry
  title: string
  onClose: () => void
}) {
  const world = plan.world
  const { meal, recipe } = world ? resolveEntry(world, e) : { meal: undefined, recipe: undefined }
  const lines = entryLines(plan, e)
  const [seen, setSeen] = useState<string[]>([])

  const swap = () => {
    if (!world) return
    const current = e.recipeId ?? e.mealId ?? ''
    const tried = [...seen, current]
    const history = historyOf(world)
    const all = rankFor(e, ownCandidates(world), world, plan.now).filter(
      (r) => r.candidate.id !== current && suits(r.candidate, e.slot, history.get(r.candidate.id)),
    )
    let next = all.find((r) => !tried.includes(r.candidate.id))
    // Round again once everything has been offered.
    setSeen(next ? tried : [])
    next ??= all[0]
    if (!next) {
      toast({ title: 'Nothing else to swap to.' })
      return
    }
    const c = next.candidate
    void swapEntry(e, {
      kind: 'cook',
      title: c.title,
      ...(c.source === 'meal' ? { mealId: c.id } : { recipeId: c.id }),
    })
  }

  const today = e.date === plan.today && !slotOver(e.date, e.slot, plan.now)
  const cookTo = recipe
    ? `/recipes/${recipe.id}/cook?plan=${e.id}`
    : meal
      ? `/cook/plan/${e.id}/cook`
      : undefined

  return (
    <>
      {recipe ? (
        <Still plan={plan} e={e} lines={lines} />
      ) : meal ? (
        <>
          <KeyItems e={e} meal={meal} lines={lines} />
          <SuggestItems meal={meal} entryId={e.id} />
          <RecipeFinder meal={meal} entryId={e.id} />
        </>
      ) : (
        <p className="t-body-sm m-0 text-ink-muted">Its recipe was deleted.</p>
      )}

      <Setting
        name="Covers"
        note={e.span === 1 ? 'Just this meal' : `This meal and ${e.span - 1} more`}
      >
        <Stepper
          label="meals"
          value={String(e.span)}
          onMinus={() => void setCovers(e, e.span - 1)}
          onPlus={() => void setCovers(e, e.span + 1)}
        />
      </Setting>
      {e.span > 1 && (
        <Setting name="Leftovers for">
          <Segmented
            aria-label="Leftovers for"
            className="w-[190px]"
            value={e.leftoverSlot ?? e.slot}
            onValueChange={(s) => s !== 'breakfast' && void setLeftoverSlot(e, s)}
            options={[
              { value: 'lunch', label: 'Lunch' },
              { value: 'dinner', label: 'Dinner' },
            ]}
          />
        </Setting>
      )}
      <Setting name="People" note={`Makes ${plural(e.people * e.span, 'portion')}`}>
        <Stepper
          label="people"
          value={String(e.people)}
          onMinus={() => void setPeople(e, e.people - 1)}
          onPlus={() => void setPeople(e, e.people + 1)}
        />
      </Setting>

      <MoveTo plan={plan} e={e} title={title} onClose={onClose} />

      <div className="flex gap-2 *:flex-1">
        {today && cookTo ? (
          <Button asChild>
            <Link to={cookTo}>
              <ChefHat aria-hidden />
              Cook this
            </Link>
          </Button>
        ) : recipe ? (
          <Button asChild variant="secondary">
            <Link to={`/recipes/${recipe.id}`}>Open recipe</Link>
          </Button>
        ) : (
          <Button onClick={onClose}>Done</Button>
        )}
        <Button variant="secondary" onClick={swap}>
          <Shuffle aria-hidden />
          Swap
        </Button>
      </div>
    </>
  )
}

/** What a full recipe still needs. */
function Still({ plan, e, lines }: { plan: PlanData; e: PlanEntry; lines: DemandLine[] }) {
  const missing = missingNames(lines)
  const late = lines.filter((l) => l.late).map((l) => l.name.toLowerCase())
  const thaw = thawOf(plan, e)
  return (
    <p className="t-body-sm m-0 text-ink-muted">
      {missing.length ? `Still need ${andList(missing)}.` : 'You have everything for this.'}
      {late.length ? ` Your ${andList(late)} will have expired by then.` : ''}
      {thaw
        ? ` ${thaw.name} is in the freezer: you’ll get a reminder ${thaw.day === plan.today ? 'today' : `on ${weekday(thaw.day)}`}.`
        : ''}
    </p>
  )
}

/** A typed meal's few things to buy: tap flips have or need. */
function KeyItems({ e, meal, lines }: { e: PlanEntry; meal: Meal; lines: DemandLine[] }) {
  const iconOf = useIngredientIcon()

  const add = async (picked: PickedItem) => {
    const name = capitalise(picked.name.trim())
    if (!name) return
    if (meal.keyItems.some((i) => mealKey(i.name) === mealKey(name))) return
    if (meal.keyItems.length >= MAX_KEY_ITEMS) {
      toast({ title: `A meal holds at most ${MAX_KEY_ITEMS} items.` })
      return
    }
    const item = {
      id: v7(),
      name,
      ingredientId: picked.ingredientId,
      productId: picked.productId,
    }
    await dispatch('meal.item.add', { mealId: meal.id, item })
    say(`Added ${name.toLowerCase()}.`, () =>
      dispatch('meal.item.remove', { mealId: meal.id, itemId: item.id }),
    )
  }

  const remove = async (item: Meal['keyItems'][number]) => {
    await dispatch('meal.item.remove', { mealId: meal.id, itemId: item.id })
    say(`Removed ${item.name.toLowerCase()}.`, () =>
      dispatch('meal.item.add', {
        mealId: meal.id,
        item: {
          id: item.id,
          name: item.name,
          ingredientId: item.ingredient_id,
          productId: item.product_id,
        },
      }),
    )
  }

  return (
    <section aria-label="Key items" className="flex flex-col gap-2">
      <h3 className="m-0 text-[13px] font-semibold text-ink-muted">Key items</h3>
      {meal.keyItems.length ? (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
          {meal.keyItems.map((k) => {
            const need = lines.find((l) => l.id === k.id)?.status === 'buy'
            const icon = iconOf(k.ingredient_id)
            return (
              <li
                key={k.id}
                className={cn(
                  'flex min-h-11 items-center rounded-md text-[14px] font-semibold',
                  need ? 'bg-brand-soft' : 'bg-surface-2',
                )}
              >
                <button
                  type="button"
                  className="flex min-h-11 items-center gap-1.5 border-0 bg-transparent pr-1 pl-2.5 text-ink"
                  aria-label={`${k.name}: ${need ? 'need, tap if you have it' : 'have, tap if you need it'}`}
                  onClick={() => void setKeyState(e, k, need ? 'have' : 'need')}
                >
                  {icon && <FoodIcon k={icon} size={20} />}
                  {k.name}
                  <small className={cn('text-[12.5px]', need ? 'text-brand' : 'text-fresh')}>
                    {need ? 'need' : 'have'}
                  </small>
                </button>
                <button
                  type="button"
                  className="grid h-11 w-[34px] place-items-center border-0 bg-transparent text-ink-muted"
                  aria-label={`Remove ${k.name}`}
                  onClick={() => void remove(k)}
                >
                  <X aria-hidden className="size-3.5" />
                </button>
              </li>
            )
          })}
        </ul>
      ) : (
        <p className="t-body-sm m-0 text-ink-muted">
          What would you have to buy for it? Skip this if you like.
        </p>
      )}
      <ItemAutocomplete
        label="Add a key item"
        placeholder="Add an item"
        onPick={(p) => void add(p)}
        onSubmitText={(p) => void add(p)}
      />
    </section>
  )
}

function Setting({
  name,
  note,
  children,
}: {
  name: string
  note?: string
  children: React.ReactNode
}) {
  return (
    <div className="flex items-center gap-3">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-semibold">{name}</span>
        {note && <span className="t-body-sm text-ink-muted">{note}</span>}
      </span>
      {children}
    </div>
  )
}

function MoveTo({
  plan,
  e,
  title,
  onClose,
}: {
  plan: PlanData
  e: PlanEntry
  title: string
  onClose: () => void
}) {
  const move = (date: string, slot: PlanSlot) => {
    if (slotOver(date, slot, plan.now) || (date === e.date && slot === e.slot)) return
    onClose()
    void moveEntry(e, { date, slot }, title, plan.today)
  }
  return (
    <section aria-label="Move to" className="flex flex-col gap-2">
      <h3 className="m-0 text-[13px] font-semibold text-ink-muted">Move to</h3>
      <div className="flex flex-wrap gap-2">
        {daysFrom(plan.today, 7).map((d) => (
          <Button
            key={d}
            size="sm"
            variant={d === e.date ? 'primary' : 'secondary'}
            aria-pressed={d === e.date}
            className="min-w-12 rounded-full"
            disabled={slotOver(d, e.slot, plan.now)}
            onClick={() => move(d, e.slot)}
          >
            {weekday(d)}
          </Button>
        ))}
      </div>
      <Segmented<PlanSlot>
        aria-label="Move to meal"
        value={e.slot}
        onValueChange={(s) => move(e.date, s)}
        options={SLOTS.map((s) => ({
          value: s,
          label: (
            <span className={slotOver(e.date, s, plan.now) ? 'opacity-45' : undefined}>
              {SLOT_NAMES[s]}
            </span>
          ),
        }))}
      />
    </section>
  )
}
