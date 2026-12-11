import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { ShoppingItem } from '../../offline/replica'
import { toast } from '../../ui'
import { useShoppingItems, useShoppingLists } from '../shopping/hooks'
import { type AddToList, useAddToList } from '../shopping/useAddToList'
import type { StockRow } from './hooks'

export type LowOut = 'low' | 'out'

type Deps = { items: ShoppingItem[]; addToList: AddToList }

/**
 * Low marks the item running low; Out finishes it. Either way the product goes on the List, unless
 * an unticked item for it is there already. Returns the undo: compensating commands, newest first.
 */
export function lowOut(row: StockRow, kind: LowOut, { items, addToList }: Deps): () => void {
  const { item, product } = row
  const undo: (() => void)[] = []
  if (kind === 'low') {
    if (!item.low) {
      void dispatch('inventory.stock.mark_low', { id: item.id, eventId: uuidv7() })
      undo.push(() => dispatch('inventory.stock.unmark_low', { id: item.id, eventId: uuidv7() }))
    }
  } else {
    const eventId = uuidv7()
    void dispatch('inventory.stock.use_up', { id: item.id, eventId })
    undo.push(() =>
      dispatch('inventory.stock.restore', { id: item.id, eventId: uuidv7(), of: eventId }),
    )
  }
  const onList = items.some((i) => !i.checkedAt && i.productId === product.id)
  if (!onList) {
    const r = addToList(
      { productId: product.id, name: product.name, storeIds: [] },
      { origin: kind, originStockId: item.id },
    )
    const itemId = r?.added ? r.itemId : undefined
    if (itemId) undo.push(() => dispatch('shopping.item.delete', { id: itemId }))
  }
  let done = false
  return () => {
    if (done) return
    done = true
    for (const u of [...undo].reverse()) void u()
  }
}

/** The swipe and sheet actions: run Low or Out, then a toast that can undo it. */
export function useLowOut(): (row: StockRow, kind: LowOut) => void {
  const list = useShoppingLists()[0]
  const items = useShoppingItems(list?.id)
  const addToList = useAddToList({ listId: list?.id })
  return (row, kind) => {
    const onList = items.some((i) => !i.checkedAt && i.productId === row.product.id)
    const undo = lowOut(row, kind, { items, addToList })
    toast({
      title: `${row.product.name} is ${kind} · ${onList ? 'already on the List' : 'added to List'}`,
      tone: 'success',
      action: { label: 'Undo', onClick: undo },
    })
  }
}
