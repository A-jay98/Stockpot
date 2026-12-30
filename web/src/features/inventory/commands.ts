import type { StockpotDB } from '../../offline/db'
import { applyReducer, registerReducer } from '../../offline/reducers'
import type { LocationKind, Product, StockEvent, StockItem } from '../../offline/replica'
import '../catalog/commands' // product create runs inside stock add
import { today } from './dates'
import { add, isZero, sub, subClamped } from './decimal'
import { estimate, noExpiry, type Op } from './estimate'
import { buildChain } from './foodRules'
import { rememberPick } from './place'
import { planSplit } from './split'

/**
 * Optimistic reducers for the inventory commands. Each mirrors its server handler
 * (`internal/inventory/commands.go`); the next pull overwrites the result with server truth.
 * Event rows use the payload's `eventId`, so a replay after a pull rewrites the same row.
 * Amount deltas (consume, restock, split) declare their targets, so they apply exactly once on top of
 * whatever the pull wrote.
 */

const byId = { targets: (p: { id: string }) => [p.id] }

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

async function logEvent(
  db: StockpotDB,
  clientTime: string,
  e: Pick<StockEvent, 'id' | 'stockItemId' | 'kind'> & Partial<StockEvent>,
) {
  await db.stock_event.put({
    ...(await base(db, e.id, clientTime)),
    delta: null,
    unit: null,
    fromLocationId: null,
    toLocationId: null,
    reason: null,
    actorId: null,
    commandId: null,
    ...e,
  })
}

async function kindOf(db: StockpotDB, locationId: string | null): Promise<LocationKind> {
  return (locationId && (await db.location.get(locationId))?.kind) || 'other'
}

/** Mirrors the server's LearnNoExpiry: the product remembers what the user said about an item. */
export async function learnNoExpiry(db: StockpotDB, product: Product, none: boolean) {
  if (noExpiry(await buildChain(db, product)) === none) return
  await db.product.put({
    ...product,
    shelfLife: { ...(product.shelfLife ?? {}), no_expiry: none ? 1 : 0 },
  })
}

/** Mirrors the server's Restocked: new stock means the product's other items aren't low any more. */
export async function restocked(db: StockpotDB, item: StockItem) {
  if (item.level === 'low' || item.level === 'almost_out') return
  await db.stock_item
    .filter((o) => o.productId === item.productId && o.id !== item.id && o.low)
    .modify({ low: false })
}

type Amount = {
  amountKind: StockItem['amountKind']
  quantity?: string | null
  unit?: string | null
  portions?: number | null
  level?: StockItem['level']
}

const amountFields = (a: Amount) => ({
  amountKind: a.amountKind,
  quantity: a.quantity ?? null,
  unit: a.unit ?? null,
  portions: a.portions ?? null,
  level: a.level ?? null,
})

const deltaOf = (q?: string | null, p?: number | null) => q ?? (p != null ? String(p) : null)
const negate = (d: string | null) => (d === null ? null : `-${d}`)

registerReducer(
  'inventory.stock.add',
  async (db, p, { clientTime }) => {
    if (await db.stock_item.get(p.id)) return
    const on = p.on ?? today()
    let productId = p.productId
    if (p.newProduct) {
      productId = p.newProduct.id
      await applyReducer(db, 'catalog.product.create', p.newProduct, clientTime)
    }
    const product = productId ? await db.product.get(productId) : undefined
    if (!product) return
    const loc = await kindOf(db, p.locationId)
    let expiresOn = p.expiresOn ?? null
    let expiryKind: StockItem['expiryKind'] = p.expiresOn
      ? p.expiryKind === 'use_by'
        ? 'use_by'
        : 'best_before'
      : null
    if (!expiresOn && p.expiryKind === 'none') {
      expiryKind = 'none'
      await learnNoExpiry(db, product, true)
    } else if (!expiresOn) {
      // "estimated" without a date: the user says it does expire after all.
      if (p.expiryKind === 'estimated') await learnNoExpiry(db, product, false)
      const chain = await buildChain(db, product)
      expiresOn = estimate(chain, 'add', loc, on)
      const opened = p.openedOn ? estimate(chain, 'open', loc, p.openedOn) : null
      if (opened && (!expiresOn || opened < expiresOn)) expiresOn = opened
      if (expiresOn) expiryKind = 'estimated'
      else if (noExpiry(chain)) expiryKind = 'none'
    }
    if (p.source === 'manual' || p.source === 'shopping')
      await rememberPick(db, product.id, p.locationId, clientTime)
    const row: StockItem = {
      ...(await base(db, p.id, clientTime)),
      productId: product.id,
      locationId: p.locationId,
      ...amountFields(p),
      low: false,
      expiresOn,
      expiryKind,
      openedOn: p.openedOn ?? null,
      thawedOn: null,
      frozenOn: loc === 'freezer' ? on : null,
      source: p.source,
      parentItemId: null,
      note: p.note ?? null,
    }
    await db.stock_item.put(row)
    await restocked(db, row)
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: p.id,
      kind: 'add',
      delta: deltaOf(p.quantity, p.portions),
      unit: p.unit ?? null,
      toLocationId: p.locationId,
    })
  },
  byId,
)

