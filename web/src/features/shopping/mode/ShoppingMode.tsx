import { Check, ChevronDown, ChevronUp, ScanBarcode } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { dispatch } from '../../../offline/outbox'
import type { Category, ProductStat, ShoppingTrip, Store } from '../../../offline/replica'
import { Button, cn } from '../../../ui'
import { storeLook } from '../../stores/brands'
import { StoreBadge, StoreLogo } from '../../stores/StoreChip'
import type { Row } from '../items'
import { useStoreWalk } from './hooks'
import { isHere, storesBought, walkingGroups } from './logic'
import { ScanToTick } from './ScanToTick'

type Props = {
  trip: ShoppingTrip
  /** Every item of the list (open and in the cart). */
  rows: Row[]
  stores: Store[]
  categories: Category[]
  stats: ProductStat[]
  /** The list page's row, so swipes, badges and amounts stay the same in the store. */
  renderRow: (r: Row, done: boolean) => ReactNode
  /** Finish: the cart goes to put-away. */
  onFinish: () => void
  /** Adds a scanned item that isn't on the list. */
  listId: string
}

/**
 * Shopping mode (architecture-m3 §8): the store you're at, its items first in the order you walk
 * it, the rest folded, the cart, and scan to tick off.
 */
export function ShoppingMode({
  trip,
  rows,
  stores,
  categories,
  stats,
  renderRow,
  onFinish,
  listId,
}: Props) {
  const [showOther, setShowOther] = useState(false)
  const [scanning, setScanning] = useState(false)
  const walk = useStoreWalk(trip.storeId)
  const store = stores.find((s) => s.id === trip.storeId)
  const bought = useMemo(() => storesBought(stats), [stats])

  const open = rows.filter((r) => !r.checkedAt)
  const here = open.filter((r) => isHere(r, trip.storeId, bought))
  const other = open.filter((r) => !isHere(r, trip.storeId, bought))
  const cart = rows.filter((r) => r.checkedAt && !r.stockItemId)
  const groups = walkingGroups(here, categories, walk.order, walk.finished)

  const switchStore = (id: string) =>
    id !== trip.storeId && void dispatch('shopping.trip.set_store', { id: trip.id, storeId: id })

  const list = (rs: Row[], done = false) => (
    <ul className="m-0 list-none overflow-hidden rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
      {rs.map((r) => renderRow(r, done))}
    </ul>
  )

  return (
    <>
      <section
        aria-label="Shopping now"
        className="flex flex-col gap-2.5 rounded-lg bg-brand p-3.5 text-on-brand"
      >
        <div className="flex items-center justify-between gap-3">
          <span className="flex min-w-0 flex-col">
            <span className="text-[12px] font-bold tracking-wide uppercase opacity-85">
              Shopping now at
            </span>
            <StoreName store={store} />
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="bg-white/15 text-on-brand hover:bg-white/25"
            onClick={onFinish}
          >
            Finish
          </Button>
        </div>
        {stores.length > 1 && (
          <fieldset className="m-0 flex flex-wrap gap-1.5 border-0 p-0" aria-label="Switch store">
            {stores.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-pressed={s.id === trip.storeId}
                onClick={() => switchStore(s.id)}
                className={cn(
                  'rounded-full border border-white/40 bg-transparent px-3 py-1.5 text-[13px] font-semibold text-on-brand',
                  s.id === trip.storeId && 'border-on-brand bg-on-brand text-brand',
                )}
              >
                {s.name}
              </button>
            ))}
          </fieldset>
        )}
      </section>
      <Button block onClick={() => setScanning(true)}>
        <ScanBarcode aria-hidden />
        Scan to tick off
      </Button>
      {here.length === 0 && cart.length === 0 && (
        <p className="t-body-sm m-0 text-ink-muted">
          {other.length
            ? `Nothing on the list is usually at ${store?.name ?? 'this store'}.`
            : 'Nothing left on the list.'}
        </p>
      )}
      {groups.map((g) => (
        <section key={g.key} aria-label={g.title} className="flex flex-col gap-1.5">
          <h3 className="t-label m-0 px-0.5 tracking-wide text-ink-muted uppercase">{g.title}</h3>
          {list(g.rows)}
        </section>
      ))}
      {cart.length > 0 && (
        <section aria-label="In cart" className="flex flex-col gap-1.5">
          <h3 className="t-label m-0 flex items-center gap-1.5 px-0.5 tracking-wide text-ink-muted uppercase">
            <Check aria-hidden className="size-4" />
            In cart · {cart.length}
          </h3>
          {list(cart, true)}
        </section>
      )}
      {other.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <button
            type="button"
            aria-expanded={showOther}
            onClick={() => setShowOther(!showOther)}
            className="flex items-center gap-3 rounded-lg border-0 bg-brand-soft p-3 text-left text-ink"
          >
            {showOther ? (
              <ChevronUp aria-hidden className="shrink-0 text-brand" />
            ) : (
              <ChevronDown aria-hidden className="shrink-0 text-brand" />
            )}
            <span className="flex min-w-0 flex-1 flex-col text-[14px]">
              <b>
                {other.length} {other.length === 1 ? 'item' : 'items'} not usually at{' '}
                {store?.name ?? 'this store'}
              </b>
              <span className="truncate text-ink-muted">
                {other.map((r) => r.title).join(', ')}
              </span>
            </span>
          </button>
          {showOther && list(other)}
        </section>
      )}
      <ScanToTick
        open={scanning}
        onOpenChange={setScanning}
        trip={trip}
        rows={rows}
        listId={listId}
      />
    </>
  )
}

function StoreName({ store }: { store?: Store }) {
  if (!store) return <b className="font-display text-[22px] leading-tight">Any store</b>
  const look = storeLook(store)
  return (
    <span className="flex min-w-0 items-center gap-2">
      {look.logo ? (
        <span className="inline-flex shrink-0 items-center rounded-[6px] bg-white px-1.5 py-1">
          <StoreLogo store={store} height={20} />
        </span>
      ) : (
        <StoreBadge store={store} size={24} ringed />
      )}
      <b className="truncate font-display text-[22px] leading-tight">{store.name}</b>
    </span>
  )
}
