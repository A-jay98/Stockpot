import { useLiveQuery } from 'dexie-react-hooks'
import { Check, ScanBarcode, X } from 'lucide-react'
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { db } from '../../../offline/db'
import { Button, cn, toast } from '../../../ui'
import { FoodIcon } from '../../../ui/food-icons'
import { ItemAutocomplete } from '../../add/ItemAutocomplete'
import { undoKitchenAdd, useAddToKitchen } from '../../add/useAddToKitchen'
import { foodIconFor, useIconLookup } from '../../catalog/icons'
import type { PickedItem } from '../../catalog/picked'
import { usePlaceContext } from '../place'
import { FillScanner } from './FillScanner'
import {
  type Added,
  type FillStep,
  fillSteps,
  matchTiles,
  onStep,
  shelfProducts,
  shelfTiles,
  type Tile,
  tileOn,
  tileTap,
} from './steps'

const chip =
  'inline-flex items-center gap-1.5 rounded-full bg-brand-soft px-2.5 py-[5px] text-[13px] font-semibold text-brand [&_svg]:size-3.5'

/**
 * Fill your kitchen (`/kitchen/fill`, architecture-ux-aplus §5): shelf by shelf, scan barcodes,
 * search, or tap quick adds. Every add is written straight away as an offline-safe
 * `inventory.stock.add` ("Some", estimated expiry), so leaving early keeps what was added; a tapped
 * tile taps off again (the add is taken back). Nothing here writes an alias.
 */
