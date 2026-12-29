import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { Product } from '../../offline/replica'
import { homeKind, type PlaceContext } from '../inventory/place'
import { productPick, type Row } from './items'

/**
 * Whether a ticked item needs asking where it goes: there is a choice of spots, and neither this
 * user's last pick nor the food itself says which.
 */
export function needsSpot(product: Product | null | undefined, places: PlaceContext) {
  if (places.locations.length < 2) return false
  if (!product) return true
  return !places.picks.has(product.id) && !homeKind(product, places.ingredients, places.categories)
}

/** How one item goes into the kitchen. */
export type PutAwayChoice = {
  /** The spot; '' lets the server pick the usual one. */
  locationId: string
  /** Best before as shown: picked, else saved while scanning; '' = none (estimated, or no expiry). */
  expiresOn: string
  /** It doesn't expire (detergent): no estimate, and the product learns it. */
  noExpiry: boolean
  /** The rules say it keeps, but the user says it does expire: estimate it and unlearn. */
  expiresAfterAll: boolean
}

/**
 * Moves ticked items into the kitchen (shopping.item.check with inventory), then off the list.
 * Shared by the List's put-away sheet and Finish trip's one tap. An item the server has already
 * put away (a trip receipt did it) is left as it is: check skips the inventory move then.
 * Returns the stock item ids, in row order.
 */
export async function putAwayRows(
  rows: Row[],
  choose: (r: Row) => PutAwayChoice,
  products: Product[],
  storeId?: string | null,
) {
  const stockIds: string[] = []
  for (const r of rows) {
    const stockItemId = uuidv7()
    stockIds.push(stockItemId)
    const c = choose(r)
    // Cleared here: forget the saved one too, or the server falls back to it.
    if (!c.expiresOn && r.expiresOn)
      await dispatch('shopping.item.update', { id: r.id, expiresOn: null })
    await dispatch('shopping.item.check', {
      id: r.id,
      ...(storeId ? { storeId } : {}),
      ...productPick(r, products, uuidv7),
      inventory: {
        stockItemId,
        ...(c.locationId ? { locationId: c.locationId } : {}),
        ...(c.expiresOn ? { expiresOn: c.expiresOn } : {}),
        ...(c.noExpiry
          ? { expiryKind: 'none' as const }
          : !c.expiresOn && c.expiresAfterAll
            ? { expiryKind: 'estimated' as const }
            : {}),
      },
    })
  }
  // Only the items just moved leave the list; one the server rejects stays visible.
  for (const r of rows) await dispatch('shopping.item.delete', { id: r.id })
  return stockIds
}
