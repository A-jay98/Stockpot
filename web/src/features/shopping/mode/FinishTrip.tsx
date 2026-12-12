import { useLiveQuery } from 'dexie-react-hooks'
import { ChevronDown, ChevronUp, Loader2, Receipt } from 'lucide-react'
import { useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { RECEIPT_MAX_SIDE } from '../../../lib/photos'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import type { Location, Product, ShoppingTrip } from '../../../offline/replica'
import { Button, cn, Sheet, SheetContent } from '../../../ui'
import { useCaptureLines } from '../../capture/hooks'
import { useNoExpiry } from '../../inventory/foodRules'
import { homeLocation, usePlaceContext } from '../../inventory/place'
import { PhotoPicker } from '../../photos/PhotoPicker'
import type { Row } from '../items'
import { type PutAwayChoice, putAwayRows } from '../putAway'
import { groupBySpot } from './finish'
import { ReceiptReview } from './ReceiptReview'
import { SpotChip, SpotIcon } from './Spot'
import '../../capture/commands'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  trip: ShoppingTrip
  /** Ticked in the trip, not put away yet. */
  cart: Row[]
  /** Items left unticked: they stay on the List. */
  left: number
  products: Product[]
  locations: Location[]
  /** After everything is put away: how many went in. */
  onDone: (count: number, receipt: boolean) => void
}

type Step = { kind: 'cart' } | { kind: 'snap' } | { kind: 'receipt'; id: string }

/**
 * Finish trip (architecture-ux-aplus §8): the cart grouped by where each item goes, one tap to put
 * it all away; or snap the receipt and review it against the cart, which never adds twice.
 */
