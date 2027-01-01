import type { CommandPayloads } from '../../offline/commands'
import { applyReducer, registerReducer } from '../../offline/reducers'
import type { ShoppingItem, ShoppingList, StockItem } from '../../offline/replica'
import { lastMe } from '../auth/session'
import '../catalog/commands' // a free-text check creates its product
import { learnNoExpiry, restocked } from '../inventory/commands'
import { estimate, noExpiry } from '../inventory/estimate'
import { buildChain } from '../inventory/foodRules'
import { homeLocation, placeContext, rememberPick } from '../inventory/place'

// Optimistic shopping reducers. Each one sets fields (never adds), so replaying them after a
// pull is harmless. The server derives product links and purchase stats; the next pull brings them.

async function base(db: import('../../offline/db').StockpotDB, id: string, clientTime: string) {
  const household = (await db.meta.get('sync.household'))?.value
  return {
    id,
    householdId: typeof household === 'string' ? household : null,
    createdAt: clientTime,
    updatedAt: clientTime,
    rev: 0,
  }
}

registerReducer('shopping.list.create', async (db, p, { clientTime }) => {
  if (await db.shopping_list.get(p.id)) return
  const row: ShoppingList = {
    ...(await base(db, p.id, clientTime)),
    name: p.name,
    sort: p.sort ?? 100,
  }
  await db.shopping_list.put(row)
})

registerReducer('shopping.list.rename', async (db, p) => {
  const row = await db.shopping_list.get(p.id)
  if (row) await db.shopping_list.put({ ...row, name: p.name })
})

registerReducer('shopping.list.delete', async (db, p) => {
  await db.shopping_item.where('listId').equals(p.id).delete()
  await db.shopping_list.delete(p.id)
})

registerReducer('shopping.item.add', async (db, p, { clientTime }) => {
  if (await db.shopping_item.get(p.id)) return
  // A new product the item proposes (see the server's linkNewProduct) shows right away.
  const name = p.text?.trim()
  if (p.productId && name && !(await db.product.get(p.productId))) {
    const ingredient = p.ingredientId ? await db.ingredient.get(p.ingredientId) : undefined
    await applyReducer(
      db,
      'catalog.product.create',
      {
        id: p.productId,
        name,
        ...(ingredient
          ? {
              ingredientId: ingredient.id,
              categoryId: ingredient.categoryId ?? p.categoryId ?? null,
            }
          : {}),
      },
      clientTime,
    )
  }
  if (p.rememberAmount && p.productId && p.unit) {
    const product = await db.product.get(p.productId)
    if (product)
      await db.product.put({ ...product, defaultUnit: p.unit, defaultQty: p.qty ?? null })
  }
  const siblings = await db.shopping_item.where('listId').equals(p.listId).toArray()
  const row: ShoppingItem = {
    ...(await base(db, p.id, clientTime)),
    listId: p.listId,
    productId: p.productId ?? null,
    text: p.text ?? '',
    qty: p.qty ?? null,
    unit: p.unit ?? null,
    categoryId: p.categoryId ?? null,
    storeIds: p.storeIds ?? [],
    note: p.note ?? null,
    sort: p.sort ?? Math.max(0, ...siblings.map((s) => s.sort)) + 10,
    checkedAt: null,
    checkedBy: null,
    stockItemId: null,
    recipeId: p.recipeId ?? null,
    // Mirrors the server: the adder is this device's user, the origin defaults like itemOrigin.
    addedBy: lastMe.get()?.user.id ?? null,
    addedVia: null,
    origin: p.origin ?? (p.recipeId ? 'recipe' : 'manual'),
    originStockId: p.originStockId ?? null,
    ...(p.planKey
      ? {
          planKey: p.planKey,
          planEntryIds: p.planEntryIds ?? [],
          planManaged: p.planManaged ?? false,
        }
      : {}),
  }
  await db.shopping_item.put(row)
  // Asked for again (or Undo of a removal): no longer declined.
  if (p.planKey) await setDeclined(db, p.planEntryIds ?? [], p.planKey, false)
})

