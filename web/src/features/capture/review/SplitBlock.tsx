import { Minus, Plus, Scissors } from 'lucide-react'
import { dispatch } from '../../../offline/outbox'
import type { CaptureLine, Location, Product } from '../../../offline/replica'
import { Button, cn, Segmented } from '../../../ui'
import { unitLabel } from '../../inventory/status'
import '../commands'
import type { PlanEntry } from '../plan'
import { keepsLabel, useShelfDays } from './shelf'

type Props = {
  line: CaptureLine
  entry?: PlanEntry
  product?: Product
  locations: Location[]
  className?: string
}

/** "About 500 g each": one part's amount. */
function eachLabel(entry: PlanEntry | undefined): string | undefined {
  const p = entry?.parts[0]
  if (!p) return undefined
  if (p.quantity) {
    const same = entry.parts.every((x) => x.quantity === p.quantity)
    const unit = unitLabel(entry.amount.unit ?? null)
    return `${same ? 'About' : 'From'} ${p.quantity}${unit ? ` ${unit}` : ''} each`
  }
  return p.portions ? `${p.portions} ${p.portions === 1 ? 'portion' : 'portions'} each` : undefined
}

/**
 * The receipt's "Split into portions" block (mockup Quick add → Receipt): a portions stepper, where
 * they go, and what that adds. Edits sync as capture.line.update.
 */
export function SplitBlock({ line, entry, product, locations, className }: Props) {
  const parts = line.split?.parts ?? 2
  const locId = line.split?.location_id ?? line.locationId ?? locations[0]?.id ?? ''
  const loc = locations.find((l) => l.id === locId)
  const src = product ?? { ingredientId: line.ingredientId, categoryId: null, shelfLife: null }
  const days = useShelfDays(src, loc?.kind)
  const set = (next: { parts?: number; locationId?: string }) =>
    void dispatch('capture.line.update', {
      id: line.id,
      split: { parts: next.parts ?? parts, locationId: next.locationId ?? (locId || null) },
    })
  const name = product?.name ?? line.name ?? line.raw
  return (
    <div
      className={cn(
        'mx-3 mb-3 ml-[50px] flex flex-col gap-2.5 rounded-md bg-brand-soft p-3',
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2.5">
        <span className="flex min-w-0 flex-col">
          <b className="inline-flex items-center gap-1.5 [&_svg]:size-4">
            <Scissors aria-hidden />
            Split into portions
          </b>
          {eachLabel(entry) && (
            <span className="text-[12.5px] text-ink-muted">{eachLabel(entry)}</span>
          )}
        </span>
        <div className="flex items-center gap-1 rounded-full bg-surface-2 p-[3px]">
          <Button
            variant="secondary"
            size="icon"
            className="size-8 bg-surface shadow-card"
            aria-label="Fewer portions"
            disabled={parts <= 2}
            onClick={() => set({ parts: parts - 1 })}
          >
            <Minus aria-hidden />
          </Button>
          <output aria-label="Portions" className="tabular min-w-10 text-center font-bold">
            {parts}
          </output>
          <Button
            variant="secondary"
            size="icon"
            className="size-8 bg-surface shadow-card"
            aria-label="More portions"
            disabled={parts >= 50}
            onClick={() => set({ parts: parts + 1 })}
          >
            <Plus aria-hidden />
          </Button>
        </div>
      </div>
      <Segmented
        aria-label="Put the portions in"
        className="bg-surface"
        value={locId}
        onValueChange={(v) => set({ locationId: v })}
        options={locations.map((l) => ({ value: l.id, label: l.name }))}
      />
      <span className="text-[12.5px] text-ink-muted">
        Adds {parts} items “{name} (portion)” to the {loc?.name ?? 'fridge'}
        {days ? `, ${keepsLabel(days)}` : ''}.
      </span>
    </div>
  )
}
