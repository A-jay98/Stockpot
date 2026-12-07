import { CalendarDays, Check, ScanBarcode, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../../offline/outbox'
import { Button, Segmented, toast } from '../../../ui'
import { FoodIcon } from '../../../ui/food-icons'
import { useCategories, useLocations, useProducts } from '../../catalog/hooks'
import { foodIconFor, useIconLookup } from '../../catalog/icons'
import { ProductPicker } from '../../catalog/ProductPicker'
import { addDays, today } from '../../inventory/dates'
import { unitLabel } from '../../inventory/status'
import { BlobImage } from '../../photos/BlobImage'
import { fromProvider } from '../../scan/providers'
import { Scanner } from '../../scan/Scanner'
import {
  defaultLocation,
  type Hit,
  hitOf,
  type Named,
  type ScanLine,
  scanLine,
} from '../../scan/scanLine'
import { type BarcodeState, type Scan, useBarcode } from '../../scan/useBarcode'
import { useCaptureLines } from '../hooks'
import { keepsLabel, useShelfDays } from '../review/shelf'
import '../commands'

type Expiry = { on: string; kind: 'use_by' | 'best_before' } | null

const shortDate = (d: string) =>
  new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

const unknownText: Record<Extract<BarcodeState, { status: 'unknown' }>['reason'], string> = {
  offline: "You're offline, so it can't be looked up. Name it and it's remembered next time.",
  not_found: "None of the product databases know this one. Name it and it's remembered next time.",
  store_label: 'A store label. Name it once and every pack with this item number matches.',
  other: "Not a product barcode we can look up. Name it and it's remembered next time.",
  error: "The lookup didn't work just now. Name it and it's remembered next time.",
}

/**
 * Quick add → Scan (architecture-m3 §5): scan, check the card, "Add & scan next". Every scan goes
 * into one barcode capture, committed on "Add", "Done" or when leaving the tab; the review page
 * that follows has the undo.
 */
export function ScanTab() {
  const navigate = useNavigate()
  const nav = useRef(navigate)
  nav.current = navigate
  const [scan, setScan] = useState<Scan | null>(null)
  const [named, setNamed] = useState<Named>()
  const [captureId, setCaptureId] = useState<string>()
  const lines = useCaptureLines(captureId)
  const state = useBarcode(scan)
  const products = useProducts()
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const hit = hitOf(state, byId, named)

  // The capture being filled. Ids go in before any await, so leaving the tab mid-save still
  // commits every scan; `busy` stops a double tap from adding one pack twice.
  const pending = useRef<{ id?: string; lines: string[]; committed: boolean }>({
    lines: [],
    committed: false,
  })
  const busy = useRef(false)
  const alive = useRef(false)
  // Commit what was scanned when the tab goes away without "Done".
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      const p = pending.current
      if (!p.id || !p.lines.length || p.committed) return
      const id = p.id
      const n = p.lines.length
      p.committed = true
      void dispatch('capture.commit', { id, lines: [...p.lines], tickList: true }).then(() =>
        toast({
          title: `Added ${n} scanned ${n === 1 ? 'item' : 'items'}`,
          tone: 'success',
          action: { label: 'Review', onClick: () => nav.current(`/add/captures/${id}`) },
        }),
      )
    }
  }, [])

  const reset = () => {
    setScan(null)
    setNamed(undefined)
  }

  const commit = async () => {
    const p = pending.current
    if (!p.id || !p.lines.length || p.committed) return
    p.committed = true
    await dispatch('capture.commit', { id: p.id, lines: [...p.lines], tickList: true })
    if (alive.current) navigate(`/add/captures/${p.id}`)
  }

  const add = async (line: ScanLine, next: boolean) => {
    const p = pending.current
    if (busy.current || p.committed) return
    busy.current = true
    reset()
    const first = !p.id
    const id = p.id ?? uuidv7()
    p.id = id
    p.lines.push(line.id)
    try {
      if (first) {
        await dispatch('capture.create', { id, kind: 'barcode', lines: [line] })
        if (alive.current) setCaptureId(id)
      } else {
        await dispatch('capture.line.add', { ...line, captureId: id })
      }
    } finally {
      busy.current = false
    }
    if (next) toast({ title: `Added ${line.name ?? hit?.name ?? 'it'}`, tone: 'success' })
    else await commit()
  }

  return (
    <div className="flex flex-col gap-4">
      <Scanner
        paused={!!scan}
        onCode={(raw, format) => {
          setNamed(undefined)
          setScan({ raw, format })
        }}
        hint={scan ? 'Add this one to scan the next' : 'Point at a barcode'}
      />
      {scan && (
        <ScanCard
          key={`${scan.raw}|${named?.name ?? ''}`}
          state={state}
          hit={hit}
          onName={setNamed}
          onDismiss={reset}
          onAdd={(line, next) => void add(line, next)}
        />
      )}
      {lines.length > 0 && (
        <section
          aria-label="Scanned so far"
          className="flex items-center gap-3 rounded-lg bg-surface p-3 shadow-card"
        >
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
            <Check className="size-5" aria-hidden />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <b>
              {lines.length} scanned {lines.length === 1 ? 'item' : 'items'}
            </b>
            <span className="truncate text-[12.5px] text-ink-muted">
              {lines.map((l) => byId.get(l.productId ?? '')?.name ?? l.name ?? l.raw).join(', ')}
            </span>
          </span>
          <Button onClick={() => void commit()} disabled={!!scan}>
            Done
          </Button>
        </section>
      )}
    </div>
  )
}

