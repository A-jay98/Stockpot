import type { ReactNode } from 'react'
import type { DraftControls, PlanData } from '../types'

const nothing: DraftControls = {
  drafts: [],
  open: () => {},
  keep: () => {},
  swap: () => {},
  remove: () => {},
  reshuffle: () => {},
  use: () => {},
}

/** Stub: filled by mp-8. Until then there are never drafts. */
export function AutoPlan({
  children,
}: {
  plan: PlanData
  children: (drafts: DraftControls) => ReactNode
}) {
  return children(nothing)
}
