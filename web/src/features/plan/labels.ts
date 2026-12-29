import type { PlanSlot } from '../../offline/replica'
import { daysBetween } from '../inventory/dates'

export const SLOT_NAMES: Record<PlanSlot, string> = {
  breakfast: 'Breakfast',
  lunch: 'Lunch',
  dinner: 'Dinner',
}

const weekdayFormat = new Intl.DateTimeFormat('en', { weekday: 'short', timeZone: 'UTC' })

export const weekday = (date: string) => weekdayFormat.format(new Date(`${date}T00:00:00Z`))

export const dayOfMonth = (date: string) => Number(date.slice(8))

/** "tonight", "tomorrow", "Thu", "today lunch", "Thu breakfast". */
export function when(date: string, slot: PlanSlot, today: string): string {
  const ahead = daysBetween(today, date)
  const day =
    ahead === 0
      ? 'today'
      : ahead === 1
        ? 'tomorrow'
        : ahead > 1 && ahead < 7
          ? weekday(date)
          : `${weekday(date)} ${dayOfMonth(date)}`
  if (slot !== 'dinner') return `${day} ${slot}`
  return ahead === 0 ? 'tonight' : day
}

export const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

export const andList = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`

export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