/** Adds a plan key to, or takes it off, the entries' "don't buy" list. */
async function setDeclined(
  db: import('../../offline/db').StockpotDB,
  entryIds: string[],
  key: string,
  declined: boolean,
) {
  for (const e of await db.plan_entry.bulkGet(entryIds)) {
    if (!e || e.declinedKeys.includes(key) === declined) continue
    const declinedKeys = declined
      ? [...e.declinedKeys, key]
      : e.declinedKeys.filter((k) => k !== key)
    await db.plan_entry.put({ ...e, declinedKeys })
  }
}

registerReducer('shopping.item.update', async (db, p) => {
  const row = await db.shopping_item.get(p.id)
  if (!row) return
  const { id: _id, ...fields } = p
  const next: Record<string, unknown> = { ...row }
  for (const [k, v] of Object.entries(fields))
    next[k] = k === 'text' ? (v ?? '') : k === 'storeIds' ? (v ?? []) : v
  // What someone edits is theirs: the plan no longer changes or removes it.
  if (['productId', 'text', 'qty', 'unit'].some((k) => k in fields)) next.planManaged = false
  await db.shopping_item.put(next as ShoppingItem)
})

registerReducer('shopping.item.delete', async (db, p) => {
  const row = await db.shopping_item.get(p.id)
  // Removing an unticked row the plan added says "don't buy this".
  if (row?.planManaged && row.planKey && !row.checkedAt)
    await setDeclined(db, row.planEntryIds ?? [], row.planKey, true)
  await db.shopping_item.delete(p.id)
})

/** "Shop for the plan", as `internal/shopping/plan.go` applies it. */
registerReducer('plan.list.apply', async (db, p, { clientTime }) => {
  for (const add of p.adds ?? []) {
    if (await db.shopping_item.get(add.id)) continue
    const same = (await db.shopping_item.where('listId').equals(p.listId).toArray())
      .filter((i) => i.planKey === add.planKey && !i.checkedAt)
      .sort((a, b) => Number(!!b.planManaged) - Number(!!a.planManaged))[0]
    if (!same) {
      await applyReducer(
        db,
        'shopping.item.add',
        { ...add, listId: p.listId, origin: 'plan' },
        clientTime,
      )
      continue
    }
    await db.shopping_item.put({
      ...same,
      planEntryIds: add.planEntryIds,
      ...(same.planManaged && add.qty ? { qty: add.qty, unit: add.unit ?? null } : {}),
    })
    await setDeclined(db, add.planEntryIds, add.planKey, false)
  }
  // Only rows the plan still manages and nobody has ticked.
  const managed = async (id: string) => {
    const row = await db.shopping_item.get(id)
    return row?.listId === p.listId && row.planManaged && !row.checkedAt ? row : undefined
  }
  for (const { id, ...fields } of p.changes ?? []) {
    const row = await managed(id)
    if (row) await db.shopping_item.put({ ...row, ...fields })
  }
  for (const id of p.removes ?? []) if (await managed(id)) await db.shopping_item.delete(id)
  for (const d of p.declines ?? []) await db.plan_entry.update(d.entryId, { declinedKeys: d.keys })
})

registerReducer('shopping.item.reorder', async (db, p) => {
  const rows = await db.shopping_item.bulkGet(p.ids)
  await db.shopping_item.bulkPut(
    rows.flatMap((r, i) => (r && r.listId === p.listId ? [{ ...r, sort: (i + 1) * 10 }] : [])),
  )
})

/**
 * Put-away offline: the stock item the server will create, so the item never vanishes between
 * leaving the list and the next sync. The spot is the one picked (remembered as this user's), else
 * where it usually goes; expiry is the typed date, "none", else the shelf-life estimate.
 */
