import { Check, ChevronRight, CircleHelp, Plus } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { dispatch } from '../../offline/outbox'
import type { Capture, CaptureLine, Location, Product } from '../../offline/replica'
import { Badge, Button, cn, Input, Stepper, toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { canDelete } from '../capture/commands'
import { lineAmount } from '../capture/plan'
import { LineSheet } from '../capture/review/LineSheet'
import { SplitSuggestion } from '../capture/review/SplitSuggestion'
import { useLocations, useProducts, useStores } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import { homeLocation, usePlaceContext } from '../inventory/place'
import { amountLabel } from '../inventory/status'
import type { Row } from '../shopping/items'
import { SpotChip } from '../shopping/mode/Spot'
import { type PutAwayChoice, putAwayRows } from '../shopping/putAway'
import { addStore } from '../stores/addStore'
import { StoreBadge } from '../stores/StoreChip'
import { useOpenItems, useTickedStock } from './hooks'
import {
  amountText,
  boughtAt,
  boughtText,
  isOn,
  lastPicks,
  money,
  named,
  type Picks,
  type ReviewRow,
  type RowPick,
  receiptTotal,
  reviewRows,
  saveLines,
  saveText,
  weighed,
} from './logic'
import { discounts, paid } from './prices'
import { ReceiptPhotos } from './ReceiptPhotos'
import { DeleteReceipt, UndoneNote, UndoReceipt, useUndoReceipt } from './UndoReceipt'

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** Title case for a store name printed in capitals ("NO FRILLS" → "No Frills"). */
const storeName = (printed: string) =>
  printed === printed.toUpperCase()
    ? printed.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (m) => m.toUpperCase())
    : printed

function Header({ capture, lines }: { capture: Capture; lines: CaptureLine[] }) {
  const stores = useStores()
  const store = stores.find((s) => s.id === capture.storeId)
  const total = receiptTotal(capture, lines)
  const open = capture.status !== 'committed' && capture.status !== 'cancelled'
  return (
    <div className="flex items-start gap-3">
      <ReceiptPhotos refs={capture.blobRefs} />
      <div className="flex min-w-0 flex-col items-start gap-1">
        <b className="flex items-center gap-1.5">
          {store && <StoreBadge store={store} size={18} />}
          {store?.name ?? capture.storeText ?? 'Receipt'}
        </b>
        <span className="text-[13px] text-ink-muted">
          {day(boughtAt(capture))}
          {total != null && ` · ${money(total)}`}
        </span>
        {!capture.storeId && open && <StorePick capture={capture} />}
      </div>
    </div>
  )
}

/**
 * The receipt's store wasn't one of the household's: add the printed one, or pick a store, so the
 * prices and the learned lines are filed under it.
 */
function StorePick({ capture }: { capture: Capture }) {
  const stores = useStores()
  const set = (storeId: string) => void dispatch('capture.store.set', { id: capture.id, storeId })
  const add = () => {
    const name = storeName(capture.storeText?.trim() ?? '')
    if (name) set(addStore(name, stores))
  }
  return (
    <fieldset
      className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
      aria-label="Bought at"
    >
      {capture.storeText && (
        <Button size="sm" variant="secondary" onClick={add}>
          <Plus aria-hidden />
          Add store “{storeName(capture.storeText)}”
        </Button>
      )}
      {stores.slice(0, 4).map((s) => (
        <Button key={s.id} size="sm" variant="ghost" onClick={() => set(s.id)}>
          <StoreBadge store={s} size={16} />
          {s.name}
        </Button>
      ))}
    </fieldset>
  )
}

function Section({
  title,
  hint,
  action,
  children,
}: {
  title: string
  hint?: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <div className="flex items-end gap-2 px-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <h2 className="t-label m-0 text-ink-muted">{title}</h2>
          {hint && <span className="text-[13px] text-ink-muted">{hint}</span>}
        </div>
        {action}
      </div>
      <ul className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
        {children}
      </ul>
    </section>
  )
}

