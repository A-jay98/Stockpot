import type { components } from '../../api/schema'
import type { Location, LocationKind, Product } from '../../offline/replica'
import { homeLocation, type PlaceContext } from '../inventory/place'
import { barcodeKey } from './commands'
import type { BarcodeProvider } from './providers'
import type { BarcodeState } from './useBarcode'

/** A line of a barcode capture, as `capture.create` / `capture.line.add` take it. */
export type ScanLine = components['schemas']['CaptureLineInput']

/** What the user named an unknown code: a product they have, or a new name. */
export type Named = { productId?: string; name: string; ingredientId?: string; asTyped?: boolean }

/** A scan the Scan tab can add: known, found in a product database, or named by the user. */
export type Hit = {
  /** The household's product, when there is one. */
  product?: Pick<Product, 'id' | 'name'> & Partial<Product>
  /** The user named it as a new item: see {@link PickedItem.asTyped}. */
  asTyped?: boolean
  /** The name a new product gets. */
  name: string
  ingredientId?: string | null
  categoryId?: string | null
  source: 'memory' | 'barcode' | 'user'
  confidence: number
  /** The database that knew it (source 'barcode'). */
  provider?: BarcodeProvider | null
  /** Package size from the code (GS1 net weight) or the product database. */
  qty?: string | null
  unit?: string | null
  imageRef?: string | null
  /** Where it usually goes. */
  kind?: LocationKind | null
}

/** The addable hit for a lookup state, or undefined while it needs the user (or is loading). */
export function hitOf(
  state: BarcodeState,
  products: Map<string, Product>,
  named?: Named,
): Hit | undefined {
  if (state.status === 'idle' || state.status === 'invalid' || state.status === 'loading') return
  const gs1 = { qty: state.code.qty ?? null, unit: state.code.unit ?? null }
  const own = (id: string, fallback: string): Hit => {
    const p = products.get(id)
    return {
      product: p ?? { id, name: fallback },
      name: p?.name ?? fallback,
      ingredientId: p?.ingredientId ?? null,
      categoryId: p?.categoryId ?? null,
      source: 'memory',
      confidence: 1,
      ...gs1,
      imageRef: p?.imageBlob ?? null,
      kind: p?.defaultLocationKind ?? null,
    }
  }
  if (named) {
    if (named.productId) return { ...own(named.productId, named.name), source: 'user' }
    return {
      name: named.name,
      asTyped: named.asTyped,
      ingredientId: named.ingredientId ?? null,
      source: 'user',
      confidence: 1,
      ...gs1,
    }
  }
  if (state.status === 'known') return own(state.product.id, state.product.name)
  if (state.status === 'found') {
    const s = state.lookup.suggestion
    const info = state.lookup.info
    if (!s) return
    return {
      name: s.name,
      ingredientId: s.ingredientId ?? null,
      categoryId: s.categoryId ?? null,
      source: 'barcode',
      provider: state.lookup.provider ?? info?.provider ?? null,
      confidence: s.confidence,
      qty: gs1.qty ?? info?.qty ?? null,
      unit: gs1.qty ? gs1.unit : (info?.unit ?? null),
      imageRef: info?.imageRef ?? null,
      kind: s.locationHint ?? null,
    }
  }
}

/**
 * Where a hit goes by default: this user's last spot for its product, else where it usually goes
 * (its own kind, else its ingredient's or category's; see inventory/place.ts), else the first.
 */
export function defaultLocation(
  hit: Hit,
  locations: Location[],
  places?: PlaceContext,
): Location | undefined {
  return homeLocation(
    {
      id: hit.product?.id ?? '',
      ingredientId: hit.ingredientId ?? null,
      categoryId: hit.categoryId ?? null,
      defaultLocationKind: hit.kind ?? null,
    },
    places ?? { locations, ingredients: new Map(), categories: new Map(), picks: new Map() },
  )
}

/** The key as the server stores it, or null for one it refuses (a QR that reads "store-local:…"). */
function storable(key: string): string | null {
  try {
    return barcodeKey(key)
  } catch {
    return null
  }
}

/** The capture line for a hit. */
export function scanLine(
  id: string,
  state: Extract<BarcodeState, { code: unknown }>,
  hit: Hit,
  locationId: string | null,
  expiry: { on: string; kind: 'use_by' | 'best_before' } | null,
): ScanLine {
  const c = state.code
  return {
    id,
    raw: (c.display || c.key).slice(0, 300),
    name: hit.product ? null : hit.name,
    productId: hit.product?.id ?? null,
    ingredientId: hit.product ? null : (hit.ingredientId ?? null),
    qty: hit.qty ?? null,
    unit: hit.qty ? (hit.unit ?? null) : null,
    kind: 'food',
    matchSource: hit.source,
    matchConfidence: hit.confidence,
    locationId,
    expiresOn: expiry?.on ?? null,
    expiryKind: expiry?.kind ?? null,
    state: 'proposed',
    barcode: storable(c.key),
  }
}
