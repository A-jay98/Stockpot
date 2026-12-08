import { ListPlus, ScanBarcode } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import { Button, Sheet, SheetContent, toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { useProducts } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import { type PickedItem, ProductPicker } from '../catalog/ProductPicker'
import { unitLabel } from '../inventory/status'
import { BlobImage } from '../photos/BlobImage'
import { barcodeKey } from '../scan/commands'
import { fromProvider } from '../scan/providers'
import { Scanner } from '../scan/Scanner'
import { type Hit, hitOf, type Named } from '../scan/scanLine'
import { type BarcodeState, type Scan, useBarcode } from '../scan/useBarcode'
import type { Row } from './items'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  rows: Row[]
  /** Adds the item to the list; returns the product it is linked to. */
  onAdd: (picked: PickedItem) => string | undefined
}

const unknownText: Record<Extract<BarcodeState, { status: 'unknown' }>['reason'], string> = {
  offline: "You're offline, so it can't be looked up. Name it and it's remembered next time.",
  not_found: "None of the product databases know this one. Name it and it's remembered next time.",
  store_label: 'A store label. Name it once and every pack with this item number matches.',
  other: "Not a product barcode we can look up. Name it and it's remembered next time.",
  error: "The lookup didn't work just now. Name it and it's remembered next time.",
}

/** The pick a hit adds to the list: its product, else a new one named from the scan. */
export function hitPick(hit: Hit): PickedItem {
  return {
    ...(hit.product ? { productId: hit.product.id } : {}),
    ...(hit.ingredientId ? { ingredientId: hit.ingredientId } : {}),
    ...(hit.categoryId ? { categoryId: hit.categoryId } : {}),
    name: hit.name,
    storeIds: [],
  }
}

/**
 * Remember the code for the product the item got, unless the household already knows it as that
 * product. The link also fills a new product's picture, brand and size from the lookup.
 */
function learn(state: BarcodeState, productId: string | undefined) {
  if (!productId || !('code' in state)) return
  if (state.status === 'known' && state.product.id === productId) return
  let key: string
  try {
    key = barcodeKey(state.code.key)
  } catch {
    return
  }
  void dispatch('catalog.barcode.link', { id: uuidv7(), productId, code: key })
}

/** Scan a pack at home to put it on the shopping list; the scanner is ready for the next. */
export function ScanToAdd({ open, onOpenChange, rows, onAdd }: Props) {
  const [scan, setScan] = useState<Scan | null>(null)
  const [named, setNamed] = useState<Named>()
  const state = useBarcode(scan)
  const products = useProducts()
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const hit = hitOf(state, byId, named)
  const next = () => {
    setScan(null)
    setNamed(undefined)
  }
  const add = (h: Hit) => {
    learn(state, onAdd(hitPick(h)))
    toast({ title: `Added ${h.name} to the list`, tone: 'success' })
    next()
  }
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) next()
        onOpenChange(o)
      }}
    >
      <SheetContent title="Scan to add to the list">
        <div className="flex flex-col gap-3">
          {open && (
            <Scanner
              paused={!!scan}
              onCode={(raw, format) => {
                setNamed(undefined)
                setScan({ raw, format })
              }}
              hint={scan ? 'Add this one to scan the next' : 'Scan what is running out'}
            />
          )}
          {scan && (
            <ScanResult
              key={`${scan.raw}|${named?.name ?? ''}`}
              state={state}
              hit={hit}
              rows={rows}
              onName={setNamed}
              onAdd={add}
              onSkip={next}
            />
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}

type ResultProps = {
  state: BarcodeState
  hit?: Hit
  rows: Row[]
  onName: (n: Named) => void
  onAdd: (hit: Hit) => void
  onSkip: () => void
}

function ScanResult({ state, hit, rows, onName, onAdd, onSkip }: ResultProps) {
  const icons = useIconLookup()
  if (state.status === 'idle') return null
  if (state.status === 'invalid')
    return (
      <Card>
        <p className="m-0 text-expired">
          That isn't a barcode we can read{state.error === 'check_digit' ? ' (a digit is off)' : ''}
          . Try again.
        </p>
        <Button variant="secondary" onClick={onSkip}>
          <ScanBarcode aria-hidden />
          Scan again
        </Button>
      </Card>
    )
  if (state.status === 'loading')
    return (
      <Card>
        <Chip>{state.code.display}</Chip>
        <p className="m-0 text-ink-muted" role="status">
          Looking it up…
        </p>
      </Card>
    )
  if (!hit)
    return (
      <Card>
        <Chip>{state.code.display}</Chip>
        <p className="t-body-sm m-0 text-ink-muted">
          {state.status === 'unknown' ? unknownText[state.reason] : unknownText.not_found}
        </p>
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold text-ink-muted">Name it</span>
          <ProductPicker
            context="shopping"
            autoFocus
            onPick={(it) =>
              onName({ productId: it.productId, name: it.name, ingredientId: it.ingredientId })
            }
          />
        </div>
        <Button variant="ghost" onClick={onSkip}>
          Skip
        </Button>
      </Card>
    )

  const onList = hit.product && rows.some((r) => !r.checkedAt && r.productId === hit.product?.id)
  const size = hit.qty
    ? `${hit.qty} ${unitLabel(hit.unit ?? null) || (hit.unit ?? '')}`.trim()
    : null
  const from =
    hit.source === 'memory'
      ? "You've bought this before"
      : hit.source === 'barcode'
        ? fromProvider(hit.provider)
        : hit.product
          ? 'Your product: remembered for this code'
          : 'New product: remembered for this code'
  const icon = foodIconFor(
    {
      icon: hit.product?.icon,
      ingredientId: hit.product?.ingredientId ?? hit.ingredientId,
      categoryId: hit.product?.categoryId ?? hit.categoryId,
    },
    icons,
  )
  return (
    <Card>
      <div className="flex items-center gap-3.5">
        <span className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-2">
          {hit.imageRef ? (
            <BlobImage blobRef={hit.imageRef} w={256} alt="" className="size-full object-cover" />
          ) : (
            <FoodIcon k={icon} size={32} />
          )}
        </span>
        <div className="flex min-w-0 flex-col items-start gap-1">
          <Chip>{state.code.display}</Chip>
          <h2 className="m-0 text-[18px] leading-snug font-semibold">
            {hit.name}
            {size ? `, ${size}` : ''}
          </h2>
          <span className="text-[12.5px] text-ink-muted">{from}</span>
        </div>
      </div>
      {onList ? (
        <>
          <p className="t-body-sm m-0 text-ink-muted">Already on the list.</p>
          <Button onClick={onSkip}>
            <ScanBarcode aria-hidden />
            Scan next
          </Button>
        </>
      ) : (
        <div className="flex gap-2.5">
          <Button variant="secondary" className="flex-1" onClick={onSkip}>
            Skip
          </Button>
          <Button className="flex-1" onClick={() => onAdd(hit)}>
            <ListPlus aria-hidden />
            Add to list
          </Button>
        </div>
      )}
    </Card>
  )
}

function Card({ children }: { children: ReactNode }) {
  return (
    <section
      aria-label="Scanned code"
      aria-live="polite"
      className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card"
    >
      {children}
    </section>
  )
}

function Chip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 self-start rounded-[6px] bg-brand-soft px-2 py-[3px] font-mono text-[12.5px] font-semibold text-brand">
      <ScanBarcode className="size-3.5" aria-hidden />
      {children}
    </span>
  )
}
