import { CalendarDays, Plus, Shuffle } from 'lucide-react'
import { useState } from 'react'
import type { PlanSlot } from '../../offline/replica'
import { Badge, Button, List, Segmented, Sheet, SheetContent } from '../../ui'
import { planInto } from './actions'
import { SLOT_NAMES, weekday, when } from './labels'
import { compareEntries, daysFrom, SLOTS, slotKey, slotOver } from './logic/slots'
import { resolveEntry } from './logic/world'
import { type PlanData, usePlan } from './usePlan'
import { entryTitle } from './view'

/** On a recipe's page: plan it for a day, and say when it is planned. */
export function PlanRecipeButton({ recipeId, title }: { recipeId: string; title: string }) {
  const plan = usePlan()
  const [open, setOpen] = useState(false)
  if (!plan) return null
  const planned = [...plan.entries]
    .sort(compareEntries)
    .find(
      (e) =>
        plan.world &&
        e.kind === 'cook' &&
        !plan.derived.cooked.has(e.id) &&
        !slotOver(e.date, e.slot, plan.now) &&
        resolveEntry(plan.world, e).recipe?.id === recipeId,
    )
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <CalendarDays aria-hidden />
        Plan
      </Button>
      {planned && (
        <Badge tone="brand">
          <CalendarDays aria-hidden />
          Planned {when(planned.date, planned.slot, plan.today)}
        </Badge>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        {open && (
          <DaySheet plan={plan} recipeId={recipeId} title={title} onDone={() => setOpen(false)} />
        )}
      </Sheet>
    </div>
  )
}

function DaySheet({
  plan,
  recipeId,
  title,
  onDone,
}: {
  plan: PlanData
  recipeId: string
  title: string
  onDone: () => void
}) {
  const [slot, setSlot] = useState<PlanSlot>('dinner')
  return (
    <SheetContent title="When?" description={title}>
      <Segmented<PlanSlot>
        aria-label="Meal"
        value={slot}
        onValueChange={setSlot}
        options={SLOTS.map((s) => ({ value: s, label: SLOT_NAMES[s] }))}
      />
      <List aria-label="Days">
        {daysFrom(plan.today, 7)
          .filter((d) => !slotOver(d, slot, plan.now))
          .map((d) => {
            const at = plan.derived.slots.get(slotKey(d, slot))
            const taken = at?.entries.length
              ? at.entries.map((e) => entryTitle(plan.world, e)).join(', ')
              : at?.leftoverOf
                ? 'Leftovers'
                : ''
            const Icon = taken ? Shuffle : Plus
            return (
              <li key={d}>
                <button
                  type="button"
                  className="flex min-h-[52px] w-full items-center gap-3 border-0 bg-transparent px-4 text-left text-ink hover:bg-surface-2"
                  onClick={() => {
                    onDone()
                    void planInto(d, slot, { kind: 'cook', title, recipeId }, plan.today)
                  }}
                >
                  <b className="w-12">{weekday(d)}</b>
                  <span className={taken ? 'min-w-0 flex-1 truncate text-ink-muted' : 'flex-1'}>
                    {taken || 'Free'}
                  </span>
                  <Icon aria-hidden className="size-4 text-ink-muted" />
                </button>
              </li>
            )
          })}
      </List>
    </SheetContent>
  )
}
