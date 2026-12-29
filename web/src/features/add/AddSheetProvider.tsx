import { type ReactNode, useMemo, useState } from 'react'
import { AddSheet } from './AddSheet'
import {
  type AddSheetApi,
  AddSheetContext,
  type AddSheetRequest,
  type AddSheetState,
  type ListView,
} from './context'

const closed: AddSheetState = { open: false, target: 'list', mode: 'one' }

/** Owns the one + sheet of the app; mount once around the shell's routes. */
export function AddSheetProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AddSheetState>(closed)
  const [listView, setListView] = useState<ListView | null>(null)
  const api = useMemo<AddSheetApi>(
    () => ({
      open: ({ target = 'list', mode = 'one' }: AddSheetRequest = {}) =>
        setState({ open: true, target, mode }),
      close: () => setState((s) => ({ ...s, open: false })),
      state,
      setListView,
    }),
    [state],
  )
  return (
    <AddSheetContext value={api}>
      {children}
      <AddSheet
        state={state}
        listView={listView}
        onTargetChange={(target) => setState((s) => ({ ...s, target }))}
        onModeChange={(mode) => setState((s) => ({ ...s, mode }))}
        onOpenChange={(open) => setState((s) => ({ ...s, open }))}
      />
    </AddSheetContext>
  )
}
