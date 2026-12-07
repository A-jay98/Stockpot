import { Check, CircleHelp, Plus, Scissors, Undo2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../../offline/outbox'
import type { Capture, CaptureLine, Product } from '../../../offline/replica'
import { Badge, Button, cn, StateBadge, toast } from '../../../ui'
import { FoodIcon } from '../../../ui/food-icons'
import { useCategories, useLocations, useProducts, useStores } from '../../catalog/hooks'
import { foodIconFor, useIconLookup } from '../../catalog/icons'
import { today } from '../../inventory/dates'
import { usePlaceContext } from '../../inventory/place'
import { amountLabel, expiryLabel, foodState } from '../../inventory/status'
import { StoreBadge } from '../../stores/StoreChip'
import { UndoWindowMs } from '../commands'
import { commitPlan, included, type PlanEntry } from '../plan'
import { LineSheet } from './LineSheet'
import { SplitBlock } from './SplitBlock'

const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })
    : ''

/** "14 lines read · 9 matched · 1 needs you · 1 skipped". */
export function summaryText(c: Pick<Capture, 'kind' | 'summary'>): string {
  const s = c.summary
  const parts = [
    `${s.lines ?? 0} ${s.lines === 1 ? 'line' : 'lines'}${c.kind === 'receipt' ? ' read' : ''}`,
  ]
  if (s.matched) parts.push(`${s.matched} matched`)
  if (s.needs_you) parts.push(`${s.needs_you} needs you`)
  if (s.skipped) parts.push(`${s.skipped} skipped`)
  return parts.join(' · ')
}