/** What was paid; with money off, also the printed price and how much came off. */
function Paid({ cents, off }: { cents: number; off: number }) {
  return (
    <span className="tabular flex shrink-0 flex-col items-end text-[14px] font-semibold">
      <span className="flex items-baseline gap-1.5">
        {off > 0 && (
          <s className="text-[13px] font-normal text-ink-muted">
            <span className="sr-only">Was </span>
            {money(cents + off)}
          </s>
        )}
        {money(cents)}
      </span>
      {off > 0 && <span className="text-[12.5px] text-fresh">{money(off)} off</span>}
    </span>
  )
}

/** Name, printed text and price of a row; tapping it opens the fix sheet. */
function RowHead({
  row,
  icon,
  sub,
  onOpen,
  lead,
}: {
  row: ReviewRow
  icon: string
  sub?: ReactNode
  onOpen: () => void
  lead?: ReactNode
}) {
  const nameless = row.kind !== 'other' && !named(row)
  return (
    <div className="flex items-center gap-3">
      {lead}
      <button
        type="button"
        onClick={onOpen}
        aria-label={`Fix ${row.name}`}
        className="flex min-w-0 flex-1 items-center gap-3 border-0 bg-transparent p-0 text-left text-ink"
      >
        <span
          className={cn(
            'grid size-[38px] shrink-0 place-items-center rounded-[10px] [&_svg]:size-[19px]',
            nameless ? 'bg-soon-bg text-soon' : 'bg-surface-2',
          )}
        >
          {nameless ? <CircleHelp aria-hidden /> : <FoodIcon k={icon} size={22} />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-semibold">{row.name}</span>
          <span className="truncate text-[13px] text-ink-muted">
            {nameless ? (
              <>
                Couldn't match this line. <span className="font-semibold text-brand">Name it</span>
              </>
            ) : (
              (sub ?? <span className="font-mono text-[12.5px]">{row.line.raw}</span>)
            )}
          </span>
        </span>
        {row.cents != null && <Paid cents={row.cents} off={row.off} />}
      </button>
    </div>
  )
}

/** How much of a row is for this kitchen, prefilled from the receipt, and where it goes. */
function Mine({
  row,
  pick,
  onPick,
  spot,
  locations,
}: {
  row: ReviewRow
  pick: RowPick | undefined
  onPick: (p: RowPick) => void
  spot?: Location
  locations: Location[]
}) {
  const count = pick?.count ?? row.count
  const { line, product } = row
  const amount = amountLabel({
    quantity: null,
    unit: null,
    portions: null,
    level: null,
    ...lineAmount({ ...line, count }, product ?? undefined),
  })
  return (
    <div
      className={cn(
        'mt-2 flex flex-wrap items-center gap-2',
        row.kind === 'extra' ? 'pl-[50px]' : 'pl-[34px]',
      )}
    >
      {weighed(row) ? (
        <div className="flex items-center gap-1.5 text-[14px] font-semibold">
          <Input
            aria-label={`Amount of ${row.name}`}
            inputMode="decimal"
            className="tabular h-10 w-20 text-center"
            defaultValue={pick?.qty ?? line.qty ?? ''}
            onChange={(e) => {
              const v = e.target.value.trim().replace(',', '.')
              onPick({ qty: /^\d+(\.\d+)?$/.test(v) && Number(v) > 0 ? v : undefined })
            }}
          />
          {line.unit}
        </div>
      ) : (
        <>
          <Stepper
            label={row.name}
            value={`× ${count}`}
            onMinus={() => onPick({ count: Math.max(1, count - 1) })}
            onPlus={() => onPick({ count: Math.min(100, count + 1) })}
          />
          {line.qty && <span className="text-[13px] text-ink-muted">{amount}</span>}
        </>
      )}
      <SpotChip
        location={spot}
        locations={locations}
        what={row.name}
        onChange={(id) => void dispatch('capture.line.update', { id: line.id, locationId: id })}
      />
      <SplitSuggestion line={line} />
    </div>
  )
}

export type TripCart = {
  /** Ticked in the trip, not put away yet. */
  rows: Row[]
  choose: (r: Row) => PutAwayChoice
  products: Product[]
  onDone: (count: number) => void
}

/**
 * Review of a receipt. Saving keeps its prices; what was already ticked stays as it is, List
 * matches are offered to cross off with an amount to check, and the rest stays out of the Kitchen
 * unless picked. With `trip` (Finish trip) the cart is put away as ticked in the same tap.
 */
export function ReceiptReview({
  capture,
  lines,
  trip,
  openLine,
}: {
  capture: Capture
  lines: CaptureLine[]
  trip?: TripCart
  openLine?: string
}) {
  const products = useProducts()
  const locations = useLocations()
  const places = usePlaceContext()
  const icons = useIconLookup()
  const open = useOpenItems()
  const stock = useTickedStock(lines)
  const undo = useUndoReceipt()
  const [changed, setPicks] = useState<Picks>({})
  // An undone receipt starts from what was picked before.
  const picks = useMemo(() => {
    const all = lastPicks(capture)
    for (const [id, p] of Object.entries(changed)) all[id] = { ...all[id], ...p }
    return all
  }, [capture, changed])
  const [fixing, setFixing] = useState<string | null>(openLine ?? null)
  const [busy, setBusy] = useState(false)

  // Pair with anything ticked since the receipt was read.
  const reviewing = capture.status === 'review'
  useEffect(() => {
    if (reviewing) void dispatch('capture.receipt.match', { id: capture.id })
  }, [capture.id, reviewing])

  const rows = useMemo(
    () =>
      reviewRows(lines, {
        products: new Map(products.map((p) => [p.id, p])),
        open,
        stock,
        cart: new Map(trip?.rows.map((r) => [r.id, r])),
      }),
    [lines, products, open, stock, trip?.rows],
  )
  if (capture.status === 'committed') return <SavedReceipt capture={capture} lines={lines} />

  const of = (kind: ReviewRow['kind']) => rows.filter((r) => r.kind === kind)
  const ticked = of('ticked')
  const onList = of('open')
  const extras = of('extra')
  const other = of('other')
  const kept = of('kept')
  const setPick = (r: ReviewRow, p: RowPick) =>
    setPicks((all) => ({ ...all, [r.line.id]: { ...all[r.line.id], ...p } }))
  const icon = (r: ReviewRow) =>
    foodIconFor(r.product ?? { ingredientId: r.line.ingredientId }, icons)
  const spot = (r: ReviewRow) =>
    locations.find((l) => l.id === r.line.locationId) ??
    (places ? homeLocation(r.product, places) : undefined)
  const addable = extras.filter(named)
  const allOn = addable.length > 0 && addable.every((r) => isOn(r, picks[r.line.id]))
  const cart = trip?.rows ?? []
  const unread = cart.filter((c) => !ticked.some((r) => r.line.shoppingItemId === c.id))
  const fix = lines.find((l) => l.id === fixing) ?? null

  const save = async () => {
    setBusy(true)
    // The cart goes in as ticked first; the receipt then only does what was picked.
    const ids = trip ? await putAwayRows(cart, trip.choose, trip.products, capture.storeId) : []
    const put = new Map(cart.map((r, i) => [r.id, ids[i] ?? '']))
    const saved = saveLines(rows, picks, put)
    if (saved.length) await dispatch('capture.receipt.save', { id: capture.id, lines: saved })
    setBusy(false)
    toast({
      title: 'Receipt saved',
      description: saveText(rows, picks),
      tone: 'success',
      ...(saved.length > 0 && {
        action: { label: 'Undo', onClick: () => void undo(capture.id) },
      }),
    })
    trip?.onDone(
      cart.length + saved.filter((l) => l.action === 'tick' || l.action === 'add').length,
    )
  }

  const nothing = rows.length === other.length + kept.length
  return (
    <div className="flex flex-col gap-5">
      <Header capture={capture} lines={lines} />
      {capture.summary.picks && <UndoneNote capture={capture} />}
      {ticked.length > 0 && (
        <Section
          title="Already ticked"
          hint="Only the prices are saved. Your items stay as you had them."
        >
          {ticked.map((r) => (
            <li key={r.line.id} className="px-4 py-[11px]">
              <RowHead
                row={r}
                icon={icon(r)}
                onOpen={() => setFixing(r.line.id)}
                sub={
                  r.have ? `You have ${amountText(r.have.qty, r.have.unit) || '× 1'}` : undefined
                }
                lead={<Check aria-label="Ticked" className="size-[22px] shrink-0 text-fresh" />}
              />
              {r.receipt && (
                <div className="mt-2 flex pl-[34px]">
                  <Button
                    size="sm"
                    variant={picks[r.line.id]?.useReceipt ? 'primary' : 'secondary'}
                    aria-pressed={!!picks[r.line.id]?.useReceipt}
                    aria-label={`Change ${r.name} to ${amountText(r.receipt.qty, r.receipt.unit)}`}
                    onClick={() => setPick(r, { useReceipt: !picks[r.line.id]?.useReceipt })}
                  >
                    {picks[r.line.id]?.useReceipt && <Check aria-hidden />}
                    Change to {amountText(r.receipt.qty, r.receipt.unit)}
                  </Button>
                </div>
              )}
            </li>
          ))}
        </Section>
      )}
      {onList.length > 0 && (
        <Section
          title="Cross these off your list?"
          hint="Set how many are yours. Untick to save only the price."
        >
          {onList.map((r) => {
            const on = isOn(r, picks[r.line.id])
            return (
              <li key={r.line.id} className="px-4 py-[11px]">
                <RowHead
                  row={{ ...r, name: r.item?.title ?? r.name }}
                  icon={icon(r)}
                  onOpen={() => setFixing(r.line.id)}
                  lead={
                    <button
                      type="button"
                      aria-label={`Cross off ${r.item?.title}`}
                      aria-pressed={on}
                      onClick={() => setPick(r, { on: !on })}
                      className={cn(
                        'grid size-[22px] shrink-0 place-items-center rounded-[7px] border-2 p-0 text-on-brand [&_svg]:size-3.5 [&_svg]:stroke-3',
                        on ? 'border-brand bg-brand' : 'border-border bg-surface',
                      )}
                    >
                      {on && <Check aria-hidden />}
                    </button>
                  }
                />
                {on && (
                  <Mine
                    row={r}
                    pick={picks[r.line.id]}
                    onPick={(p) => setPick(r, p)}
                    spot={spot(r)}
                    locations={locations}
                  />
                )}
              </li>
            )
          })}
        </Section>
      )}
      {extras.length > 0 && (
        <Section
          title="Not on your list"
          hint="Only the prices are saved, unless you add them."
          action={
            addable.length > 1 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  setPicks((all) => ({
                    ...all,
                    ...Object.fromEntries(
                      addable.map((r) => [r.line.id, { ...all[r.line.id], on: !allOn }]),
                    ),
                  }))
                }
              >
                {allOn ? 'Add none' : 'Add all'}
              </Button>
            )
          }
        >
          {extras.map((r) => {
            const on = isOn(r, picks[r.line.id])
            return (
              <li key={r.line.id} className="px-4 py-[11px]">
                <RowHead row={r} icon={icon(r)} onOpen={() => setFixing(r.line.id)} />
                {named(r) && (
                  <div className="mt-2 flex pl-[50px]">
                    <Button
                      size="sm"
                      variant={on ? 'primary' : 'secondary'}
                      aria-pressed={on}
                      aria-label={`Add ${r.name} to Kitchen`}
                      onClick={() => setPick(r, { on: !on })}
                    >
                      {on ? <Check aria-hidden /> : <Plus aria-hidden />}
                      Add to Kitchen
                    </Button>
                  </div>
                )}
                {on && (
                  <Mine
                    row={r}
                    pick={picks[r.line.id]}
                    onPick={(p) => setPick(r, p)}
                    spot={spot(r)}
                    locations={locations}
                  />
                )}
              </li>
            )
          })}
        </Section>
      )}
      {other.length > 0 && (
        <Section
          title="Left out"
          hint="Fees, things that aren't food, and discounts we couldn't match to an item."
        >
          {other.map((r) => (
            <li key={r.line.id} className="px-4 py-[11px] opacity-60">
              <RowHead row={r} icon={icon(r)} onOpen={() => setFixing(r.line.id)} />
            </li>
          ))}
        </Section>
      )}
      {kept.length > 0 && (
        <Section
          title="Still in your Kitchen"
          hint="Used or changed since, so undo left them. Saving again won’t add them twice."
        >
          {kept.map((r) => (
            <li key={r.line.id} className="flex items-center gap-3 px-4 py-[11px]">
              <FoodIcon k={icon(r)} size={22} />
              <span className="min-w-0 flex-1 truncate font-semibold">{r.name}</span>
              {r.cents != null && <span className="tabular text-[14px]">{money(r.cents)}</span>}
            </li>
          ))}
        </Section>
      )}
      {unread.length > 0 && (
        <p className="t-body-sm m-0 text-ink-muted">
          Not on the receipt, put away as ticked: {unread.map((r) => r.title).join(', ')}.
        </p>
      )}
      {capture.error?.detail && (
        <Badge tone="soon" className="self-start whitespace-normal">
          {capture.error.detail}
        </Badge>
      )}
      {capture.status !== 'cancelled' && (
        <div
          className={cn(
            'flex flex-col gap-1.5',
            !trip &&
              'sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 -mx-4 border-t border-border bg-bg px-4 py-3 md:bottom-0 md:-mx-8 md:px-8',
          )}
        >
          <span className="text-center text-[13px] text-ink-muted" role="status">
            {saveText(rows, picks)}
          </span>
          <Button
            block
            disabled={busy || (nothing && cart.length === 0)}
            onClick={() => void save()}
          >
            {cart.length > 0 ? `Put away ${cart.length} and save receipt` : 'Save receipt'}
          </Button>
        </div>
      )}
      {!trip && <DeleteReceipt id={capture.id} />}
      <LineSheet
        line={fix}
        product={products.find((p) => p.id === fix?.productId)}
        locations={locations}
        onClose={() => setFixing(null)}
      />
    </div>
  )
}

