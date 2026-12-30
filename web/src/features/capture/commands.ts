import type { StockpotDB } from '../../offline/db'
import { applyReducer, registerReducer } from '../../offline/reducers'
import type { Capture, CaptureLine, CaptureSplit } from '../../offline/replica'
import { placeContext } from '../inventory/place'
import '../catalog/commands'
import { today } from '../inventory/dates'
import '../inventory/commands'
import { learnBarcode } from '../scan/commands'
import { barcodeId, eventId } from './ids'
import { commitPlan, type PlanContext, type PlanEntry } from './plan'

/**
 * Optimistic reducers for the capture commands, mirroring `internal/capture`. The commit runs the
 * inventory reducers with the ids the server derives from each line, so the items it shows are
 * the rows the next pull brings. They set fields, so replays after a pull are harmless.
 */

/** Undo is accepted for 24 h after a commit (the server checks too). */
export const UndoWindowMs = 24 * 60 * 60 * 1000

async function base(db: StockpotDB, id: string, clientTime: string) {
  const household = (await db.meta.get('sync.household'))?.value
  return {
    id,
    householdId: typeof household === 'string' ? household : null,
    createdAt: clientTime,
    updatedAt: clientTime,
    rev: 0,
  }
}

type LineInput = {
  id: string
  raw: string
  name?: string | null
  qty?: string | null
  unit?: string | null
  count?: number | null
  priceCents?: number | null
  kind?: CaptureLine['kind'] | null
  productId?: string | null
  ingredientId?: string | null
  matchSource?: CaptureLine['matchSource'] | null
  matchConfidence?: number | null
  locationId?: string | null
  expiresOn?: string | null
  expiryKind?: CaptureLine['expiryKind']
  amountKind?: CaptureLine['amountKind'] | null
  level?: CaptureLine['level']
  split?: { parts: number; locationId?: string | null; amounts?: string[] } | null
  state?: 'proposed' | 'needs_you' | 'skipped' | null
  barcode?: string | null
}

const toSplit = (s: LineInput['split']): CaptureSplit | null =>
  s ? { parts: s.parts, location_id: s.locationId ?? null, amounts: s.amounts } : null

function summarize(lines: CaptureLine[]): Capture['summary'] {
  return {
    lines: lines.length,
    matched: lines.filter(
      (l) =>
        (l.state === 'proposed' || l.state === 'added' || l.state === 'recorded') &&
        l.kind === 'food' &&
        (l.productId || l.ingredientId),
    ).length,
    needs_you: lines.filter((l) => l.state === 'needs_you').length,
    skipped: lines.filter((l) => l.state === 'skipped').length,
    added: lines.filter((l) => l.state === 'added').length,
  }
}

async function refresh(db: StockpotDB, captureId: string, clientTime: string) {
  const c = await db.capture.get(captureId)
  if (!c) return
  const lines = await db.capture_line.where('captureId').equals(captureId).toArray()
  await db.capture.put({
    ...c,
    summary: { ...c.summary, ...summarize(lines) },
    updatedAt: clientTime,
  })
}

async function putLine(
  db: StockpotDB,
  captureId: string,
  n: number,
  l: LineInput,
  clientTime: string,
) {
  if (await db.capture_line.get(l.id)) return
  const name = l.name?.trim() || null
  await db.capture_line.put({
    ...(await base(db, l.id, clientTime)),
    captureId,
    n,
    raw: l.raw.trim(),
    name,
    qty: l.qty ?? null,
    unit: l.unit ?? null,
    count: l.count ?? 1,
    priceCents: l.priceCents ?? null,
    kind: l.kind ?? 'food',
    productId: l.productId ?? null,
    ingredientId: l.ingredientId ?? null,
    matchSource: l.matchSource ?? 'none',
    matchConfidence: l.matchConfidence ?? null,
    locationId: l.locationId ?? null,
    expiresOn: l.expiresOn ?? null,
    expiryKind: l.expiryKind ?? null,
    amountKind: l.amountKind ?? 'exact',
    level: l.level ?? null,
    split: toSplit(l.split),
    state: l.state ?? (!l.productId && !name ? 'needs_you' : 'proposed'),
    stockItemIds: [],
    shoppingItemId: null,
    barcode: l.barcode ?? null,
  })
}

