import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../../offline/db'
import type { ShoppingTrip, StoreCategoryOrder } from '../../../offline/replica'
import './commands' // registers the trip reducers

/** Every trip in the household, for the store picker's "recent" order. */
export const useTrips = (): ShoppingTrip[] =>
  useLiveQuery(() => db.shopping_trip.toArray(), [], [] as ShoppingTrip[])

/** The user's open trip: while there is one, the shopping page is in shopping mode. */
export const useOpenTrip = (userId: string | undefined): ShoppingTrip | undefined =>
  useLiveQuery(
    async () => {
      if (!userId) return undefined
      const mine = await db.shopping_trip.where('userId').equals(userId).toArray()
      return mine
        .filter((t) => !t.finishedAt)
        .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0]
    },
    [userId],
    undefined,
  )

/** A store's learned walking order and how many finished trips taught it. */
export const useStoreWalk = (
  storeId: string | null | undefined,
): { order: StoreCategoryOrder[]; finished: number } =>
  useLiveQuery(
    async () => {
      if (!storeId) return { order: [], finished: 0 }
      const order = await db.store_category_order.where('storeId').equals(storeId).toArray()
      const finished = await db.shopping_trip
        .filter((t) => t.storeId === storeId && !!t.finishedAt)
        .count()
      return { order, finished }
    },
    [storeId],
    { order: [], finished: 0 },
  )
