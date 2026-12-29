import { useLiveQuery } from 'dexie-react-hooks'
import { ChevronRight, Snowflake } from 'lucide-react'
import { Link } from 'react-router'
import { db } from '../../../offline/db'
import { addDays, today } from '../../inventory/dates'
import { useMealPlanning } from '../flag'
import { cookedEntries } from '../logic/derive'
import { thawItems, thawText } from '../logic/thaw'
import { loadWorld, usePlanClock } from '../usePlan'

/** The line for tomorrow's meals, or undefined when nothing has to come out of the freezer. */
export function useThawText(): string | undefined {
  const on = useMealPlanning()
  const now = usePlanClock()
  return useLiveQuery(async () => {
    if (!on) return undefined
    const tomorrow = addDays(today(now), 1)
    // Most days nothing is planned: don't load the Kitchen for that.
    if (!(await db.plan_entry.filter((e) => e.date === tomorrow).count())) return undefined
    const w = await loadWorld()
    const cooked = cookedEntries(w.sessions)
    const names = w.entries
      .filter((e) => e.date === tomorrow)
      .flatMap((e) => thawItems(w, e, cooked.has(e.id)))
    return names.length ? thawText([...new Set(names)]) : undefined
  }, [on, now])
}

/** Row content for the List's summary line; nothing when there is nothing to thaw. */
export function ThawLine() {
  const text = useThawText()
  if (!text) return null
  return (
    <Link
      to="/cook/plan"
      className="flex min-w-0 flex-1 items-center gap-1.5 font-semibold text-ink no-underline"
    >
      <Snowflake aria-hidden className="size-4 shrink-0 text-brand" />
      <span className="min-w-0 flex-1">{text}</span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-muted" />
    </Link>
  )
}
