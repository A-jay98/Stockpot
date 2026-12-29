import type { PlanSlot } from '../../offline/replica'
import type { PlanWorld } from './logic/world'

export type { PlanData } from './usePlan'

/** A suggestion from "Plan it for me", kept on this device until "Use plan". */
export type PlanDraft = {
  key: string
  date: string
  slot: PlanSlot
  title: string
  mealId?: string
  /** Absent for a new one from All recipes, which is saved on "Use plan". */
  recipeId?: string
  /** The new one's photo: it has no recipe here yet. */
  coverBlob?: string
  span: number
  people: number
  /** At most two short reasons ("Uses up spinach"). */
  reasons: string[]
  kept: boolean
}

/** What the plan page needs to show and act on drafts. */
export type DraftControls = {
  drafts: PlanDraft[]
  /** The Kitchen the drafts were made from: with nothing planned the plan has none. */
  world?: PlanWorld
  /** Opens the "Plan it for me" sheet. */
  open: () => void
  keep: (key: string) => void
  swap: (key: string) => void
  remove: (key: string) => void
  reshuffle: () => void
  use: () => void
}
