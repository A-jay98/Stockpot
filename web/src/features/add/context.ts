import { createContext, useContext } from 'react'

/** Where an add goes: the shopping List or the Kitchen (stock). */
export type AddTarget = 'list' | 'kitchen'
export const targetName: Record<AddTarget, string> = { list: 'List', kitchen: 'Kitchen' }
/** One item with autocomplete (default), or a pasted list reviewed before adding. */
export type AddMode = 'one' | 'paste'

export type AddSheetRequest = {
  /** Defaults to the List. The + button passes the current tab's target. */
  target?: AddTarget
  mode?: AddMode
}

export type AddSheetState = { open: boolean; target: AddTarget; mode: AddMode }

/** What the List page is showing: adds to the List go to this list and filtered store. */
export type ListView = { listId?: string; storeId?: string | null }

export type AddSheetApi = {
  open: (req?: AddSheetRequest) => void
  close: () => void
  state: AddSheetState
  /** The List page says what it shows while it is on screen (null when it leaves). */
  setListView: (view: ListView | null) => void
}

export const AddSheetContext = createContext<AddSheetApi | null>(null)

/** Opens the shared + sheet from anywhere inside the app shell. */
export function useAddSheet(): AddSheetApi {
  const api = useContext(AddSheetContext)
  if (!api) throw new Error('useAddSheet needs an <AddSheetProvider> (the app shell has one)')
  return api
}