/** Removes a finished item the way the server's tombstone does. */
const finishItem = (db: StockpotDB, id: string) => db.stock_item.delete(id)

registerReducer(
  'inventory.stock.restock',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it) return
    if (it.amountKind === 'exact' && p.quantity && it.quantity) {
      await db.stock_item.put({ ...it, quantity: add(it.quantity, p.quantity) })
    } else if (it.amountKind === 'portions' && p.portions && it.portions != null) {
      await db.stock_item.put({ ...it, portions: it.portions + p.portions })
    } else return
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'adjust',
      delta: deltaOf(p.quantity, p.portions),
      unit: it.unit,
      toLocationId: it.locationId,
    })
  },
  byId,
)

registerReducer(
  'inventory.stock.consume',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it) return
    let taken: string | null
    if (it.amountKind === 'exact' && p.quantity && it.quantity) {
      const left = subClamped(it.quantity, p.quantity)
      taken = sub(it.quantity, left)
      if (isZero(left)) await finishItem(db, it.id)
      else await db.stock_item.put({ ...it, quantity: left })
    } else if (it.amountKind === 'portions' && p.portions && it.portions != null) {
      const left = Math.max(0, it.portions - p.portions)
      taken = String(it.portions - left)
      if (left === 0) await finishItem(db, it.id)
      else await db.stock_item.put({ ...it, portions: left })
    } else return
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'consume',
      delta: negate(taken),
      unit: it.unit,
      fromLocationId: it.locationId,
      reason: p.reason ?? null,
    })
  },
  // Delta: replayed only when a pull rewrote this item, so it applies once on server state.
  byId,
)

registerReducer(
  'inventory.stock.adjust',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it || it.amountKind === 'level') return
    let delta: string
    let zero: boolean
    if (it.amountKind === 'exact' && p.quantity != null) {
      delta = sub(p.quantity, it.quantity ?? '0')
      zero = isZero(p.quantity)
      if (!zero) await db.stock_item.put({ ...it, quantity: p.quantity })
    } else if (p.portions != null) {
      delta = String(p.portions - (it.portions ?? 0))
      zero = p.portions === 0
      if (!zero) await db.stock_item.put({ ...it, portions: p.portions })
    } else return
    if (zero) await finishItem(db, it.id)
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'adjust',
      delta,
      unit: it.unit,
    })
  },
  byId,
)

registerReducer(
  'inventory.stock.set_level',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it || it.amountKind !== 'level') return
    await db.stock_item.put({ ...it, level: p.level })
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'adjust',
      reason: p.level,
    })
  },
  byId,
)

const mark =
  (low: boolean) =>
  async (db: StockpotDB, p: { id: string; eventId: string }, ctx: { clientTime: string }) => {
    const it = await db.stock_item.get(p.id)
    if (!it) return
    await db.stock_item.put({ ...it, low })
    await logEvent(db, ctx.clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'low',
      reason: low ? 'marked' : 'cleared',
    })
  }
registerReducer('inventory.stock.mark_low', mark(true), byId)
registerReducer('inventory.stock.unmark_low', mark(false), byId)

