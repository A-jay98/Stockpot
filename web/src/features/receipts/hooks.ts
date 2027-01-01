import { useLiveQuery } from 'dexie-react-hooks'
import { db } from '../../offline/db'
import type {
  Capture,
  CaptureLine,
  Product,
  ProductStat,
  StockEvent,
  StockItem,
} from '../../offline/replica'
import { type OpenItem, purchases } from './logic'
import { comparedWith, type PriceHistory, priceHistory } from './prices'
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
  // The amount this receipt set before it was undone.
  const undone = (e: StockEvent) =>
    e.captureId === lines[0]?.captureId && (e.reason === 'receipt' || e.reason === 'undo')
  const ids = lines.filter((l) => l.shoppingItemId).flatMap((l) => l.stockItemIds)
  return useLiveQuery(
    async () => {
      const out = new Map<string, StockItem & { changed: boolean }>()
      for (const id of ids) {
        const s = await db.stock_item.get(id)
        if (!s) continue
        const events = await db.stock_event.where('stockItemId').equals(id).toArray()
        out.set(id, { ...s, changed: events.some((e) => e.kind !== 'add' && !undone(e)) })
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

export type ItemPrices = {
  history: PriceHistory
  stats: ProductStat[]
  /** The products whose prices these are (the same food, any brand). */
  products: Product[]
  /** Other bought products of the same food that are kept apart. */
  apart: Product[]
}

/** What an item cost over time, from saved receipts; undefined while loading. */
export function useItemPrices(productId: string | undefined): ItemPrices | undefined {
  const got = useLiveQuery(
    async () => {
      const product = productId ? await db.product.get(productId) : undefined
      const all = product?.ingredientId
        ? await db.product.filter((p) => p.ingredientId === product.ingredientId).toArray()
        : product
          ? [product]
          : []
      const group = product ? comparedWith(product, all) : []
      const byId = new Map(all.map((p) => [p.id, p]))
      const mine = await db.capture_line.filter((l) => byId.has(l.productId ?? '')).toArray()
      const ids = [...new Set(mine.map((l) => l.captureId))]
      const captures = new Map(
        (await db.capture.bulkGet(ids)).flatMap((c) => (c ? [[c.id, c] as const] : [])),
      )
      const lines = await db.capture_line.where('captureId').anyOf(ids).toArray()
      const groupIds = group.map((p) => p.id)
      const bought = new Set(
        purchases([...byId.keys()], lines, captures).map((p) => p.line.productId),
      )
      const ingredient = product?.ingredientId
        ? await db.ingredient.get(product.ingredientId)
        : undefined
      return {
        id: productId,
        history: priceHistory(purchases(groupIds, lines, captures), byId, ingredient),
        stats: await db.product_stat.filter((s) => groupIds.includes(s.productId)).toArray(),
        products: group.filter((p) => p.id === productId || bought.has(p.id)),
        apart: all.filter((p) => !groupIds.includes(p.id) && bought.has(p.id)),
      }
    },
    [productId],
    undefined,
  )
  // Rows of the item shown before, until the query runs again.
  return got && got.id === productId ? got : undefined
}