registerReducer(
  'capture.create',
  async (db, p, { clientTime }) => {
    if (await db.capture.get(p.id)) return
    const receipt = p.kind === 'receipt'
    await db.capture.put({
      ...(await base(db, p.id, clientTime)),
      kind: p.kind,
      status: receipt ? 'queued' : 'review',
      blobRefs: p.blobRefs ?? [],
      inputText: p.inputText ?? null,
      storeId: p.storeId ?? null,
      storeText: null,
      purchasedAt: clientTime,
      summary: {},
      error: null,
      attempts: 0,
      createdBy: null,
      committedAt: null,
      committedBy: null,
      undoneAt: null,
      tripId: p.tripId ?? null,
    })
    let n = 0
    for (const l of (p.lines ?? []) as LineInput[]) await putLine(db, p.id, ++n, l, clientTime)
    await refresh(db, p.id, clientTime)
  },
  { blobs: (p) => p.blobRefs ?? [] },
)

registerReducer('capture.line.add', async (db, p, { clientTime }) => {
  const lines = await db.capture_line.where('captureId').equals(p.captureId).toArray()
  await putLine(db, p.captureId, Math.max(0, ...lines.map((l) => l.n)) + 1, p, clientTime)
  await refresh(db, p.captureId, clientTime)
})

registerReducer('capture.line.update', async (db, p, { clientTime }) => {
  const l = await db.capture_line.get(p.id)
  if (!l || l.state === 'added') return
  const next: CaptureLine = { ...l, updatedAt: clientTime }
  if (p.name !== undefined) next.name = p.name?.trim() || null
  if (p.productId !== undefined) next.productId = p.productId
  if (p.ingredientId !== undefined) next.ingredientId = p.ingredientId
  if (p.productId !== undefined || p.name !== undefined) {
    next.matchSource = 'user'
    next.matchConfidence = 1
  }
  if (p.qty !== undefined) next.qty = p.qty
  if (p.unit !== undefined) next.unit = p.unit
  if (p.count !== undefined) next.count = p.count ?? 1
  if (p.amountKind !== undefined) next.amountKind = p.amountKind
  if (p.level !== undefined) next.level = p.level
  if (p.locationId !== undefined) next.locationId = p.locationId
  if (p.expiresOn !== undefined) {
    next.expiresOn = p.expiresOn
    if (p.expiresOn === null && p.expiryKind === undefined) next.expiryKind = null
  }
  if (p.expiryKind !== undefined) next.expiryKind = p.expiryKind
  if (p.split !== undefined) next.split = toSplit(p.split)
  if (p.productId || p.name || p.state === 'proposed') next.kind = 'food' // as the server does
  if (p.state !== undefined) next.state = p.state
  else if (l.state === 'needs_you' && (p.productId || p.name)) next.state = 'proposed'
  await db.capture_line.put(next)
  await refresh(db, l.captureId, clientTime)
})

registerReducer('capture.cancel', async (db, p, { clientTime }) => {
  const c = await db.capture.get(p.id)
  if (c && c.status !== 'committed')
    await db.capture.put({ ...c, status: 'cancelled', updatedAt: clientTime })
})

/** Whether capture.delete is allowed: it added nothing (not committed, undone, or only prices). */
export const canDelete = (c: Pick<Capture, 'status' | 'undoneAt' | 'summary'>) =>
  c.status !== 'committed' || c.undoneAt !== null || c.summary.added === 0

registerReducer('capture.delete', async (db, p) => {
  const c = await db.capture.get(p.id)
  if (!c || !canDelete(c)) return
  await db.capture_line.where('captureId').equals(p.id).delete()
  await db.capture.delete(p.id)
})

