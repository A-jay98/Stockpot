import { useState } from 'react'
import type { PlanSlot } from '../../offline/replica'
import { MealSheet } from './MealSheet'
import { PickSheet } from './PickSheet'
import type { PlanData } from './types'

type Open = { meal: string } | { date: string; slot: PlanSlot }

/** The meal sheet and the Add sheet, for the screens that open them. */
export function usePlanSheets(plan: PlanData | undefined) {
  const [open, setOpen] = useState<Open>()
  const close = () => setOpen(undefined)
  return {
    openMeal: (entryId: string) => setOpen({ meal: entryId }),
    openPick: (date: string, slot: PlanSlot) => setOpen({ date, slot }),
    sheets: plan ? (
      <>
        <MealSheet
          plan={plan}
          entryId={open && 'meal' in open ? open.meal : undefined}
          onClose={close}
        />
        <PickSheet
          plan={plan}
          at={open && 'date' in open ? open : undefined}
          onAt={setOpen}
          onNewMeal={(entryId) => setOpen({ meal: entryId })}
          onClose={close}
        />
      </>
    ) : null,
  }
}
