import { CalendarDays, Check, ListChecks, ScanBarcode, ShoppingCart } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../../offline/outbox'
import type { Product, ShoppingTrip } from '../../../offline/replica'
import { Button, Sheet, SheetContent } from '../../../ui'
import { FoodIcon } from '../../../ui/food-icons'
import { keepsLabel, useShelfDays } from '../../capture/review/shelf'
import { useCategories, useLocations, useProducts } from '../../catalog/hooks'
import { foodIconFor, useIconLookup } from '../../catalog/icons'
import { ProductPicker } from '../../catalog/ProductPicker'
import { addDays, today } from '../../inventory/dates'
import { barcodeKey } from '../../scan/commands'
import { Scanner } from '../../scan/Scanner'
import { type Hit, defaultLocation as hitLocation, hitOf, type Named } from '../../scan/scanLine'
import { type BarcodeState, type Scan, useBarcode } from '../../scan/useBarcode'
import { defaultLocation, productPick, type Row } from '../items'
import { type ListMatch, matchScan } from './logic'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  trip: ShoppingTrip
  rows: Row[]
  listId: string
}

const unknownText: Record<Extract<BarcodeState, { status: 'unknown' }>['reason'], string> = {
  offline: "You're offline, so it can't be looked up. Name it and it's remembered next time.",
  not_found: "None of the product databases know this one. Name it and it's remembered next time.",
  store_label: 'A store label. Name it once and every pack with this item number matches.',
  other: "Not a product barcode we can look up. Name it and it's remembered next time.",
  error: "The lookup didn't work just now. Name it and it's remembered next time.",
}

/**
 * Scan to tick off (architecture-m3 §8): a code finds its product (household memory, else the
 * lookup), which ticks the list item with that product or ingredient into the cart, with a best
 * before pick saved on the item for put-away. Not on the list: add it to the cart. Unknown: name it.
 */
