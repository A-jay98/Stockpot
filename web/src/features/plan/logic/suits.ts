import type { PlanSlot } from '../../../offline/replica'

/** Which slots something fits, inferred (§5). It only steers suggestions. */

const words = (list: string) => new RegExp(`\\b(?:${list})(?:e?s)?\\b`, 'i')
const BREAKFAST = words(
  'breakfast|pancake|oat|oatmeal|porridge|granola|omelette|omelet|waffle|smoothie|muesli|toast',
)
const BRUNCH = words('brunch')
const NOT_A_MEAL = words('dessert|side|starter|drink|sauce|snack')

export type Suitable = { title: string; tags?: string[]; category?: string }

/** `history`: slots it was planned or cooked in before. */
export function suits(x: Suitable, slot: PlanSlot, history?: ReadonlySet<PlanSlot>): boolean {
  if (history?.has(slot)) return true
  const labels = [...(x.tags ?? []), x.category ?? ''].join(' , ')
  // "Pasta with tomato sauce" is pasta, not a sauce.
  const head = x.title.split(/\s(?:with|in)\s/i)[0] as string
  if (BRUNCH.test(`${labels} ${x.title}`)) return slot !== 'dinner'
  if (BREAKFAST.test(`${labels} ${x.title}`)) return slot === 'breakfast'
  if (NOT_A_MEAL.test(`${labels} ${head}`)) return false
  return slot !== 'breakfast'
}
