import { BarcodeError, gtin14, MAX_OTHER_KEY, STORE_LOCAL_PREFIX } from '../../lib/gs1'
import type { StockpotDB } from '../../offline/db'
import { registerReducer } from '../../offline/reducers'
import type { ProductBarcode } from '../../offline/replica'

/**
 * Checks a memory key as the server does (internal/barcode NormalizeKey):
 * keys come from parseCode(raw, format).key and are never re-parsed.
 */
export function barcodeKey(code: string): string {
  const c = code.trim()
  if (c.startsWith(STORE_LOCAL_PREFIX)) {
    if (!/^2[0-9]{5,6}$/.test(c.slice(STORE_LOCAL_PREFIX.length))) throw new BarcodeError('invalid')
    return c
  }
  if (/^([0-9]{8}|[0-9]{12,14})$/.test(c)) return gtin14(c)
  const n = [...c].length
  if (n === 0 || n > MAX_OTHER_KEY) throw new BarcodeError('invalid')
  return c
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

/**
 * What capture commit does for a scanned line (internal/barcode Learn): the live link of `key`
 * moves to `productId`, else row `id` (derived from the line) is made.
 */
export async function learnBarcode(
  db: StockpotDB,
  id: string,
  productId: string,
  key: string,
  clientTime: string,
) {
  const live = await db.product_barcode.where('code').equals(key).first()
  if (live) {
    if (live.productId !== productId)
      await db.product_barcode.put({ ...live, productId, updatedAt: clientTime })
    return
  }
  await db.product_barcode.put({
    id,
    householdId: await household(db),
    createdAt: clientTime,
    updatedAt: clientTime,
    rev: 0,
    productId,
    code: key,
  })
}

registerReducer('catalog.barcode.unlink', (db, p) => db.product_barcode.delete(p.id), {
  targets: (p) => [p.id],
})