export function ScanToTick({ open, onOpenChange, trip, rows, listId }: Props) {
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
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) next()
        onOpenChange(o)
      }}
    >
      <SheetContent
        title="Scan to tick off"
        footer={
          scan ? (
            <Button block onClick={next}>
              <ScanBarcode aria-hidden />
              Scan next
            </Button>
          ) : undefined
        }
      >
        <div className="flex flex-col gap-3">
          {open && (
            <Scanner
              paused={!!scan}
              onCode={(raw, format) => {
                setNamed(undefined)
                setScan({ raw, format })
              }}
              hint="Barcode or QR code"
            />
          )}
          {scan && (
            <ScanResult
              key={`${scan.raw}|${named?.name ?? ''}`}
              state={state}
              hit={hit}
              rows={rows}
              products={products}
              trip={trip}
              listId={listId}
              onName={setNamed}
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
  products: Product[]
  trip: ShoppingTrip
  listId: string
  onName: (n: Named) => void
}

/** The code's household key, unless it is one the server won't store. */
function storableKey(state: BarcodeState): string | null {
  if (!('code' in state)) return null
  try {
    return barcodeKey(state.code.key)
  } catch {
    return null
  }
}

/**
 * Remember the code for a product, unless the household already knows it (or, when the user said
 * which item it is, already knows it as that product).
 */
function learn(state: BarcodeState, productId: string | null | undefined, relink = false) {
  const key = storableKey(state)
  if (!key || !productId) return
  if (state.status === 'known' && (!relink || state.product.id === productId)) return
  void dispatch('catalog.barcode.link', { id: uuidv7(), productId, code: key })
}

function ScanResult({ state, hit, rows, products, trip, listId, onName }: ResultProps) {
  // What the scan matched is fixed at the first answer, so ticking the item doesn't turn the card
  // into "already in your cart".
  const match = useRef<ListMatch | null>(null)
  if (hit && !match.current)
    match.current = matchScan(rows, hit.product?.id, hit.product?.ingredientId ?? hit.ingredientId)
  const [added, setAdded] = useState<string>()
  // "Which one is this?": the user said the code is this list item.
  const [picked, setPicked] = useState<Row>()
  const [choosing, setChoosing] = useState(false)

  if (state.status === 'idle') return null
  if (state.status === 'invalid')
    return (
      <Card>
        <p className="m-0 text-expired">
          That isn't a barcode we can read{state.error === 'check_digit' ? ' (a digit is off)' : ''}
          . Try again.
        </p>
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
  if (picked)
    return (
      <Ticked
        itemId={picked.id}
        wasInCart={!!picked.checkedAt}
        learnCode
        relink
        state={state}
        hit={rowHit(picked)}
        rows={rows}
        products={products}
        trip={trip}
      />
    )
  const open = rows.filter((r) => !r.checkedAt)
  if (!hit)
    return (
      <Card>
        <Chip>{state.code.display}</Chip>
        <p className="t-body-sm m-0 text-ink-muted">
          {state.status === 'unknown' ? unknownText[state.reason] : unknownText.not_found}
        </p>
        {open.length > 0 && <WhichOne rows={open} onPick={setPicked} />}
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold text-ink-muted">
            {open.length > 0 ? 'Not on the list? Name it' : 'Name it'}
          </span>
          <ProductPicker
            context="shopping"
            autoFocus
            onPick={(it) =>
              onName({ productId: it.productId, name: it.name, ingredientId: it.ingredientId })
            }
          />
        </div>
      </Card>
    )

  const m = match.current ?? { kind: 'none' }
  if (m.kind !== 'none' || added) {
    const id = m.kind !== 'none' ? m.row.id : (added as string)
    return (
      <Ticked
        itemId={id}
        wasInCart={m.kind === 'cart'}
        // Only a code scanned for this very product is remembered for it; a same-ingredient
        // match (another brand of milk) must not teach the list item's product that code.
        learnCode={m.kind !== 'none' && m.by === 'product'}
        state={state}
        hit={hit}
        rows={rows}
        products={products}
        trip={trip}
      />
    )
  }

  const addToCart = async () => {
    const id = uuidv7()
    const productId = hit.product?.id ?? uuidv7()
    await dispatch('shopping.item.add', {
      id,
      listId,
      text: hit.name,
      productId,
      ...(!hit.product && hit.ingredientId ? { ingredientId: hit.ingredientId } : {}),
      ...(hit.qty ? { qty: hit.qty, ...(hit.unit ? { unit: hit.unit } : {}) } : {}),
      ...(hit.categoryId ? { categoryId: hit.categoryId } : {}),
      ...(trip.storeId ? { storeIds: [trip.storeId] } : {}),
    })
    learn(state, productId)
    setAdded(id)
  }
  return (
    <Card>
      <div className="flex items-center gap-3">
        <Thumb hit={hit} />
        <div className="flex min-w-0 flex-1 flex-col">
          <b className="truncate">{hit.name}</b>
          <span className="t-body-sm text-ink-muted">Not on your list</span>
        </div>
        <Button size="sm" onClick={() => void addToCart()}>
          <ShoppingCart aria-hidden />
          Add to cart
        </Button>
      </div>
      {open.length > 0 &&
        (choosing ? (
          <WhichOne rows={open} onPick={setPicked} />
        ) : (
          <Button size="sm" variant="secondary" onClick={() => setChoosing(true)}>
            <ListChecks aria-hidden />
            It's something on my list
          </Button>
        ))}
    </Card>
  )
}

/** A list item as the scan's hit: what the user said the code is. */
function rowHit(r: Row): Hit {
  return {
    product: r.product ?? undefined,
    name: r.title,
    ingredientId: r.product?.ingredientId ?? null,
    categoryId: r.categoryId ?? r.product?.categoryId ?? null,
    source: 'user',
    confidence: 1,
  }
}

/**
 * "Which one is this?": the open list items, to pick the one the scanned code is. Picking ticks
 * it and remembers the code for its product (household memory, and a vote for the code).
 */
function WhichOne({ rows, onPick }: { rows: Row[]; onPick: (r: Row) => void }) {
  const icons = useIconLookup()
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-semibold text-ink-muted">Which one is this?</span>
      <ul aria-label="Items on your list" className="m-0 flex list-none flex-col gap-1 p-0">
        {rows.slice(0, 12).map((r) => (
          <li key={r.id}>
            <button
              type="button"
              onClick={() => onPick(r)}
              className="flex w-full items-center gap-3 rounded-[10px] bg-surface-2 px-3 py-2 text-left hover:bg-brand-soft focus-visible:outline-2 focus-visible:outline-brand"
            >
              <FoodIcon
                k={foodIconFor(
                  {
                    icon: r.product?.icon,
                    ingredientId: r.product?.ingredientId,
                    categoryId: r.categoryId ?? r.product?.categoryId,
                  },
                  icons,
                )}
                size={22}
              />
              <span className="min-w-0 flex-1 truncate font-semibold">{r.title}</span>
              {r.brand && <span className="t-body-sm truncate text-ink-muted">{r.brand}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

type TickedProps = {
  itemId: string
  wasInCart: boolean
  learnCode: boolean
  /** The user picked the item: move a code the household knew as something else. */
  relink?: boolean
  state: Extract<BarcodeState, { code: unknown }>
  hit: Hit
  rows: Row[]
  products: Product[]
  trip: ShoppingTrip
}

function Ticked({
  itemId,
  wasInCart,
  learnCode,
  relink = false,
  state,
  hit,
  rows,
  products,
  trip,
}: TickedProps) {
  const locations = useLocations()
  const categories = useCategories()
  const row = rows.find((r) => r.id === itemId)
  const code = state.code
  const gs1 =
    code.expiresOn && code.expiryKind ? { on: code.expiresOn, kind: code.expiryKind } : null

  // Tick once (a re-render or the row arriving later must not tick it again), learn the code for
  // the item's product, and keep a date printed in the code as its best before.
  const done = useRef(false)
  useEffect(() => {
    if (done.current || !row) return
    done.current = true
    const pick = productPick(row, products, uuidv7)
    if (!row.checkedAt)
      void dispatch('shopping.item.check', {
        id: row.id,
        tripId: trip.id,
        ...(trip.storeId ? { storeId: trip.storeId } : {}),
        ...pick,
      })
    if (learnCode) learn(state, row.productId ?? pick.productId, relink)
    if (gs1 && !row.expiresOn)
      void dispatch('shopping.item.update', { id: row.id, expiresOn: gs1.on })
  }, [row, products, trip, state, gs1, learnCode, relink])

  const frozen = categories.find((c) => c.slug === 'frozen')?.id
  const loc = row ? defaultLocation(row, locations) : hitLocation(hit, locations, frozen)
  const product = row?.product
  const shelf = useShelfDays(
    {
      ingredientId: product?.ingredientId ?? hit.ingredientId ?? null,
      categoryId: product?.categoryId ?? hit.categoryId ?? null,
      shelfLife: product?.shelfLife ?? null,
    },
    loc?.kind,
  )
  const expires = row?.expiresOn ?? null
  const setExpiry = (on: string | null) =>
    void dispatch('shopping.item.update', { id: itemId, expiresOn: on })
  const now = today()
  const picks: [string, string | null][] = [
    ...(gs1
      ? [
          [`${gs1.kind === 'use_by' ? 'Use by' : 'Best before'} ${shortDate(gs1.on)}`, gs1.on] as [
            string,
            string,
          ],
        ]
      : []),
    ['Estimate', null],
    ['+3 days', addDays(now, 3)],
    ['+1 week', addDays(now, 7)],
    ['+2 wks', addDays(now, 14)],
  ]
  const custom = expires && !picks.some(([, p]) => p === expires)

  return (
    <Card>
      <div className="flex items-center gap-3">
        <Thumb hit={hit} product={product} />
        <div className="flex min-w-0 flex-col items-start gap-1">
          <span className="inline-flex items-center gap-1 rounded-[6px] bg-fresh-bg px-2 py-[3px] text-[12.5px] font-semibold text-fresh">
            <Check aria-hidden className="size-3.5" strokeWidth={2.6} />
            {wasInCart ? 'Already in your cart' : 'On your list'}
          </span>
          <h2 className="m-0 text-[18px] leading-snug font-semibold">{row?.title ?? hit.name}</h2>
          <span className="t-body-sm text-ink-muted">
            {wasInCart ? 'In the cart' : 'Ticked off'}
            {loc ? ` · goes to the ${loc.name}` : ''}
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-semibold text-ink-muted">
          {gs1?.kind === 'use_by' ? 'Use by' : 'Best before'}
          {shelf ? ` (estimate: ${keepsLabel(shelf)})` : ''}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {picks.map(([label, on]) => (
            <Button
              key={label}
              size="sm"
              variant={expires === on ? 'primary' : 'secondary'}
              aria-pressed={expires === on}
              onClick={() => setExpiry(on)}
            >
              {label}
            </Button>
          ))}
          <label
            className={`inline-flex h-8 items-center gap-1.5 rounded-[8px] px-3 text-[13px] font-semibold ${custom ? 'bg-brand text-on-brand' : 'bg-surface-2'}`}
          >
            <CalendarDays className="size-4" aria-hidden />
            <input
              type="date"
              aria-label="Pick a date"
              className="w-[7.5rem] bg-transparent"
              value={custom ? expires : ''}
              onChange={(e) => setExpiry(e.target.value || null)}
            />
          </label>
        </div>
      </div>
    </Card>
  )
}

const shortDate = (d: string) =>
  new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

function Thumb({ hit, product }: { hit: Hit; product?: Product | null }) {
  const icons = useIconLookup()
  const p = product ?? hit.product
  const icon = foodIconFor(
    {
      icon: p?.icon,
      ingredientId: p?.ingredientId ?? hit.ingredientId,
      categoryId: p?.categoryId ?? hit.categoryId,
    },
    icons,
  )
  return (
    <span className="grid size-12 shrink-0 place-items-center rounded-lg bg-surface-2">
      <FoodIcon k={icon} size={26} />
    </span>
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