registerReducer('capture.store.set', async (db, p, { clientTime }) => {
  const c = await db.capture.get(p.id)
  if (c && c.status !== 'committed' && c.status !== 'cancelled')
    await db.capture.put({ ...c, storeId: p.storeId ?? null, updatedAt: clientTime })
})

export async function planContext(db: StockpotDB): Promise<PlanContext> {
  const [products, locations, categories, ingredients] = await Promise.all([
    db.product.toArray(),
    db.location.toArray(),
    db.category.toArray(),
    db.ingredient.toArray(),
  ])
  return {
    products: new Map(products.map((p) => [p.id, p])),
    locations,
    categories: new Map(categories.map((c) => [c.id, c])),
    ingredientCategories: new Map(ingredients.map((i) => [i.id, i.categoryId])),
    places: await placeContext(db),
  }
}

/** When the food came in: the purchase time if earlier than now (the server's `at`). */
const atOf = (c: Capture, clientTime: string) =>
  c.purchasedAt && c.purchasedAt < clientTime ? c.purchasedAt : clientTime

/** Stamps the capture on the events the inventory reducers wrote for it (as the server does). */
async function stampEvents(db: StockpotDB, ids: string[], captureId: string) {
  for (const id of ids) {
    const e = await db.stock_event.get(id)
    if (e && e.captureId !== captureId) await db.stock_event.put({ ...e, captureId })
  }
}

/** Puts one planned line in the kitchen; returns the stock item ids it made. */
async function addEntry(
  db: StockpotDB,
  captureId: string,
  e: PlanEntry,
  on: string,
  clientTime: string,
): Promise<string[]> {
  if (e.newProduct && !(await db.product.get(e.newProduct.id)))
    await applyReducer(
      db,
      'catalog.product.create',
      { id: e.newProduct.id, name: e.newProduct.name, ingredientId: e.newProduct.ingredientId },
      clientTime,
    )
  const addEvent = eventId(e.itemId, 'add')
  await applyReducer(
    db,
    'inventory.stock.add',
    {
      id: e.itemId,
      eventId: addEvent,
      productId: e.productId,
      locationId: e.locationId,
      ...e.amount,
      expiresOn: e.line.expiresOn ?? undefined,
      expiryKind: e.line.expiryKind ?? undefined,
      source: 'capture',
      on,
    },
    clientTime,
  )
  const item = await db.stock_item.get(e.itemId)
  if (item) await db.stock_item.put({ ...item, captureLineId: e.line.id })
  const events = [addEvent]
  let items = [e.itemId]
  if (e.parts.length) {
    const parts = e.parts.map((part) => ({ ...part, eventId: eventId(part.id, 'split') }))
    await applyReducer(
      db,
      'inventory.stock.split',
      {
        id: e.itemId,
        eventId: eventId(e.itemId, 'split'),
        parts,
        locationId: e.partsLocationId,
        on,
      },
      clientTime,
    )
    events.push(eventId(e.itemId, 'split'), ...parts.map((part) => part.eventId))
    for (const part of parts) {
      const row = await db.stock_item.get(part.id)
      if (row) await db.stock_item.put({ ...row, captureLineId: e.line.id })
    }
    items = [...((await db.stock_item.get(e.itemId)) ? [e.itemId] : []), ...parts.map((x) => x.id)]
  }
  await stampEvents(db, events, captureId)
  return items
}

