import type { StockpotDB } from '../../../offline/db'
import { registerReducer } from '../../../offline/reducers'
import type { ShoppingTrip } from '../../../offline/replica'
import { lastMe } from '../../auth/session'

// Optimistic trip reducers (internal/shopping/trips.go). They only set fields, so replaying
// them after a pull is harmless; the walking order is learned on the server and pulled.

async function household(db: StockpotDB) {
  const v = (await db.meta.get('sync.household'))?.value
  return typeof v === 'string' ? v : null
}

registerReducer('shopping.trip.start', async (db, p, { clientTime }) => {
  if (await db.shopping_trip.get(p.id)) return
  const userId = lastMe.get()?.user.id ?? ''
  // One open trip per user: the server finishes the others too.
  const open = await db.shopping_trip.where('userId').equals(userId).toArray()
  await db.shopping_trip.bulkPut(
    open.filter((t) => !t.finishedAt).map((t) => ({ ...t, finishedAt: clientTime })),
  )
  const row: ShoppingTrip = {
    id: p.id,
    householdId: await household(db),
    createdAt: clientTime,
    updatedAt: clientTime,
    rev: 0,
    storeId: p.storeId ?? null,
    listId: p.listId ?? null,
    userId,
    startedAt: clientTime,
    finishedAt: null,
  }
  await db.shopping_trip.put(row)
})

registerReducer('shopping.trip.finish', async (db, p, { clientTime }) => {
  const row = await db.shopping_trip.get(p.id)
  if (row && !row.finishedAt) await db.shopping_trip.put({ ...row, finishedAt: clientTime })
})

registerReducer('shopping.trip.set_store', async (db, p) => {
  const row = await db.shopping_trip.get(p.id)
  if (row) await db.shopping_trip.put({ ...row, storeId: p.storeId ?? null })
})