/** A saved receipt: its photos, every line and price, and what saving it changed. */
function SavedReceipt({ capture, lines }: { capture: Capture; lines: CaptureLine[] }) {
  const products = useProducts()
  const icons = useIconLookup()
  const byId = new Map(products.map((p) => [p.id, p]))
  const { off, folded } = discounts(lines)
  const added = lines.filter((l) => l.state === 'added').length
  const kept = capture.summary.kept?.length
  return (
    <div className="flex flex-col gap-4">
      <Header capture={capture} lines={lines} />
      <div className="flex items-center gap-3 rounded-lg bg-brand-soft px-3.5 py-3">
        <span className="flex-1 text-[14px]">
          <b className="block">{capture.undoneAt ? 'Undone' : 'Receipt saved'}</b>
          {capture.undoneAt
            ? `The prices are kept.${kept ? ` ${kept} left as they are: used or changed since.` : ''}`
            : added
              ? `${added} ${added === 1 ? 'line' : 'lines'} updated your Kitchen.`
              : 'Prices only. Your List and Kitchen weren’t changed.'}
          {!!capture.summary.gone?.length &&
            ` ${capture.summary.gone.length} not added: the product was deleted.`}
        </span>
        {!capture.undoneAt && <UndoReceipt id={capture.id} />}
      </div>
      <ul
        aria-label="Receipt lines"
        className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border"
      >
        {lines.map((l) => {
          if (folded.has(l.id)) return null // shown on its item
          const price = paid(l, off)
          const product = l.productId ? byId.get(l.productId) : undefined
          const out = l.state !== 'added' && l.state !== 'recorded'
          const body = (
            <>
              <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-surface-2 text-ink">
                <FoodIcon
                  k={foodIconFor(product ?? { ingredientId: l.ingredientId }, icons)}
                  size={22}
                />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-semibold">{product?.name ?? l.name ?? l.raw}</span>
                <span className="truncate text-[13px] text-ink-muted">
                  {[boughtText(l), l.state === 'added' && !capture.undoneAt && 'In Kitchen']
                    .filter(Boolean)
                    .join(' · ') || <span className="font-mono text-[12.5px]">{l.raw}</span>}
                </span>
              </span>
              {price.cents != null && <Paid cents={price.cents} off={price.off} />}
            </>
          )
          const cls = 'flex items-center gap-3 px-4 py-[11px] text-ink no-underline'
          return (
            <li key={l.id} className={cn(out && 'opacity-60')}>
              {product && !out ? (
                <Link
                  to={`/products/${product.id}/purchases`}
                  className={cn(cls, 'hover:bg-surface-2')}
                >
                  {body}
                  <ChevronRight aria-hidden className="size-4 text-ink-muted" />
                </Link>
              ) : (
                <div className={cls}>{body}</div>
              )}
            </li>
          )
        })}
      </ul>
      {canDelete(capture) && <DeleteReceipt id={capture.id} />}
    </div>
  )
}