function Header({ capture }: { capture: Capture }) {
  const stores = useStores()
  const store = stores.find((s) => s.id === capture.storeId)?.name ?? capture.storeText
  const title = [
    store ??
      (capture.kind === 'receipt'
        ? 'Receipt'
        : capture.kind === 'barcode'
          ? 'Scanned'
          : 'Your list'),
    when(capture.purchasedAt),
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <div className="flex items-center gap-3">
      {capture.kind === 'receipt' && (
        <div
          aria-hidden
          className="flex h-[84px] w-16 shrink-0 flex-col gap-1 rounded-[8px] border border-border bg-[#F7F7F2] px-[7px] py-2"
        >
          {Array.from({ length: 9 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static decoration
            <i key={i} className="h-[3px] rounded-[2px] bg-[#B9C0C9]" />
          ))}
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-1">
        <b>{title}</b>
        <span className="text-[12.5px] text-ink-muted">{summaryText(capture)}</span>
        {capture.kind === 'receipt' &&
          !capture.storeId &&
          capture.status !== 'committed' &&
          capture.status !== 'cancelled' && <StorePick capture={capture} />}
      </div>
    </div>
  )
}

/** Title case for a store name printed in capitals ("NO FRILLS" → "No Frills"). */
const storeName = (printed: string) =>
  printed === printed.toUpperCase()
    ? printed.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (m) => m.toUpperCase())
    : printed

/**
 * The receipt's store wasn't one of the household's: add the printed one, or pick a store, so the
 * purchases and the learned lines are filed under it.
 */
function StorePick({ capture }: { capture: Capture }) {
  const stores = useStores()
  const set = (storeId: string) => void dispatch('capture.store.set', { id: capture.id, storeId })
  const add = () => {
    const name = storeName(capture.storeText?.trim() ?? '')
    if (!name) return
    const id = uuidv7()
    void dispatch('catalog.store.create', { id, name, sort: (stores.at(-1)?.sort ?? 0) + 10 })
    set(id)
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

type RowProps = {
  line: CaptureLine
  entry?: PlanEntry
  onOpen: () => void
  /** Include or leave out; default: update the saved line. */
  onToggle?: () => void
  locations: ReturnType<typeof useLocations>
  icon: string
  product?: Product
  productName?: string
  committed: boolean
}

/** One line of the review list (also the Type tab's live list, before anything is saved). */
export function LineRow({
  line,
  entry,
  onOpen,
  onToggle,
  locations,
  icon,
  product,
  productName,
  committed,
}: RowProps) {
  const now = today()
  if (line.kind === 'not_food') {
    return (
      <li className="flex items-center gap-3 px-4 py-[11px] opacity-60">
        <span aria-hidden className="size-[22px] shrink-0 rounded-[7px] border-2 border-border" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-mono text-[13.5px] font-semibold">{line.raw}</span>
          <span className="text-[13px] text-ink-muted">Skipped: not food</span>
        </span>
        {!committed && (
          <Button variant="link" size="sm" onClick={onOpen}>
            Fix
          </Button>
        )}
      </li>
    )
  }
  if (!line.productId && !line.name) {
    return (
      <li>
        <button
          type="button"
          onClick={onOpen}
          disabled={committed}
          className="flex w-full items-center gap-3 border-0 bg-transparent px-4 py-[11px] text-left"
        >
          <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-soon-bg text-soon [&_svg]:size-[19px]">
            <CircleHelp aria-hidden />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-mono text-[13.5px] font-semibold">{line.raw}</span>
            <span className="text-[13px] text-ink-muted">
              Couldn't match this line. <span className="font-semibold text-brand">Name it</span>
            </span>
          </span>
        </button>
      </li>
    )
  }
  const on = committed ? line.state === 'added' : included(line)
  const split = !!line.split && line.split.parts > 1 && line.amountKind !== 'level'
  const loc = locations.find((l) => l.id === entry?.locationId)
  const amount = entry
    ? amountLabel({ quantity: null, unit: null, portions: null, level: null, ...entry.amount })
    : ''
  const sub = [amount, split ? undefined : loc?.name].filter(Boolean).join(' · ')
  return (
    <li className={cn(split && 'border-b-0!')}>
      <div className="flex items-center gap-3 px-4 py-[11px]">
        <button
          type="button"
          aria-label={`Include ${productName ?? line.name}`}
          aria-pressed={on}
          disabled={committed}
          onClick={
            onToggle ??
            (() =>
              void dispatch('capture.line.update', {
                id: line.id,
                state: on ? 'skipped' : 'proposed',
              }))
          }
          className={cn(
            'grid size-[22px] shrink-0 place-items-center rounded-[7px] border-2 p-0 text-on-brand [&_svg]:size-3.5 [&_svg]:stroke-3',
            on ? 'border-brand bg-brand' : 'border-border bg-surface',
          )}
        >
          {on && <Check aria-hidden />}
        </button>
        <button
          type="button"
          onClick={onOpen}
          disabled={committed}
          className="flex min-w-0 flex-1 items-center gap-3 border-0 bg-transparent p-0 text-left"
        >
          <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-surface-2 text-ink">
            <FoodIcon k={icon} size={22} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className={cn('truncate font-semibold', !on && 'text-ink-muted line-through')}>
              {productName ?? line.name}
            </span>
            <span className="text-[13px] text-ink-muted">
              {line.raw && <span className="font-mono text-[12.5px]">{line.raw}</span>}
              {line.raw && sub ? ' · ' : ''}
              {sub}
              {line.matchSource === 'llm' && <span className="text-brand"> · guessed by AI</span>}
            </span>
          </span>
          {line.expiresOn && (
            <StateBadge
              state={foodState({ expiresOn: line.expiresOn, low: false, level: null }, now)}
            >
              {expiryLabel(line.expiresOn, now)}
            </StateBadge>
          )}
        </button>
      </div>
      {split && !committed && (
        <SplitBlock line={line} entry={entry} product={product} locations={locations} />
      )}
      {!split && !committed && on && (line.split?.suggested ?? 0) >= 2 && (
        <div className="-mt-1 mb-2.5 ml-[100px] flex">
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              void dispatch('capture.line.update', {
                id: line.id,
                split: {
                  parts: line.split?.suggested ?? 2,
                  locationId: line.split?.location_id ?? null,
                },
              })
            }
          >
            <Scissors aria-hidden />
            Split into {line.split?.suggested} portions
          </Button>
        </div>
      )}
    </li>
  )
}

/**
 * The review list every capture ends in (architecture-m3 §4): check, fix, move or split each line,
 * then "Add N items" commits them in one go.
 */
export function CaptureReview({
  capture,
  lines,
  openLine: initial,
}: {
  capture: Capture
  lines: CaptureLine[]
  /** A line to open first (the Type tab's "tap to fix"). */
  openLine?: string
}) {
  const products = useProducts()
  const locations = useLocations()
  const categories = useCategories()
  const icons = useIconLookup()
  const [open, setOpen] = useState<string | null>(initial ?? null)
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const places = usePlaceContext()
  const plan = useMemo(
    () =>
      commitPlan(lines, {
        products: byId,
        locations,
        categories: new Map(categories.map((c) => [c.id, c])),
        places,
      }),
    [lines, byId, locations, categories, places],
  )
  const entries = useMemo(() => new Map(plan.entries.map((e) => [e.line.id, e])), [plan])
  const committed = capture.status === 'committed'
  const undoable =
    committed &&
    !capture.undoneAt &&
    !!capture.committedAt &&
    Date.now() - Date.parse(capture.committedAt) < UndoWindowMs
  const added = lines.reduce((n, l) => n + (l.state === 'added' ? l.stockItemIds.length : 0), 0)
  const openLine = lines.find((l) => l.id === open) ?? null

  const undo = () => void dispatch('capture.undo', { id: capture.id })
  const commit = async () => {
    const n = plan.count
    await dispatch('capture.commit', {
      id: capture.id,
      lines: plan.entries.map((e) => e.line.id),
      tickList: true,
    })
    toast({
      title: `Added ${n} ${n === 1 ? 'item' : 'items'}`,
      tone: 'success',
      action: { label: 'Undo', onClick: undo },
    })
  }

  return (
    <div className="flex flex-col gap-4">
      <Header capture={capture} />
      {committed && (
        <div className="flex items-center gap-3 rounded-lg bg-brand-soft px-3.5 py-3">
          <span className="flex-1 text-[14px]">
            <b className="block">
              {capture.undoneAt ? 'Undone' : `Added ${added} ${added === 1 ? 'item' : 'items'}`}
            </b>
            {capture.undoneAt && capture.summary.kept?.length
              ? `${capture.summary.kept.length} kept: they were used or changed since.`
              : !!capture.summary.gone?.length &&
                `${capture.summary.gone.length} skipped: the product was deleted.`}
          </span>
          {undoable && (
            <Button size="sm" variant="secondary" onClick={undo}>
              <Undo2 aria-hidden />
              Undo
            </Button>
          )}
        </div>
      )}
      <ul className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
        {lines.map((l) => {
          const product = l.productId ? byId.get(l.productId) : undefined
          const entry = entries.get(l.id)
          const icon = foodIconFor(product ?? { ingredientId: l.ingredientId }, icons)
          return (
            <LineRow
              key={l.id}
              line={l}
              entry={entry}
              icon={icon}
              product={product}
              productName={product?.name ?? entry?.name}
              locations={locations}
              committed={committed}
              onOpen={() => setOpen(l.id)}
            />
          )
        })}
      </ul>
      {!committed && (
        <p className="t-body-sm m-0 text-ink-muted">
          Tap any line to fix it, move it, or split it into portions.
        </p>
      )}
      {capture.error?.detail && !committed && (
        <Badge tone="soon" className="self-start whitespace-normal">
          {capture.error.detail}
        </Badge>
      )}
      {!committed && capture.status !== 'cancelled' && (
        <div className="sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 -mx-4 border-t border-border bg-bg px-4 py-3 md:bottom-0 md:-mx-8 md:flex md:justify-end md:px-8">
          <Button
            block
            className="md:w-auto"
            disabled={plan.count === 0}
            onClick={() => void commit()}
          >
            Add {plan.count} {plan.count === 1 ? 'item' : 'items'}
          </Button>
        </div>
      )}
      <LineSheet
        line={openLine}
        entry={openLine ? entries.get(openLine.id) : undefined}
        product={openLine?.productId ? byId.get(openLine.productId) : undefined}
        locations={locations}
        onClose={() => setOpen(null)}
      />
    </div>
  )
}