/** Mirrors the server's relocate: freezer boundaries restart clocks; user-given dates otherwise stay. */
async function relocate(
  db: StockpotDB,
  it: StockItem,
  to: string,
  op: Op | undefined,
  on: string,
): Promise<StockItem> {
  const kind = await kindOf(db, to)
  const from = await kindOf(db, it.locationId)
  const freezing = kind === 'freezer' && from !== 'freezer'
  const thawing = kind !== 'freezer' && from === 'freezer'
  const next: Op = op ?? (freezing ? 'freeze' : thawing ? 'thaw' : 'add')
  const crosses = next === 'freeze' || next === 'thaw'
  const out: StockItem = { ...it, locationId: to }
  if (next === 'freeze') out.frozenOn = on
  if (next === 'thaw') out.thawedOn = on
  // A plain move keeps an existing date: the clock never restarts, so it never lengthens.
  // Something that doesn't expire keeps not expiring wherever it goes.
  if (it.expiryKind !== 'none' && (crosses || it.expiresOn === null)) {
    const product = await db.product.get(it.productId)
    const date = product ? estimate(await buildChain(db, product), next, kind, on) : null
    if (date) Object.assign(out, { expiresOn: date, expiryKind: 'estimated' })
    else if (crosses) Object.assign(out, { expiresOn: null, expiryKind: null })
  }
  return out
}

registerReducer(
  'inventory.stock.move',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it || it.locationId === p.locationId) return
    await db.stock_item.put(await relocate(db, it, p.locationId, undefined, p.on ?? today()))
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'move',
      fromLocationId: it.locationId,
      toLocationId: p.locationId,
    })
  },
  byId,
)

const transfer =
  (op: 'thaw' | 'freeze') =>
  async (
    db: StockpotDB,
    p: { id: string; eventId: string; locationId: string; on?: string },
    ctx: { clientTime: string },
  ) => {
    const it = await db.stock_item.get(p.id)
    if (!it) return
    await db.stock_item.put(await relocate(db, it, p.locationId, op, p.on ?? today()))
    await logEvent(db, ctx.clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: op,
      fromLocationId: it.locationId,
      toLocationId: p.locationId,
    })
  }
registerReducer('inventory.stock.thaw', transfer('thaw'), byId)
registerReducer('inventory.stock.freeze', transfer('freeze'), byId)

registerReducer(
  'inventory.stock.open',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it || it.openedOn) return
    const on = p.on ?? today()
    const out: StockItem = { ...it, openedOn: on }
    const product = it.expiryKind === 'none' ? undefined : await db.product.get(it.productId)
    const date = product
      ? estimate(await buildChain(db, product), 'open', await kindOf(db, it.locationId), on)
      : null
    // Opening only shortens an expiry.
    if (date && (!it.expiresOn || date < it.expiresOn)) {
      out.expiresOn = date
      out.expiryKind = 'estimated'
    }
    await db.stock_item.put(out)
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'open',
      fromLocationId: it.locationId,
    })
  },
  byId,
)

registerReducer(
  'inventory.stock.discard',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it) return
    await finishItem(db, it.id)
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'discard',
      delta: negate(deltaOf(it.quantity, it.portions)),
      unit: it.unit,
      fromLocationId: it.locationId,
      reason: p.reason,
    })
  },
  byId,
)

registerReducer(
  'inventory.stock.update',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it) return
    const next: StockItem = { ...it }
    if ('expiresOn' in p) {
      next.expiresOn = p.expiresOn ?? null
      if (!next.expiresOn) next.expiryKind = null
      else if (!next.expiryKind || next.expiryKind === 'estimated' || next.expiryKind === 'none')
        next.expiryKind = 'best_before'
    }
    if ('expiryKind' in p && p.expiryKind) next.expiryKind = p.expiryKind
    if (p.expiryKind === 'none') next.expiresOn = null
    const product = await db.product.get(it.productId)
    if (product && p.expiryKind === 'none') await learnNoExpiry(db, product, true)
    else if (product && it.expiryKind === 'none' && next.expiryKind !== 'none')
      await learnNoExpiry(db, product, false)
    if ('note' in p) next.note = p.note ?? null
    if (p.amount) Object.assign(next, amountFields(p.amount))
    await db.stock_item.put(next)
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'adjust',
      reason: 'edit',
    })
  },
  byId,
)

