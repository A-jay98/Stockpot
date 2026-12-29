import { useMemo } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { LocationKind, Product, StockLevel } from '../../offline/replica'
import { useProducts } from '../catalog/hooks'
import type { PickedItem } from '../catalog/picked'
import { today } from '../inventory/dates'
import {
  homeLocation,
  locationOfKind,
  type PlaceContext,
  usePlaceContext,
} from '../inventory/place'
import { productNamed } from '../shopping/items'
import '../inventory/commands' // reducers

/** What a typed line said beyond the item: a rough amount, a date, a place. */
export type KitchenExtras = {
  level?: StockLevel
  expiresOn?: string
  expiryKind?: 'use_by' | 'best_before'
  location?: Exclude<LocationKind, 'other'>
  /** A specific place (Fill your kitchen's shelf); beats `location`. */
  locationId?: string
}

export type KitchenAdded = { stockId: string; productId: string; name: string }

export type AddToKitchen = (picked: PickedItem, extras?: KitchenExtras) => KitchenAdded | undefined

/**
 * Puts one picked or typed item in the Kitchen (`inventory.stock.add`): its known product (its
 * own, else the one named the same or
 * its unbranded one for the same ingredient), else a new product named as given. It goes to the default
 * spot (this user's last pick → product → ingredient → category), the amount is what was typed, else
 * "Some" (a full level; never the usual pack size), and the expiry is estimated unless a date was typed. Writes no aliases.
 * Nothing happens (undefined) until the household has a place to put things.
 */
export function useAddToKitchen(placeContext?: PlaceContext): AddToKitchen {
  const products = useProducts()
  const own = usePlaceContext()
  // A caller that already waits for the places passes them, so the first add can't miss them.
  const places = placeContext ?? own
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])

  return (picked, extras = {}) => {
    if (!places?.locations.length) return
    const product: Product | undefined = picked.productId
      ? byId.get(picked.productId)
      : (productNamed(products, picked.name, picked.asTyped) ??
        // The household already has this ingredient under another name: use that product.
        (picked.ingredientId
          ? products.find((x) => !x.brand && x.ingredientId === picked.ingredientId)
          : undefined))
    const productId = product?.id ?? picked.productId ?? uuidv7()
    const placeable = product ?? {
      id: productId,
      ingredientId: picked.ingredientId ?? null,
      categoryId: picked.categoryId ?? null,
      defaultLocationKind: null,
    }
    const loc = extras.locationId
      ? places.locations.find((l) => l.id === extras.locationId)
      : extras.location
        ? locationOfKind(places.locations, extras.location)
        : homeLocation(placeable, places)
    if (!loc) return
    const stockId = uuidv7()
    const amount = extras.level
      ? { amountKind: 'level' as const, level: extras.level }
      : picked.qty && (picked.qtyTyped || picked.unitTyped)
        ? { amountKind: 'exact' as const, quantity: picked.qty, unit: picked.unit ?? 'ea' }
        : { amountKind: 'level' as const, level: 'full' as const }
    void dispatch('inventory.stock.add', {
      id: stockId,
      eventId: uuidv7(),
      ...(product || picked.productId
        ? { productId }
        : {
            newProduct: {
              id: productId,
              name: picked.name,
              ...(picked.ingredientId ? { ingredientId: picked.ingredientId } : {}),
              ...(picked.categoryId ? { categoryId: picked.categoryId } : {}),
            },
          }),
      locationId: loc.id,
      ...amount,
      ...(extras.expiresOn
        ? { expiresOn: extras.expiresOn, expiryKind: extras.expiryKind ?? 'best_before' }
        : {}),
      source: 'manual',
      ...(picked.storeIds[0] ? { storeId: picked.storeIds[0] } : {}),
      on: today(),
    })
    return { stockId, productId, name: product?.name ?? picked.name }
  }
}

/** Takes a just-added stock item back out (the Undo of an add). */
export function undoKitchenAdd(stockId: string) {
  void dispatch('inventory.stock.discard', { id: stockId, eventId: uuidv7(), reason: 'mistake' })
}