async function optimisticStock(
  db: import('../../offline/db').StockpotDB,
  item: ShoppingItem & { productId: string },
  m: NonNullable<CommandPayloads['shopping.item.check']['inventory']>,
  clientTime: string,
) {
  if (await db.stock_item.get(m.stockItemId)) return
  const product = await db.product.get(item.productId)
  const places = await placeContext(db)
  const loc = m.locationId
    ? places.locations.find((l) => l.id === m.locationId)
    : homeLocation(product, places)
  if (m.locationId && product) await rememberPick(db, product.id, m.locationId, clientTime)
  const on = localDay(clientTime)
  let expiresOn = m.expiresOn ?? null
  let expiryKind: StockItem['expiryKind'] = expiresOn ? 'best_before' : null
  if (m.expiryKind === 'none') {
    expiryKind = 'none'
    if (product) await learnNoExpiry(db, product, true)
  } else if (!expiresOn && product && loc) {
    if (m.expiryKind === 'estimated') await learnNoExpiry(db, product, false)
    const chain = await buildChain(db, product)
    expiresOn = estimate(chain, 'add', loc.kind, on)
    expiryKind = expiresOn ? 'estimated' : noExpiry(chain) ? 'none' : null
  }
  const row: StockItem = {
    ...(await base(db, m.stockItemId, clientTime)),
    productId: item.productId,
    locationId: loc?.id ?? null,
    amountKind: 'exact',
    quantity: m.quantity ?? item.qty,
    unit: m.unit ?? item.unit,
    portions: null,
    level: null,
    low: false,
    expiresOn,
    expiryKind,
    openedOn: null,
    thawedOn: null,
    frozenOn: loc?.kind === 'freezer' ? on : null,
    source: 'shopping',
    parentItemId: null,
    note: null,
  }
  await db.stock_item.put(row)
  // The server also joins it to identical stock; the next pull shows that.
  await restocked(db, row)
}

/** The local calendar day of an ISO time, as `YYYY-MM-DD`. */
function localDay(iso: string) {
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * The product a free-text item becomes when ticked: the client's pick (see `productPick`), which
 * the server uses as is or creates under that id. A new one is shown optimistically meanwhile.
 */
async function productFor(
  db: import('../../offline/db').StockpotDB,
  row: ShoppingItem,
  pick: string | null | undefined,
  clientTime: string,
): Promise<string | null> {
  if (row.productId || !pick) return row.productId
  const name = row.text.trim()
  if (!name) return null
  await applyReducer(db, 'catalog.product.create', { id: pick, name }, clientTime)
  return pick
}

registerReducer('shopping.item.check', async (db, p, { clientTime }) => {
  const found = await db.shopping_item.get(p.id)
  if (!found) return
  const row = { ...found, productId: await productFor(db, found, p.productId, clientTime) }
  const putAway = p.inventory && !row.stockItemId
  if (p.inventory && putAway && row.productId)
    await optimisticStock(db, { ...row, productId: row.productId }, p.inventory, clientTime)
  await db.shopping_item.put({
    ...row,
    checkedAt: row.checkedAt ?? clientTime,
    stockItemId: putAway && p.inventory ? p.inventory.stockItemId : row.stockItemId,
  })
})

registerReducer('shopping.item.uncheck', async (db, p) => {
  const row = await db.shopping_item.get(p.id)
  if (row && !row.stockItemId)
    await db.shopping_item.put({
      ...row,
      checkedAt: null,
      checkedBy: null,
      tripId: null,
      expiresOn: null,
    })
})

// The item itself is added again by the caller; here only what the tick put away goes.
registerReducer('shopping.item.take_back', (db, p) => db.stock_item.delete(p.stockItemId))

registerReducer('shopping.item.clear_checked', async (db, p) => {
  await db.shopping_item
    .where('listId')
    .equals(p.listId)
    .filter((i) => i.checkedAt !== null)
    .delete()
})
