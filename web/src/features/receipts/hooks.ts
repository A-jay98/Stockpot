import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../offline/db'
import type { Capture, CaptureLine, ProductStat, StockItem } from '../../offline/replica'
import { type OpenItem, type Purchase, purchases } from './logic'
import '../capture/commands' // registers the optimistic reducers

/** Unticked List items, oldest first, as review offers them. */
export const useOpenItems = (): OpenItem[] =>
  useLiveQuery(
    async () => {
      const items = (await db.shopping_item.toArray())
        .filter((s) => !s.checkedAt && !s.stockItemId && s.productId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      const products = await db.product.bulkGet(items.map((s) => s.productId ?? ''))
      return items.map((s, i) => ({
        id: s.id,
        productId: s.productId,
        title: products[i]?.name ?? s.text,
      }))
    },
    [],
    [],
  )

/** The stock ticked lines were put away as, and whether anything happened to it since. */
export const useTickedStock = (
  lines: CaptureLine[],
): Map<string, StockItem & { changed: boolean }> => {
  const ids = lines.filter((l) => l.shoppingItemId).flatMap((l) => l.stockItemIds)
  return useLiveQuery(
    async () => {
      const out = new Map<string, StockItem & { changed: boolean }>()
      for (const id of ids) {
        const s = await db.stock_item.get(id)
        if (!s) continue
        const events = await db.stock_event.where('stockItemId').equals(id).toArray()
        out.set(id, { ...s, changed: events.some((e) => e.kind !== 'add') })
      }
      return out
    },
    [ids.join()],
    new Map(),
  )
}

/** Every receipt but retaken (cancelled) ones, last bought first; undefined while loading. */
export const useReceipts = (): Capture[] | undefined =>
  useLiveQuery(
    async () =>
      (await db.capture.toArray())
        .filter((c) => c.kind === 'receipt' && c.status !== 'cancelled')
        .sort((a, b) => (b.purchasedAt ?? b.createdAt).localeCompare(a.purchasedAt ?? a.createdAt)),
    [],
    undefined,
  )

/** A product's purchases on saved receipts and its stats; undefined while loading. */
export const usePurchases = (
  productId: string | undefined,
): { list: Purchase[]; stats: ProductStat[] } | undefined =>
  useLiveQuery(
    async () => {
      if (!productId) return { list: [], stats: [] }
      const lines = await db.capture_line.filter((l) => l.productId === productId).toArray()
      const captures = await db.capture.bulkGet([...new Set(lines.map((l) => l.captureId))])
      return {
        list: purchases(
          productId,
          lines,
          new Map(captures.flatMap((c) => (c ? [[c.id, c] as const] : []))),
        ),
        stats: await db.product_stat.filter((s) => s.productId === productId).toArray(),
      }
    },
    [productId],
    undefined,
  )