export function FillKitchenPage() {
  const navigate = useNavigate()
  // Both read together, undefined while loading: tiles need the catalog, adds need the places.
  const places = usePlaceContext()
  const catalog = useLiveQuery(async () => {
    const [ingredients, categories, products, stats] = await Promise.all([
      db.ingredient.toArray(),
      db.category.toArray(),
      db.product.toArray(),
      db.product_stat.toArray(),
    ])
    return { ingredients, categories, products, stats }
  }, [])
  const addToKitchen = useAddToKitchen(places)
  const icons = useIconLookup()

  const steps = useMemo(() => fillSteps(places?.locations ?? []), [places])
  const [index, setIndex] = useState(0)
  const [added, setAdded] = useState<Added[]>([])
  const [query, setQuery] = useState('')
  const [scanning, setScanning] = useState(false)
  // A new key remounts the search field (focused) after "Type it instead" or a step change.
  const [field, setField] = useState({ key: 0, focus: false })

  const step: FillStep | undefined = steps[Math.min(index, steps.length - 1)]
  const ctx = useMemo(
    () => ({
      products: catalog?.products ?? [],
      stats: catalog?.stats ?? [],
      ingredients: new Map((catalog?.ingredients ?? []).map((i) => [i.id, i])),
      ingredientsBySlug: new Map((catalog?.ingredients ?? []).map((i) => [i.slug, i])),
      categories: new Map((catalog?.categories ?? []).map((c) => [c.id, c])),
    }),
    [catalog],
  )
  // The household's own tiles per shelf, fixed the first time the shelf shows with data loaded.
  const ownTiles = useRef(new Map<string, string[]>())
  const ready = !!places && !!catalog
  const tiles = useMemo(() => {
    if (!step || !ready) return []
    let own = ownTiles.current.get(step.id)
    if (!own) {
      own = shelfProducts(step, ctx).map((p) => p.id)
      ownTiles.current.set(step.id, own)
    }
    return shelfTiles(step, ctx, own)
  }, [step, ctx, ready])
  const shown = matchTiles(tiles, query)

  const put = useCallback(
    (picked: PickedItem, via: Added['via'], key: string | undefined, size?: string) => {
      if (!step) return
      const r = addToKitchen(picked, { locationId: step.location.id })
      if (!r) {
        toast({ title: "Couldn't add that here.", tone: 'error' })
        return
      }
      const entry: Added = {
        key: key ?? `${via}:${r.stockId}`,
        stockId: r.stockId,
        name: r.name,
        step: step.id,
        via,
        ...(size ? { size } : {}),
      }
      setAdded((a) => [...a, entry])
      return { ...entry, productId: r.productId }
    },
    [step, addToKitchen],
  )

  const takeBack = (entry: Added) => {
    undoKitchenAdd(entry.stockId)
    setAdded((a) => a.filter((x) => x !== entry))
  }

  const tap = (tile: Tile) => {
    const t = tileTap(added, tile.key)
    if (t.op === 'remove') takeBack(t.entry)
    else put(tile.picked, 'tile', tile.key)
  }

  const leave = (to: string, done: boolean) => {
    const n = added.length
    void navigate(to)
    if (done)
      toast({ title: `Kitchen filled · ${n} ${n === 1 ? 'item' : 'items'}`, tone: 'success' })
    else if (n > 0) toast({ title: `Kept ${n} in the Kitchen`, tone: 'success' })
  }

  if (!places || !catalog)
    return (
      <Shell onClose={() => leave('/kitchen', false)} stepNo={0} total={0}>
        <p className="t-body-sm m-0 text-ink-muted" role="status">
          Opening your kitchen…
        </p>
      </Shell>
    )
  if (!step)
    return (
      <Shell onClose={() => leave('/kitchen', false)} stepNo={0} total={0}>
        <section className="flex flex-col items-start gap-3 rounded-lg bg-surface p-5 shadow-card">
          <h1 className="t-title m-0 font-display">Add a place first</h1>
          <p className="t-body-sm m-0 text-ink-muted">
            Your household has no fridge, freezer or pantry yet. Add one, then fill it.
          </p>
          <Button asChild>
            <Link to="/settings/locations">Places</Link>
          </Button>
        </section>
      </Shell>
    )

  const at = steps.indexOf(step)
  const last = at === steps.length - 1
  const stepScans = onStep(added, step.id, 'scan')
  const stepSearched = onStep(added, step.id, 'search')
  const go = (to: number) => {
    setIndex(to)
    setQuery('')
    setField((f) => ({ key: f.key + 1, focus: false }))
    document.getElementById('fill-kitchen')?.scrollTo?.({ top: 0 })
  }

  return (
    <Shell
      onClose={() => leave('/kitchen', false)}
      stepNo={at + 1}
      total={steps.length}
      inert={scanning}
      overlay={
        scanning && (
          <FillScanner
            stepTitle={step.title}
            scans={stepScans}
            onAdd={(picked, size) => put(picked, 'scan', undefined, size)}
            onUndo={takeBack}
            onClose={() => setScanning(false)}
            onTypeInstead={() => {
              setScanning(false)
              setQuery('')
              setField((f) => ({ key: f.key + 1, focus: true }))
            }}
          />
        )
      }
    >
      <div className="flex gap-1.5" aria-hidden>
        {steps.map((s, i) => (
          <span
            key={s.id}
            className={cn(
              'h-1.5 flex-1 rounded-full',
              i === at ? 'bg-brand' : i < at ? 'bg-brand/45' : 'bg-border',
            )}
          />
        ))}
      </div>
      <div>
        <h1 className="m-0 font-display text-[30px] leading-9">{step.title}</h1>
        <p className="t-body-sm m-0 mt-1 text-ink-muted">
          Scan barcodes, search, or tap a suggestion. Rough is fine, fix amounts later.{' '}
          {added.length} so far.
        </p>
      </div>

      <button
        type="button"
        onClick={() => setScanning(true)}
        className="flex w-full items-center gap-3 rounded-[16px] border-0 bg-brand p-3.5 text-left text-on-brand"
      >
        <span className="grid size-11 shrink-0 place-items-center rounded-[12px] bg-white/20">
          <ScanBarcode aria-hidden className="size-6" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[16px] font-bold">Scan barcodes</span>
          <span className="block text-[13px] opacity-90">
            Fastest for packaged food. Each scan goes to {step.location.name}.
          </span>
        </span>
        {stepScans.length > 0 && (
          <span className="rounded-full bg-white/20 px-2.5 py-1 text-[13px] font-bold">
            {stepScans.length}
          </span>
        )}
      </button>
      {stepScans.length > 0 && (
        <ul aria-label="Scanned" className="m-0 flex list-none flex-wrap gap-2 p-0">
          {stepScans.map((a) => (
            <li key={a.key} className={chip}>
              <ScanBarcode aria-hidden />
              {a.name}
            </li>
          ))}
        </ul>
      )}

      <ItemAutocomplete
        key={field.key}
        label="Search or add"
        placeholder="Search or add anything"
        autoFocus={field.focus}
        onQueryChange={setQuery}
        onPick={(it) => put(it, 'search', undefined)}
        onSubmitText={(it) => put(it, 'search', undefined)}
      />
      {stepSearched.length > 0 && (
        <ul aria-label="Added" className="m-0 flex list-none flex-wrap gap-2 p-0">
          {stepSearched.map((a) => (
            <li key={a.key} className={chip}>
              <Check aria-hidden />
              {a.name}
              <button
                type="button"
                aria-label={`Take back ${a.name}`}
                onClick={() => takeBack(a)}
                className="-mr-1 grid size-5 place-items-center rounded-full border-0 bg-transparent p-0 text-brand"
              >
                <X aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}

      <section aria-labelledby="fill-tiles" className="flex flex-col gap-2.5">
        <h2 id="fill-tiles" className="t-label m-0 text-ink-muted">
          {query.trim() ? 'Matches' : `Quick adds for your ${step.title.toLowerCase()}`}
        </h2>
        {shown.length > 0 ? (
          <div className="grid grid-cols-3 gap-2.5">
            {shown.map((tile) => {
              const on = tileOn(added, tile.key)
              return (
                <button
                  key={tile.key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => tap(tile)}
                  className={cn(
                    'relative flex min-h-[92px] flex-col items-center justify-center gap-1.5 rounded-[14px] border-[1.5px] px-1.5 py-2.5 text-center text-[13px] leading-4 font-semibold',
                    on
                      ? 'border-brand bg-brand-soft text-brand'
                      : 'border-border bg-surface text-ink',
                  )}
                >
                  {on && (
                    <span className="absolute top-1.5 right-1.5 grid size-5 place-items-center rounded-full bg-brand text-on-brand">
                      <Check aria-hidden className="size-3.5" />
                    </span>
                  )}
                  <FoodIcon
                    k={foodIconFor(
                      {
                        icon: tile.icon,
                        ingredientId: tile.picked.ingredientId,
                        categoryId: tile.picked.categoryId,
                      },
                      icons,
                    )}
                    size={30}
                  />
                  <span>{tile.label}</span>
                </button>
              )
            })}
          </div>
        ) : (
          <p className="t-body-sm m-0 text-ink-muted">
            No quick add by that name. Pick it from the suggestions, or press Enter to add it as
            typed.
          </p>
        )}
      </section>

      <div className="fixed inset-x-0 bottom-0 z-10 flex gap-2.5 border-t border-border bg-surface px-4 pt-3 pb-[max(14px,env(safe-area-inset-bottom))] md:left-[232px]">
        <Button variant="ghost" onClick={() => (at === 0 ? leave('/kitchen', false) : go(at - 1))}>
          {at === 0 ? 'Skip' : 'Back'}
        </Button>
        <Button className="flex-1" onClick={() => (last ? leave('/kitchen', true) : go(at + 1))}>
          {last
            ? `Done · ${added.length} ${added.length === 1 ? 'item' : 'items'}`
            : `Next: ${steps[at + 1]?.title}`}
        </Button>
      </div>
    </Shell>
  )
}

function Shell({
  onClose,
  stepNo,
  total,
  inert = false,
  overlay,
  children,
}: {
  onClose: () => void
  stepNo: number
  total: number
  /** The scanner is open over it: nothing here takes focus or clicks. */
  inert?: boolean
  overlay?: ReactNode
  children: ReactNode
}) {
  return (
    // Over the tab bar: a focused flow with its own footer.
    <div
      id="fill-kitchen"
      className="fixed inset-0 z-40 overflow-y-auto bg-bg md:static md:z-auto md:overflow-visible"
    >
      <div
        inert={inert}
        className="mx-auto flex w-full max-w-[560px] flex-col gap-4 px-4 pt-[max(12px,env(safe-area-inset-top))] pb-[120px]"
      >
        <header className="flex items-center justify-between">
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="grid size-10 place-items-center rounded-full border-0 bg-surface-2 text-ink [&_svg]:size-5"
          >
            <X aria-hidden />
          </button>
          <span className="font-bold">Fill your kitchen</span>
          <span className="w-10 text-right text-[13px] font-semibold text-ink-muted">
            {total > 0 ? `${stepNo}/${total}` : ''}
          </span>
        </header>
        {children}
      </div>
      {overlay}
    </div>
  )
}
