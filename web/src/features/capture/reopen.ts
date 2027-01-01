import type { StockpotDB } from '../../offline/db'
import type { Capture, CaptureLine, ReceiptPick, StockEvent } from '../../offline/replica'
import { reopenedId } from './ids'

/**
 * Undoing a receipt puts it back in review with the same choices picked, so one wrong line is fixed
 * and the receipt saved again. Mirrors internal/capture/reopen.go.
 */

const sameThing = (a: CaptureLine, b: CaptureLine) =>
  !!a.productId &&
  a.productId === b.productId &&
  a.unit === b.unit &&
  Number(a.qty ?? 0) === Number(b.qty ?? 0)

/** What was picked per line, for undo; a count that is all the receipt has isn't kept. */
export function savedPicks(
  lines: CaptureLine[],
  picks: ReceiptPick[],
): Record<string, ReceiptPick> {
  const byId = new Map(picks.map((p) => [p.id, p]))
  const out: Record<string, ReceiptPick> = {}
  for (const l of lines) {
    const p = byId.get(l.id)
    if (!p) continue
    const all = lines
      .filter((o) => byId.has(o.id) && (o.id === l.id || sameThing(o, l)))
      .reduce((n, o) => n + Math.max(o.count, 1), 0)
    out[l.id] = p.count === all ? { ...p, count: undefined } : p
  }
  return out
}

/** Joining identical stock is bookkeeping, not someone changing the item. */
const bookkeeping = (e: StockEvent) => e.reason === 'merged' || e.reason === 'unmerged'

/** The line's stock that undo leaves alone: used or changed since by anything else, or gone. */
export async function usedStock(db: StockpotDB, l: CaptureLine): Promise<string[]> {
  const out: string[] = []
  for (const id of l.stockItemIds) {
    const events = await db.stock_event.where('stockItemId').equals(id).toArray()
    const since = events.filter(
      (e) =>
        !bookkeeping(e) && e.captureId !== l.captureId && !(e.reason === 'undo' && e.captureId),
    )
    const item = await db.stock_item.get(id)
    // Stock the line only set the amount of came in before it: its own add is no use.
    const own = item?.captureLineId === l.id
    if (!item || since.some((e) => own || e.kind !== 'add')) out.push(id)
  }
  return out
}

/** Removes stock a line added and puts the item it ticked back on the list. */
export async function takeBack(db: StockpotDB, l: CaptureLine, ids: string[], clientTime: string) {
  await db.stock_item.bulkDelete(ids)
  const s = l.shoppingItemId ? await db.shopping_item.get(l.shoppingItemId) : undefined
  if (s?.stockItemId && ids.includes(s.stockItemId))
    await db.shopping_item.put({
      ...s,
      checkedAt: null,
      checkedBy: null,
      stockItemId: null,
      updatedAt: clientTime,
    })
}

/** Gives stock a receipt set the amount of what it was added with. */
async function restoreAmount(db: StockpotDB, id: string, clientTime: string) {
  const item = await db.stock_item.get(id)
  const events = await db.stock_event.where('stockItemId').equals(id).toArray()
  const add = events.find((e) => e.kind === 'add')
  if (item && add?.delta && !events.some(bookkeeping))
    // joined stock: the server works it out
    await db.stock_item.put({ ...item, quantity: add.delta, unit: add.unit, updatedAt: clientTime })
}

/** Undoes a saved receipt; false (nothing written) when all of it was used or changed since. */
export async function reopenReceipt(
  db: StockpotDB,
  c: Capture,
  clientTime: string,
): Promise<boolean> {
  const lines = (await db.capture_line.where('captureId').equals(c.id).toArray()).filter(
    (l) => l.state === 'added' || l.state === 'recorded',
  )
  const used = new Map<string, string[]>()
  for (const l of lines) if (l.state === 'added') used.set(l.id, await usedStock(db, l))
  if (!lines.some((l) => !used.get(l.id)?.length)) return false

  const picks: Record<string, ReceiptPick> = {}
  for (const l of lines) {
    const stays = used.get(l.id) ?? []
    const first = await db.stock_item.get(l.stockItemIds[0] ?? '')
    const own = l.state === 'added' && !(l.shoppingItemId && first && first.captureLineId !== l.id)
    if (own)
      await takeBack(
        db,
        l,
        l.stockItemIds.filter((id) => !stays.includes(id)),
        clientTime,
      )
    else if (l.state === 'added' && !stays.length && first)
      await restoreAmount(db, first.id, clientTime)
    if (stays.length) {
      await db.capture_line.put({ ...l, stockItemIds: stays, updatedAt: clientTime })
      continue
    }
    const id = reopenedId(l.id)
    const did =
      l.state === 'recorded' ? 'price' : !own ? 'amount' : l.shoppingItemId ? 'tick' : 'add'
    picks[id] = { ...(c.summary.picks?.[l.id] ?? { action: did }), id }
    await db.capture_line.delete(l.id)
    await db.capture_line.put({
      ...l,
      id,
      rev: 0,
      state: l.productId || l.name ? 'proposed' : 'needs_you',
      // What it was paired with before saving, ticked already, still is.
      ...(own ? { stockItemIds: [], shoppingItemId: null } : {}),
      updatedAt: clientTime,
    })
  }
  await db.capture.put({
    ...c,
    status: 'review',
    committedAt: null,
    committedBy: null,
    summary: { ...c.summary, kept: [...used.values()].flat().sort(), picks },
    updatedAt: clientTime,
  })
  return true
}
