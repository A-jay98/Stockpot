import { type ReactNode, useMemo, useState } from 'react'
import { AddSheet } from './AddSheet'
import {
  type AddSheetApi,
  AddSheetContext,
  type AddSheetRequest,
  type AddSheetState,
} from './context'

const closed: AddSheetState = { open: false, target: 'list', mode: 'one' }

/** Owns the one + sheet of the app; mount once around the shell's routes. */
export function AddSheetProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AddSheetState>(closed)
  const api = useMemo<AddSheetApi>(
    () => ({
      open: ({ target = 'list', mode = 'one' }: AddSheetRequest = {}) =>
        setState({ open: true, target, mode }),
      close: () => setState((s) => ({ ...s, open: false })),
      state,
    }),
    [state],
  )
  return (
    <AddSheetContext value={api}>
      {children}
      <AddSheet
        state={state}
        onTargetChange={(target) => setState((s) => ({ ...s, target }))}
        onModeChange={(mode) => setState((s) => ({ ...s, mode }))}
        onOpenChange={(open) => setState((s) => ({ ...s, open }))}
      />
    </AddSheetContext>
  )
}
