import { useLiveQuery } from 'dexie-react-hooks'
import { ArrowLeft, Check, Replace, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { v7 } from 'uuid'
import { Page } from '../../app/Page'
import { format } from '../../lib/units'
import type { CommandPayloads } from '../../offline/commands'
import { dispatch } from '../../offline/outbox'
import type { PlanEntry, RecipeLine, StockItem, StockLevel } from '../../offline/replica'
import { Badge, Button, cn, Field, Segmented, Stepper, Switch, Textarea, toast } from '../../ui'
import { today } from '../inventory/dates'
import { add, cmp, sub } from '../inventory/decimal'
import { expiryLabel, levelLabel, unitLabel } from '../inventory/status'
import { BlobImage } from '../photos/BlobImage'
import { PhotoPicker } from '../photos/PhotoPicker'
import { cookedOn, dayName, plannedEntry, plannedLeftovers, slotFree } from '../plan/cookPlan'
import { useMealPlanning } from '../plan/flag'
import { kitchenQty } from '../recipes/parts'
import { BATCHES, batchLabel, factorFor, type ScaledLine, scaleLines } from '../recipes/scale'
import { type CookData, useCookData } from './hooks'
import {
  applyTake,
  boughtRegularly,
  leftAfter,
  lineQty,
  matchingItems,
  suggest,
  type Take,
  usableSwaps,
  usesAll,
} from './plan'
import { Row, StorePortions, storeEntries, useStoreSplit } from './StorePortions'

type CookPayload = CommandPayloads['recipe.cook']

/** One recipe line's choices on the sheet. */
type LineState = {
  itemId: string | null
  take: Take | null
  /** The user changed the amount, so portion changes no longer re-suggest it. */
  edited: boolean
  needsAmount: boolean
  toList: boolean
  skip: boolean
  swapId: string | null
}

/** What the user changed on a line; everything else is suggested from stock and portions. */
type Override = {
  itemId?: string | null
  /** An amount the user set, for itemId (portion changes no longer re-suggest it). */
  take?: Take
  toList?: boolean
  skip?: boolean
  swapId?: string | null
}

type PlanContext = {
  recipeId: string
  stock: StockItem[]
  catalog: CookData['catalog']
  substitutions: CookData['substitutions']
}

type Resolved = {
  swap?: ReturnType<typeof usableSwaps>[number]
  candidates: StockItem[]
  item: StockItem | undefined
  state: LineState
}

/** A line's stock item and amount: the user's picks, else first-expiring stock and a suggestion. */
function resolveLine(l: RecipeLine, o: Override | undefined, c: PlanContext): Resolved {
  const swapId = o?.swapId ?? null
  const swap = swapId
    ? usableSwaps(l, c.recipeId, c.substitutions, c.stock, c.catalog).find(
        (x) => x.sub.id === swapId,
      )
    : undefined
  const candidates = swap ? swap.items : matchingItems(l.ingredient_id, c.stock, c.catalog)
  const item = candidates.find((x) => x.id === o?.itemId) ?? candidates[0]
  const empty: LineState = {
    itemId: null,
    take: null,
    edited: false,
    needsAmount: false,
    toList: false,
    skip: false,
    swapId,
  }
  if (!item) return { swap, candidates, item, state: empty }
  const own = o?.take && o.itemId === item.id ? o.take : undefined
  const sug = own
    ? { take: own, needsAmount: false }
    : suggest(item, l, lineQty(l), c.catalog, swap?.ratio)
  return {
    swap,
    candidates,
    item,
    state: {
      itemId: item.id,
      take: sug.take,
      edited: !!own,
      needsAmount: sug.needsAmount,
      toList: o?.toList ?? boughtRegularly(item, c.catalog),
      skip: o?.skip ?? false,
      swapId,
    },
  }
}

const LEVELS: StockLevel[] = ['full', 'most', 'half', 'low', 'almost_out']

/** Required lines (not optional, not an assumed staple) are what a cook deducts. */
const required = (lines: RecipeLine[]) => lines.filter((l) => !l.optional && !l.staple)

const qtyLabel = (q: string, unit: string | null | undefined) =>
  [kitchenQty(q), unitLabel(unit ?? null)].filter(Boolean).join(' ')

function stepFor(unit: string | null): string {
  switch (unit) {
    case 'g':
    case 'ml':
      return '25'
    case 'kg':
    case 'l':
      return '0.1'
    case 'lb':
    case 'cup':
    case 'bunch':
      return '0.25'
    case 'tbsp':
    case 'tsp':
      return '0.5'
    default:
      return '1'
  }
}

/** The plan entry this cook is for; none while meal planning is off. */
function usePlannedCook(recipeId: string, asked: string | null): PlanEntry | undefined {
  const enabled = useMealPlanning()
  // Kept once found: saving the cook would otherwise unlink it under the page.
  const [found, setFound] = useState<PlanEntry>()
  useEffect(() => {
    let live = true
    if (enabled) void plannedEntry(recipeId, asked).then((e) => live && setFound(e))
    return () => {
      live = false
    }
  }, [enabled, recipeId, asked])
  return enabled ? found : undefined
}

/** The cook sheet (architecture-m2 §9): what was used, leftovers to store, one recipe.cook command. */
export function CookPage() {
  const { id } = useParams()
  const data = useCookData(id)
  const back = (
    <Button asChild variant="secondary" size="icon" aria-label="Back to the recipe">
      <Link to={id ? `/recipes/${id}` : '/cook'}>
        <ArrowLeft aria-hidden />
      </Link>
    </Button>
  )
  if (data === undefined) return <Page title="I cooked this" actions={back} />
  if (data === null)
    return (
      <Page title="I cooked this" actions={back}>
        <p className="t-body-sm m-0 text-ink-muted">This recipe isn't here any more.</p>
      </Page>
    )
  return <CookSheet data={data} back={back} />
}

function CookSheet({ data, back }: { data: CookData; back: ReactNode }) {
  const { recipe, version, stock, catalog, locations, lists, substitutions } = data
  const navigate = useNavigate()
  const servings = version.servings ?? recipe.servings ?? null
  const [params] = useSearchParams()
  const wanted = Number(params.get('portions'))
  const planned = usePlannedCook(recipe.id, params.get('plan'))
  const [counts, setCounts] = useState(true)
  // Cooked without coming from the plan, on a later day than planned: the switch decides.
  const later = !!planned && !params.get('plan') && planned.date > today()
  const link = planned && (!later || counts) ? planned : undefined
  const on = cookedOn(params.get('on'))
  // Cooked early: the planned dinner moves to today, if today's is free.
  const leftovers = useLiveQuery(async () => {
    if (!link) return undefined
    const moves = later && (await slotFree(today(), link.slot))
    return plannedLeftovers(moves ? { ...link, date: today() } : link, on)
  }, [link, later, on])
  const [chosen, setMade] = useState<number | null>(
    Number.isInteger(wanted) && wanted >= 1 && wanted <= 100 ? wanted : null,
  )
  const made =
    chosen ??
    (link
      ? Math.min(link.people * link.span, 100)
      : servings && servings > 0
        ? Math.min(servings, 100)
        : 2)
  // Recipes that don't say how many they serve scale by batch (×2 from the recipe page).
  const x = Number(params.get('x'))
  const batch = !servings && BATCHES.includes(x) ? x : 1
  const factor = servings ? factorFor(servings, made) : batch
  const { ingredients } = catalog
  const lines = useMemo(
    () => scaleLines(required(version.ingredients), factor, (id) => ingredients.get(id)?.slug),
    [version.ingredients, factor, ingredients],
  )
  const fridge = locations.find((l) => l.kind === 'fridge')
  const freezer = locations.find((l) => l.kind === 'freezer')
  const split = useStoreSplit(made, link?.people ?? 0)
  const { fridgeN, toFreezer } = split
  const [photos, setPhotos] = useState<string[]>([])
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [overrides, setOverrides] = useState<Record<string, Override>>({})

  // Lines resolve in order against what earlier lines left, so two lines sharing an item
  // (garlic in the marinade and the sauce) show the right amount left.
  const resolved: Record<string, Resolved> = {}
  let working = stock
  for (const l of lines) {
    const r = resolveLine(l, overrides[l.line_id], {
      recipeId: recipe.id,
      stock: working,
      catalog,
      substitutions,
    })
    resolved[l.line_id] = r
    const { item } = r
    const { take, skip } = r.state
    if (!item || !take || skip) continue
    const next = applyTake(item, take)
    working = next
      ? working.map((x) => (x.id === item.id ? next : x))
      : working.filter((x) => x.id !== item.id)
  }
  const state = Object.fromEntries(lines.map((l) => [l.line_id, resolved[l.line_id]?.state]))

  const patch = (lineId: string, p: Override) =>
    setOverrides((prev) => ({ ...prev, [lineId]: { ...prev[lineId], ...p } }))

  const stored = fridgeN + toFreezer
  const uses = lines.flatMap((l) => {
    const s = state[l.line_id]
    const item = resolved[l.line_id]?.item
    if (!s || !item || !s.take || s.skip) return []
    if (s.take.kind === 'exact' && cmp(s.take.quantity, '0') <= 0) return []
    if (s.take.kind === 'whole' && !s.take.finished) return []
    return [{ line: l, item, s, take: s.take }]
  })

  async function submit() {
    setBusy(true)
    const session = v7()
    const list = lists[0]
    const existing = [...catalog.products.values()].find((p) => p.recipeId === recipe.id)
    const payload: CookPayload = {
      id: session,
      recipeId: recipe.id,
      versionId: version.id,
      cookedOn: on,
      planEntryId: link?.id ?? null,
      portionsMade: made,
      leftoverProductId: stored > 0 ? (existing?.id ?? v7()) : null,
      uses: uses.map(({ line, item, s, take }) => {
        const all = usesAll(item, take)
        return {
          lineId: line.line_id,
          stockItemId: item.id,
          eventId: v7(),
          ...(all || take.kind === 'whole'
            ? { finished: true }
            : take.kind === 'exact'
              ? { quantity: take.quantity }
              : take.kind === 'portions'
                ? { portions: take.portions }
                : { level: take.level as StockLevel }),
          toShopping: all && s.toList && list ? { id: v7(), listId: list.id } : null,
        }
      }),
      store: storeEntries(split, fridge, freezer, v7),
      subs: lines.flatMap((l) => {
        const sw = state[l.line_id]?.swapId
        return sw ? [{ lineId: l.line_id, substitutionId: sw }] : []
      }),
      photos: photos.map((ref) => ({ id: v7(), blobRef: ref })),
      note: note.trim() || null,
    }
    let movedFrom: PlanEntry | undefined
    try {
      if (later && link && (await slotFree(today(), link.slot))) {
        movedFrom = link
        await dispatch('plan.entry.move', { id: link.id, date: today(), slot: link.slot })
      }
      await dispatch('recipe.cook', payload)
    } finally {
      setBusy(false)
    }
    const parts = [
      `Updated ${uses.length} ${uses.length === 1 ? 'item' : 'items'}`,
      stored > 0 ? `${stored} ${stored === 1 ? 'portion' : 'portions'} stored` : '',
    ].filter(Boolean)
    toast({
      title: parts.join(' · '),
      tone: 'success',
      duration: 10000,
      action: {
        label: 'Undo',
        onClick: () => {
          void dispatch('recipe.cook.undo', { id: session })
          if (movedFrom)
            void dispatch('plan.entry.move', {
              id: movedFrom.id,
              date: movedFrom.date,
              slot: movedFrom.slot,
            })
        },
      },
    })
    navigate(params.get('plan') ? '/cook' : `/recipes/${recipe.id}`)
  }

  return (
    <Page title="I cooked this" actions={back}>
      <section
        aria-label="Portions"
        className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card"
      >
        <div>
          <h2 className="t-title m-0 text-[20px]">{recipe.title}</h2>
          {servings ? (
            <span className="t-body-sm text-ink-muted">
              Recipe makes {servings} {servings === 1 ? 'portion' : 'portions'}
            </span>
          ) : null}
        </div>
        <Row
          label="Portions made"
          hint="How many servings this batch makes"
          control={
            <Stepper
              label="portions made"
              value={String(made)}
              onMinus={() => setMade(Math.max(1, made - 1))}
              onPlus={() => setMade(Math.min(100, made + 1))}
            />
          }
        />
        {later && planned ? (
          <Row
            label={`Counts as ${dayName(planned.date)}'s ${planned.slot}`}
            control={
              <Switch
                aria-label={`Counts as ${dayName(planned.date)}'s ${planned.slot}`}
                checked={counts}
                onCheckedChange={setCounts}
              />
            }
          />
        ) : null}
      </section>

      <div className="flex items-baseline justify-between gap-2 px-0.5">
        <h2 className="m-0 text-[17px] font-semibold">What you used</h2>
        <span className="t-body-sm text-ink-muted">
          {servings
            ? `Scaled to ${made} ${made === 1 ? 'portion' : 'portions'}`
            : batch !== 1
              ? `Scaled ${batchLabel(batch)}`
              : ''}
        </span>
      </div>
      {lines.length === 0 ? (
        <p className="t-body-sm m-0 text-ink-muted">
          This recipe has no ingredients to take from stock.
        </p>
      ) : (
        <ul
          aria-label="Ingredients used"
          className="m-0 flex list-none flex-col rounded-lg bg-surface p-0 shadow-card"
        >
          {lines.map((l) => (
            <UseRow
              key={l.line_id}
              line={l}
              s={state[l.line_id]}
              data={data}
              plan={resolved[l.line_id] as Resolved}
              onChange={(p) => patch(l.line_id, p)}
            />
          ))}
        </ul>
      )}

      <StorePortions
        split={split}
        fridge={fridge}
        freezer={freezer}
        on={on}
        plan={link ? { people: link.people, leftovers } : undefined}
      />

      <section
        aria-label="Photo and note"
        className="flex flex-col gap-3 rounded-lg bg-surface p-4 shadow-card"
      >
        <span className="font-semibold">Photo</span>
        <PhotoPicker
          className="[&>button]:flex-1"
          onPicked={(refs) => setPhotos((p) => [...p, ...refs].slice(0, 10))}
        />
        {photos.length > 0 ? (
          <div className="grid grid-cols-4 gap-2">
            {photos.map((ref) => (
              <div key={ref} className="relative">
                <BlobImage
                  blobRef={ref}
                  w={256}
                  alt="Photo of this cook"
                  className="aspect-square w-full rounded-md object-cover"
                />
                <button
                  type="button"
                  aria-label="Remove photo"
                  className="absolute top-1 right-1 grid size-6 place-items-center rounded-full bg-ink/70 text-bg [&_svg]:size-3.5"
                  onClick={() => setPhotos((p) => p.filter((x) => x !== ref))}
                >
                  <X aria-hidden />
                </button>
              </div>
            ))}
          </div>
        ) : null}
        <Field label="Note">
          {(f) => (
            <Textarea
              {...f}
              value={note}
              maxLength={2000}
              placeholder="How did it turn out?"
              onChange={(e) => setNote(e.target.value)}
            />
          )}
        </Field>
      </section>

      <div className="sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 -mx-4 border-t border-border bg-bg px-4 py-3 md:bottom-0 md:-mx-8 md:flex md:justify-end md:px-8">
        <Button block className="md:w-auto" disabled={busy} onClick={() => void submit()}>
          <Check aria-hidden />
          {stored > 0
            ? `Update stock and store ${stored} ${stored === 1 ? 'portion' : 'portions'}`
            : 'Update stock'}
        </Button>
      </div>
    </Page>
  )
}

function itemLabel(it: StockItem, data: CookData): string {
  const p = data.catalog.products.get(it.productId)
  const loc = data.locations.find((l) => l.id === it.locationId)
  const amount =
    it.amountKind === 'exact'
      ? qtyLabel(it.quantity ?? '0', it.unit)
      : it.amountKind === 'portions'
        ? `${it.portions} portions`
        : it.level
          ? levelLabel[it.level]
          : ''
  return [
    p?.name ?? 'Item',
    amount,
    loc?.name,
    it.expiresOn ? expiryLabel(it.expiresOn, today()) : '',
  ]
    .filter(Boolean)
    .join(' · ')
}

function UseRow({
  line,
  s,
  data,
  plan,
  onChange,
}: {
  line: ScaledLine
  s: LineState | undefined
  data: CookData
  plan: Resolved
  onChange: (p: Override) => void
}) {
  const { swap, candidates, item } = plan
  const need = lineQty(line)
  const recipeAmount = need ? qtyLabel(format(need), line.unit) : ''
  const swaps = item
    ? []
    : usableSwaps(line, data.recipe.id, data.substitutions, data.stock, data.catalog)
  const swapName = swap ? data.catalog.ingredients.get(swap.ingredientId)?.name : undefined
  const take = s?.take
  const all = item && take ? usesAll(item, take) : false
  const left = item && take ? leftAfter(item, take) : null

  const header = (
    <span className="flex min-w-0 flex-col">
      <span className="font-semibold">{line.name}</span>
      <span className="text-[12.5px] text-ink-muted">
        {swap
          ? `Swapped for ${swapName ?? swap.sub.note ?? 'a substitute'}`
          : recipeAmount
            ? `Recipe: ${recipeAmount}`
            : 'Recipe: to taste'}
      </span>
    </span>
  )

  if (!item || !take) {
    return (
      <li className={cn('flex flex-col gap-2 border-border px-4 py-3 opacity-80 [&+&]:border-t')}>
        <div className="flex items-center justify-between gap-2.5">
          {header}
          <Badge>Not in stock</Badge>
        </div>
        {swaps.map((sw) => (
          <Button
            key={sw.sub.id}
            variant="secondary"
            size="sm"
            className="self-start"
            onClick={() => onChange({ swapId: sw.sub.id, itemId: null, take: undefined })}
          >
            <Replace aria-hidden />
            Swap for {data.catalog.ingredients.get(sw.ingredientId)?.name ?? 'substitute'}
          </Button>
        ))}
      </li>
    )
  }

  const setTake = (t: Take) => onChange({ take: t, itemId: item.id })
  const unit = item.unit
  const step = stepFor(unit)

  return (
    <li
      className={cn(
        'flex flex-col gap-2 border-border px-4 py-3 [&+&]:border-t',
        s?.skip && 'opacity-60',
      )}
    >
      <div className="flex items-center justify-between gap-2.5">
        {header}
        {s?.skip ? null : take.kind === 'level' || take.kind === 'whole' ? null : (
          <Stepper
            label={line.name}
            value={take.kind === 'exact' ? qtyLabel(take.quantity, unit) : `${take.portions}`}
            onMinus={() =>
              take.kind === 'exact'
                ? setTake({
                    kind: 'exact',
                    quantity: cmp(take.quantity, step) <= 0 ? '0' : sub(take.quantity, step),
                  })
                : setTake({ kind: 'portions', portions: Math.max(1, take.portions - 1) })
            }
            onPlus={() =>
              take.kind === 'exact'
                ? setTake({
                    kind: 'exact',
                    quantity:
                      cmp(add(take.quantity, step), item.quantity ?? '0') > 0
                        ? (item.quantity ?? '0')
                        : add(take.quantity, step),
                  })
                : setTake({
                    kind: 'portions',
                    portions: Math.min(item.portions ?? 1, take.portions + 1),
                  })
            }
          />
        )}
      </div>
      {candidates.length > 1 ? (
        <select
          aria-label={`Stock item for ${line.name}`}
          className="h-9 rounded-md border border-border bg-surface px-2 text-[13px]"
          value={item.id}
          onChange={(e) => onChange({ itemId: e.target.value, take: undefined })}
        >
          {candidates.map((c) => (
            <option key={c.id} value={c.id}>
              {itemLabel(c, data)}
            </option>
          ))}
        </select>
      ) : (
        <span className="text-[12.5px] text-ink-muted">From {itemLabel(item, data)}</span>
      )}
      {take.kind === 'level' && !s?.skip ? (
        <Segmented
          aria-label={`Level of ${line.name} after cooking`}
          value={take.level}
          onValueChange={(v) => setTake({ kind: 'level', level: v })}
          options={[
            ...LEVELS.slice(item.level ? LEVELS.indexOf(item.level) + 1 : 0).map((l) => ({
              value: l as StockLevel | 'finished',
              label: levelLabel[l],
            })),
            { value: 'finished' as const, label: 'Finished' },
          ]}
        />
      ) : null}
      {take.kind === 'whole' && !s?.skip ? (
        <Segmented
          aria-label={`${line.name} after cooking`}
          value={take.finished ? 'finished' : 'left'}
          onValueChange={(v) => setTake({ kind: 'whole', finished: v === 'finished' })}
          options={[
            { value: 'left', label: 'Some left' },
            { value: 'finished', label: 'Finished' },
          ]}
        />
      ) : null}
      {s?.needsAmount && !s.skip ? (
        <Badge tone="soon" className="self-start">
          Set amount: recipe says {recipeAmount || 'to taste'}
        </Badge>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-ink-muted">
        {s?.skip ? (
          <span>Not taken from stock</span>
        ) : all ? (
          <span className="flex items-center gap-2">
            <span className="font-semibold text-low">Uses it all.</span> Add to shopping list?
            <Switch
              aria-label={`Add ${line.name} to the shopping list`}
              checked={!!s?.toList}
              onCheckedChange={(on) => onChange({ toList: on, itemId: item.id })}
            />
          </span>
        ) : take.kind === 'whole' ? (
          <span>Stays in stock</span>
        ) : (
          <span>
            Leaves{' '}
            <b className="text-ink">
              {take.kind === 'exact' && left
                ? qtyLabel(left, unit)
                : take.kind === 'portions'
                  ? `${left} portions`
                  : left
                    ? levelLabel[left as StockLevel]
                    : ''}
            </b>{' '}
            in stock
          </span>
        )}
        <Button
          variant="link"
          size="sm"
          onClick={() => onChange({ skip: !s?.skip, itemId: item.id })}
        >
          {s?.skip ? 'Use it' : 'Skip'}
        </Button>
      </div>
    </li>
  )
}
