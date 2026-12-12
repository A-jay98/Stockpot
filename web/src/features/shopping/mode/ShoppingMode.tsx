import { Check, ChevronDown, ChevronLeft, ChevronUp, Radio, ScanBarcode } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { useHideTabs } from '../../../app/shell-context'
import type { Category, ProductStat, ShoppingTrip, Store } from '../../../offline/replica'
import { Button, cn } from '../../../ui'
import { ItemAutocomplete } from '../../add'
import type { PickedItem } from '../../catalog/picked'
import { storeLook } from '../../stores/brands'
import { StoreBadge, StoreLogo } from '../../stores/StoreChip'
import type { Row } from '../items'
import { useStoreWalk } from './hooks'
import { isHere, LEARNED_AFTER, storesBought, walkingGroups } from './logic'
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
  /** Finish trip: opens the finish sheet (the trip stays open until put away). */
  onFinish: () => void
  /** Back to the List; the trip stays open. */
  onLeave: () => void
  /** Change the store of the trip. */
  onChangeStore: () => void
  /** Adds an item that isn't on the list, straight into the cart. */
  onAdd: (picked: PickedItem) => void
  /** "Sam can see you're shopping" while this trip is shared. */
  watch: string | null
  listId: string
}

/**
 * Shopping mode (architecture-ux-aplus §8): the store you're at, its items first in the order you
 * walk it, big tick targets, the cart, and Finish trip. Tabs are hidden while it shows.
 */
export function ShoppingMode({
  trip,
  rows,
  stores,
  categories,
  stats,
  renderRow,
  onFinish,
  onLeave,
  onChangeStore,
  onAdd,
  watch,
  listId,
}: Props) {
  const [showOther, setShowOther] = useState(false)
  const [scanning, setScanning] = useState(false)
  useHideTabs(true)
  const walk = useStoreWalk(trip.storeId)
  const store = stores.find((s) => s.id === trip.storeId)
  const bought = useMemo(() => storesBought(stats), [stats])
  useEffect(() => {
    document.title = `Shopping${store ? ` at ${store.name}` : ''} · Stockpot`
  }, [store])

  const open = rows.filter((r) => !r.checkedAt)
  const here = open.filter((r) => isHere(r, trip.storeId, bought))
  const other = open.filter((r) => !isHere(r, trip.storeId, bought))
  const cart = rows.filter((r) => r.checkedAt && !r.stockItemId)
  const groups = walkingGroups(here, categories, walk.order, walk.finished)
  const total = open.length + cart.length
  const pct = total ? Math.round((cart.length / total) * 100) : 0
  const learned =
    walk.finished >= LEARNED_AFTER
      ? `aisle order learned from ${walk.finished} trips`
      : 'learning the aisle order'

  const list = (rs: Row[], done = false) => (
    <ul className="m-0 list-none overflow-hidden rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
      {rs.map((r) => renderRow(r, done))}
    </ul>
  )

  return (
    <div className="flex flex-1 flex-col">
      <section
        aria-label="Shopping now"
        className="flex flex-col gap-2.5 rounded-b-[22px] bg-brand px-4 pt-3 pb-4 text-on-brand md:mx-8 md:mt-4 md:rounded-[22px]"
      >
        <div className="flex items-center gap-2.5">
          <Button
            size="icon"
            variant="ghost"
            aria-label="Back to the List"
            className="shrink-0 bg-white/15 text-on-brand hover:bg-white/25"
            onClick={onLeave}
          >
            <ChevronLeft aria-hidden />
          </Button>
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="text-[12px] font-semibold opacity-85">Shopping at</span>
            <button
              type="button"
              onClick={onChangeStore}
              aria-label={`Change store (${store?.name ?? 'any store'})`}
              className="flex min-w-0 items-center gap-1.5 border-0 bg-transparent p-0 text-left text-on-brand"
            >
              <StoreName store={store} />
              <ChevronDown aria-hidden className="size-5 shrink-0" />
            </button>
          </div>
          <Button
            size="icon"
            variant="ghost"
            aria-label="Scan to tick"
            className="shrink-0 bg-white/15 text-on-brand hover:bg-white/25"
            onClick={() => setScanning(true)}
          >
            <ScanBarcode aria-hidden />
          </Button>
        </div>
        <div
          className="h-1.5 overflow-hidden rounded-full bg-white/25"
          role="progressbar"
          aria-label="In cart"
          aria-valuemin={0}
          aria-valuemax={total}
          aria-valuenow={cart.length}
        >
          <i
            className="block h-full rounded-full bg-on-brand transition-[width]"
            style={{ width: `${pct}%` }}
          />
        </div>
        <p className="m-0 text-[13px] font-medium opacity-90">
          {cart.length} of {total} in cart · {learned}
        </p>
        {watch && (
          <p className="m-0 flex items-center gap-1.5 text-[13px] font-medium opacity-90">
            <Radio aria-hidden className="size-4" />
            {watch}
          </p>
        )}
      </section>

      <div className="flex flex-col gap-4 px-4 pt-3 pb-[calc(96px+env(safe-area-inset-bottom))] md:px-8 md:pb-8">
        <ItemAutocomplete
          placeholder="Not on the list? Add or scan"
          label="Add while shopping"
          onPick={onAdd}
          onSubmitText={onAdd}
          actions={
            <Button
              variant="ghost"
              size="icon"
              aria-label="Scan an unlisted item"
              onClick={() => setScanning(true)}
            >
              <ScanBarcode />
            </Button>
          }
        />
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
        {cart.length > 0 && (
          <section aria-label="In cart" className="flex flex-col gap-1.5">
            <h3 className="t-label m-0 flex items-center gap-1.5 px-0.5 tracking-wide text-ink-muted uppercase">
              <Check aria-hidden className="size-4" />
              In cart · {cart.length}
            </h3>
            {list(cart, true)}
          </section>
        )}
      </div>

      <footer
        className={cn(
          'fixed inset-x-0 bottom-0 z-30 flex gap-2.5 border-t border-border bg-surface px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]',
          'md:sticky md:mx-8 md:mb-6 md:rounded-lg md:border md:shadow-card',
        )}
      >
        <Button variant="ghost" size="lg" onClick={() => setScanning(true)}>
          <ScanBarcode aria-hidden />
          Scan
        </Button>
        <Button size="lg" className="flex-1" onClick={onFinish}>
          Finish trip
        </Button>
      </footer>
      <ScanToTick
        open={scanning}
        onOpenChange={setScanning}
        trip={trip}
        rows={rows}
        listId={listId}
      />
    </div>
  )
}

function StoreName({ store }: { store?: Store }) {
  if (!store) return <b className="truncate font-display text-[24px] leading-tight">Any store</b>
  const look = storeLook(store)
  return (
    <span className="flex min-w-0 items-center gap-2">
      {look.logo ? (
        <span className="inline-flex shrink-0 items-center rounded-[6px] bg-white px-1.5 py-1">
          <StoreLogo store={store} height={17} max={24} />
        </span>
      ) : (
        <StoreBadge store={store} size={24} ringed />
      )}
      <b className="truncate font-display text-[24px] leading-tight">{store.name}</b>
    </span>
  )
}
