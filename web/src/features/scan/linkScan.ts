import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { PickedItem } from '../catalog/picked'
import { barcodeKey } from './commands'
import type { Hit } from './scanLine'
import type { BarcodeState } from './useBarcode'

/** The pick a scan hit adds: its product, else a new one named from the scan. */
export function hitPick(hit: Hit): PickedItem {
  return {
    ...(hit.product ? { productId: hit.product.id } : {}),
    ...(hit.ingredientId ? { ingredientId: hit.ingredientId } : {}),
    ...(hit.categoryId ? { categoryId: hit.categoryId } : {}),
    name: hit.name,
    ...(hit.asTyped ? { asTyped: true } : {}),
    storeIds: [],
  }
}

/**
 * Remember the code for the product the scanned item got, unless the household already knows it
 * as that product. The link also fills a new product's picture, brand and size from the lookup.
 */
export function linkScanned(state: BarcodeState, productId: string | undefined) {
  if (!productId || !('code' in state)) return
  if (state.status === 'known' && state.product.id === productId) return
  let key: string
  try {
    key = barcodeKey(state.code.key)
  } catch {
    return
  }
  void dispatch('catalog.barcode.link', { id: uuidv7(), productId, code: key })
}
