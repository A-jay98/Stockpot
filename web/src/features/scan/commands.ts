import { parseCode, STORE_LOCAL_PREFIX } from '../../lib/gs1'
import type { StockpotDB } from '../../offline/db'
import { registerReducer } from '../../offline/reducers'
import type { ProductBarcode } from '../../offline/replica'

/** The memory key the server stores for a code (internal/barcode NormalizeKey). */
export function barcodeKey(code: string): string {
  const c = code.trim()
  if (c.startsWith(STORE_LOCAL_PREFIX)) return c
  return parseCode(c).key
}

async function household(db: StockpotDB) {
  const v = (await db.meta.get('sync.household'))?.value
  return typeof v === 'string' ? v : null
}

registerReducer(
  'catalog.barcode.link',
  async (db, p, { clientTime }) => {
    let key: string
    try {
      key = barcodeKey(p.code)
    } catch {
      return // the server rejects it too
    }
    // A code means one product: relinking moves it.
    const others = await db.product_barcode.where('code').equals(key).toArray()
    await db.product_barcode.bulkDelete(others.filter((r) => r.id !== p.id).map((r) => r.id))
    const old = await db.product_barcode.get(p.id)
    const row: ProductBarcode = {
      id: p.id,
      householdId: old?.householdId ?? (await household(db)),
      createdAt: old?.createdAt ?? clientTime,
      updatedAt: clientTime,
      rev: old?.rev ?? 0,
      productId: p.productId,
      code: key,
    }
    await db.product_barcode.put(row)
  },
  // Not `targets`: the link also removes other rows with the same code, so it
  // replays after every pull (it only sets fields).
)

registerReducer('catalog.barcode.unlink', (db, p) => db.product_barcode.delete(p.id), {
  targets: (p) => [p.id],
})