export function FinishTrip({
  open,
  onOpenChange,
  trip,
  cart,
  left,
  products,
  locations,
  onDone,
}: Props) {
  const [step, setStep] = useState<Step>({ kind: 'cart' })
  const [spots, setSpots] = useState<Record<string, string>>({})
  const [expanded, setExpanded] = useState<string | null>(null)
  const [refs, setRefs] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const places = usePlaceContext()
  const keepers = useNoExpiry(cart.map((r) => r.product))

  const spotOf = (r: Row) =>
    spots[r.id] ?? (places ? homeLocation(r.product, places) : locations[0])?.id ?? ''
  const choose = (r: Row): PutAwayChoice => {
    const keeps = !r.expiresOn && !!r.product && !!keepers?.has(r.product.id)
    return {
      locationId: spotOf(r),
      expiresOn: r.expiresOn ?? '',
      noExpiry: keeps,
      expiresAfterAll: false,
    }
  }
  const groups = groupBySpot(cart, spotOf, locations)
  const finishTrip = () => {
    if (!trip.finishedAt) void dispatch('shopping.trip.finish', { id: trip.id })
  }

  const close = (o: boolean) => {
    onOpenChange(o)
    if (!o) {
      setStep({ kind: 'cart' })
      setExpanded(null)
      setRefs([])
    }
  }

  // The trip ends last: once it does, shopping mode (and this sheet) goes away.
  const done = (n: number, receipt: boolean) => {
    setBusy(false)
    close(false)
    onDone(n, receipt)
    finishTrip()
  }
  const putAway = async (rows: Row[]) => {
    setBusy(true)
    await putAwayRows(rows, choose, products, trip.storeId)
    done(rows.length, false)
  }
  // A receipt already snapped for this trip (the sheet was closed while it was read).
  const snapped = useLiveQuery(
    () =>
      db.capture
        .filter((c) => c.tripId === trip.id && c.status !== 'committed' && c.status !== 'cancelled')
        .first(),
    [trip.id],
  )

  const read = async () => {
    const id = uuidv7()
    await dispatch('capture.create', {
      id,
      kind: 'receipt',
      blobRefs: refs,
      tripId: trip.id,
      ...(trip.storeId ? { storeId: trip.storeId } : {}),
    })
    setRefs([])
    setStep({ kind: 'receipt', id })
  }

  let title = `${cart.length} in your cart`
  if (step.kind === 'snap') title = 'Snap the receipt'
  if (step.kind === 'receipt') title = 'Receipt'

  return (
    <Sheet open={open} onOpenChange={close}>
      <SheetContent
        title={title}
        description={
          step.kind === 'cart'
            ? 'Each goes to its usual spot. Tap a place to change it.'
            : step.kind === 'snap'
              ? 'Flat, in good light. A long one? Up to 3 photos, top to bottom.'
              : undefined
        }
        footer={
          step.kind === 'cart' ? (
            <Button
              block
              disabled={busy || cart.length === 0 || !places || !keepers}
              onClick={() => void putAway(cart)}
            >
              Put away {cart.length}
            </Button>
          ) : step.kind === 'snap' ? (
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setStep({ kind: 'cart' })}>
                Back
              </Button>
              <Button className="flex-1" disabled={refs.length === 0} onClick={() => void read()}>
                Read receipt{refs.length > 1 ? ` (${refs.length} photos)` : ''}
              </Button>
            </div>
          ) : undefined
        }
      >
        {step.kind === 'cart' && (
          <div className="flex flex-col gap-3">
            <ul className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Where it goes">
              {groups.map((g) => {
                const isOpen = expanded === g.location.id
                return (
                  <li key={g.location.id} className="rounded-lg bg-surface shadow-card">
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      onClick={() => setExpanded(isOpen ? null : g.location.id)}
                      className="flex w-full items-center gap-3 border-0 bg-transparent p-3 text-left text-ink"
                    >
                      <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-surface-2 [&_svg]:size-5">
                        <SpotIcon kind={g.location.kind} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <b>{g.location.name}</b>
                        <span className="truncate text-[13px] text-ink-muted">
                          {g.rows.map((r) => r.title).join(', ')}
                        </span>
                      </span>
                      <span className="rounded-full bg-surface-2 px-2.5 py-0.5 text-[13px] font-bold">
                        {g.rows.length}
                      </span>
                      {isOpen ? (
                        <ChevronUp aria-hidden className="size-4 shrink-0 text-ink-muted" />
                      ) : (
                        <ChevronDown aria-hidden className="size-4 shrink-0 text-ink-muted" />
                      )}
                    </button>
                    {isOpen && (
                      <ul className="m-0 flex list-none flex-col border-t border-border p-0">
                        {g.rows.map((r) => (
                          <li key={r.id} className="flex items-center gap-2 px-3 py-2">
                            <span className="min-w-0 flex-1 truncate text-[14px]">{r.title}</span>
                            <SpotChip
                              location={locations.find((l) => l.id === spotOf(r))}
                              locations={locations}
                              what={r.title}
                              onChange={(id) => setSpots({ ...spots, [r.id]: id })}
                            />
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                )
              })}
            </ul>
            <div className="flex items-center gap-3 rounded-lg border border-border border-dashed p-3">
              <Receipt aria-hidden className="size-6 shrink-0 text-ink-muted" />
              <span className="flex min-w-0 flex-1 flex-col text-[14px]">
                <b>{snapped ? 'Receipt snapped' : 'Snap the receipt'}</b>
                <span className="text-ink-muted">
                  Adds prices and fixes amounts. Matches what you ticked, never adds twice.
                </span>
              </span>
              {snapped ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setStep({ kind: 'receipt', id: snapped.id })}
                >
                  Review
                </Button>
              ) : (
                <Button size="sm" variant="secondary" onClick={() => setStep({ kind: 'snap' })}>
                  Snap
                </Button>
              )}
            </div>
            {left > 0 && (
              <p className="t-body-sm m-0 text-ink-muted">
                {left} {left === 1 ? 'stays' : 'stay'} on the List for next time.
              </p>
            )}
          </div>
        )}
        {step.kind === 'snap' && (
          <div className="flex flex-col gap-3">
            {refs.length > 0 && (
              <p className="t-body-sm m-0 text-ink-muted" role="status">
                {refs.length} {refs.length === 1 ? 'photo' : 'photos'} ready.
              </p>
            )}
            <PhotoPicker
              onPicked={(more) =>
                setRefs([...refs, ...more.filter((r) => !refs.includes(r))].slice(0, 3))
              }
              maxSide={RECEIPT_MAX_SIDE}
              disabled={refs.length >= 3}
              cameraLabel={refs.length ? 'Photo the next part' : 'Take photo'}
              libraryLabel="Choose photos"
              className="flex-wrap"
            />
          </div>
        )}
        {step.kind === 'receipt' && (
          <TripReceipt
            id={step.id}
            cart={cart}
            products={products}
            locations={locations}
            choose={choose}
            busy={busy}
            onPutAwayNow={() => void putAway(cart)}
            onDone={(n) => done(n, true)}
          />
        )}
      </SheetContent>
    </Sheet>
  )
}

/** The receipt of a trip: read live, then the review list. */
function TripReceipt({
  id,
  cart,
  products,
  locations,
  choose,
  busy,
  onPutAwayNow,
  onDone,
}: {
  id: string
  cart: Row[]
  products: Product[]
  locations: Location[]
  choose: (r: Row) => PutAwayChoice
  busy: boolean
  onPutAwayNow: () => void
  onDone: (n: number) => void
}) {
  const capture = useLiveQuery(() => db.capture.get(id), [id])
  const lines = useCaptureLines(id)
  // Committed: the review is putting it away right now (and the sheet closes).
  if (!capture || capture.status === 'committed' || capture.status === 'cancelled') return null
  if (capture.status === 'review')
    return (
      <ReceiptReview
        capture={capture}
        lines={lines}
        cart={cart}
        products={products}
        locations={locations}
        choose={choose}
        onDone={onDone}
      />
    )
  const stuck = capture.status === 'needs_input' || capture.status === 'failed'
  return (
    <div className="flex flex-col gap-3">
      <div
        role={stuck ? 'alert' : 'status'}
        className={cn(
          'flex items-center gap-3 rounded-lg p-4',
          stuck ? 'bg-soon-bg' : 'bg-surface shadow-card',
        )}
      >
        {!stuck && <Loader2 aria-hidden className="size-5 shrink-0 animate-spin text-brand" />}
        <span className="flex min-w-0 flex-col text-[14px]">
          <b>{stuck ? "This receipt couldn't be read." : 'Reading the receipt…'}</b>
          <span className="text-ink-muted">
            {stuck
              ? (capture.error?.detail ?? 'Put the cart away; amounts stay as ticked.')
              : 'You can put everything away now. The receipt fixes amounts when it is read, and never adds anything twice.'}
          </span>
        </span>
      </div>
      {cart.length > 0 && (
        <Button
          block
          variant={stuck ? 'primary' : 'secondary'}
          disabled={busy}
          onClick={onPutAwayNow}
        >
          Put away {cart.length} now
        </Button>
      )}
    </div>
  )
}
