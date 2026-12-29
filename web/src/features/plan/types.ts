import type { PlanSlot } from '../../offline/replica'

/** What `usePlan()` returns; defined with the plan logic. */
export type PlanData = Record<string, unknown>

/** A suggestion from "Plan it for me", kept on this device until "Use plan". */
export type PlanDraft = {
  key: string
  date: string
  slot: PlanSlot
  title: string
  mealId?: string
  /** Absent for a new one from All recipes, which is saved on "Use plan". */
  recipeId?: string
  span: number
  people: number
  /** At most two short reasons ("Uses up spinach"). */
  reasons: string[]
  kept: boolean
}

/** What the plan page needs to show and act on drafts. */
export type DraftControls = {
  drafts: PlanDraft[]
  /** Opens the "Plan it for me" sheet. */
  open: () => void
  keep: (key: string) => void
  swap: (key: string) => void
  remove: (key: string) => void
  reshuffle: () => void
  use: () => void
}
