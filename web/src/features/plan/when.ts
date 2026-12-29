import type { PlanEntry } from '../../offline/replica'
import { addDays } from '../inventory/dates'

const WEEKDAY = new Intl.DateTimeFormat('en-CA', { weekday: 'short', timeZone: 'UTC' })

/** "Thu" for a `YYYY-MM-DD`. */
export const weekday = (date: string) => WEEKDAY.format(new Date(`${date}T00:00:00Z`))

/** "tonight", "tomorrow", "Thu"; other meals say which: "Thu lunch". */
export function whenLabel(e: Pick<PlanEntry, 'date' | 'slot'>, today: string): string {
  const dinner = e.slot === 'dinner'
  if (e.date === today && dinner) return 'tonight'
  const day =
    e.date === today ? 'today' : e.date === addDays(today, 1) ? 'tomorrow' : weekday(e.date)
  return dinner ? day : `${day} ${e.slot}`
}
