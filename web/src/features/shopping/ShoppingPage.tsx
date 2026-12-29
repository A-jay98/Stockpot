import {
  Check,
  Link2,
  List,
  ListPlus,
  Plus,
  ScanBarcode,
  ShoppingCart,
  Trash2,
  Undo2,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { v7 as uuidv7 } from 'uuid'
import { Page } from '../../app/Page'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { Product, Store } from '../../offline/replica'
import { Button, cn, Segmented, Sheet, SheetContent, toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { SwipeRow } from '../../ui/swipe-row'
import { ItemAutocomplete, useAddSheet } from '../add'
import { useMe } from '../auth/session'
import {
  useCategories,
  useLocations,
  useProductStats,
  useProducts,
  useStores,
} from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import { type MatchState, matchState, matchWorthShowing } from '../catalog/match'
import type { PickedItem } from '../catalog/picked'
import { guessList, isCountUnit, listQty } from '../catalog/suggest'
import { useMembers } from '../household/members'
import { shoppersNow, shopperText, watchText } from '../household/presence'
import { today as todayOf } from '../inventory/dates'
import { placeContext } from '../inventory/place'
import { freshness } from '../inventory/status'
import { Tip } from '../onboarding'
import { useMealPlanning } from '../plan/flag'
import { slotKey } from '../plan/logic/slots'
import { ThawLine } from '../plan/slots/ThawLine'
import { usePlan } from '../plan/usePlan'
import { useRecipeTitles } from '../recipes/hooks'
import { cookTonight } from '../recipes/match/rank'
import { useRankedRecipes } from '../recipes/match/useKitchen'
import { ManageList } from '../settings/ManageList'
import { storeLook } from '../stores/brands'
import { StoreBadge, StoreChip } from '../stores/StoreChip'
import { useAllShoppingItems, useShoppingItems, useShoppingLists, useStockItems } from './hooks'
import { ItemSheet } from './ItemSheet'
import { groupRows, productNamed, productPick, type Row, toRows } from './items'
import { Avatar, EmptyList, NewDot, OriginLine, type Staple, SummaryRow } from './list/ListParts'
import { originMeta } from './list/origin'
import { isNewSince } from './list/seen'
import { STAPLES } from './list/staples'
import { addedSince } from './list/summary'
import { useListSeen } from './list/useListSeen'
import { FinishTrip } from './mode/FinishTrip'
import { useOpenTrip, useTrips } from './mode/hooks'
import { lastStore, storeOrder } from './mode/logic'
import { ShoppingMode } from './mode/ShoppingMode'
import { StorePicker } from './mode/StorePicker'
import { PutAwaySheet } from './PutAwaySheet'
import { needsSpot, putAwayRows } from './putAway'
import { ScanToAdd } from './ScanToAdd'
import { useAddToList } from './useAddToList'

export function ShoppingPage() {
  const lists = useShoppingLists()
  const [chosen, setChosen] = useState<string>()
  const list = lists.find((l) => l.id === chosen) ?? lists[0]
  const items = useShoppingItems(list?.id)
  const allItems = useAllShoppingItems()
  const products = useProducts()
  const stats = useProductStats()
  const stores = useStores()
  const locations = useLocations()
  const categories = useCategories()
  const stock = useStockItems()
  const recipeTitles = useRecipeTitles()

  const [by, setBy] = useState<'type' | 'store'>('type')
  const [storeFilter, setStoreFilter] = useState<string | null>(null)
  const [editing, setEditing] = useState<Row | null>(null)
  const [putAway, setPutAway] = useState(false)
  // Ticked outside shopping mode, with no usual spot: asked before it goes in.
  const [asking, setAsking] = useState<Row | null>(null)
  const putting = useRef(new Set<string>())
  const [managing, setManaging] = useState(false)
  const [scanning, setScanning] = useState(false)
  const addSheet = useAddSheet()
  const [swiped, setSwiped] = useState<string | null>(null)
  // Shopping mode: on while the user has an open trip (architecture-m3 §8).
  const me = useMe().data
  const trip = useOpenTrip(me?.user.id)
  const trips = useTrips()
  const [picking, setPicking] = useState<'start' | 'change' | null>(null)
  const [finishing, setFinishing] = useState(false)
  // Back to the List from shopping mode: the trip stays open ("Back to shopping").
  const [browsing, setBrowsing] = useState(false)
  const navigate = useNavigate()
  const pickerStores = useMemo(() => storeOrder(stores, trips, stats), [stores, trips, stats])
  const shopStore = trip ? trip.storeId : storeFilter

  const icons = useIconLookup()
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const storeById = useMemo(() => new Map(stores.map((s) => [s.id, s])), [stores])
  const rows = useMemo(() => toRows(items, productById), [items, productById])
  const inStore = (r: Row) =>
    !storeFilter || r.storeIds.length === 0 || r.storeIds.includes(storeFilter)
  const open = rows.filter((r) => !r.checkedAt && inStore(r))
  const cart = rows.filter((r) => r.checkedAt && !r.stockItemId)
  const groups = groupRows(open, by, categories, stores)

  const members = useMembers()
  const memberById = useMemo(() => new Map(members.map((m) => [m.id, m])), [members])
  const seenAt = useListSeen(me?.user.id)
  const planning = useMealPlanning()
  const plan = usePlan(planning)
  const planEntries = useMemo(() => new Map(plan?.entries.map((e) => [e.id, e])), [plan])
  const [now] = useState(() => new Date())
  const originCtx = {
    meId: me?.user.id,
    meName: me?.user.displayName,
    members: memberById,
    recipeTitles,
    planEntries,
    now,
  }
  const isNew = (r: Row) => isNewSince(r, seenAt, me?.user.id)
  const added = addedSince(rows.filter(inStore), seenAt, me?.user.id, memberById)
  const today = todayOf()
  const useSoon = stock.filter((s) => {
    const f = freshness(s, today)
    return f === 'soon' || f === 'expired'
  }).length
  const ranked = useRankedRecipes()
  // Tonight's dinner comes from the plan when there is one, else it's today's suggestion.
  const dinner = plan?.derived.slots.get(slotKey(today, 'dinner'))
  const planned = dinner?.entries[0]?.title ?? (dinner?.leftoverOf ? 'leftovers' : undefined)
  const suggested = ranked ? cookTonight(ranked)?.recipe.title : undefined
  const tonight = planned ?? suggested

  const guesses = useMemo(
    () => guessList({ products, stats, stockItems: stock, shoppingItems: allItems }),
    [products, stats, stock, allItems],
  )

  // On the List the filtered store wins, even with a trip open in the background.
  const addStore = trip && !browsing ? trip.storeId : (storeFilter ?? trip?.storeId ?? null)
  const addToList = useAddToList({ listId: list?.id, storeId: addStore })
  // The + sheet adds to the same list and store.
  const { setListView } = addSheet
  useEffect(() => {
    setListView({ listId: list?.id, storeId: addStore })
    return () => setListView(null)
  }, [setListView, list?.id, addStore])
  const add = (picked: PickedItem) => addToList(picked)

  // A new household's quick picks: what it usually buys once it has history, else the basics.
  const staples: Staple[] = (
    guesses.length > 0
      ? guesses.slice(0, 8).map((g) => ({
          key: g.productId,
          name: g.name,
          icon: iconFor({
            product: productById.get(g.productId) ?? null,
            text: '',
            categoryId: null,
          }),
          picked: g.item,
        }))
      : STAPLES.map((s) => ({
          key: s.name,
          name: s.name,
          icon: s.icon,
          picked: { name: s.name, storeIds: [] },
        }))
  ).map(({ picked, ...s }) => ({ ...s, onAdd: () => addToList(picked, { origin: 'staple' }) }))

  const confirmMatch = (product: Product, m: Extract<MatchState, { kind: 'confirm' }>) =>
    void dispatch('catalog.product.set_ingredient', {
      id: product.id,
      ingredientId: m.ingredient.id,
      extraIngredientIds: m.extras.map((i) => i.id),
    })

  const toggle = (r: Row) => {
    if (r.checkedAt) void dispatch('shopping.item.uncheck', { id: r.id })
    else if (!trip) {
      // A double tap must not put it away twice (the second Undo would point at nothing).
      if (putting.current.has(r.id)) return
      putting.current.add(r.id)
      void putAwayNow(r).finally(() => putting.current.delete(r.id))
    } else
      void dispatch('shopping.item.check', {
        id: r.id,
        tripId: trip.id,
        ...(shopStore ? { storeId: shopStore } : {}),
        ...productPick(r, products, uuidv7),
      })
  }
  // Not on a shopping trip: a tick goes straight into the Kitchen, asking only for an unknown spot.
  const putAwayNow = async (r: Row) => {
    const places = await placeContext(db)
    const product = r.product ?? productNamed(products, r.text)
    if (needsSpot(product, places)) {
      setAsking(r)
      return
    }
    const [stockItemId] = await putAwayRows(
      [r],
      () => ({
        locationId: '',
        expiresOn: r.expiresOn ?? '',
        noExpiry: false,
        expiresAfterAll: false,
      }),
      products,
      shopStore,
    )
    if (stockItemId) await putAwayToast(r, stockItemId)
  }
  const putAwayToast = async (r: Row, stockItemId: string) => {
    const stocked = await db.stock_item.get(stockItemId)
    const spot = stocked?.locationId ? await db.location.get(stocked.locationId) : undefined
    toast({
      title: `${r.title} put away in ${spot?.name ?? 'Kitchen'}`,
      duration: 8000,
      action: {
        label: 'Undo',
        onClick: () =>
          void (async () => {
            await dispatch('shopping.item.take_back', { id: r.id, stockItemId })
            await addAgain(r)
          })(),
      },
    })
  }

  const start = (storeId: string | null) => {
    setPicking(null)
    setBrowsing(false)
    if (picking === 'change' && trip) {
      if (storeId !== trip.storeId)
        void dispatch('shopping.trip.set_store', { id: trip.id, storeId })
      return
    }
    if (!list) return
    void dispatch('shopping.trip.start', { id: uuidv7(), listId: list.id, storeId })
  }
  // Not on the list but in the hand: it goes on the list and straight into the cart.
  const addWhileShopping = (picked: PickedItem) => {
    const r = add(picked)
    if (!r || !trip) return
    void dispatch('shopping.item.check', {
      id: r.itemId,
      tripId: trip.id,
      ...(trip.storeId ? { storeId: trip.storeId } : {}),
      productId: r.productId,
    })
  }
  // Put away from Finish trip: the trip ended (teaching the store's walking order).
  const finished = (n: number, receipt: boolean) => {
    setBrowsing(false)
    if (n > 0) {
      toast({ title: receipt ? `${n} put away · receipt saved` : `${n} put away in Kitchen` })
      void navigate('/kitchen')
    }
  }
  const shoppers = shoppersNow(trips, me?.user.id, memberById, storeById, allItems)

  // Swipe left: one more of it (packages and pieces only), or remove it with an undo.
  const countable = (r: Row) => isCountUnit(r.unit ?? 'ea')
  const bump = (r: Row) =>
    void dispatch('shopping.item.update', {
      id: r.id,
      qty: String(Math.round(Number(r.qty) || 1) + 1),
      ...(r.unit ? {} : { unit: 'ea' }),
    })
  const remove = (r: Row) => {
    void dispatch('shopping.item.delete', { id: r.id })
    toast({
      title: `Removed ${r.title}`,
      tone: 'info',
      action: { label: 'Undo', onClick: () => void addAgain(r) },
    })
  }
  // Puts a removed item back on its list as it was.
  const addAgain = (r: Row) =>
    dispatch('shopping.item.add', {
      id: uuidv7(),
      listId: r.listId,
      text: r.text || r.title,
      ...(r.productId ? { productId: r.productId } : {}),
      qty: r.qty,
      unit: r.unit,
      sort: r.sort,
      ...(r.recipeId ? { recipeId: r.recipeId } : {}),
      ...(r.origin ? { origin: r.origin } : {}),
      ...(r.originStockId ? { originStockId: r.originStockId } : {}),
      ...(r.planKey
        ? { planKey: r.planKey, planEntryIds: r.planEntryIds, planManaged: r.planManaged }
        : {}),
      ...(r.categoryId ? { categoryId: r.categoryId } : {}),
      storeIds: r.storeIds,
      ...(r.note ? { note: r.note } : {}),
    })

  const amount = (r: Row) => {
    const a = listQty(r.qty, r.unit)
    if (!a.times && !a.unit) return null
    return (
      <span className="flex shrink-0 items-baseline gap-1 tabular-nums" data-testid="amount">
        {a.times && <b className="text-[15px]">{a.times}</b>}
        {a.unit && (
          <span className={cn(a.times ? 't-body-sm text-ink-muted' : 'font-semibold')}>
            {a.unit}
          </span>
        )}
      </span>
    )
  }

  // Items added before every item had a product fall back to the product their text names.
  function iconFor(r: Pick<Row, 'product' | 'text' | 'categoryId'>) {
    const p = r.product ?? (r.text ? productNamed(products, r.text) : undefined)
    return foodIconFor(
      { icon: p?.icon, ingredientId: p?.ingredientId, categoryId: p?.categoryId ?? r.categoryId },
      icons,
    )
  }

  const matchLine = (r: Row, done: boolean) => {
    if (!r.product || done) return null
    const m = matchState(r.product, icons.ingredients)
    // An unsure match gets its own question below the row instead.
    // Nothing to say for an item with no match (non-food, or the user cleared it).
    if (m.kind === 'confirm' || m.kind === 'unmatched' || !matchWorthShowing(r.product, m))
      return null
    const names =
      'ingredient' in m && m.ingredient
        ? [m.ingredient, ...m.extras].map((i) => i.name).join(' + ')
        : ''
    const text = m.kind === 'checking' ? (names ? `${names} (checking)` : 'Matching…') : names
    return (
      <span
        className="t-body-sm flex min-w-0 items-center gap-1 text-ink-muted"
        data-match={m.kind}
      >
        <Link2 aria-hidden className="size-3.5 shrink-0" />
        <span className="sr-only">Matches </span>
        <span className="truncate">{text}</span>
      </span>
    )
  }

  const confirmBar = (r: Row, done: boolean) => {
    if (!r.product || done) return null
    const m = matchState(r.product, icons.ingredients)
    if (m.kind !== 'confirm') return null
    const product = r.product
    return (
      <div className="flex items-center gap-2 pt-2 pl-[38px]">
        <span className="t-body-sm min-w-0 flex-1 text-ink-muted">
          Is this <b className="text-ink">{m.ingredient.name}</b>?
        </span>
        <Button size="sm" variant="secondary" onClick={() => setEditing(r)}>
          Change
        </Button>
        <Button size="sm" onClick={() => confirmMatch(product, m)}>
          Yes
        </Button>
      </div>
    )
  }

  const row = (r: Row, done = false, big = false) => {
    const origin = done ? null : originMeta(r, originCtx)
    const fresh = !done && isNew(r)
    return (
      <li key={r.id} id={`item-${r.id}`}>
        <SwipeRow
          open={swiped === r.id}
          onOpenChange={(o) => setSwiped(o ? r.id : null)}
          start={{
            label: done ? 'Back to list' : trip ? 'In cart' : 'Got it',
            icon: done ? <Undo2 aria-hidden /> : <Check aria-hidden />,
            tone: 'bg-brand text-on-brand',
            onAction: () => toggle(r),
          }}
          end={
            done || !countable(r)
              ? [
                  {
                    label: 'Remove',
                    icon: <Trash2 aria-hidden />,
                    tone: 'bg-expired text-on-brand',
                    onAction: () => remove(r),
                  },
                ]
              : [
                  {
                    label: 'One more',
                    icon: <Plus aria-hidden />,
                    tone: 'bg-surface-2 text-ink',
                    onAction: () => bump(r),
                  },
                  {
                    label: 'Remove',
                    icon: <Trash2 aria-hidden />,
                    tone: 'bg-expired text-on-brand',
                    onAction: () => remove(r),
                  },
                ]
          }
        >
          <div className={cn('flex flex-col px-3 py-2.5', big && 'py-3', done && 'opacity-70')}>
            <div className="flex items-center gap-3">
              {/* biome-ignore lint/a11y/useSemanticElements: a styled button; a native checkbox can't take the design */}
              <button
                type="button"
                role="checkbox"
                aria-checked={done}
                aria-label={`${done ? 'Uncheck' : 'Check'} ${r.title}`}
                onClick={() => toggle(r)}
                className={cn(
                  'grid size-[26px] shrink-0 place-items-center rounded-[8px] border-2 border-border bg-surface p-0 text-on-brand',
                  big && 'size-[34px] rounded-[10px]',
                  done && 'border-brand bg-brand',
                )}
              >
                {done && (
                  <Check aria-hidden className={big ? 'size-5' : 'size-4'} strokeWidth={3} />
                )}
              </button>
              <button
                type="button"
                onClick={() => setEditing(r)}
                className="flex min-w-0 flex-1 items-center gap-3 border-0 bg-transparent p-0 text-left text-ink"
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface-2">
                  <FoodIcon k={iconFor(r)} size={20} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span
                    className={cn('truncate font-semibold', done && 'line-through text-ink-muted')}
                  >
                    {r.brand ? `${r.title} · ${r.brand}` : r.title}
                  </span>
                  {(r.storeIds.length > 0 || r.note || origin) && (
                    <span className="mt-[3px] flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-ink-muted">
                      {origin && <OriginLine meta={origin} />}
                      {r.storeIds.map((id) => {
                        const s = storeById.get(id)
                        return s && <StoreBadge key={id} store={s} size={16} labelled />
                      })}
                      {(r.storeIds.length > 0 || r.note) && (
                        <span className="truncate">
                          {[...r.storeIds.map((id) => storeText(storeById.get(id))), r.note]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                    </span>
                  )}
                  {matchLine(r, done)}
                </span>
                {amount(r)}
                {fresh && <NewDot />}
              </button>
            </div>
            {confirmBar(r, done)}
          </div>
        </SwipeRow>
      </li>
    )
  }

  const listEmpty = open.length === 0 && cart.length === 0 && !storeFilter
  const ul =
    'm-0 list-none overflow-hidden rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border'
  // The CTA goes straight to the store this user last shopped; the first time, it asks where.
  const lastTrip = trips
    .filter((t) => t.userId === me?.user.id && t.storeId)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0]
  const ctaStore = pickerStores.find((s) => s.id === lastTrip?.storeId)
  const openCount = rows.filter((r) => !r.checkedAt).length

  // My trip's cart: what I ticked in it, plus what was ticked before it started. Another member's
  // trip cart is theirs to put away (internal/capture/reconcile.go pairs the same set).
  const mine = (r: Row) => !r.checkedAt || !r.tripId || r.tripId === trip?.id
  const tripCart = cart.filter(mine)
  const finishSheet = trip && (
    <FinishTrip
      open={finishing}
      onOpenChange={setFinishing}
      trip={trip}
      cart={tripCart}
      left={rows.filter((r) => !r.checkedAt).length}
      products={products}
      locations={locations}
      onDone={finished}
    />
  )
  const itemSheet = (
    <ItemSheet
      row={editing && (rows.find((x) => x.id === editing.id) ?? editing)}
      stores={stores}
      onClose={() => setEditing(null)}
    />
  )
  const storePicker = (
    <StorePicker
      open={picking !== null}
      onOpenChange={(o) => !o && setPicking(null)}
      stores={pickerStores}
      initial={
        picking === 'change' && trip ? trip.storeId : lastStore(pickerStores, trips, me?.user.id)
      }
      onStart={start}
      action={picking === 'change' ? 'Shop here' : 'Start shopping'}
    />
  )
  if (trip && list && !browsing)
    return (
      <>
        <ShoppingMode
          trip={trip}
          rows={rows.filter(mine)}
          stores={stores}
          categories={categories}
          stats={stats}
          listId={list.id}
          renderRow={(r, done) => row(r, done, true)}
          onFinish={() => setFinishing(true)}
          onLeave={() => setBrowsing(true)}
          onChangeStore={() => setPicking('change')}
          onAdd={addWhileShopping}
          watch={trip.shared ? watchText(members, me?.user.id) : null}
        />
        {itemSheet}
        {finishSheet}
        {storePicker}
      </>
    )
  const shopper = shoppers[0]
  const tripStore = trip ? stores.find((s) => s.id === trip.storeId) : undefined

  return (
    <Page
      title="List"
      actions={
        <Button
          variant="ghost"
          size="icon"
          aria-label="Manage lists"
          onClick={() => setManaging(true)}
        >
          <ListPlus />
        </Button>
      }
    >
      {lists.length > 1 && (
        <Segmented
          aria-label="List"
          value={list?.id ?? ''}
          onValueChange={setChosen}
          options={lists.map((l) => ({ value: l.id, label: l.name }))}
        />
      )}
      <ItemAutocomplete
        placeholder="Add an item"
        onPick={(p) => add(p)}
        onSubmitText={(p) => add(p)}
        actions={
          !browsing && (
            <>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Paste a list"
                disabled={!list}
                onClick={() => addSheet.open({ target: 'list', mode: 'paste' })}
              >
                <List />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Scan to add"
                disabled={!list}
                onClick={() => setScanning(true)}
              >
                <ScanBarcode />
              </Button>
            </>
          )
        }
      />
      {
        <SummaryRow
          added={
            added
              ? {
                  text: added.text,
                  names: added.names,
                  onClick: () =>
                    document
                      .getElementById(`item-${added.firstId}`)
                      ?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
                }
              : undefined
          }
          useSoon={useSoon}
          tonight={tonight ? { title: tonight } : undefined}
          thaw={planning ? <ThawLine /> : undefined}
          presence={
            shopper && (
              <span className="flex min-w-0 flex-1 items-center gap-1.5" data-testid="presence">
                <span aria-hidden className="size-2 shrink-0 animate-pulse rounded-full bg-fresh" />
                <Avatar text={shopper.name.slice(0, 1).toUpperCase()} />
                <b className="truncate text-fresh">{shopperText(shopper)}</b>
                {shopper.ticked > 0 && (
                  <span className="shrink-0 text-ink-muted">· ticked {shopper.ticked}</span>
                )}
              </span>
            )
          }
        />
      }
      {!trip && <Tip id="tip.shopping.start" />}
      {stores.length > 0 && (
        <div className="-mx-4 flex items-center gap-1.5 overflow-x-auto px-4 md:mx-0 md:px-0">
          <fieldset
            className="m-0 flex shrink-0 items-center gap-1.5 border-0 p-0"
            aria-label="Store filter"
          >
            <button
              type="button"
              aria-pressed={storeFilter === null}
              onClick={() => setStoreFilter(null)}
              className={cn(
                'flex h-8 shrink-0 items-center rounded-full border border-border bg-surface px-3 text-[13px] leading-none font-semibold whitespace-nowrap text-ink-muted',
                storeFilter === null && 'border-brand bg-brand-soft text-brand',
              )}
            >
              All stores
            </button>
            {stores.map((s) => (
              <StoreChip
                key={s.id}
                store={s}
                pressed={storeFilter === s.id}
                onClick={() => setStoreFilter(s.id)}
              />
            ))}
          </fieldset>
          <button
            type="button"
            aria-pressed={by === 'store'}
            onClick={() => setBy(by === 'store' ? 'type' : 'store')}
            className={cn(
              'ml-auto flex h-8 shrink-0 items-center rounded-full border border-border bg-surface px-3 text-[13px] leading-none font-semibold whitespace-nowrap text-ink-muted',
              by === 'store' && 'border-brand bg-brand-soft text-brand',
            )}
          >
            By store
          </button>
        </div>
      )}
      {listEmpty ? (
        <EmptyList
          kitchenEmpty={stock.length === 0}
          staples={staples}
          inviteTo={me?.user.systemRole === 'admin' ? '/admin/users' : '/more'}
        />
      ) : (
        <>
          {guesses.length > 0 && (
            <section
              aria-label="Suggested"
              className="-mx-4 flex items-center gap-1.5 overflow-x-auto px-4 md:mx-0 md:px-0"
            >
              <h2 className="t-label m-0 shrink-0 text-ink-muted">Due again</h2>
              {guesses.map((g) => (
                <button
                  key={g.productId}
                  type="button"
                  onClick={() => add(g.item)}
                  className="flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-[13px] font-semibold whitespace-nowrap text-ink hover:bg-surface-2"
                >
                  <Plus aria-hidden className="size-4 text-brand" />
                  {g.name}
                </button>
              ))}
            </section>
          )}
          {open.length === 0 && (
            <p className="t-body-sm m-0 text-ink-muted">
              {cart.length > 0 ? 'Everything is in the cart.' : 'Nothing for this store.'}
            </p>
          )}
          {groups.map((g) => (
            <section key={g.key} className="flex flex-col gap-1.5">
              <h3 className="t-label m-0 flex items-center gap-1.5 px-0.5 tracking-wide text-ink-muted uppercase">
                <GroupTitle
                  store={by === 'store' ? storeById.get(g.key) : undefined}
                  title={g.title}
                />
              </h3>
              <ul className={ul}>{g.rows.map((r) => row(r))}</ul>
            </section>
          ))}
          {cart.length > 0 && (
            <section aria-label="Got it" className="flex flex-col gap-1.5">
              <h3 className="t-label m-0 flex items-center justify-between gap-2 px-0.5 tracking-wide text-ink-muted uppercase">
                <span>Got it · {cart.length}</span>
                <Button size="sm" variant="link" onClick={() => setPutAway(true)}>
                  Put away {cart.length}
                </Button>
              </h3>
              <ul className={ul}>{cart.map((r) => row(r, true))}</ul>
            </section>
          )}
          {(openCount > 0 || trip) && (
            <div className="sticky bottom-3 z-10 mt-2">
              <Button
                block
                size="lg"
                className="h-[54px] rounded-[14px] text-[16px] shadow-[0_6px_20px_rgba(35,68,166,.35)]"
                onClick={() =>
                  trip ? setBrowsing(false) : ctaStore ? start(ctaStore.id) : setPicking('start')
                }
                disabled={!list}
              >
                <ShoppingCart aria-hidden />
                {trip ? 'Back to shopping' : 'Start shopping'}{' '}
                <span className="font-medium opacity-85">
                  {trip
                    ? tripStore
                      ? `· ${tripStore.name}`
                      : ''
                    : `${ctaStore ? `· ${ctaStore.name} ` : ''}· ${openCount} ${openCount === 1 ? 'item' : 'items'}`}
                </span>
              </Button>
            </div>
          )}
        </>
      )}
      {itemSheet}
      {list && (
        <PutAwaySheet
          open={putAway}
          onOpenChange={setPutAway}
          rows={cart}
          products={products}
          locations={locations}
          storeId={storeFilter}
        />
      )}
      <PutAwaySheet
        open={asking !== null}
        onOpenChange={(o) => !o && setAsking(null)}
        rows={asking ? [asking] : []}
        products={products}
        locations={locations}
        storeId={shopStore}
        title={`Where does ${asking?.title ?? 'it'} go?`}
        description="We'll remember it next time. Close to leave it on the list."
        onDone={([id]) => asking && id && void putAwayToast(asking, id)}
      />
      {finishSheet}
      {storePicker}
      <ScanToAdd
        open={scanning}
        onOpenChange={setScanning}
        rows={rows}
        onAdd={(p) => add(p)?.productId}
      />
      <Sheet open={managing} onOpenChange={setManaging}>
        <SheetContent title="Shopping lists">
          <ManageList
            noun="list"
            rows={lists.map((l) => ({ id: l.id, name: l.name }))}
            onAdd={(name) => {
              const id = uuidv7()
              void dispatch('shopping.list.create', {
                id,
                name,
                sort: (lists.at(-1)?.sort ?? 0) + 10,
              })
              setChosen(id)
            }}
            onRename={(id, name) => void dispatch('shopping.list.rename', { id, name })}
            onDelete={(id) => void dispatch('shopping.list.delete', { id })}
          />
        </SheetContent>
      </Sheet>
    </Page>
  )
}

/** A store's name in a row's details; a brand with a logo badge needs only the rest ("Metrotown"). */
const storeText = (s: Store | undefined) => {
  if (!s) return undefined
  const look = storeLook(s)
  return look.logo ? look.rest : s.name
}

/** A list group's heading: a store's logo (and the rest of its name), else its badge and name. */
function GroupTitle({ store, title }: { store?: Store; title: string }) {
  if (!store) return title
  const look = storeLook(store)
  if (!look.logo)
    return (
      <>
        <StoreBadge store={store} size={18} />
        {title}
      </>
    )
  return (
    <>
      <StoreBadge store={store} size={20} />
      <span className="sr-only">{store.name}</span>
      <span aria-hidden>{look.rest}</span>
    </>
  )
}