registerReducer(
  'inventory.stock.split',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it || it.amountKind === 'level') return
    const to = p.locationId ?? it.locationId
    if (!to) return
    const on = p.on ?? today()
    const toKind = await kindOf(db, to)
    const fromKind = await kindOf(db, it.locationId)
    let { expiresOn, expiryKind, frozenOn } = it
    if (toKind === 'freezer' && fromKind !== 'freezer' && it.expiryKind !== 'none') {
      const product = await db.product.get(it.productId)
      frozenOn = on
      expiresOn = product ? estimate(await buildChain(db, product), 'freeze', toKind, on) : null
      expiryKind = expiresOn ? 'estimated' : null
    }
    // Mirror the server: "all" shares what the item holds now (after any pull); explicit amounts
    // that no longer fit are refused there, so they change nothing here either.
    const want = p.all
      ? null
      : p.parts.map((part) => ({ quantity: part.quantity, portions: part.portions }))
    const plan = planSplit(it, p.parts.length, want)
    if (!plan.ok) return
    const parts = p.parts.map((part, i) => ({ ...part, ...plan.parts[i] }))
    for (const part of parts) {
      // A replay must not rewrite a part that a later queued command already changed.
      if (!(await db.stock_item.get(part.id))) {
        await db.stock_item.put({
          ...(await base(db, part.id, clientTime)),
          productId: it.productId,
          locationId: to,
          amountKind: it.amountKind,
          quantity: it.amountKind === 'exact' ? (part.quantity ?? null) : null,
          unit: it.amountKind === 'exact' ? it.unit : null,
          portions: it.amountKind === 'portions' ? (part.portions ?? null) : null,
          level: null,
          low: false,
          expiresOn,
          expiryKind,
          openedOn: it.openedOn,
          thawedOn: null,
          frozenOn,
          source: 'split',
          parentItemId: it.id,
          note: it.note,
        })
        await logEvent(db, clientTime, {
          id: part.eventId,
          stockItemId: part.id,
          kind: 'split',
          delta: deltaOf(part.quantity, part.portions),
          unit: it.amountKind === 'exact' ? it.unit : null,
          fromLocationId: it.locationId,
          toLocationId: to,
        })
      }
    }
    if (plan.gone) await finishItem(db, it.id)
    else
      await db.stock_item.put({
        ...it,
        quantity: plan.left.quantity ?? null,
        portions: plan.left.portions ?? null,
      })
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'split',
      delta: negate(plan.taken.quantity ?? String(plan.taken.portions)),
      unit: it.unit,
      fromLocationId: it.locationId,
      toLocationId: to,
    })
  },
  // Takes amounts off the parent, so it is a delta there; its parts are written by id, so a replay rewrites them.
  byId,
)

/**
 * Where use_up parks the finished row so an offline restore can bring it back as it was. Kept
 * while a restore may still replay (a pull bringing the tombstone re-runs it); pruned after a day.
 */
const PARK = 'stock.finished.'
const parked = (id: string) => `${PARK}${id}`
type Parked = { row: StockItem; at: string }
const DAY = 24 * 3600 * 1000

registerReducer(
  'inventory.stock.use_up',
  async (db, p, { clientTime }) => {
    const it = await db.stock_item.get(p.id)
    if (!it) return
    const old = await db.meta.where('key').startsWith(PARK).toArray()
    const stale = old.filter(
      (m) => Date.parse((m.value as Parked).at) < Date.parse(clientTime) - DAY,
    )
    await db.meta.bulkDelete(stale.map((m) => m.key))
    await db.meta.put({ key: parked(it.id), value: { row: it, at: clientTime } satisfies Parked })
    await finishItem(db, it.id)
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: it.id,
      kind: 'consume',
      delta: negate(deltaOf(it.quantity, it.portions)),
      unit: it.unit,
      fromLocationId: it.locationId,
      reason: 'used_up',
    })
  },
  byId,
)

registerReducer(
  'inventory.stock.restore',
  async (db, p, { clientTime }) => {
    if (await db.stock_item.get(p.id)) return
    const row = ((await db.meta.get(parked(p.id)))?.value as Parked | undefined)?.row
    if (!row) return // the pull brings it back
    await db.stock_item.put(row)
    await logEvent(db, clientTime, {
      id: p.eventId,
      stockItemId: row.id,
      kind: 'adjust',
      delta: deltaOf(row.quantity, row.portions),
      unit: row.unit,
      toLocationId: row.locationId,
      reason: 'undo',
    })
  },
  byId,
)
