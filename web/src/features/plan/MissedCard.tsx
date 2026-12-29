import { useNavigate } from 'react-router'
import { dispatch } from '../../offline/outbox'
import type { PlanEntry } from '../../offline/replica'
import { Button } from '../../ui'
import { addDays } from '../inventory/dates'
import { moveEntry, removeEntry, say } from './actions'
import { andList } from './labels'
import { daysFrom, slotKey } from './logic/slots'
import { resolveEntry } from './logic/world'
import type { PlanData } from './types'
import { entryLines, entryTitle } from './view'

/** "Did you cook it?" about yesterday's lunch or dinner, one at a time. */
export function MissedCard({ plan }: { plan: PlanData }) {
  const navigate = useNavigate()
  const e = plan.missed[0]
  if (!e || !plan.world) return null
  const title = entryTitle(plan.world, e)
  const { recipe, meal } = resolveEntry(plan.world, e)
  const yesterday = addDays(plan.today, -1)

  const soon = entryLines(plan, e)
    .filter((l) => l.items.some((i) => i.expiresOn && i.expiresOn <= addDays(plan.today, 1)))
    .map((l) => l.name.toLowerCase())

  const cooked = () =>
    navigate(
      recipe
        ? `/recipes/${recipe.id}/cook?plan=${e.id}&on=${yesterday}`
        : `/cook/plan/${e.id}/cook?on=${yesterday}`,
    )

  return (
    <article aria-label="Missed meal" className="flex flex-col gap-2.5 rounded-lg bg-soon-bg p-3.5">
      <p className="m-0 flex flex-col">
        <b className="text-soon">
          Did you cook {title} {e.slot === 'dinner' ? 'last night' : 'for lunch yesterday'}?
        </b>
        {soon.length > 0 && (
          <span className="t-body-sm text-ink-muted">
            The {andList(soon)} {soon.length === 1 ? 'expires' : 'expire'} soon.
          </span>
        )}
      </p>
      <div className="flex flex-wrap gap-2">
        {(recipe || meal) && (
          <Button size="sm" onClick={cooked}>
            Cooked it
          </Button>
        )}
        <Button size="sm" variant="secondary" onClick={() => void cookTonight(plan, e, title)}>
          Cook it tonight
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void removeEntry(e, title, 'Skipped.')}
        >
          Skip
        </Button>
      </div>
    </article>
  )
}

/** Moves it to tonight; a cook already there goes to the next free dinner. */
async function cookTonight(plan: PlanData, e: PlanEntry, title: string) {
  const tonight = plan.derived.slots.get(slotKey(plan.today, 'dinner'))?.entries ?? []
  const there = tonight.find((x) => x.kind === 'cook' && !plan.derived.cooked.has(x.id))
  const to = { date: plan.today, slot: 'dinner' as const }
  if (!there) {
    // Beside a note, not swapped with it: the note would land in yesterday.
    if (!tonight.length) return moveEntry(e, to, title, plan.today)
    await dispatch('plan.entry.move', { id: e.id, ...to })
    say(`${title} moved to tonight.`, () =>
      dispatch('plan.entry.move', { id: e.id, date: e.date, slot: e.slot }),
    )
    return
  }
  const free = daysFrom(addDays(plan.today, 1), 13).find(
    (d) => !plan.entries.some((x) => x.date === d && x.slot === 'dinner'),
  )
  const next = free ?? addDays(plan.today, 1)
  await dispatch('plan.entry.move', { id: there.id, date: next, slot: 'dinner' })
  await dispatch('plan.entry.move', { id: e.id, ...to })
  say(`${title} moved to tonight.`, async () => {
    await dispatch('plan.entry.move', { id: e.id, date: e.date, slot: e.slot })
    await dispatch('plan.entry.move', { id: there.id, ...to })
  })
}
