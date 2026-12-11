import { ItemAutocomplete } from '../add/ItemAutocomplete'
import type { PickedItem } from './picked'

export type { PickedItem } from './picked'

type Props = {
  context: 'shopping' | 'inventory'
  onPick: (item: PickedItem) => void
  autoFocus?: boolean
}

/**
 * The shared add field ({@link ItemAutocomplete}) for flows where a picked suggestion and typed
 * text are handled the same way: both arrive in `onPick` (typed text has no `productId`).
 */
export function ProductPicker({ onPick, autoFocus }: Props) {
  return <ItemAutocomplete onPick={onPick} onSubmitText={onPick} autoFocus={autoFocus} />
}
