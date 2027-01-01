import type { PlanEntry, ShoppingItem } from '../../../offline/replica'
import { firstName, initials, type Member } from '../../household/members'
import { compareEntries } from '../../plan/logic/slots'
import { weekday } from '../../plan/when'

/** What a List row says about where it came from (architecture-ux-aplus §3). */
export type OriginMeta =
  | { kind: 'person'; initials: string; text: string; me: boolean }
  | { kind: 'recipe' | 'low' | 'out'; text: string }

type Ctx = {
  meId: string | undefined
  /** This user's display name, for their own avatar. */
  meName?: string
  members: Map<string, Member>
  recipeTitles: Map<string, string>
  /** The planned entries by id, for rows from the meal plan. */
  planEntries?: Map<string, PlanEntry>
  now: Date
}

const DAY = 86_400_000
const WEEKDAY = new Intl.DateTimeFormat('en-CA', { weekday: 'short' })
const MONTH_DAY = new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric' })

const localDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** "just now", "5m", "3h", "yesterday", "Tue", "Mar 3": how long ago, short. */
export function ago(iso: string, now: Date): string {
  const at = new Date(iso)
  const mins = Math.floor((now.getTime() - at.getTime()) / 60_000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m`
  const days = Math.round((localDay(now) - localDay(at)) / DAY)
  if (days <= 0) return `${Math.floor(mins / 60)}h`
  if (days === 1) return 'yesterday'
  if (days < 7) return WEEKDAY.format(at)
  return MONTH_DAY.format(at)
}

/** The day something happened, for "ran out Tue": today, yesterday, a weekday, else a date. */
export function onDay(iso: string, now: Date): string {
  const at = new Date(iso)
  const days = Math.round((localDay(now) - localDay(at)) / DAY)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 7) return WEEKDAY.format(at)
  return MONTH_DAY.format(at)
}

/**
 * Why the item is on the list: a recipe it's for, a kitchen item that ran out or low, else who
 * added it and when. Null when nothing is known (old items with no adder).
 */
export function originMeta(item: ShoppingItem, ctx: Ctx): OriginMeta | null {
  const origin = item.origin ?? (item.recipeId ? 'recipe' : 'manual')
  if (origin === 'out') return { kind: 'out', text: `Ran out ${onDay(item.createdAt, ctx.now)}` }
  if (origin === 'low') return { kind: 'low', text: 'Low in kitchen' }
  if (origin === 'plan') {
    // Read live, so a moved meal is right at once.
    const meals = (item.planEntryIds ?? [])
      .flatMap((id) => ctx.planEntries?.get(id) ?? [])
      .sort(compareEntries)
    const [first] = meals
    if (first)
      return {
        kind: 'recipe',
        text:
          meals.length > 1
            ? `For ${meals.length} meals, from ${weekday(first.date)}`
            : `${first.title} · ${weekday(first.date)}`,
      }
  }
  if (origin === 'recipe' || item.recipeId) {
    const title = item.recipeId ? ctx.recipeTitles.get(item.recipeId) : undefined
    if (title) return { kind: 'recipe', text: `For ${title}` }
  }
  if (!item.addedBy) return null
  const me = item.addedBy === ctx.meId
  const member = ctx.members.get(item.addedBy)
  if (!me && !member) return null
  const name = me ? 'You' : firstName(member?.displayName ?? '')
  // Added through the public API: the app or key did it for them.
  const who = item.addedVia ? `${name}, with ${item.addedVia}` : name
  return {
    kind: 'person',
    initials: initials(member?.displayName ?? (me ? (ctx.meName ?? 'You') : '')),
    text: `${who} · ${ago(item.createdAt, ctx.now)}`,
    me,
  }
}
