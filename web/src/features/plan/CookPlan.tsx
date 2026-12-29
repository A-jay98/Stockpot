import type { ReactNode } from 'react'
import { planInto } from './actions'
import { MissedCard } from './MissedCard'
import { usePlanSheets } from './sheets'
import { hasTonight, TonightCard } from './TonightCard'
import { usePlan } from './usePlan'
import { WeekStrip } from './WeekStrip'

/**
 * The plan's part of Cook: the week, then the missed question or tonight. `suggestion` is today's
 * pick, shown when there is no dinner planned tonight.
 */
export function CookPlan({
  suggestion,
}: {
  suggestion: (planTonight: (recipeId: string, title: string) => void) => ReactNode
}) {
  const plan = usePlan()
  const { openMeal, sheets } = usePlanSheets(plan)
  if (!plan) return null
  return (
    <>
      <WeekStrip plan={plan} />
      {plan.missed.length > 0 ? (
        <MissedCard plan={plan} />
      ) : hasTonight(plan) ? (
        <TonightCard plan={plan} onMeal={openMeal} />
      ) : (
        suggestion((recipeId, title) => {
          void planInto(plan.today, 'dinner', { kind: 'cook', title, recipeId }, plan.today)
        })
      )}
      {sheets}
    </>
  )
}
