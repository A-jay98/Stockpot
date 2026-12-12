import { Check, Plus, SlidersHorizontal } from 'lucide-react'
import { useState } from 'react'
import { dispatch } from '../../../offline/outbox'
import type { Capture, CaptureLine, Location, Product } from '../../../offline/replica'
import { Button, cn } from '../../../ui'
import { FoodIcon } from '../../../ui/food-icons'
import { foodIconFor, useIconLookup } from '../../catalog/icons'
import { homeLocation, usePlaceContext } from '../../inventory/place'
import type { Row } from '../items'
import { type PutAwayChoice, putAwayRows } from '../putAway'
import { money } from './finish'
import { type ReviewLine, reviewLines } from './receipt'
import { SpotChip } from './Spot'

type Props = {
  capture: Capture
  lines: CaptureLine[]
  /** The trip's cart: ticked, not put away yet. */
  cart: Row[]
  products: Product[]
  locations: Location[]
  choose: (r: Row) => PutAwayChoice
  onDone: (count: number) => void
}

const chip =
  'inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[12px] font-semibold'

/**
 * Receipt review for a trip (architecture-ux-aplus §8): each line matched to what was ticked (an
 * amount the receipt fixes says "was …"), extras not on the list (Skip/Keep), a spot per line and
 * the total; then everything is put away in one go. Matched lines update the ticked items on the
 * server (capture.commit reconciles), so nothing is added twice.
 */
export function ReceiptReview({
  capture,
  lines,
  cart,
  products,
  locations,
  choose,
  onDone,
}: Props) {
  const icons = useIconLookup()
  const places = usePlaceContext()
  const [busy, setBusy] = useState(false)
  const productById = new Map(products.map((p) => [p.id, p]))
  const review = reviewLines(lines, cart, productById)
  const kept = review.lines.filter((l) => l.keep)
  const total = kept.reduce((a, l) => a + (l.line.priceCents ?? 0), 0)
  const count = kept.length + review.notOnReceipt.length
  const spot = (l: ReviewLine) =>
    locations.find((x) => x.id === l.line.locationId) ??
    (places ? homeLocation(l.product, places) : undefined)

  const putAll = async () => {
    setBusy(true)
    if (kept.length) {
      await dispatch('capture.commit', { id: capture.id, lines: kept.map((l) => l.line.id) })
      // The ticked items the receipt put away leave the list, as a manual put-away does.
      for (const l of kept) if (l.row) await dispatch('shopping.item.delete', { id: l.row.id })
    }
    // Ticked but not on the receipt: put away as ticked.
    await putAwayRows(review.notOnReceipt, choose, products, capture.storeId)
    setBusy(false)
    onDone(count)
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="t-body-sm m-0 text-ink-muted">
        Matched to what you ticked. Fix anything here, then put it all away in one go.
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={cn(chip, 'bg-fresh-bg text-fresh')}>
          <Check aria-hidden className="size-3.5" />
          {review.matched} matched
        </span>
        <span className={cn(chip, 'bg-brand-soft text-brand')}>
          <SlidersHorizontal aria-hidden className="size-3.5" />
          {review.fixed} amounts fixed
        </span>
        <span className={cn(chip, 'bg-soon-bg text-soon')}>
          <Plus aria-hidden className="size-3.5" />
          {review.extras} not on list
        </span>
        <span className={cn(chip, 'ml-auto bg-surface-2 text-ink')}>
          <span className="sr-only">Total </span>
          {money(total)}
        </span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Receipt lines">
        {review.lines.map((l) => {
          const name = l.product?.name ?? l.line.name ?? l.line.raw
          return (
            <li
              key={l.line.id}
              className={cn(
                'flex items-start gap-3 rounded-lg bg-surface p-3 shadow-card',
                !l.keep && 'opacity-60',
              )}
            >
              <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-surface-2">
                <FoodIcon
                  k={foodIconFor(
                    {
                      icon: l.product?.icon,
                      ingredientId: l.product?.ingredientId ?? l.line.ingredientId,
                      categoryId: l.product?.categoryId,
                    },
                    icons,
                  )}
                  size={22}
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate font-bold">
                  {name} <span className="font-medium text-ink-muted">{l.amount}</span>
                </span>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span
                    className={cn(
                      chip,
                      l.kind === 'fixed'
                        ? 'bg-brand-soft text-brand'
                        : l.kind === 'matched'
                          ? 'bg-fresh-bg text-fresh'
                          : 'bg-soon-bg text-soon',
                    )}
                  >
                    {l.tag}
                  </span>
                  <span className="truncate font-mono text-[11px] text-ink-muted">
                    {l.line.raw}
                  </span>
                </span>
              </span>
              <span className="flex shrink-0 flex-col items-end gap-1">
                {l.line.priceCents != null && (
                  <span className="text-[14px] font-semibold">{money(l.line.priceCents)}</span>
                )}
                {l.kind === 'extra' && (
                  <button
                    type="button"
                    aria-label={`${l.keep ? 'Skip' : 'Keep'} ${name}`}
                    onClick={() =>
                      void dispatch('capture.line.update', {
                        id: l.line.id,
                        state: l.keep ? 'skipped' : 'proposed',
                      })
                    }
                    className={cn(chip, 'border-0 bg-soon-bg text-soon')}
                  >
                    {l.keep ? 'Skip' : 'Keep'}
                  </button>
                )}
                {l.keep && (
                  <SpotChip
                    location={spot(l)}
                    locations={locations}
                    what={name}
                    onChange={(id) =>
                      void dispatch('capture.line.update', { id: l.line.id, locationId: id })
                    }
                  />
                )}
              </span>
            </li>
          )
        })}
      </ul>
      {review.notOnReceipt.length > 0 && (
        <p className="t-body-sm m-0 text-ink-muted">
          Not on the receipt, put away as ticked:{' '}
          {review.notOnReceipt.map((r) => r.title).join(', ')}.
        </p>
      )}
      <Button block disabled={busy || count === 0} onClick={() => void putAll()}>
        Put away all {count}
      </Button>
    </div>
  )
}
