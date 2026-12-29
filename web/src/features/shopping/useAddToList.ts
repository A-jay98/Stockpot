import { useMemo } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { Product, ProductStat, ShoppingOrigin } from '../../offline/replica'
import { toast } from '../../ui'
import { useProductStats, useProducts } from '../catalog/hooks'
import { useIconLookup } from '../catalog/icons'
import type { PickedItem } from '../catalog/picked'
import { isCountUnit, usualPick } from '../catalog/suggest'
import { useShoppingItems, useShoppingLists } from './hooks'
import { buyUnit, productNamed } from './items'

export type AddToListOptions = {
  /** The list to add to; the household's first (default) list when left out. */
  listId?: string
  /** Shopping one store: what's added goes to that store, unless one was typed. */
  storeId?: string | null
}

/**
 * The item's product, and whether it went on (false: it was already on the list). `itemId` is the
 * new list item, or the one already there.
 */
export type AddResult = { productId: string; added: boolean; itemId: string }

/** Adds one picked or typed item to a list. Nothing happens (undefined) without a list. */
export type AddToList = (
  picked: PickedItem,
  opts?: {
    origin?: ShoppingOrigin
    /** The stock item that ran low or out (origin low/out). */
    originStockId?: string
    /** Add it even when the same thing is already on the list ("Add anyway"). */
    allowDuplicate?: boolean
  },
) => AddResult | undefined

/**
 * The one way to put an item on the shopping list. Every item is linked to a product: a known
 * one (filling in its usual store and amount), or a new one the add creates, so it gets its icon
 * and match straight away. A pick keeps its own name: picking "Rice" adds Rice, even when the
 * household buys rice as "Basmati" (ingredient matching is for recipes, not for naming list items).
 * When the same product or ingredient is already open on the list, it asks first: a toast with
 * "Add anyway" (two brands of one thing are fine). Writes no aliases.
 *
 * The options are required on purpose: a caller on (or opened from) the List must pass what it
 * shows (`listId`, `storeId`), or its adds ignore the store filter. See addStore.test.tsx.
 */
export function useAddToList({ listId, storeId }: AddToListOptions): AddToList {
  const lists = useShoppingLists()
  const list = lists.find((l) => l.id === listId) ?? lists[0]
  const items = useShoppingItems(list?.id)
  const products = useProducts()
  const stats = useProductStats()
  const icons = useIconLookup()
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const statsByProduct = useMemo(() => {
    const m = new Map<string, ProductStat[]>()
    for (const s of stats) m.set(s.productId, [...(m.get(s.productId) ?? []), s])
    return m
  }, [stats])

  /** The household product a pick is: its own, the one named the same, else none (a new one). */
  const knownProduct = (p: PickedItem): Product | undefined =>
    p.productId ? productById.get(p.productId) : productNamed(products, p.name, p.asTyped)

  const add: AddToList = (picked, opts = {}) => {
    const { origin, originStockId, allowDuplicate = false } = opts
    if (!list) return
    const product = knownProduct(picked)
    let p = storeId && !picked.storeTyped ? { ...picked, storeIds: [storeId] } : picked
    if (product) {
      const usual = usualPick(product, statsByProduct.get(product.id))
      p = {
        ...p,
        productId: product.id,
        name: product.name,
        qty: p.qty ?? (p.unit && p.unit !== usual.unit ? undefined : usual.qty),
        unit: p.unit ?? usual.unit,
        storeIds: p.storeIds.length ? p.storeIds : usual.storeIds,
        categoryId: p.categoryId ?? usual.categoryId,
      }
    }
    // No unit yet: how it's usually bought ("salt" is a bag), one of them unless a number was typed.
    if (!p.unit) {
      const unit = buyUnit(p.ingredientId ?? product?.ingredientId, icons.ingredients)
      if (unit) p = { ...p, unit, qty: p.qty ?? (isCountUnit(unit) ? '1' : undefined) }
    }
    const ingredientId = product?.ingredientId ?? p.ingredientId
    const dupe = allowDuplicate
      ? undefined
      : items.find((i) => {
          if (i.checkedAt) return false
          if (product && i.productId === product.id) return true
          if (i.text.toLowerCase() === p.name.toLowerCase()) return true
          const other = i.productId ? productById.get(i.productId) : undefined
          return !!ingredientId && other?.ingredientId === ingredientId
        })
    if (dupe) {
      const same = dupe.text.toLowerCase() === p.name.toLowerCase()
      toast({
        title: same
          ? `${p.name} is already on the list`
          : `${dupe.text} is already on the list for ${p.name}`,
        description: 'Add it anyway?',
        tone: 'info',
        duration: 8000,
        action: {
          label: 'Add anyway',
          onClick: () => add(picked, { ...opts, allowDuplicate: true }),
        },
      })
      return dupe.productId
        ? { productId: dupe.productId, added: false, itemId: dupe.id }
        : undefined
    }
    const productId = product?.id ?? uuidv7()
    const itemId = uuidv7()
    void dispatch('shopping.item.add', {
      id: itemId,
      listId: list.id,
      text: p.name,
      productId,
      ...(origin ? { origin } : {}),
      ...(originStockId ? { originStockId } : {}),
      ...(!product && p.ingredientId ? { ingredientId: p.ingredientId } : {}),
      ...(p.qty ? { qty: p.qty } : {}),
      ...(p.unit ? { unit: p.unit } : {}),
      ...(p.categoryId ? { categoryId: p.categoryId } : {}),
      ...(p.storeIds.length ? { storeIds: p.storeIds } : {}),
      // A typed unit ("2 kg chicken") is a hand-picked one: it becomes the item's default.
      ...(p.unitTyped && p.unit ? { rememberAmount: true } : {}),
    })
    return { productId, added: true, itemId }
  }
  return add
}
