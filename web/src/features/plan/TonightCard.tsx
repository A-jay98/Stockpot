import { Check, ChefHat, Clock, Repeat } from 'lucide-react'
import { Link } from 'react-router'
import type { PlanEntry } from '../../offline/replica'
import { Badge, Button } from '../../ui'
import { RecipeCover, RecipeTile, useRecipeIcon } from '../recipes/look'
import { slotKey } from './logic/slots'
import { resolveEntry } from './logic/world'
import { EntryTile, NeedChip } from './parts'
import { AteItButton } from './slots/AteItButton'
import type { PlanData } from './types'
import { entryLines, entryTitle, minutesOf } from './view'

/** Whether the plan says anything about tonight; if not, Cook suggests something. */
export function hasTonight(plan: PlanData): boolean {
  const s = plan.derived.slots.get(slotKey(plan.today, 'dinner'))
  return !!s && (s.entries.length > 0 || !!s.leftoverOf)
}

/** Tonight as planned: a cook, leftovers or a note. */
export function TonightCard({
  plan,
  onMeal,
}: {
  plan: PlanData
  onMeal: (entryId: string) => void
}) {
  const s = plan.derived.slots.get(slotKey(plan.today, 'dinner'))
  if (!s) return null
  if (s.leftoverOf && !s.entries.length) {
    const cook = s.leftoverOf
    return (
      <Row
        onClick={() => onMeal(cook.id)}
        leading={
          <span className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-surface-2 text-ink-muted">
            <Repeat aria-hidden className="size-5" />
          </span>
        }
        title="Tonight: leftovers"
        subtitle={`${entryTitle(plan.world, cook)}, ${cook.people} portions${plan.derived.cooked.has(cook.id) ? ' in the fridge' : ''}`}
        action={<AteItButton cookEntryId={cook.id} date={s.date} slot={s.slot} />}
      />
    )
  }
  return (
    <>
      {s.entries.map((e) =>
        e.kind === 'cook' ? (
          <Hero key={e.id} plan={plan} e={e} onMeal={onMeal} />
        ) : (
          <Row
            key={e.id}
            onClick={() => onMeal(e.id)}
            leading={<EntryTile world={plan.world} entry={e} />}
            title={`Tonight: ${e.title}`}
            action={
              e.noteKind === 'freezer' ? (
                <AteItButton entryId={e.id} date={e.date} slot={e.slot} />
              ) : null
            }
          />
        ),
      )}
    </>
  )
}

function Row({
  leading,
  title,
  subtitle,
  action,
  onClick,
}: {
  leading: React.ReactNode
  title: string
  subtitle?: string
  action: React.ReactNode
  onClick: () => void
}) {
  return (
    <article
      aria-label="Tonight"
      className="flex items-center gap-3 rounded-lg bg-surface px-4 py-3 shadow-card"
    >
      <button
        type="button"
        onClick={onClick}
        className="flex min-w-0 flex-1 items-center gap-3 border-0 bg-transparent p-0 text-left text-ink"
      >
        {leading}
        <span className="flex min-w-0 flex-col">
          <span className="font-semibold">{title}</span>
          {subtitle && <span className="text-[13px] leading-5 text-ink-muted">{subtitle}</span>}
        </span>
      </button>
      {action}
    </article>
  )
}

function Hero({
  plan,
  e,
  onMeal,
}: {
  plan: PlanData
  e: PlanEntry
  onMeal: (entryId: string) => void
}) {
  const found = plan.world ? resolveEntry(plan.world, e) : undefined
  const icon = useRecipeIcon(found?.version)
  const cooked = plan.derived.cooked.has(e.id)
  const lines = entryLines(plan, e)
  const minutes = minutesOf(plan.world, e)
  const title = entryTitle(plan.world, e)
  const later = e.people * (e.span - 1)
  const meta = [
    minutes ? `${minutes} min` : '',
    `makes ${e.people * e.span}, ${later ? `${later} for later` : 'none left over'}`,
  ].filter(Boolean)
  const cookTo = found?.recipe
    ? `/recipes/${found.recipe.id}/cook?plan=${e.id}`
    : found?.meal
      ? `/cook/plan/${e.id}/cook`
      : undefined
  return (
    <article
      aria-label="Tonight"
      className="flex flex-col overflow-hidden rounded-lg bg-surface shadow-card"
    >
      <div className="relative">
        {found?.recipe ? (
          <RecipeCover
            recipeId={found.recipe.id}
            coverBlob={found.recipe.coverBlob}
            icon={icon}
            size={64}
            w={512}
            alt=""
            className="h-[150px] w-full"
          />
        ) : (
          <RecipeTile
            recipeId={e.recipeId ?? e.mealId ?? e.id}
            icon={null}
            size={64}
            className="h-[120px] w-full"
          />
        )}
        <Badge tone="soon" className="absolute top-3 left-3">
          <Clock aria-hidden />
          Tonight, from the plan
        </Badge>
      </div>
      <div className="flex flex-col gap-2.5 p-4">
        <h2 className="m-0 font-display text-[22px] leading-[28px] font-bold">{title}</h2>
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-muted">
          <NeedChip lines={lines} light={!found?.recipe} />
          <span>{meta.join(' · ')}</span>
        </div>
        {cooked ? (
          <Badge tone="fresh" className="self-start">
            <Check aria-hidden />
            Cooked
          </Badge>
        ) : (
          <div className="flex gap-2">
            {cookTo && (
              <Button asChild className="flex-1">
                <Link to={cookTo}>
                  <ChefHat aria-hidden />
                  Cook this
                </Link>
              </Button>
            )}
            <Button variant="ghost" onClick={() => onMeal(e.id)}>
              Change
            </Button>
          </div>
        )}
      </div>
    </article>
  )
}
