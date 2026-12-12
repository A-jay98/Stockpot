import { ShoppingCart } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Store } from '../../../offline/replica'
import { Button, cn, Sheet, SheetContent } from '../../../ui'
import { StoreChip } from '../../stores/StoreChip'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Stores in picker order (recent trips, then where things are bought). */
  stores: Store[]
  /** Preselected: where the user last shopped. */
  initial: string | null
  onStart: (storeId: string | null) => void
  /** The button: "Start shopping", or "Shop here" when switching the store of a trip. */
  action?: string
}

/** "Start shopping": pick the store you're at; the list then puts its items first. */
export function StorePicker({
  open,
  onOpenChange,
  stores,
  initial,
  onStart,
  action = 'Start shopping',
}: Props) {
  const [picked, setPicked] = useState<string | null>(initial)
  useEffect(() => {
    if (open) setPicked(initial)
  }, [open, initial])
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        title="Where are you shopping?"
        description="Items for this store come first, in the order you walk it."
        footer={
          <Button block onClick={() => onStart(picked)}>
            <ShoppingCart aria-hidden />
            {action}
          </Button>
        }
      >
        <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0" aria-label="Store">
          {stores.map((s) => (
            <StoreChip
              key={s.id}
              store={s}
              pressed={picked === s.id}
              onClick={() => setPicked(s.id)}
            />
          ))}
          <button
            type="button"
            aria-pressed={picked === null}
            onClick={() => setPicked(null)}
            className={cn(
              'rounded-full border border-border bg-surface px-3 py-1.5 text-[13px] font-semibold text-ink-muted',
              picked === null && 'border-brand bg-brand-soft text-brand',
            )}
          >
            Any store
          </button>
        </fieldset>
      </SheetContent>
    </Sheet>
  )
}