type CardProps = {
  state: BarcodeState
  hit?: Hit
  onName: (n: Named) => void
  onDismiss: () => void
  onAdd: (line: ScanLine, next: boolean) => void
}

function ScanCard({ state, hit, onName, onDismiss, onAdd }: CardProps) {
  const locations = useLocations()
  const categories = useCategories()
  const icons = useIconLookup()
  const frozen = categories.find((c) => c.slug === 'frozen')?.id
  const auto = hit ? defaultLocation(hit, locations, frozen) : undefined
  const [where, setWhere] = useState<string>()
  const loc = locations.find((l) => l.id === where) ?? auto
  const code = 'code' in state ? state.code : undefined
  const gs1: Expiry =
    code?.expiresOn && code.expiryKind ? { on: code.expiresOn, kind: code.expiryKind } : null
  const [expiry, setExpiry] = useState<Expiry>(gs1)
  const shelf = useShelfDays(
    hit
      ? {
          ingredientId: hit.product?.ingredientId ?? hit.ingredientId ?? null,
          categoryId: hit.product?.categoryId ?? hit.categoryId ?? null,
          shelfLife: hit.product?.shelfLife ?? null,
        }
      : undefined,
    loc?.kind,
  )

  if (state.status === 'idle') return null
  if (state.status === 'invalid')
    return (
      <Card onDismiss={onDismiss}>
        <p className="m-0 text-expired">
          That isn't a barcode we can read{state.error === 'check_digit' ? ' (a digit is off)' : ''}
          . Try again.
        </p>
      </Card>
    )
  if (state.status === 'loading')
    return (
      <Card onDismiss={onDismiss}>
        <Chip>{state.code.display}</Chip>
        <p className="m-0 text-ink-muted" role="status">
          Looking it up…
        </p>
      </Card>
    )

  if (!hit)
    return (
      <Card onDismiss={onDismiss}>
        <Chip>{state.code.display}</Chip>
        <p className="t-body-sm m-0 text-ink-muted">
          {state.status === 'unknown' ? unknownText[state.reason] : unknownText.not_found}
        </p>
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold text-ink-muted">Name it</span>
          <ProductPicker
            context="inventory"
            autoFocus
            onPick={(it) =>
              onName({ productId: it.productId, name: it.name, ingredientId: it.ingredientId })
            }
          />
        </div>
      </Card>
    )

  const now = today()
  const picks: [string, Expiry][] = [
    ...(gs1
      ? [
          [`${gs1.kind === 'use_by' ? 'Use by' : 'Best before'} ${shortDate(gs1.on)}`, gs1] as [
            string,
            Expiry,
          ],
        ]
      : []),
    ['Estimate', null],
    ['+3 days', { on: addDays(now, 3), kind: 'best_before' }],
    ['+2 wks', { on: addDays(now, 14), kind: 'best_before' }],
  ]
  const same = (a: Expiry, b: Expiry) => a?.on === b?.on && a?.kind === b?.kind
  const custom = expiry && !picks.some(([, p]) => same(p, expiry))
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
  const line = (next: boolean) =>
    onAdd(scanLine(uuidv7(), state, hit, loc?.id ?? null, expiry), next)

  return (
    <Card onDismiss={onDismiss}>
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
      {locations.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className="text-[13px] font-semibold text-ink-muted">Where</span>
          <Segmented
            aria-label="Where"
            value={loc?.id ?? ''}
            onValueChange={setWhere}
            options={locations
              .slice()
              .sort((a, b) => a.sort - b.sort)
              .map((l) => ({ value: l.id, label: l.name }))}
          />
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-semibold text-ink-muted">
          {gs1?.kind === 'use_by' ? 'Use by' : 'Best before'}
          {shelf ? ` (estimate: ${keepsLabel(shelf)})` : ''}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {picks.map(([label, p]) => (
            <Button
              key={label}
              size="sm"
              variant={same(expiry, p) ? 'primary' : 'secondary'}
              aria-pressed={same(expiry, p)}
              onClick={() => setExpiry(p)}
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
              value={custom ? expiry.on : ''}
              onChange={(e) =>
                setExpiry(e.target.value ? { on: e.target.value, kind: 'best_before' } : null)
              }
            />
          </label>
        </div>
      </div>
      <div className="flex gap-2.5">
        <Button variant="secondary" className="flex-1" onClick={() => line(true)}>
          <ScanBarcode aria-hidden />
          Add & scan next
        </Button>
        <Button className="flex-1" onClick={() => line(false)}>
          Add
        </Button>
      </div>
    </Card>
  )
}

function Card({ children, onDismiss }: { children: ReactNode; onDismiss: () => void }) {
  return (
    <section
      aria-label="Scanned code"
      aria-live="polite"
      className="relative flex flex-col gap-3.5 rounded-lg bg-surface p-4 shadow-card"
    >
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-2 right-2"
        aria-label="Not this one"
        onClick={onDismiss}
      >
        <X aria-hidden />
      </Button>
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