registerReducer('capture.commit', async (db, p, { clientTime }) => {
  const c = await db.capture.get(p.id)
  // Receipts are saved with capture.receipt.save, where each line says what it may change.
  if (!c || c.kind === 'receipt' || c.status === 'committed' || c.status === 'cancelled') return
  const want = new Set(p.lines)
  const lines = (await db.capture_line.where('captureId').equals(p.id).toArray()).filter((l) =>
    want.has(l.id),
  )
  const plan = commitPlan(lines, await planContext(db))
  const at = atOf(c, clientTime)
  const on = today(new Date(at))
  const ticked = new Set<string>()
  for (const e of plan.entries) {
    const items = await addEntry(db, p.id, e, on, clientTime)
    let shoppingItemId: string | null = null
    if (p.tickList) {
      const product = await db.product.get(e.productId)
      const open = (await db.shopping_item.toArray())
        .filter((s) => !s.checkedAt && !s.stockItemId && !ticked.has(s.id) && s.productId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      let hit = open.find((s) => s.productId === e.productId)
      if (!hit && product?.ingredientId) {
        for (const s of open) {
          const sp = s.productId ? await db.product.get(s.productId) : undefined
          if (sp?.ingredientId === product.ingredientId) {
            hit = s
            break
          }
        }
      }
      if (hit) {
        ticked.add(hit.id)
        shoppingItemId = hit.id
        await db.shopping_item.put({
          ...hit,
          checkedAt: at,
          stockItemId: items[0] ?? null,
          updatedAt: clientTime,
        })
      }
    }
    if (e.line.barcode)
      await learnBarcode(db, barcodeId(e.line.id), e.productId, e.line.barcode, clientTime)
    await db.capture_line.put({
      ...e.line,
      state: 'added',
      productId: e.productId,
      stockItemIds: items,
      shoppingItemId,
      updatedAt: clientTime,
    })
  }
  await db.capture.put({
    ...c,
    status: 'committed',
    committedAt: clientTime,
    updatedAt: clientTime,
  })
  await refresh(db, p.id, clientTime)
})

/** Reasons a receipt wasn't read that the photo has nothing to do with. */
const notThePhoto = new Set(['receipt_off', 'receipt_unavailable'])

/** Whether reading the same photos again may work (capture.receipt.read). */
export const canReadAgain = (c: Pick<Capture, 'kind' | 'status' | 'blobRefs' | 'error'>) =>
  c.kind === 'receipt' &&
  c.blobRefs.length > 0 &&
  (c.status === 'failed' ||
    (c.status === 'needs_input' && (!c.error || notThePhoto.has(c.error.code ?? ''))))

registerReducer('capture.receipt.read', async (db, p, { clientTime }) => {
  const c = await db.capture.get(p.id)
  if (c?.kind === 'receipt' && (c.status === 'needs_input' || c.status === 'failed'))
    await db.capture.put({
      ...c,
      status: 'queued',
      error: null,
      attempts: 0,
      updatedAt: clientTime,
    })
})

/** Items ticked after a receipt was read are paired with it on the server; the pull brings it. */
registerReducer('capture.receipt.match', async () => {})

/** What internal/capture/save.go does with each line's pick. */
registerReducer('capture.receipt.save', async (db, p, { clientTime }) => {
  const c = await db.capture.get(p.id)
  if (c?.kind !== 'receipt' || c.status === 'committed' || c.status === 'cancelled') return
  const at = atOf(c, clientTime)
  const on = today(new Date(at))
  const picks = new Map(p.lines.map((l) => [l.id, l]))
  const lines = await db.capture_line
    .where('[captureId+n]')
    .between([c.id, -1], [c.id, 1e9])
    .toArray()
  for (const l of lines) {
    if (l.state !== 'proposed' && l.state !== 'needs_you') continue
    const pick = picks.get(l.id)
    if (!pick) {
      await db.capture_line.put({ ...l, state: 'skipped', updatedAt: clientTime })
      continue
    }
    const next: CaptureLine = { ...l, state: 'recorded', updatedAt: clientTime }
    if (pick.action === 'amount' && pick.stockItemId && pick.qty && pick.unit) {
      const s = await db.stock_item.get(pick.stockItemId)
      if (s) {
        await db.stock_item.put({
          ...s,
          quantity: pick.qty,
          unit: pick.unit,
          updatedAt: clientTime,
        })
        next.state = 'added'
        next.stockItemIds = [s.id]
      }
    } else if ((pick.action === 'tick' || pick.action === 'add') && !l.shoppingItemId) {
      const item =
        pick.action === 'tick' && pick.shoppingItemId
          ? await db.shopping_item.get(pick.shoppingItemId)
          : undefined
      const open = !!item && !item.checkedAt && !item.stockItemId
      const mine: CaptureLine = {
        ...l,
        count: pick.count ?? l.count,
        ...(pick.qty ? { qty: pick.qty, unit: pick.unit ?? null, amountKind: 'exact' } : {}),
        productId: item?.productId ?? l.productId,
      }
      const [e] =
        open || pick.action === 'add' ? commitPlan([mine], await planContext(db)).entries : []
      if (e) {
        next.state = 'added'
        next.stockItemIds = await addEntry(db, c.id, e, on, clientTime)
        next.productId = l.productId ?? e.productId
        if (item) {
          next.shoppingItemId = item.id
          await db.shopping_item.put({
            ...item,
            checkedAt: at,
            stockItemId: next.stockItemIds[0] ?? null,
            updatedAt: clientTime,
          })
        }
      }
    }
    await db.capture_line.put(next)
  }
  await db.capture.put({
    ...c,
    status: 'committed',
    committedAt: clientTime,
    updatedAt: clientTime,
  })
  await refresh(db, c.id, clientTime)
})

registerReducer('capture.price.fix', async (db, p, { clientTime }) => {
  const l = await db.capture_line.get(p.id)
  if (l?.state !== 'added' && l?.state !== 'recorded') return
  const next: CaptureLine = { ...l, updatedAt: clientTime }
  if (p.paidCents !== undefined) next.paidCents = p.paidCents
  if (p.qty !== undefined) next.qty = p.qty
  if (p.unit !== undefined) next.unit = p.unit
  if (p.count !== undefined) next.count = p.count
  if (p.state !== undefined) next.priceState = p.state
  if (p.productId !== undefined) {
    next.productId = p.productId
    next.matchSource = 'user'
    next.matchConfidence = 1
  }
  await db.capture_line.put(next)
})

registerReducer('capture.undo', async (db, p, { clientTime }) => {
  const c = await db.capture.get(p.id)
  if (c?.status !== 'committed' || c.undoneAt || !c.committedAt) return
  if (Date.parse(clientTime) - Date.parse(c.committedAt) > UndoWindowMs) return
  const lines = (await db.capture_line.where('captureId').equals(p.id).toArray()).filter(
    (l) => l.state === 'added',
  )
  const kept: string[] = []
  for (const l of lines) {
    // A receipt only set the amount of something put away before it: the server gives the old
    // amount back.
    const only = l.shoppingItemId ? await db.stock_item.get(l.stockItemIds[0] ?? '') : undefined
    if (only && only.captureLineId !== l.id) continue
    const removed: string[] = []
    for (const id of l.stockItemIds) {
      const it = await db.stock_item.get(id)
      if (!it) {
        kept.push(id) // already gone: the server counts it as kept too
        continue
      }
      const events = await db.stock_event.where('stockItemId').equals(id).toArray()
      if (events.some((e) => e.captureId !== p.id)) {
        kept.push(id)
        continue
      }
      await db.stock_item.delete(id)
      removed.push(id)
    }
    if (l.shoppingItemId && removed.length) {
      const s = await db.shopping_item.get(l.shoppingItemId)
      if (s?.stockItemId && removed.includes(s.stockItemId))
        await db.shopping_item.put({
          ...s,
          checkedAt: null,
          checkedBy: null,
          stockItemId: null,
          updatedAt: clientTime,
        })
    }
  }
  await db.capture.put({
    ...c,
    undoneAt: clientTime,
    summary: { ...c.summary, kept: kept.sort() },
    updatedAt: clientTime,
  })
})
