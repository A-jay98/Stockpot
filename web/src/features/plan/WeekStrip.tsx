import { Plus, Repeat, Sparkles } from 'lucide-react'
import { Link, useNavigate } from 'react-router'
import { Button, cn } from '../../ui'
import { recipeTint } from '../recipes/look'
import { plural, SLOT_NAMES, weekday } from './labels'
import { daysFrom, slotKey } from './logic/slots'
import { resolveEntry } from './logic/world'
import { EntryTile } from './parts'
import type { PlanData } from './types'
import { entryTitle } from './view'

const isFilled = (plan: PlanData, date: string, slot: 'breakfast' | 'lunch' | 'dinner') => {
  const s = plan.derived.slots.get(slotKey(date, slot))
  return !!s && (s.entries.length > 0 || !!s.leftoverOf)
}

/** The next seven dinners at the top of Cook; leftovers are joined to their cook. */
export function WeekStrip({ plan }: { plan: PlanData }) {
  const navigate = useNavigate()
  const days = daysFrom(plan.today, 7)
  const empty = days.filter((d) => !isFilled(plan, d, 'dinner')).length

  const cookAt = (date: string | undefined) => {
    const s = date ? plan.derived.slots.get(slotKey(date, 'dinner')) : undefined
    return s?.leftoverOf?.id ?? s?.entries.at(0)?.id
  }

  return (
    <section aria-label="Next 7 days" className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2 px-1">
        <h2 className="t-label m-0 text-ink-muted">Next 7 days</h2>
        <Link to="/cook/plan" className="text-[13px] font-semibold text-brand no-underline">
          Open plan
        </Link>
      </div>
      <Link
        to="/cook/plan"
        aria-label="Open the meal plan"
        className="grid grid-cols-7 rounded-lg bg-surface px-2.5 py-3 text-ink no-underline shadow-card"
      >
        {days.map((d, i) => {
          const s = plan.derived.slots.get(slotKey(d, 'dinner'))
          const entry = s?.entries[0]
          const from = s?.leftoverOf
          const linked = !!from && i > 0 && cookAt(days[i - 1]) === from.id
          const tint = from
            ? recipeTint(
                (plan.world && resolveEntry(plan.world, from).recipe?.id) ??
                  from.recipeId ??
                  from.mealId ??
                  from.id,
              )
            : ''
          const label = entry
            ? entryTitle(plan.world, entry)
            : from
              ? `Leftover ${entryTitle(plan.world, from)}`
              : 'Nothing planned'
          return (
            <span
              key={d}
              className={cn(
                'relative flex flex-col items-center gap-[5px] text-[12.5px] font-semibold',
                i === 0 ? 'text-brand' : 'text-ink-muted',
              )}
            >
              {weekday(d)}
              <span className="sr-only">: {label}</span>
              {linked && (
                <span
                  aria-hidden
                  className="absolute right-1/2 bottom-[39px] h-1.5 w-full"
                  style={{ background: tint }}
                />
              )}
              <span className="relative z-10 flex">
                {entry ? (
                  <EntryTile world={plan.world} entry={entry} size={22} className="size-[38px]" />
                ) : from ? (
                  <span
                    aria-hidden
                    className="grid size-[38px] place-items-center rounded-[11px] text-white"
                    style={{ background: `color-mix(in srgb, ${tint} 72%, var(--color-surface))` }}
                  >
                    <Repeat className="size-5" />
                  </span>
                ) : (
                  <span
                    aria-hidden
                    className="grid size-[38px] place-items-center rounded-[11px] border-[1.5px] border-dashed border-border bg-surface"
                  >
                    <Plus className="size-4" />
                  </span>
                )}
              </span>
              <span className="flex h-[18px] gap-[3px]">
                {(['breakfast', 'lunch'] as const).map((m) =>
                  isFilled(plan, d, m) ? (
                    <span
                      key={m}
                      role="img"
                      title={SLOT_NAMES[m]}
                      aria-label={SLOT_NAMES[m]}
                      className="w-[18px] rounded-[5px] bg-surface-2 text-center text-[12px] leading-[18px]"
                    >
                      {SLOT_NAMES[m][0]}
                    </span>
                  ) : null,
                )}
              </span>
            </span>
          )
        })}
      </Link>
      {empty > 0 && (
        <Button
          variant="secondary"
          onClick={() => navigate('/cook/plan', { state: { auto: true } })}
        >
          <Sparkles aria-hidden />
          {empty === 1 ? 'Plan the last dinner' : `Plan the other ${plural(empty, 'dinner')}`}
        </Button>
      )}
    </section>
  )
}
